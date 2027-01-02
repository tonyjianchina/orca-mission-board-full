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
VALID_TX_STATES={'prepared','swapped','verified','rolled-back','conflict-manual-recovery'}
POLICY=('machineId','pluginKey','publisher','sourceKind','sourceOrigin','capabilityHash','policyVersion')
INSTANCE=('pluginVersion','pluginContentHash','installedAt')


def _is_int(value):
    return type(value) is int


def semver(value):
    require(isinstance(value,str) and re.fullmatch(r'(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}',value),
            'uncertain version')
    return tuple(map(int,value.split('.')))


def valid_build_record(value):
    if not isinstance(value,dict):
        return False
    asar,version=value.get('appAsarHash'),value.get('orcaVersion')
    if not (isinstance(asar,str) and asar and isinstance(version,str)):
        return False
    try:
        semver(version)
        return True
    except Incompatible:
        return False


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
    return (isinstance(c,dict) and _is_int(n) and _is_int(c.get('lastRevokedGeneration')) and
            _is_int(c.get('generation')) and 0<=c['lastRevokedGeneration']<=n<=c['generation'])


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


def consistent_commit(t):
    # Immutable evidence belongs to the transaction, independent of later grants.
    a=t.get('authorizedCommit')
    direction=t.get('direction')
    return (isinstance(a,dict) and bool(a.get('requestId')) and direction in ('install','revert') and
            a.get('action')==('enable' if direction=='install' else 'revert') and
            a.get('observedRawHash')==t['beforeHash'] and a.get('candidateDigest')==t['afterHash'] and
            (direction!='revert' or t['afterHash']==t['userBaseHash']) and
            all(a.get(k)==t[k] for k in ('orcaVersion','appAsarHash','targetFile','generatorVersion')))


def authorized(t,c):
    if not consistent_commit(t):
        return False
    n=t['authorizedCommit'].get('consentGeneration')
    if t['direction']=='install':
        return valid_generation(c,n)
    return _is_int(n) and isinstance(c,dict) and n==c.get('generation')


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
    def lock(self,timeout=10.0):
        self.root.mkdir(0o700,parents=True,exist_ok=True)
        require(not self.locked and self.root.resolve()==self.root,'unsafe state')
        self.root.chmod(0o700)
        with (self.root/'rail.lock').open('a') as lock:
            deadline=time.monotonic()+timeout
            while True:
                try:
                    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    require(time.monotonic()<deadline,'lock-timeout')
                    time.sleep(0.025)
            self.locked=True
            try:
                yield
            finally:
                self.locked=False

    def read_raw(self,key):
        path=self.root/(key+'.json')
        try:
            raw=path.read_bytes()
        except FileNotFoundError:
            return dict(status='missing',data=None,error=None)
        except OSError as exc:
            return dict(status='io_error',data=None,error=str(exc))
        try:
            data=json.loads(raw)
        except (ValueError,UnicodeDecodeError) as exc:
            return dict(status='corrupt',data=None,error=str(exc))
        if not isinstance(data,dict):
            return dict(status='corrupt',data=None,error='not object')
        return dict(status='ok',data=data,error=None)

    def read(self,key):
        doc=self.read_raw(key)
        if doc['status']=='ok':
            return doc['data']
        if doc['status']=='missing':
            return {}
        raise Incompatible(f"{key} {doc['status']}: {doc['error'] or 'unreadable'}")

    def save(self,key,value,on_replace=None):
        require(self.locked,'lock required')
        value['updatedAt']=time.time()
        with tempfile.NamedTemporaryFile(dir=self.root,delete=False) as f:
            f.write(json.dumps(value,sort_keys=True).encode())
            f.flush()
            os.fsync(f.fileno())
        os.replace(f.name,self.root/(key+'.json'))
        if on_replace:
            on_replace()
        sync(self.root)

    def _validate_transaction(self,t_doc):
        if t_doc['status']=='missing':
            return dict(valid=True,pending=False,state=None,reason=None)
        if t_doc['status']!='ok':
            return dict(valid=False,pending=False,state=None,reason='transaction corrupted')
        tx=t_doc['data']
        state=tx.get('state')
        if not isinstance(state,str) or state not in VALID_TX_STATES:
            return dict(valid=False,pending=False,state=None,reason='transaction state corrupted')
        tx_id=tx.get('txId')
        if not isinstance(tx_id,str) or not re.fullmatch('[a-f0-9]{32}',tx_id):
            return dict(valid=False,pending=False,state=None,reason='transaction id corrupted')
        direction=tx.get('direction')
        # Every state is persisted from the same prepared record. Check the
        # shape before even terminal cleanup can dereference paths or receipts.
        required=('targetPath','targetFile','backupPath','stagedName','rollbackStagedName',
                  'orcaVersion','appAsarHash','generatorVersion','beforeHash','afterHash','userBaseHash')
        proof=tx.get('authorizedCommit')
        if (direction not in ('install','revert') or
                not all(isinstance(tx.get(k),str) and tx[k] and '\x00' not in tx[k] for k in required) or
                not isinstance(tx.get('meta'),dict) or not isinstance(proof,dict) or
                not _is_int(proof.get('consentGeneration')) or proof['consentGeneration']<0 or
                not all(isinstance(proof.get(k),str) and proof[k] for k in
                        ('requestId','action','observedRawHash','candidateDigest','orcaVersion',
                         'appAsarHash','targetFile','generatorVersion')) or
                not consistent_commit(tx) or
                (direction=='install' and not (isinstance(tx.get('bridgeGen'),str) and tx['bridgeGen'])) or
                tx['stagedName']!='.mission-board-'+tx_id or tx['rollbackStagedName']!='.mission-board-rb-'+tx_id or
                not Path(tx['targetPath']).is_absolute() or not Path(tx['backupPath']).is_absolute() or
                not all(re.fullmatch('[0-9a-f]{64}',tx[k]) for k in ('beforeHash','afterHash','userBaseHash')) or
                (state=='rolled-back' and not tx.get('noSwap') and
                 tx.get('forwardVerified') not in (tx['beforeHash'],tx['afterHash'])) or
                (state=='swapped' and tx.get('forwardVerified')!=tx['beforeHash']) or
                (state=='verified' and not tx.get('noSwap') and tx.get('forwardVerified')!=tx['beforeHash']) or
                ('noSwap' in tx and (tx['noSwap'] is not True or tx['beforeHash']!=tx['afterHash']))):
            return dict(valid=False,pending=False,state=None,reason='transaction evidence corrupted')
        return dict(valid=True,pending=state in PENDING,state=state,reason=None)

    def consent_integrity(self):
        c_doc=self.read_raw('consent')
        l_doc=self.read_raw('ledger')
        t_doc=self.read_raw('transaction')
        def fail(corrupt,io_error,reason,pending=False,manual_only=True,recoverable=False,
                 offline_revert=False,only_missing_r=False,tx_corrupt=False,ledger_corrupt=False,bad_keys=None):
            return dict(ok=False,file_missing=c_doc['status']=='missing',corrupt=corrupt,io_error=io_error,
                        recoverable_by_revoke=recoverable,manual_only=manual_only,pending=pending,
                        offline_revert_allowed=offline_revert,only_missing_r=only_missing_r,
                        tx_corrupt=tx_corrupt,ledger_corrupt=ledger_corrupt,
                        bad_ledger_keys=bad_keys or [],reason=reason,
                        consent_doc=c_doc,ledger_doc=l_doc,tx_doc=t_doc)
        for name,doc in (('consent',c_doc),('ledger',l_doc),('transaction',t_doc)):
            if doc['status']=='io_error':
                return fail(False,True,f'{name} unreadable: {doc["error"]}')
        tx_info=self._validate_transaction(t_doc)
        is_pending=tx_info['pending']
        if not tx_info['valid']:
            return fail(True,False,tx_info['reason'] or 'transaction corrupted',pending=False,tx_corrupt=True)
        if l_doc['status']=='corrupt':
            return fail(True,False,'ledger corrupted',pending=is_pending,ledger_corrupt=True)
        ledger=l_doc['data'] or {}
        # Item 01 (P0): explicit `records: null` or non-dict records MUST be manualOnly, never treated as missing.
        if 'records' in ledger and not isinstance(ledger['records'],dict):
            return fail(True,False,'ledger records corrupted',pending=is_pending,ledger_corrupt=True)
        records=ledger.get('records',{})
        if 'activeInstall' in ledger and not isinstance(ledger['activeInstall'],dict):
            return fail(True,False,'activeInstall corrupted',pending=is_pending,ledger_corrupt=True)
        active_row=ledger.get('activeInstall')
        for key,row in records.items():
            if not isinstance(row,dict):
                return fail(True,False,f'ledger record {key} corrupted',pending=is_pending,ledger_corrupt=True)
        # Item 02: detect unexplainable conflict between activeInstall and matching records entry.
        if active_row is not None:
            aid=active_row.get('txId') or active_row.get('installEventId')
            if isinstance(aid,str) and aid in records:
                hist=records[aid]
                if (hist.get('consentGeneration')!=active_row.get('consentGeneration') or
                        hist.get('afterHash')!=active_row.get('afterHash')):
                    return fail(True,False,'ledger activeInstall conflict',pending=is_pending,ledger_corrupt=True)
        consent_corrupt=False
        only_missing_r=False
        reasons=[]
        c=c_doc['data'] if c_doc['status']=='ok' else None
        readable_gen=None
        if c_doc['status']=='corrupt':
            consent_corrupt=True
            reasons.append('consent corrupted')
        elif c_doc['status']=='ok':
            gen=c.get('generation')
            rev=c.get('lastRevokedGeneration')
            schema=c.get('schemaVersion')
            if _is_int(gen) and gen>=0:
                readable_gen=gen
            if not (_is_int(schema) and schema==1 and c.get('scope') in ('revoked','auto-heal-mac') and
                    _is_int(gen) and gen>=0 and _is_int(rev) and 0<=rev<=gen):
                consent_corrupt=True
                reasons.append('consent integrity error')
                # Item 10: Track whether missing lastRevokedGeneration is the SOLE consent defect;
                # independent G vs K checks below still run and veto offline_revert_allowed if any K > G.
                if (_is_int(schema) and schema==1 and
                        c.get('scope') in ('revoked','auto-heal-mac') and
                        _is_int(gen) and gen>=0 and 'lastRevokedGeneration' not in c):
                    only_missing_r=True
        bad_ledger_keys=[]
        future_row=False
        def check_row(key,row):
            nonlocal future_row
            if row.get('closed'):
                return
            is_unclosed_active=(key=='__active__') or (row.get('verified') is True)
            if not is_unclosed_active:
                return
            k=row.get('consentGeneration')
            if not (_is_int(k) and k>=0):
                bad_ledger_keys.append(key)
            elif readable_gen is not None and k>readable_gen:
                future_row=True
        if active_row is not None:
            check_row('__active__',active_row)
        for key,row in records.items():
            check_row(key,row)
        if future_row:
            consent_corrupt=True
            only_missing_r=False
            reasons.append('ledger consentGeneration exceeds generation')
        if bad_ledger_keys:
            only_missing_r=False
            reasons.append('ledger consentGeneration invalid')
        corrupt=consent_corrupt or bool(bad_ledger_keys)
        manual_only=bool(is_pending and corrupt)
        recoverable=bool(corrupt and not manual_only)
        reason='; '.join(dict.fromkeys(reasons)) if reasons else None
        return dict(ok=not corrupt,file_missing=c_doc['status']=='missing',corrupt=corrupt,io_error=False,
                    recoverable_by_revoke=recoverable,manual_only=manual_only,pending=is_pending,
                    offline_revert_allowed=bool(only_missing_r and not is_pending),
                    only_missing_r=bool(only_missing_r),tx_corrupt=False,ledger_corrupt=False,
                    bad_ledger_keys=bad_ledger_keys,reason=reason,
                    consent_doc=c_doc,ledger_doc=l_doc,tx_doc=t_doc)

    def idle(self):
        t_doc=self.read_raw('transaction')
        require(t_doc['status'] in ('ok','missing'),'transaction unreadable')
        tx_info=self._validate_transaction(t_doc)
        require(tx_info['valid'],'manual recovery required')
        require(not tx_info['pending'],'pending-recovery')

    def disabled(self,clear=False):
        paths=[p/'disabled-v2' for p in (self.root,self.legacy)]
        if clear:
            self.idle()
            require(self.locked,'lock required')
            for p in paths:
                p.unlink(missing_ok=True)
        return any(os.path.lexists(p) for p in paths)

    def consent(self):
        c_doc=self.read_raw('consent')
        if c_doc['status']=='ok':
            return c_doc['data']
        if c_doc['status']=='missing':
            # Item 02: Synthesize generation strictly above the UNION of activeInstall AND all records
            # so a lost consent file can NEVER revive an orphan activeInstall row.
            l_doc=self.read_raw('ledger')
            ledger=l_doc['data'] if l_doc['status']=='ok' else {}
            rows=[]
            old=ledger.get('records')
            if isinstance(old,dict):
                rows.extend(old.values())
            active_row=ledger.get('activeInstall')
            if isinstance(active_row,dict):
                rows.append(active_row)
            vals=[row['consentGeneration']+1 for row in rows
                  if isinstance(row,dict) and _is_int(row.get('consentGeneration')) and row['consentGeneration']>=0]
            n=max(vals+[0])
            return dict(schemaVersion=1,scope='revoked',generation=n,lastRevokedGeneration=n)
        raise Incompatible(f"consent {c_doc['status']}")

    def revoke_detailed(self,progress=None):
        require(self.locked,'lock required')
        st=self.consent_integrity()
        require(not st['io_error'],'state io error')
        require(not st['manual_only'],'manual recovery required')
        if st['corrupt']:
            require(st['recoverable_by_revoke'],'manual recovery required')
        c_raw=st['consent_doc']['data'] if st['consent_doc']['status']=='ok' else None
        ledger=dict(st['ledger_doc']['data'] or {}) if st['ledger_doc']['status']=='ok' else {}
        records=ledger.get('records') if isinstance(ledger.get('records'),dict) else {}
        active_row=ledger.get('activeInstall') if isinstance(ledger.get('activeInstall'),dict) else None
        all_rows=list(records.values())+([active_row] if active_row is not None else [])
        k_max=max([r['consentGeneration'] for r in all_rows
                   if isinstance(r,dict) and _is_int(r.get('consentGeneration')) and r['consentGeneration']>=0]+[0])
        c_gen=c_raw['generation'] if isinstance(c_raw,dict) and _is_int(c_raw.get('generation')) and c_raw['generation']>=0 else 0
        c_rev=c_raw['lastRevokedGeneration'] if isinstance(c_raw,dict) and _is_int(c_raw.get('lastRevokedGeneration')) and c_raw['lastRevokedGeneration']>=0 else 0
        n=max(c_gen,c_rev,k_max)+1
        if progress is not None:
            progress.update(generation=n,consent_replaced=False,consent_synced=False,ledger_closed=False)
        if st['ok'] and isinstance(c_raw,dict):
            next_c=dict(c_raw)
            next_c.update(schemaVersion=1,scope='revoked',generation=n,lastRevokedGeneration=n,
                          pausedReason=None,revokedAt=time.time())
        else:
            next_c=dict(schemaVersion=1,scope='revoked',generation=n,lastRevokedGeneration=n,
                        pausedReason=None,revokedAt=time.time())
            if isinstance(c_raw,dict):
                for key in ('baselineBuild','lastAppliedBuild'):
                    if valid_build_record(c_raw.get(key)):
                        next_c[key]=c_raw[key]
        def mark_replaced():
            if progress is not None:
                progress['consent_replaced']=True
        self.save('consent',next_c,on_replace=mark_replaced)
        if progress is not None:
            progress['consent_synced']=True
        ledger_dirty=False
        if active_row is not None and not active_row.get('closed'):
            active_row['closed']=True
            ledger['activeInstall']=active_row
            ledger_dirty=True
        for key in st['bad_ledger_keys']:
            if key=='__active__':
                if active_row is not None:
                    active_row['closed']=True
                    active_row['quarantinedReason']='invalid_consent_generation'
                    ledger['activeInstall']=active_row
                    ledger_dirty=True
            elif key in records and isinstance(records[key],dict):
                records[key]['closed']=True
                records[key]['quarantinedReason']='invalid_consent_generation'
                ledger_dirty=True
        if ledger_dirty:
            self.save('ledger',ledger)
        if progress is not None:
            progress['ledger_closed']=True
        return n

    def revoke(self):
        return self.revoke_detailed()

    def disable_auto(self,expected_generation):
        require(self.locked,'lock required')
        self.idle()
        st=self.consent_integrity()
        require(st['ok'],'consent integrity error: revoke required')
        c=self.consent()
        require(_is_int(expected_generation) and expected_generation==c['generation'],'authorization changed')
        if st['file_missing'] or c.get('scope')!='auto-heal-mac':
            return c
        c=dict(c)
        c.update(scope='revoked',generation=c['generation']+1,pausedReason=None,autoDisabledAt=time.time())
        self.save('consent',c)
        return c

    def persist_once_choice(self,expected_generation):
        require(self.locked,'lock required')
        self.idle()
        st=self.consent_integrity()
        require(st['ok'],'consent integrity error: revoke required')
        c=self.consent()
        require(_is_int(expected_generation) and expected_generation==c['generation'],'authorization changed')
        if st['file_missing'] or c.get('scope')=='auto-heal-mac':
            n=c['generation']+1
            new_rev=n if st['file_missing'] else c['lastRevokedGeneration']
            c=dict(c)
            c.update(schemaVersion=1,scope='revoked',generation=n,
                     lastRevokedGeneration=new_rev,
                     pausedReason=None,autoDisabledAt=time.time())
            self.save('consent',c)
        return c['generation'],c['lastRevokedGeneration']

    def checked_instance(self):
        i=self.probe()
        require(not self.disabled() and all(i.get(k) for k in POLICY+INSTANCE),'continuity unknown')
        semver(i['pluginVersion'])
        return i

    def grant(self,b):
        require(self.consent_integrity()['ok'],'consent integrity error: revoke required')
        i=self.checked_instance()
        c=self.prepare_grant(b,i)
        self.save('consent',c)
        return c

    def prepare_grant(self,b,i,activation='manual'):
        require(self.locked,'lock required')
        self.idle()
        require(self.consent_integrity()['ok'],'consent integrity error: revoke required')
        c=dict(self.consent())
        require(valid_generation(c,c['generation']),'revoke first')
        build=b.build()
        require(all(build.values()),'baseline required')
        highest=c.get('lastAppliedBuild')
        if not valid_build_record(highest) or newer(build,highest):
            highest=build
        c.update(**i,schemaVersion=1,scope='auto-heal-mac',activation=activation,baselineBuild=build,
                 lastAppliedBuild=highest,generation=c['generation']+1,pausedReason=None)
        return c

    def coordinate(self,b):
        require(self.locked,'lock required')
        st=self.consent_integrity()
        if not st['ok']:
            return False
        c=self.consent()
        if c.get('scope')!='auto-heal-mac' or c.get('pausedReason') is not None:
            return False
        try:
            i=self.checked_instance()
            require('pausedReason' in c,'continuity unknown')
            require(valid_generation(c,c['generation']) and c['schemaVersion']==1 and
                    all(i[k]==c[k] for k in POLICY),'policy changed')
            for key in ('baselineBuild','lastAppliedBuild'):
                require(valid_build_record(c.get(key)),'baseline missing')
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

    def matched_install(self,b,ignore_disabled=False):
        st=self.consent_integrity()
        if not st['ok'] or st['file_missing']:
            return None
        row=(st['ledger_doc']['data'] or {}).get('activeInstall') if st['ledger_doc']['status']=='ok' else None
        c=st['consent_doc']['data']
        t_state=(st['tx_doc']['data'] or {}).get('state') if st['tx_doc']['status']=='ok' else None
        if (isinstance(row,dict) and b.matches(row) and (ignore_disabled or not self.disabled()) and
            not row.get('closed') and valid_generation(c,row.get('consentGeneration')) and
            t_state not in PENDING):
            return row
        return None

    def active(self,b):
        return self.matched_install(b)

    def event(self,b,event,confirm):
        st=self.consent_integrity()
        if not st['ok']:
            return False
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

    def commit(self,b,direction,data,token,generator,meta=None,hook=lambda _:None,on_tx=None,allow_legacy_revert=False):
        proof=token.consume()
        self.idle()
        require(direction in ('install','revert') and len(data)==len(b.raw),'invalid action')
        st=self.consent_integrity()
        require(not st['io_error'],'state io error')
        require(not st['manual_only'],'manual recovery required')
        if direction=='install':
            require(st['ok'],'consent integrity error: revoke required')
        else:
            # Item 01 & 10: reject corrupt/manualOnly ledger or tx; allow ONLY narrow CLI missing-R exemption.
            require(st['ok'] or (allow_legacy_revert and st['offline_revert_allowed']),
                    'consent integrity error: revoke required')
        c=self.consent()
        if st['file_missing']:
            self.save('consent',c)
        tx=uuid4().hex
        if on_tx:
            on_tx(tx)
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
        return self.recover(hook,_legacy_revert_tx=tx if (allow_legacy_revert and direction=='revert' and st['offline_revert_allowed']) else None)

    def conflict(self,t):
        t['state']='conflict-manual-recovery'
        self.save('transaction',t)
        return t['state']

    def record(self,t,hook):
        ledger=self.read('ledger')
        if 'records' in ledger:
            require(isinstance(ledger['records'],dict),'ledger records corrupted')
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
        if t['direction']=='install' and c['scope']=='auto-heal-mac' and valid_build_record(c.get('lastAppliedBuild')):
            if newer(t,c['lastAppliedBuild']):
                c.update(lastAppliedBuild={k:t[k] for k in ('orcaVersion','appAsarHash')},lastAppliedTxId=tx)
                self.save('consent',c)
        hook('baseline')

    def recover(self,hook=lambda _:None,_legacy_revert_tx=None):
        require(self.locked,'lock required')
        st=self.consent_integrity()
        require(not st['io_error'],'state io error')
        require(not st['tx_corrupt'] and not st['ledger_corrupt'],'manual recovery required')
        t_doc=st['tx_doc']
        t=t_doc['data'] if t_doc['status']=='ok' else {}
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
        # Item 01 & 10: enforce full structural integrity before any recovery write.
        # Only the exact in-flight CLI legacy revert tx (where missing R is the SOLE defect
        # and ledger/tx are completely healthy) may pass _legacy_revert_tx.
        tx=t['txId']
        if _legacy_revert_tx is not None and _legacy_revert_tx==tx and t.get('direction')=='revert':
            require(st['ok'] or st['only_missing_r'],'manual recovery required')
        else:
            require(st['ok'] and not st['manual_only'],'manual recovery required')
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
        ok=authorized(t,st['consent_doc']['data'] if st['consent_doc']['status']=='ok' else {})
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
