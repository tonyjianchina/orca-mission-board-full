"""One account-wide lock, monotone grants, and evidence-preserving swaps."""
from contextlib import contextmanager
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import tempfile
import time
from uuid import uuid4

from discover import APP, Build, Incompatible, identity, require, sha

HOME=Path.home()/'Library/Application Support/orca'
STATE=HOME/'mission-board/rail-state'
LEGACY=Path.home()/'Documents/备份/Orca/mission-board'
PENDING={'prepared','swapped','conflict-manual-recovery'}
POLICY=('machineId','pluginKey','publisher','sourceKind','sourceOrigin','capabilityHash','policyVersion')
INSTANCE=('pluginVersion','pluginContentHash','installedAt')


def semver(value):
    require(isinstance(value,str) and re.fullmatch(r'(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}',value),
            'uncertain version')
    return tuple(map(int,value.split('.')))


def instance():
    root=Path(__file__).resolve().parents[1]
    key=root.parent.name
    manifest=json.loads((root/'orca-plugin.json').read_bytes())
    require(root.parent.parent==HOME/'plugins' and (root.parent/'current').read_text().strip()==root.name
            and manifest['id']=='mission-board','installation changed')
    plugin=json.loads((HOME/'plugins/plugins.lock.json').read_bytes())['plugins'][key]
    require(plugin['version']==manifest['version'] and plugin['pluginKey']==key and
            plugin['contentHash']==root.name,'lock mismatch')
    profiles=[d for d in (HOME/'profiles').iterdir() if d.is_dir()]
    require(profiles,'missing profiles')
    for directory in profiles:
        db=directory/'profile-state.db'
        require(db.is_file() and not directory.is_symlink(),'profile unavailable')
        conn=sqlite3.connect(db.as_uri()+'?mode=ro',uri=True,timeout=1)
        try:
            settings=json.loads(conn.execute("SELECT payload FROM profile_state_documents WHERE domain='settings'").fetchone()[0])
            require(settings['pluginSystemEnabled'] is True and key not in settings['disabledPlugins'] and
                    settings['pluginConsents'].get(key)==plugin['capabilityHash'],'profile conflict')
        finally:
            conn.close()
    machine=subprocess.check_output(['/usr/sbin/ioreg','-rd1','-c','IOPlatformExpertDevice'],timeout=3)
    machine=sha(re.search(rb'"IOPlatformUUID" = "([^"]+)"',machine)[1])
    source=plugin['source']
    return dict(machineId=machine,pluginKey=key,publisher=manifest['publisher'],
                sourceKind=source['kind'],sourceOrigin=source.get('url') or source.get('path'),
                capabilityHash=plugin['capabilityHash'],policyVersion=1,pluginVersion=plugin['version'],
                pluginContentHash=root.name,installedAt=plugin['installedAt'])


def sync(directory):
    fd=os.open(directory,os.O_RDONLY|os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def exclusive(path,data,mode):
    with path.open('xb') as f:
        f.write(data)
        f.flush()
        os.fchmod(f.fileno(),mode)
        os.fsync(f.fileno())
    sync(path.parent)
    require(path.read_bytes()==data,'staging failed')


def exchange(path,target):
    fd=os.open(target.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        libc=ctypes.CDLL(None,use_errno=True)
        if hasattr(libc,'renameatx_np'):
            swap=libc.renameatx_np
        else:
            swap=libc.renameat2
        if swap(fd,os.fsencode(path.name),fd,os.fsencode(target.name),2):
            raise OSError(ctypes.get_errno(),'atomic exchange')
        os.fsync(fd)
    finally:
        os.close(fd)


def digest(path):
    identity(path)
    return sha(path.read_bytes())


def valid_generation(c,n):
    return (type(n) is int and type(c.get('lastRevokedGeneration')) is int and
            type(c.get('generation')) is int and 0<=c['lastRevokedGeneration']<=n<=c['generation'])


def newer(a,b):
    return semver(a['orcaVersion'])>semver(b['orcaVersion'])


class Token:
    def __init__(self,b,direction,data,generation,generator):
        self.value=dict(requestId=uuid4().hex,action='enable' if direction=='install' else 'revert',
                        **b.build(),observedRawHash=b.hash,candidateDigest=sha(data),
                        generatorVersion=generator,consentGeneration=generation,targetFile=b.file)
        self.expires=time.monotonic()+60

    def consume(self):
        value,self.value=self.value,None
        require(value and time.monotonic()<=self.expires,'expired writeToken')
        return value


def authorized(t,c):
    a=t.get('authorizedCommit') or {}
    n=a.get('consentGeneration')
    valid=(valid_generation(c,n) if t['direction']=='install' else
           t['direction']=='revert' and type(n) is int and n==c.get('generation'))
    return (valid and bool(a.get('requestId')) and
            a.get('action')==('enable' if t['direction']=='install' else 'revert') and
            a.get('observedRawHash')==t['beforeHash'] and a.get('candidateDigest')==t['afterHash']
            and all(a.get(k)==t[k] for k in ('orcaVersion','appAsarHash','targetFile','generatorVersion')))


class Control:
    def __init__(self,app=APP,root=STATE,legacy=None,probe=instance):
        self.app=app.resolve()
        self.root=root.absolute()
        self.legacy=legacy or (LEGACY if self.app==APP else root/'legacy')
        self.probe=probe
        self.locked=False
        require((self.app==APP)==(self.root==STATE) and self.root.resolve()==self.root,
                'isolate app and state together')

    @contextmanager
    def lock(self):
        self.root.mkdir(0o700,parents=True,exist_ok=True)
        require(not self.locked and self.root.resolve()==self.root,'unsafe state')
        self.root.chmod(0o700)
        with (self.root/'rail.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            self.locked=True
            try:
                yield
            finally:
                self.locked=False

    def read(self,key):
        try:
            return json.loads((self.root/(key+'.json')).read_bytes())
        except FileNotFoundError:
            return {}

    def save(self,key,value):
        require(self.locked,'lock required')
        value['updatedAt']=time.time()
        with tempfile.NamedTemporaryFile(dir=self.root,delete=False) as f:
            f.write(json.dumps(value,sort_keys=True).encode())
            f.flush()
            os.fsync(f.fileno())
        os.replace(f.name,self.root/(key+'.json'))
        sync(self.root)

    def idle(self):
        require(self.read('transaction').get('state') not in PENDING,'pending-recovery')

    def disabled(self,clear=False):
        paths=[p/'disabled-v2' for p in (self.root,self.legacy)]
        if clear:
            self.idle()
            require(self.locked,'lock required')
            for p in paths:
                p.unlink(missing_ok=True)
        return any(os.path.lexists(p) for p in paths)

    def consent(self):
        c=self.read('consent')
        if not c:
            # A lost consent file cannot retroactively prove an old grant.
            old=self.read('ledger').get('records',{})
            n=max([v['consentGeneration']+1 for v in old.values()]+[0])
            c=dict(schemaVersion=1,scope='revoked',generation=n,lastRevokedGeneration=n)
        return c

    def revoke(self):
        c=self.consent()
        n=max(c.get('generation',0),c.get('lastRevokedGeneration',0))+1
        c.update(scope='revoked',generation=n,lastRevokedGeneration=n,revokedAt=time.time())
        self.save('consent',c)
        ledger=self.read('ledger')
        if ledger.get('activeInstall'):
            ledger['activeInstall']['closed']=True
            self.save('ledger',ledger)
        return n

    def checked_instance(self):
        i=self.probe()
        require(not self.disabled() and all(i.get(k) for k in POLICY+INSTANCE),'continuity unknown')
        semver(i['pluginVersion'])
        return i

    def grant(self,b):
        i=self.checked_instance()
        c=self.prepare_grant(b,i)
        self.save('consent',c)
        return c

    def prepare_grant(self,b,i,activation='manual'):
        require(self.locked,'lock required')
        self.idle()
        c=self.consent()
        require(valid_generation(c,c['generation']),'revoke first')
        build=b.build()
        require(all(build.values()),'baseline required')
        highest=c.get('lastAppliedBuild')
        if not highest or newer(build,highest):
            highest=build
        c.update(**i,scope='auto-heal-mac',activation=activation,baselineBuild=build,lastAppliedBuild=highest,
                 generation=c['generation']+1,pausedReason=None)
        return c

    def coordinate(self,b):
        require(self.locked,'lock required')
        c=self.consent()
        if c.get('scope')!='auto-heal-mac' or c.get('pausedReason') is not None:
            return False
        try:
            i=self.checked_instance()
            require('pausedReason' in c,'continuity unknown')
            require(valid_generation(c,c['generation']) and c['schemaVersion']==1 and
                    all(i[k]==c[k] for k in POLICY),'policy changed')
            for key in ('baselineBuild','lastAppliedBuild'):
                require(c[key]['appAsarHash'] and semver(c[key]['orcaVersion']),'baseline missing')
            require(not newer(c['baselineBuild'],c['lastAppliedBuild']),'invalid high water')
            if any(c[k]!=i[k] for k in INSTANCE):
                require(semver(i['pluginVersion'])>semver(c['pluginVersion']),'plugin reinstalled or downgraded')
                c.update(i)
                self.save('consent',c)
            return b is not None and newer(b.build(),c['lastAppliedBuild'])
        except Exception as exc:
            c['pausedReason']=str(exc) if isinstance(exc,Incompatible) else 'continuity unknown'
            self.save('consent',c)
            return False

    def active(self,b):
        row=self.read('ledger').get('activeInstall')
        if (b.matches(row) and not self.disabled() and not row.get('closed') and
            valid_generation(self.read('consent'),row.get('consentGeneration')) and
            self.read('transaction').get('state') not in PENDING):
            return row

    def event(self,b,event,confirm):
        ledger=self.read('ledger')
        row=self.active(b)
        if not row or not event or row.get('installEventId')!=event or row['firstLaunchConfirmed']:
            return False
        if confirm:
            row['firstLaunchConfirmed']=True
        elif row.get('noticeConsumed'):
            return False
        row['noticeConsumed']=True
        ledger['activeInstall']=row
        self.save('ledger',ledger)
        return True

    def commit(self,b,direction,data,token,generator,meta=None,hook=lambda _:None):
        proof=token.consume()
        self.idle()
        require(direction in ('install','revert') and len(data)==len(b.raw),'invalid action')
        c=self.consent()
        if not self.read('consent'):
            self.save('consent',c)
        tx=uuid4().hex
        backups=self.root/'backups'
        backups.mkdir(0o700,exist_ok=True)
        require(backups.resolve()==backups,'unsafe backup')
        backup=backups/tx
        target=b.target
        t=dict(**b.build(),txId=tx,direction=direction,state='prepared',targetFile=b.file,
               targetPath=str(target),stagedName='.mission-board-'+tx,rollbackStagedName='.mission-board-rb-'+tx,
               beforeHash=b.hash,afterHash=sha(data),userBaseHash=sha(b.base),backupPath=str(backup),
               authorizedCommit=proof,generatorVersion=generator,meta=meta or {},bridgeGen=(meta or {}).get('bridgeGen'))
        require(authorized(t,c) and proof['consentGeneration']==c['generation'],'invalid writeToken')
        require(direction=='revert' and data==b.base or direction=='install' and
                not self.disabled() and t['bridgeGen'],'not authorized')
        b.check()
        require(target.read_bytes()==b.raw,'changed')
        exclusive(backup,b.raw,0o400)
        staged=target.with_name(t['stagedName'])
        self.save('transaction',t)
        if b.raw==data:
            # Explicitly adopt a fully verified, already matching candidate.
            t['noSwap']=True
            self.save('transaction',t)
        else:
            exclusive(staged,data,stat.S_IMODE(target.stat().st_mode))
            hook('prepared')
            b.check()
            require(digest(target)==b.hash and digest(staged)==t['afterHash'] and
                    (direction=='revert' or not self.disabled()),'concurrent change')
            exchange(staged,target)
            hook('exchange')
            try:
                require(digest(staged)==b.hash and digest(target)==t['afterHash'],'displacement mismatch')
            except (OSError,Incompatible):
                return self.conflict(t)
            t.update(forwardVerified=b.hash,state='swapped')
            self.save('transaction',t)
            hook('swapped')
            try:
                b.check(swapped=True)
            except Exception:
                return self.conflict(t)
        return self.recover(hook)

    def conflict(self,t):
        t['state']='conflict-manual-recovery'
        self.save('transaction',t)
        return t['state']

    def record(self,t,hook):
        ledger=self.read('ledger')
        tx=t['txId']
        if t['direction']=='install':
            row=dict(t['meta'],**{k:t[k] for k in ('txId','orcaVersion','appAsarHash','targetFile',
                     'afterHash','beforeHash','userBaseHash','bridgeGen')},verified=True,installEventId=tx,
                     firstLaunchConfirmed=False,consentGeneration=t['authorizedCommit']['consentGeneration'])
            ledger['activeInstall']=ledger.setdefault('records',{}).setdefault(tx,row)
        else:
            ledger.pop('activeInstall',None)
        self.save('ledger',ledger)
        hook('ledger')
        c=self.consent()
        if t['direction']=='install' and c['scope']=='auto-heal-mac' and c.get('lastAppliedBuild'):
            if newer(t,c['lastAppliedBuild']):
                c.update(lastAppliedBuild={k:t[k] for k in ('orcaVersion','appAsarHash')},lastAppliedTxId=tx)
                self.save('consent',c)
        hook('baseline')

    def recover(self,hook=lambda _:None):
        require(self.locked,'lock required')
        t=self.read('transaction')
        state=t.get('state')
        if state in ('verified','rolled-back'):
            # Crash after the durable terminal record and before unlink.
            tx=t['txId']
            target=Path(t['targetPath'])
            if re.fullmatch('[a-f0-9]{32}',tx) and target.resolve()==target and target.is_relative_to(self.app):
                for prefix,key in [('.mission-board-','forwardVerified'),('.mission-board-rb-','rollbackVerified')]:
                    path=target.with_name(prefix+tx)
                    if path.exists() and t.get(key) and digest(path)==t[key]:
                        path.unlink()
            return state
        if state not in ('prepared','swapped'):
            return state
        tx=t['txId']
        before,after=t['beforeHash'],t['afterHash']
        try:
            b=Build(self.app)
            target=b.target
            stage=target.with_name('.mission-board-'+tx)
            rollback=target.with_name('.mission-board-rb-'+tx)
            backup=self.root/'backups'/tx
            require(re.fullmatch('[a-f0-9]{32}',tx) and str(target)==t['targetPath'] and b.file==t['targetFile']
                    and stage.name==t['stagedName'] and rollback.name==t['rollbackStagedName']
                    and str(backup)==t['backupPath'] and backup.resolve()==backup and digest(backup)==before
                    and b.build()=={k:t[k] for k in b.build()} and sha(b.base)==t['userBaseHash']
                    and b.hash in (before,after),'evidence mismatch')
            def evidence(path,expected,receipt=None,optional=False):
                if os.path.lexists(path):
                    require(digest(path)==expected,'displaced file mismatch')
                else:
                    require(optional or t.get(receipt)==expected,'missing evidence')
            if t.get('noSwap'):
                require(before==after and not stage.exists() and not rollback.exists(),'invalid adoption')
            elif state=='prepared' and b.hash==before:
                evidence(stage,after,optional=True)
                require(not rollback.exists(),'unexpected rollback')
                t['forwardVerified']=after
                return self.terminal(t,'rolled-back',[(stage,after)])
            else:
                evidence(stage,before,'forwardVerified')
                t.update(state='swapped',forwardVerified=before)
                if b.hash==before:
                    evidence(rollback,after,'rollbackVerified')
                    t.update(rollbackVerified=after)
                    return self.terminal(t,'rolled-back',[(stage,before),(rollback,after)])
                evidence(rollback,before,optional=True)
                self.save('transaction',t)
            b.check()
        except (OSError,KeyError,ValueError,Incompatible):
            return self.conflict(t)
        ok=authorized(t,self.read('consent'))
        if t['direction']=='revert':
            if after!=t['userBaseHash'] or not ok:
                return self.conflict(t)
        elif not ok or self.disabled() or t.get('rollingBack'):
            if not t.get('noSwap'):
                t.update(rollingBack=True)
                self.save('transaction',t)
                if not rollback.exists():
                    exclusive(rollback,backup.read_bytes(),stat.S_IMODE(target.stat().st_mode))
                try:
                    b.check()
                    require(digest(rollback)==before and digest(target)==after,'rollback conflict')
                    exchange(rollback,target)
                    hook('rollback')
                    require(digest(rollback)==after and digest(target)==before,'rollback conflict')
                    b.check(swapped=True)
                except (OSError,Incompatible):
                    return self.conflict(t)
                t.update(rollbackVerified=after)
            return self.terminal(t,'rolled-back',[(stage,before),(rollback,after)])
        self.record(t,hook)
        return self.terminal(t,'verified',[(stage,before)])

    def terminal(self,t,state,files):
        t['state']=state
        self.save('transaction',t)
        for path,expected in files:
            if path.exists() and digest(path)==expected:
                path.unlink()
        return state
