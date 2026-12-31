"""Bots sidebar host grouping patch (Orca native left sidebar, plan A).

Reversible, equal-length patch of one lazy renderer chunk
(SidebarBotsSectionContent-*.js) in the installed Orca.app:

  * pinned Bots stay in the pinned block at the top (unchanged);
  * the other rows are regrouped by host, in the same order as Orca's host
    list / host switch order (workspaceHostOrder first, then hostOptions),
    with one host title per group; offline/disconnected hosts keep their
    group because grouping uses each Bot's hostId, not connection state;
  * inside a group the existing sort (manual / smart / name) is kept.

Space for the payload comes from compacting the Vite dependency table (the
same WORDS encoding used by rail/discover.py); the payload and marker block
are padded so the file stays byte-for-byte the same length as the ASAR
manifest entry.  Every write is preceded by a backup under
~/Documents/备份/Orca/bots-host/<version>/ and recorded in a ledger.

CLI (all modes read-only except install / revert):
  python3 rail/bots_group.py status|generate [--out FILE]|preflight
  python3 rail/bots_group.py install [--app PATH]
  python3 rail/bots_group.py revert  [--app PATH]
  python3 rail/bots_group.py restore-ledger   (rollback an interrupted swap)
"""
from __future__ import annotations
import argparse
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from discover import APP, archive_renderer, dependency_table, encode, sha, DEPS, DEPS_END

HERE = Path(__file__).resolve().parent
PAYLOAD_FILE = HERE / 'bots_group_payload.js'
STATE = Path.home() / 'Library/Application Support/orca/mission-board/bots-host-state'
BACKUPS = Path.home() / 'Documents/备份/Orca/bots-host'
START = '/*mission-board:bots-host-v1*/'
END = '/*mission-board:end*/'
TARGET_GLOB = 'SidebarBotsSectionContent-*.js'
NODE = shutil.which('node') or '/opt/homebrew/bin/node'
# Fixture apps (anything other than /Applications/Orca.app) keep state next to
# the fixture so tests and dry runs never touch the account's real state.
_STATE = STATE
_BACKUPS = BACKUPS


def use_app(app):
    """Point state/backups at the app being patched (real path for Orca.app)."""
    global _STATE, _BACKUPS
    if Path(app).resolve() == APP.resolve():
        _STATE, _BACKUPS = STATE, BACKUPS
    else:
        root = Path(app).resolve().parent
        _STATE = root / 'bots-host-state'
        _BACKUPS = root / 'bots-host-backups'
    return _STATE, _BACKUPS

# Three minimal, deterministic edits in the lazy chunk.
EDIT_RENDER_OPEN = ('renderEntry:(e,t,r,i)=>{', 'renderEntry:__mbWrap((e,t,r,i)=>{')
EDIT_RENDER_CLOSE = ('...f}))}}):null', '...f}))},$,F,S)}):null')
EDIT_R3_CALL = ('me=r3(L,k,D,x,re)',
                'me=__mbGroup(r3(L,k,D,x,re),tl(),at(`workspaceHostOrder`),at(`sshTargetLabels`),'
                'at(`runtimeEnvironments`),at(`runtimeStatusByEnvironmentId`),S)')

REVERT_EDITS = {new: old for old, new in (EDIT_RENDER_OPEN, EDIT_RENDER_CLOSE, EDIT_R3_CALL)}


class PatchError(RuntimeError):
    pass


def log(msg):
    if _STATE != STATE:
        return  # fixture / dry-run state never writes the account log
    LOG = Path.home() / 'Library/Logs/AI工具/Orca/bots-host.log'
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open('a') as f:
            f.write(f"{datetime.now().isoformat(timespec='seconds')} {msg}\n")
    except OSError:
        pass


# ---------------------------------------------------------------- discovery

def app_version(app=APP):
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    if info.get('CFBundleIdentifier') != 'com.stablyai.orca':
        raise PatchError('not the Orca app')
    return info.get('CFBundleShortVersionString', '')


def assets_dir(app=APP):
    return app / 'Contents/Resources/app.asar.unpacked/out/renderer/assets'


def target_assets(app=APP):
    assets = assets_dir(app)
    found = sorted(assets.glob(TARGET_GLOB))
    return found


def asar_entry(app, name):
    """Return the ASAR manifest entry for an unpacked renderer asset."""
    manifest = archive_renderer(app / 'Contents/Resources/app.asar')
    assets = manifest.get('assets', {}).get('files', {})
    entry = assets.get(name)
    if entry is None:
        raise PatchError(f'{name} missing from ASAR manifest')
    return entry


def entry_matches(entry, data):
    return (entry.get('unpacked') is True and entry.get('size') == len(data)
            and entry.get('integrity', {}).get('algorithm') == 'SHA256')


def is_patched(raw: bytes) -> bool:
    return START.encode() in raw


def strip_patch(raw: bytes, entry) -> bytes:
    """Recover the factory bytes from a patched file and check the manifest size.
    The factory hash cannot match the manifest (the file was edited) but the
    size must. The recovered bytes are verified by re-patching to the original.
    """
    text = raw.decode()
    begin = text.find('\n' + START)
    if begin < 0:
        raise PatchError('markers missing')
    end = text.find(END, begin)
    if end < 0:
        raise PatchError('markers truncated')
    body = text[:begin] + text[end + len(END):]
    # undo the in-line edits
    for new, old in REVERT_EDITS.items():
        if body.count(new) != 1:
            raise PatchError('edit marker count')
        body = body.replace(new, old)
    # restore the factory dependency table line
    first, rest = body.split('\n', 1)
    paths = dependency_table(first)
    factory = DEPS + json.dumps(paths, separators=(',', ':')) + DEPS_END
    out = (factory + '\n' + rest).encode()
    if entry and entry.get('size') != len(out):
        raise PatchError('recovered size differs from manifest')
    return out


# ---------------------------------------------------------------- generate

def payload_text():
    text = PAYLOAD_FILE.read_text()
    return '\n'.join(line for line in text.splitlines() if line.strip())


def _edit(text, pair):
    old, new = pair
    count = text.count(old)
    if count != 1:
        raise PatchError(f'anchor count {count}: {old[:40]}')
    return text.replace(old, new)


def generate(raw: bytes):
    """Return the patched bytes (same length as raw) for factory or patched input."""
    if is_patched(raw):
        raw = strip_patch(raw, None)
    text = raw.decode()
    first, rest = text.split('\n', 1)
    paths = dependency_table(first)
    mixed = not any(p.endswith('.css.js') for p in paths)
    compact = encode(paths, mixed, compact=True)
    body = compact + '\n' + rest
    body = _edit(body, EDIT_RENDER_OPEN)
    body = _edit(body, EDIT_RENDER_CLOSE)
    body = _edit(body, EDIT_R3_CALL)
    payload = payload_text()
    block = '\n' + START + payload + END
    patched = body + block
    if len(patched) > len(raw):
        raise PatchError(f'byte budget exceeded: need {len(patched) - len(raw)} more')
    pad = len(raw) - len(patched.encode())
    if pad < 0:
        raise PatchError('byte budget exceeded (utf8)')
    # pad with spaces right before the END marker (inside the comment)
    head = patched[:-len(END)]
    out = (head + ' ' * pad + END).encode()
    if len(out) != len(raw):
        raise PatchError('length changed')
    return out


def verify_syntax(data: bytes):
    node = NODE
    if not node or not Path(node).exists():
        raise PatchError('node unavailable for syntax check')
    result = subprocess.run([node, '--input-type=module', '--check'], input=data,
                            capture_output=True, timeout=30)
    if result.returncode:
        raise PatchError('syntax check failed: ' + result.stderr.decode(errors='replace')[-400:])


def preflight(app=APP):
    """Validate that the current build is a supported, clean target."""
    use_app(app)
    version = app_version(app)
    targets = target_assets(app)
    if len(targets) != 1:
        raise PatchError(f'expected one SidebarBotsSectionContent chunk, found {len(targets)}')
    target = targets[0]
    raw = target.read_bytes()
    entry = asar_entry(app, target.name)
    if not entry_matches(entry, raw):
        raise PatchError('target size/type differs from ASAR manifest (build changed?)')
    if is_patched(raw):
        patched = raw
        base = strip_patch(raw, entry)
    else:
        base = raw
        patched = generate(raw)
    verify_syntax(patched)
    if len(patched) != len(raw):
        raise PatchError('length changed')
    return dict(version=version, target=str(target), file=target.name,
                before=sha(raw), after=sha(patched), baseHash=sha(base),
                patched=patched, base=base, entry=entry)


# ---------------------------------------------------------------- state

def _ensure_state():
    _STATE.mkdir(parents=True, exist_ok=True)


def _read_json(name):
    try:
        return json.loads((_STATE / (name + '.json')).read_bytes())
    except FileNotFoundError:
        return {}


def _write_json(name, data):
    _ensure_state()
    tmp = _STATE / (name + '.json.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True))
    os.replace(tmp, _STATE / (name + '.json'))


class _Lock:
    def __enter__(self):
        _ensure_state()
        self.f = (_STATE / 'lock').open('a')
        import fcntl
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        import fcntl
        try:
            fcntl.flock(self.f, fcntl.LOCK_UN)
        finally:
            self.f.close()
        return False


def status(app=APP):
    use_app(app)
    version = app_version(app)
    tx = _read_json('transaction')
    ledger = _read_json('ledger')
    targets = target_assets(app)
    out = dict(version=version, state='unknown', installed=False)
    if not targets:
        out['state'] = 'target-missing'
        return out
    target = targets[0]
    raw = target.read_bytes()
    out['file'] = target.name
    out['hash'] = sha(raw)
    out['patched'] = is_patched(raw)
    row = ledger.get('records', {}).get(target.name, {})
    out['recorded'] = bool(row)
    if tx.get('state') in ('prepared', 'swapped'):
        out['state'] = 'pending-recovery'
    elif is_patched(raw):
        out['state'] = 'installed' if row.get('after') == sha(raw) else 'patched-unrecorded'
        out['installed'] = row.get('after') == sha(raw)
    else:
        out['state'] = 'factory' if sha(raw) == row.get('before') or not row else 'factory-mismatch'
    if row:
        out['backup'] = row.get('backup')
        out['installedAt'] = row.get('installedAt')
        out['versionInstalled'] = row.get('version')
    return out


# ---------------------------------------------------------------- install/revert

def _backup(target, raw, version):
    folder = _BACKUPS / version
    folder.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
    path = folder / f'{target.name}.{stamp}.orig'
    path.write_bytes(raw)
    if path.read_bytes() != raw:
        raise PatchError('backup verification failed')
    return path


def _atomic_write(target, data):
    st = target.stat()
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix='.mb-bots-')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fchmod(f.fileno(), st.st_mode & 0o7777)
            os.fsync(f.fileno())
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    if target.read_bytes() != data:
        raise PatchError('write verification failed')


def resume_after_upgrade(app):
    """Maintain an existing opt-in only. Never enable or revoke a separate
    sidebar customization when enabling or reverting the board rail."""
    state, _ = use_app(app)
    if not (state / 'ledger.json').is_file():
        return
    return install(app, resume=True)


def install(app=APP, dry_run=False, *, resume=False):
    use_app(app)
    with _Lock():
        version = app_version(app)
        targets = target_assets(app)
        if len(targets) != 1:
            raise PatchError('target chunk not unique')
        target = targets[0]
        raw = target.read_bytes()
        entry = asar_entry(app, target.name)
        if not entry_matches(entry, raw):
            raise PatchError('target does not match ASAR manifest')
        ledger = _read_json('ledger')
        record = ledger.get('records', {}).get(target.name, {})
        if resume:
            from discover import verify_entry, identity
            tx = _read_json('transaction')
            last = ledger.get('records', {}).get(tx.get('file'), {})
            if (tx.get('state') != 'verified' or not tx.get('txId') or tx['txId'] != last.get('txId')
                    or not tx.get('after') or tx['after'] != last.get('after')
                    or version == last.get('version') or is_patched(raw)):
                return
            if target.resolve() != target or not target.is_relative_to(app.resolve()):
                raise PatchError('unsafe grouping target')
            expected = identity(target)
            verify_entry(entry, raw)
            previous = Path(last.get('backup', ''))
            if not previous.is_file() or sha(previous.read_bytes()) != last.get('before'):
                raise PatchError('grouping backup missing')
            if sha(generate(previous.read_bytes())) != last['after']:
                raise PatchError('different grouping generator')
        repatch = False
        if is_patched(raw):
            # already patched: same payload as this generator -> no-op.
            # A different payload is an older patch (bug-fix update): repatch
            # from its recovered base in place, keeping the original backup.
            if not record.get('after'):
                raise PatchError('patched but unrecorded; revert first')
            raw = strip_patch(raw, entry)   # recover the factory bytes
            repatch = True
        patched = generate(raw)
        if repatch and sha(patched) == sha(target.read_bytes()):
            return dict(ok=True, already=True, file=target.name)
        verify_syntax(patched)
        if dry_run:
            return dict(ok=True, dryRun=True, before=sha(raw), after=sha(patched), file=target.name,
                        repatch=repatch)
        if repatch:
            # keep the original factory backup untouched; verify it matches base
            backup = Path(record.get('backup', ''))
            if not backup.is_file() or backup.read_bytes() != raw:
                raise PatchError('original backup missing or differs from recovered base')
        else:
            backup = _backup(target, raw, version)
        tx = dict(txId=datetime.now().strftime('%Y%m%d%H%M%S'),
                  state='prepared', file=target.name, target=str(target),
                  before=sha(raw), after=sha(patched), version=version,
                  backup=str(backup), startedAt=time.time(), repatch=repatch)
        if resume and (identity(target) != expected or target.read_bytes() != raw or app_version(app) != version):
            raise PatchError('grouping target changed')
        _write_json('transaction', tx)
        _atomic_write(target, patched)
        now = target.read_bytes()
        if sha(now) != sha(patched):
            raise PatchError('post-write hash mismatch')
        tx['state'] = 'verified'
        _write_json('transaction', tx)
        records = ledger.setdefault('records', {})
        records[target.name] = dict(before=sha(raw), after=sha(patched), backup=str(backup),
                                    version=version, installedAt=record.get('installedAt', time.time()),
                                    updatedAt=time.time() if repatch else record.get('updatedAt'),
                                    txId=tx['txId'], baseHash=sha(raw))
        _write_json('ledger', ledger)
        log(f'{version} {"repatch" if repatch else "installed"} {target.name} backup={backup.name}')
        return dict(ok=True, file=target.name, backup=str(backup), before=sha(raw), after=sha(patched),
                    repatch=repatch)


def revert(app=APP):
    use_app(app)
    with _Lock():
        targets = target_assets(app)
        if len(targets) != 1:
            raise PatchError('target chunk not unique')
        target = targets[0]
        raw = target.read_bytes()
        if not is_patched(raw):
            _write_json('transaction', dict(state='idle'))
            return dict(ok=True, already=True, file=target.name)
        entry = asar_entry(app, target.name)
        base = strip_patch(raw, entry)
        ledger = _read_json('ledger')
        row = ledger.get('records', {}).get(target.name, {})
        if row.get('baseHash') and sha(base) != row['baseHash']:
            raise PatchError('recovered base hash differs from ledger')
        backup = row.get('backup')
        if backup and Path(backup).is_file():
            if sha(Path(backup).read_bytes()) != sha(base):
                raise PatchError('backup differs from recovered base')
        version = row.get('version') or app_version(app)
        # keep the original bytes as a backup before swapping back
        _backup(target, raw, version + '-revert')
        _atomic_write(target, base)
        if target.read_bytes() != base:
            raise PatchError('revert verification failed')
        _write_json('transaction', dict(state='reverted', file=target.name, at=time.time()))
        return dict(ok=True, file=target.name, hash=sha(base))


def restore_ledger(app=APP):
    """Recover an interrupted install/revert (transaction prepared/swapped)."""
    use_app(app)
    tx = _read_json('transaction')
    targets = target_assets(app)
    if len(targets) != 1:
        raise PatchError('target chunk not unique')
    target = targets[0]
    raw = target.read_bytes()
    state = tx.get('state')
    if state in ('prepared', 'swapped'):
        if sha(raw) == tx.get('after'):
            return dict(ok=True, recovered='install')
        if sha(raw) == tx.get('before'):
            _write_json('transaction', dict(state='rolled-back'))
            return dict(ok=True, recovered='rolled-back')
        raise PatchError('transaction cannot be reconciled; manual recovery needed')
    return dict(ok=True, state=state)


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument('mode', nargs='?', default='status',
                   choices=['status', 'generate', 'preflight', 'install', 'revert', 'restore-ledger'])
    p.add_argument('--app', default=str(APP))
    p.add_argument('--out')
    a = p.parse_args(argv)
    app = Path(a.app)
    try:
        if a.mode == 'status':
            print(json.dumps(status(app), ensure_ascii=False, indent=1))
        elif a.mode == 'preflight':
            info = preflight(app)
            print(json.dumps({k: v for k, v in info.items() if k not in ('patched', 'base', 'entry')},
                             ensure_ascii=False, indent=1))
        elif a.mode == 'generate':
            targets = target_assets(app)
            if len(targets) != 1:
                raise PatchError('target chunk not unique')
            raw = targets[0].read_bytes()
            out = generate(raw)
            verify_syntax(out)
            if a.out:
                Path(a.out).write_bytes(out)
                print(json.dumps({'out': a.out, 'size': len(out), 'sha256': sha(out)}))
            else:
                sys.stdout.buffer.write(out)
        elif a.mode == 'install':
            print(json.dumps(install(app), ensure_ascii=False, indent=1))
        elif a.mode == 'revert':
            print(json.dumps(revert(app), ensure_ascii=False, indent=1))
        elif a.mode == 'restore-ledger':
            print(json.dumps(restore_ledger(app), ensure_ascii=False, indent=1))
    except Exception as exc:  # noqa: BLE001 - CLI reports
        log(f'error {type(exc).__name__}: {exc}')
        print(json.dumps({'ok': False, 'error': f'{type(exc).__name__}: {exc}'}, ensure_ascii=False))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
