"""Offline rail diagnostics and explicit locked operations. Safe default: audit."""
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))

import argparse
import json
import os
import tempfile
import time
from control import Control, Token, STATE, _is_int, sync, valid_generation
from discover import APP, Build, Incompatible, require, sha
from preflight import CHAT_PROBE, GENERATOR, preflight, qualified, drawer_build

TARGET_KEYS=('version','appAsarHash','hash','generation','lastRevokedGeneration',
             'activeInstallEventId','activeInstallClosed','lastTxId')
# Only fixed compatibility checks from preflight/generate. In particular,
# arbitrary subprocess stderr ("preflight: ...") and analyzer I/O are not evidence.
BUILD_FAILURE_EXACT=frozenset((
    'picker placeholder','drawer host','drawer placeholder','drawer bindings',
    'bridge placeholder','reversibility','unrecognized grouping payload',
    'unsupported Electron node mode','drawer read regression','byte budget',
))


def _is_confirmed_build_failure(error):
    return isinstance(error,Incompatible) and str(error) in BUILD_FAILURE_EXACT


class ActionFailure(Incompatible):
    def __init__(self,message,phase=None,revocation=None,retry_of=None,commit_tx_id=None,
                 file_outcome=None,build_failure=False):
        super().__init__(message)
        self.phase=phase
        self.revocation=revocation
        self.retry_of=retry_of
        self.commit_tx_id=commit_tx_id
        self.file_outcome=file_outcome
        self.build_failure=build_failure


def fingerprint(b):
    try:
        runtime=b.runtime_stamp()
    except (OSError,Incompatible):
        runtime=None
    return sha(json.dumps([b.build(),b.hash,b.electron,runtime,GENERATOR],sort_keys=True).encode())


def checked_chat(caps):
    probe=caps.get('nativeChatProbe')
    return type(probe) is int and probe==CHAT_PROBE


def verify_dependencies(b,row):
    if not (row and checked_chat(row.get('capabilities') or {})):
        return True,None
    try:
        runtime=b.runtime_stamp()
        require(row.get('runtimeStamp')==runtime,'host changed')
        dep=b.dependency_stamp(row.get('dependencyFiles'))
        require(row.get('dependencyStamp')==dep,'dependency changed')
        b.check()
        return True,dict(runtimeStamp=runtime,dependencyStamp=dep,rendererRoot=str(b.root))
    except (Incompatible,OSError,ValueError):
        return False,None


def navigation_predecessors(records,current,consent):
    """Follow verified in-place upgrades on this exact Orca build only."""
    if not (current.get('capabilities') or {}).get('ownerWindow'):
        return []
    identity=('orcaVersion','appAsarHash','targetFile','userBaseHash')
    previous={}
    for row in records:
        if not isinstance(row,dict):
            continue
        caps=row.get('capabilities') or {}
        if (row.get('verified') is True and not row.get('closed') and
                caps.get('navigationBridge') and caps.get('ownerWindow') and
                valid_generation(consent,row.get('consentGeneration')) and
                all(current.get(k) and row.get(k)==current[k] for k in identity)):
            previous[row['afterHash']]=row
    generations=[]
    digest=current['beforeHash']
    while digest in previous and digest!=current['afterHash']:
        row=previous.pop(digest)
        generations.append(row['bridgeGen'])
        digest=row['beforeHash']
    return generations


def fresh_install(control,integrity=None):
    st=integrity if integrity is not None else control.consent_integrity()
    if not st['ok']:
        return False
    # An absent preference and a deliberate revocation have the same default
    # scope. Existing transaction history also protects build-only installs.
    return not control.disabled() and not any(
        os.path.lexists(control.root/name)
        for name in ('consent.json','ledger.json','transaction.json','backups'))


def validate_expect_schema(obj,label='invalid target binding'):
    require(isinstance(obj,dict) and set(obj.keys())==set(TARGET_KEYS),label)
    require(isinstance(obj['version'],str) and obj['version'] and
            isinstance(obj['appAsarHash'],str) and obj['appAsarHash'] and
            isinstance(obj['hash'],str) and obj['hash'],label)
    require(_is_int(obj['generation']) and obj['generation']>=0 and
            _is_int(obj['lastRevokedGeneration']) and obj['lastRevokedGeneration']>=0,label)
    require(obj['activeInstallEventId'] is None or (isinstance(obj['activeInstallEventId'],str) and bool(obj['activeInstallEventId'])),label)
    require(obj['activeInstallClosed'] is None or type(obj['activeInstallClosed']) is bool,label)
    require(obj['lastTxId'] is None or (isinstance(obj['lastTxId'],str) and bool(obj['lastTxId'])),label)
    return obj


def suppressed_install(control,b,exp):
    if not control.disabled():
        return None
    row=control.matched_install(b,ignore_disabled=True)
    if row is None:
        return None
    require(row.get('installEventId') and row['installEventId']==exp['activeInstallEventId'] and
            verify_dependencies(b,row)[0],'target changed')
    return row


def assert_target_matches(control,b,exp,require_no_active=False,allowed_active_row=None,label='target changed'):
    st=control.consent_integrity()
    require(st['ok'],'consent integrity error')
    c=control.consent()
    ledger=st['ledger_doc']['data'] if st['ledger_doc']['status']=='ok' else {}
    tx=st['tx_doc']['data'] if st['tx_doc']['status']=='ok' else {}
    row=ledger.get('activeInstall')
    require(b.version==exp['version'] and b.asar==exp['appAsarHash'] and b.hash==exp['hash'],label)
    require(c['generation']==exp['generation'] and c['lastRevokedGeneration']==exp['lastRevokedGeneration'],
            'authorization changed')
    require((row.get('installEventId') if isinstance(row,dict) else None)==exp['activeInstallEventId'],label)
    require((bool(row.get('closed')) if isinstance(row,dict) else None)==exp['activeInstallClosed'],label)
    require(tx.get('txId')==exp['lastTxId'],label)
    matched=control.matched_install(b)
    if allowed_active_row is not None:
        require(matched==allowed_active_row and verify_dependencies(b,matched)[0],
                'target became active')
    elif require_no_active:
        require(matched is None,'target became active')


def _revocation_receipt(progress,post_audit=None):
    """Item 04: confirmed ONLY when this op persisted both files AND post_audit verifies exact scope/G/R/closed."""
    if not progress:
        return dict(status='not_done',revokedGeneration=None,ledgerClosed=False)
    gen=progress.get('generation')
    if not progress.get('consent_replaced'):
        return dict(status='not_done',revokedGeneration=None,ledgerClosed=False)
    if not (progress.get('consent_synced') and progress.get('ledger_closed')):
        return dict(status='unknown',revokedGeneration=gen,ledgerClosed=bool(progress.get('ledger_closed')))
    if post_audit is None:
        return dict(status='unknown',revokedGeneration=gen,ledgerClosed=True)
    if (post_audit.get('consentIoError') or post_audit.get('consentCorrupt') or
            post_audit.get('consentPersisted') is not True):
        return dict(status='unknown',revokedGeneration=gen,ledgerClosed=True)
    if (post_audit.get('scope')!='revoked' or
            post_audit.get('generation')!=gen or
            post_audit.get('lastRevokedGeneration')!=gen or
            post_audit.get('activeInstallClosed') is False or
            post_audit.get('active') is True):
        superseded=bool(post_audit.get('lastRevokedGeneration')==gen and
                        _is_int(post_audit.get('generation')) and post_audit['generation']>gen)
        return dict(status='unknown',revokedGeneration=gen,ledgerClosed=True,superseded=superseded)
    return dict(status='confirmed',revokedGeneration=gen,ledgerClosed=True)


def _issue_retry_of(control,orig_exp,revoked_gen,attempt_tx_id):
    """Issue a retryOf binding only under lock when original target, revocation and residual match."""
    try:
        with control.lock():
            control.idle()
            st=control.consent_integrity()
            if not st['ok'] or st['file_missing']:
                return None
            c=st['consent_doc']['data']
            if (c.get('scope')!='revoked' or c.get('generation')!=revoked_gen or
                    c.get('lastRevokedGeneration')!=revoked_gen):
                return None
            b=Build(control.app)
            b.check()
            if (b.version!=orig_exp['version'] or b.asar!=orig_exp['appAsarHash'] or
                    b.hash!=orig_exp['hash'] or b.raw==b.base):
                return None
            if control.matched_install(b) is not None:
                return None
            ledger=st['ledger_doc']['data'] if st['ledger_doc']['status']=='ok' else {}
            tx=st['tx_doc']['data'] if st['tx_doc']['status']=='ok' else {}
            row=ledger.get('activeInstall')
            expected_event=orig_exp['activeInstallEventId']
            if (row.get('installEventId') if isinstance(row,dict) else None)!=expected_event:
                return None
            expected_closed=True if expected_event is not None else None
            if (bool(row.get('closed')) if isinstance(row,dict) else None)!=expected_closed:
                return None
            tx_id=tx.get('txId')
            if tx_id!=orig_exp['lastTxId']:
                if not (attempt_tx_id and tx_id==attempt_tx_id and tx.get('state')=='rolled-back'):
                    return None
            return dict(
                version=b.version,
                appAsarHash=b.asar,
                hash=b.hash,
                generation=revoked_gen,
                lastRevokedGeneration=revoked_gen,
                activeInstallEventId=expected_event,
                activeInstallClosed=expected_closed,
                lastTxId=tx_id,
            )
    except Exception:
        return None


def _file_outcome_from_tx(control,attempt_tx_id,fallback='unverified'):
    if not attempt_tx_id:
        return fallback
    t_doc=control.read_raw('transaction')
    if t_doc['status']!='ok':
        return 'unverified'
    tx=t_doc['data']
    if tx.get('txId')!=attempt_tx_id:
        return 'unverified'
    state=tx.get('state')
    if state=='conflict-manual-recovery':
        return 'conflict'
    if state in ('prepared','swapped'):
        return 'pending'
    if state=='rolled-back':
        return 'rolled_back'
    if state=='verified':
        return 'reverted' if tx.get('direction')=='revert' else 'installed'
    return 'unverified'


def audit(control,b=None):
    st=control.consent_integrity()
    t_doc=st['tx_doc']
    l_doc=st['ledger_doc']
    c_doc=st['consent_doc']
    tx=t_doc['data'] if t_doc['status']=='ok' else {}
    ledger=l_doc['data'] if l_doc['status']=='ok' else {}
    safe_ledger=dict(ledger,records=ledger['records']) if isinstance(ledger.get('records'),dict) else {}
    active_row=ledger.get('activeInstall') if isinstance(ledger.get('activeInstall'),dict) else None
    active_event=active_row.get('installEventId') if isinstance(active_row,dict) else None
    active_closed=bool(active_row.get('closed')) if isinstance(active_row,dict) else None
    tx_id=tx.get('txId') if isinstance(tx,dict) else None
    consent_persisted=bool(c_doc['status']=='ok' and st['ok'])
    if st['ok']:
        consent=control.consent()
        scope=consent.get('scope')
        gen=consent.get('generation')
        rev=consent.get('lastRevokedGeneration')
        paused=consent.get('pausedReason')
    elif c_doc['status']=='ok':
        consent=c_doc['data']
        scope=consent.get('scope') if consent.get('scope') in ('revoked','auto-heal-mac') else None
        gen=consent.get('generation') if _is_int(consent.get('generation')) and consent['generation']>=0 else None
        rev=consent.get('lastRevokedGeneration') if _is_int(consent.get('lastRevokedGeneration')) and consent['lastRevokedGeneration']>=0 else None
        paused=consent.get('pausedReason') if isinstance(consent.get('pausedReason'),str) else None
    else:
        consent={}
        scope=None
        gen=None
        rev=None
        paused=None
    status=dict(
        active=False,
        transaction=tx.get('state') if isinstance(tx,dict) else None,
        scope=scope,
        generation=gen,
        lastRevokedGeneration=rev,
        pausedReason=paused,
        disabled=control.disabled(),
        qualified=False,
        consentPersisted=consent_persisted,
        consentCorrupt=bool(st['corrupt']),
        consentIoError=bool(st['io_error']),
        recoverableByRevoke=bool(st['recoverable_by_revoke']),
        manualOnly=bool(st['manual_only']),
        activeInstallEventId=active_event,
        activeInstallClosed=active_closed,
        lastTxId=tx_id,
    )
    if st['io_error']:
        return dict(status,state='needs-diagnostic',reason=st['reason'] or 'state io error')
    if st['tx_corrupt']:
        return dict(status,state='needs-diagnostic',transaction=None,reason=st['reason'] or 'transaction corrupted')
    if st['pending']:
        extra=dict(state='pending-recovery')
        if st['corrupt']:
            extra['reason']=st['reason'] or 'consent integrity error'
        return dict(status,**extra)
    try:
        b=b or Build(control.app)
        row=control.matched_install(b)
        failure_doc=control.read_raw('failure')
        failure=failure_doc['data'] if failure_doc['status']=='ok' else {}
        if failure.get('fingerprint')==fingerprint(b) and (failure.get('permanent') or
                failure.get('retryAt',0)>time.time()):
            status.update(backoff=True,reason=failure.get('reason'),permanent=bool(failure.get('permanent')))
        status.update(state=b.classify(safe_ledger),version=b.version,electron=b.electron,nativeChatQualified=drawer_build(b),
                      hash=b.hash,appAsarHash=b.asar,qualified=qualified(b) and st['ok'],active=bool(row))
        if st['corrupt']:
            status['active']=False
            status['qualified']=False
            status.setdefault('reason',st['reason'] or 'consent integrity error')
        if row:
            dep_ok,dep_info=verify_dependencies(b,row)
            if not dep_ok:
                return dict(status,active=False,qualified=False,reason='dependency changed',dependencyInvalidated=True)
            if dep_info:
                status.update(dep_info)
        fresh=status['qualified'] and status['state'] in ('factory','grouped-base') and fresh_install(control,st)
        status['installDefault']=fresh and not status.get('backoff')
        if fresh and status.get('backoff') and not status.get('permanent'):
            status['retryDefault']=True
        if row and status['active']:
            records=safe_ledger.get('records',{})
            status['navigationPredecessors']=navigation_predecessors(records.values(),row,consent)
            status.update({k:row.get(k) for k in ('bridgeGen','installEventId','staleAtCommit',
                                                  'capabilities','firstLaunchConfirmed','noticeConsumed')})
            status['targetPath']=str(b.target)
            status['consentPath']=str(control.root/'consent.json')
            status['disabledPaths']=[str(p/'disabled-v2') for p in (control.root,control.legacy)]
        return status
    except Exception as exc:
        reason=str(exc)
        return dict(status,state='corrupted-or-third-party' if reason.startswith('corrupted-or-third-party')
                    else 'needs-diagnostic',reason=reason[:256])


def progress(stage):
    print(json.dumps({'stage':stage}),file=sys.stderr,flush=True)


def action(control,mode,expected=None,options=None,check=preflight,notify=progress):
    o=options or {}
    def begin():
        notify('commit')
        if o.get('interactive'):
            o['panels']=json.loads(sys.stdin.readline())['panels']
    if mode in ('audit','check'):
        return audit(control)
    if mode=='retry':
        st=control.consent_integrity()
        if st['io_error'] or st['manual_only']:
            return audit(control)
        with control.lock():
            st=control.consent_integrity()
            if st['io_error'] or st['manual_only']:
                return audit(control)
            (control.root/'failure.json').unlink(missing_ok=True)
            sync(control.root)
            return audit(control)
    if mode=='disable-auto':
        require(o.get('confirm') is True and _is_int(o.get('generation')),'confirmation required')
        with control.lock():
            control.disable_auto(o['generation'])
        return audit(control)
    if mode in ('revoke','revoke-revert','remove'):
        interactive_combo=mode=='revoke-revert' and o.get('interactive') is True
        if interactive_combo:
            require(o.get('confirm') is True,'confirmation required')
            exp=validate_expect_schema(o.get('targetExpect'))
            rev_progress={}
            try:
                with control.lock():
                    control.idle()
                    b=Build(control.app)
                    b.check()
                    assert_target_matches(control,b,exp)
                    revoked_gen=control.revoke_detailed(rev_progress)
            except Exception as exc:
                post=audit(control)
                raise ActionFailure(str(exc) if isinstance(exc,Incompatible) else type(exc).__name__,
                                    revocation=_revocation_receipt(rev_progress,post),
                                    file_outcome='unchanged') from exc
            attempt_tx_id=None
            def record_tx(tx):
                nonlocal attempt_tx_id
                attempt_tx_id=tx
            after_exp=dict(exp,generation=revoked_gen,lastRevokedGeneration=revoked_gen,
                           activeInstallClosed=True if exp['activeInstallEventId'] is not None else None)
            try:
                with control.lock():
                    control.idle()
                    b2=Build(control.app)
                    b2.check()
                    require(control.consent().get('scope')=='revoked','authorization changed')
                    assert_target_matches(control,b2,after_exp,require_no_active=True)
                    if b2.raw!=b2.base:
                        token=Token(b2,'revert',b2.base,revoked_gen,GENERATOR)
                        begin()
                        state=control.commit(b2,'revert',b2.base,token,GENERATOR,on_tx=record_tx)
                        require(state=='verified',state)
            except Exception as exc:
                msg=str(exc) if isinstance(exc,Incompatible) else type(exc).__name__
                lock2_timed_out=(msg=='lock-timeout')
                post=audit(control)
                receipt=_revocation_receipt(rev_progress,post)
                retry_of=None
                if (not lock2_timed_out and receipt['status']=='confirmed' and receipt['ledgerClosed'] is True):
                    retry_of=_issue_retry_of(control,exp,revoked_gen,attempt_tx_id)
                f_out=_file_outcome_from_tx(control,attempt_tx_id,fallback='unverified' if lock2_timed_out else 'unchanged')
                raise ActionFailure(msg,revocation=receipt,retry_of=retry_of,
                                    commit_tx_id=attempt_tx_id,file_outcome=f_out) from exc
            post=audit(control)
            return dict(post,revocationReceipt=_revocation_receipt(rev_progress,post),
                        commitTxId=attempt_tx_id,fileOutcome='reverted' if attempt_tx_id else 'unchanged')
        # Independent revoke or non-interactive CLI revoke-revert/remove.
        rev_progress={}
        try:
            with control.lock():
                generation=control.revoke_detailed(rev_progress)
                if mode=='revoke':
                    post=audit(control)
                    return dict(post,revocationReceipt=_revocation_receipt(rev_progress,post))
                control.idle()
        except Exception as exc:
            post=audit(control)
            raise ActionFailure(str(exc) if isinstance(exc,Incompatible) else type(exc).__name__,
                                revocation=_revocation_receipt(rev_progress,post),
                                file_outcome='unchanged') from exc
        mode='revert'
        cli_rev_progress=rev_progress
    else:
        cli_rev_progress=None
        st=control.consent_integrity()
        if mode=='recover':
            require(not st['io_error'] and not st['manual_only'],'manual recovery required')
        elif mode=='revert':
            require(not st['io_error'] and not st['manual_only'],'manual recovery required')
            require(st['ok'] or st['offline_revert_allowed'],'consent integrity error: revoke required')
        else:
            require(st['ok'],'consent integrity error: revoke required')
        generation=control.consent()['generation'] if st['consent_doc']['status'] in ('ok','missing') else None
    if mode=='recover':
        with control.lock():
            st=control.consent_integrity()
            require(not st['io_error'] and not st['manual_only'],'manual recovery required')
            begin()
            result=control.recover()
            info=audit(control)
            if (result=='conflict-manual-recovery' or info.get('state')=='pending-recovery' or
                    info.get('transaction')=='conflict-manual-recovery'):
                return dict(info,recovery=result,error=True,reason='conflict-manual-recovery',fileOutcome='conflict')
            f_out='rolled_back' if result=='rolled-back' else ('verified' if result=='verified' else 'unverified')
            return dict(info,recovery=result,fileOutcome=f_out)
    control.idle()
    initial=mode=='install-default'
    enable_once=mode=='enable-once'
    combined=mode=='enable-auto' or initial
    if combined or enable_once:
        mode='enable'
    require(mode in ('enable','revert','verify','coordinate','auto','grant','confirm','consume'),
            'legacy writer disabled')
    if mode=='coordinate':
        with control.lock():
            control.idle()
            try:
                b=Build(control.app)
            except (Incompatible,OSError,KeyError,ValueError):
                b=None
            forward=control.coordinate(b)
            return dict(audit(control,b),forward=forward)
    # B2: Strict retryOf validation BEFORE any early no-op return.
    retry_revert=mode=='revert' and (o.get('retryRevert') is True or 'retryOf' in o)
    interactive_revert=mode=='revert' and o.get('interactive') is True and not retry_revert and cli_rev_progress is None
    if retry_revert:
        require(o.get('confirm') is True,'confirmation required')
        retry_expect=validate_expect_schema(o.get('retryOf'),'invalid retryOf')
    elif interactive_revert:
        require(o.get('confirm') is True,'confirmation required')
        revert_expect=validate_expect_schema(o.get('targetExpect'))
    # Item 03: Freeze targetExpect for interactive enable-once / enable-auto (and whenever provided).
    enable_expect=None
    if enable_once:
        require(o.get('interactive') is True and o.get('confirm') is True and not o.get('upgrade'),
                'confirmation required')
        enable_expect=validate_expect_schema(o.get('targetExpect'))
    elif (mode=='enable' and not initial and o.get('upgrade') is not True and
          (combined and o.get('interactive') is True or 'targetExpect' in o)):
        enable_expect=validate_expect_schema(o.get('targetExpect'))
    b=Build(control.app)
    if initial:
        require(not o.get('clearDisabled') and not o.get('upgrade') and
                expected==b.hash and o.get('appAsarHash')==b.asar and o.get('version')==b.version and
                audit(control,b).get('installDefault'),'default installation unavailable')
        original_instance=control.checked_instance()
    elif combined or mode=='grant' or enable_once:
        require(expected==b.hash and o.get('confirm') is True and
                o.get('appAsarHash')==b.asar and o.get('version')==b.version and qualified(b),
                'confirmation required')
        if combined or enable_once or 'generation' in o:
            require(_is_int(o.get('generation')) and o['generation']==generation,'authorization changed')
    if mode in ('consume','confirm','grant'):
        with control.lock():
            control.idle()
            b.check()
            if mode=='grant':
                require(control.consent_integrity()['ok'],'consent integrity error: revoke required')
                require(generation==control.consent()['generation'],'authorization changed')
                control.grant(b)
                return audit(control,b)
            return dict(consumed=control.event(b,o.get('event'),mode=='confirm'))
    require(expected==b.hash or (expected is None and mode in ('verify','revert')),'target changed')
    if o.get('appAsarHash'):
        require(o['appAsarHash']==b.asar and o.get('version')==b.version,'build changed')
    if mode=='revert':
        attempt_tx_id=None
        def record_rev_tx(tx):
            nonlocal attempt_tx_id
            attempt_tx_id=tx
        allow_legacy=(not retry_revert and not interactive_revert and cli_rev_progress is None)
        try:
            with control.lock():
                control.idle()
                b.check()
                if retry_revert:
                    # A synthesized generation after consent loss is not a durable revocation.
                    doc=control.read_raw('consent')
                    c=doc['data'] if doc['status']=='ok' else {}
                    require(c.get('scope')=='revoked' and _is_int(c.get('generation')) and
                            c['generation']>0 and c['generation']==c.get('lastRevokedGeneration'),
                            'authorization changed')
                    assert_target_matches(control,b,retry_expect,require_no_active=True,label='retry target changed')
                    generation=c['generation']
                elif interactive_revert:
                    assert_target_matches(control,b,revert_expect,require_no_active=True)
                    generation=control.consent()['generation']
                if b.raw==b.base:
                    post=audit(control,b)
                    if cli_rev_progress:
                        post['revocationReceipt']=_revocation_receipt(cli_rev_progress,post)
                    return dict(post,commitTxId=None,fileOutcome='unchanged')
                token=Token(b,'revert',b.base,generation,GENERATOR)
                begin()
                state=control.commit(b,'revert',b.base,token,GENERATOR,on_tx=record_rev_tx,
                                     allow_legacy_revert=allow_legacy)
                require(state=='verified',state)
        except Exception as exc:
            msg=str(exc) if isinstance(exc,Incompatible) else type(exc).__name__
            f_out=_file_outcome_from_tx(control,attempt_tx_id,fallback='unchanged')
            if cli_rev_progress:
                post=audit(control)
                raise ActionFailure(msg,revocation=_revocation_receipt(cli_rev_progress,post),
                                    commit_tx_id=attempt_tx_id,file_outcome=f_out) from exc
            raise ActionFailure(msg,commit_tx_id=attempt_tx_id,file_outcome=f_out) from exc
        post=audit(control)
        return dict(post,revocationReceipt=_revocation_receipt(cli_rev_progress,post),
                    commitTxId=attempt_tx_id,fileOutcome='reverted') if cli_rev_progress else dict(post,commitTxId=attempt_tx_id,fileOutcome='reverted')
    require(qualified(b),'incompatible rail structure')
    if mode=='enable' and not initial:
        require(o.get('confirm') is True,'confirmation required')
    require(b.classify(control.read('ledger'))!='unrecognized-reconstructable','explicit restore required')
    upgrade=mode=='enable' and o.get('upgrade') is True
    if upgrade:
        caps=(control.active(b) or {}).get('capabilities') or {}
        missing_owner=not caps.get('ownerWindow')
        missing_picker=b.version!='1.4.324' and 'nativePicker' not in caps
        missing_reads=b.version!='1.4.324' and not (caps.get('readSync') or caps.get('readSyncReason'))
        # A legacy false meant the host was not on a list. Only an explicit
        # result from this discovery protocol records a completed probe.
        legacy_embed=checked_chat(caps) and caps.get('nativeChatEmbed') is True and (
            'nativeQuestionCard' not in caps or 'nativeLiveAgent' not in caps)
        missing_drawer=drawer_build(b) and ('nativeChatProbe' not in caps or legacy_embed)
        require(not audit(control,b).get('backoff') and caps.get('navigationBridge') and (missing_owner or missing_picker or missing_reads or missing_drawer) and
                _is_int(o.get('generation')) and generation==o['generation'] and
                not o.get('clearDisabled') and not combined and not enable_once,'bridge upgrade unavailable')
    post_lock1_expect=enable_expect
    reactivated_row=None
    if enable_once:
        # B1 & Item 03: Lock #1 verifies frozen targetExpect, persists single-build revoked choice
        # BEFORE clearing disabled-v2 flags (never clears if save fails). If an exact valid row was
        # suppressed solely by disabled-v2, freeze it for exact revalidation at Lock #2.
        with control.lock():
            control.idle()
            b.check()
            assert_target_matches(control,b,enable_expect,require_no_active=True)
            if o.get('clearDisabled') is True:
                reactivated_row=suppressed_install(control,b,enable_expect)
            generation,new_rev=control.persist_once_choice(o['generation'])
            post_lock1_expect=dict(enable_expect,generation=generation,lastRevokedGeneration=new_rev)
            if o.get('clearDisabled') is True:
                require(not control.disabled(True),'disabled-v2')
    elif mode=='enable' and o.get('clearDisabled') is True:
        with control.lock():
            require(o.get('interactive') is True and o.get('confirm') is True and
                    control.consent_integrity()['ok'] and
                    generation==control.consent()['generation'],'confirmation required')
            b.check()
            if enable_expect is not None:
                assert_target_matches(control,b,enable_expect,require_no_active=True)
                reactivated_row=suppressed_install(control,b,enable_expect)
            require(not control.disabled(True),'disabled-v2')
    elif enable_expect is not None:
        with control.lock():
            control.idle()
            b.check()
            assert_target_matches(control,b,enable_expect,require_no_active=True)
    if mode!='verify':
        require(not control.disabled(),'disabled-v2')
    if mode=='auto':
        with control.lock():
            require(control.coordinate(b),'automatic recovery paused')
        require(not audit(control,b).get('backoff'),'preflight backoff')
    try:
        candidate,meta=check(b,notify)
    except Exception as error:
        reason=str(error)[:320] if isinstance(error,Incompatible) else type(error).__name__
        is_build_fail=(mode!='verify' and _is_confirmed_build_failure(error))
        if is_build_fail:
            with control.lock():
                control.save('failure',dict(fingerprint=fingerprint(b),permanent=True,
                                            reason=reason,retryAt=time.time()+60))
        raise ActionFailure(str(error)[:512] if isinstance(error,Incompatible) else type(error).__name__,
                            phase='preflight',file_outcome='unchanged',build_failure=is_build_fail) from error
    if mode=='verify':
        return dict(audit(control,b),state=b.classify(control.read('ledger'),candidate),candidate=sha(candidate))
    require(len(candidate)==len(b.raw),'candidate changed')
    token=Token(b,'install',candidate,generation,GENERATOR)
    commit_tx_id=None
    committed=False
    def record_commit_tx(tx):
        nonlocal commit_tx_id
        commit_tx_id=tx
    try:
        with control.lock():
            begin()
            control.idle()
            b.check()
            require(qualified(b) and not control.disabled() and control.consent_integrity()['ok'],'runtime or policy changed')
            if post_lock1_expect is not None:
                assert_target_matches(control,b,post_lock1_expect,
                                      require_no_active=(reactivated_row is None),
                                      allowed_active_row=reactivated_row)
            if mode=='auto':
                require(control.coordinate(b),'automatic recovery paused')
            if upgrade:
                features=meta.get('capabilities') or {}
                if (missing_drawer and not (missing_owner or missing_picker or missing_reads) and
                        checked_chat(features) and features.get('nativeChatEmbed') is False and
                        features.get('nativeChatReason') and control.active(b) and
                        generation==control.consent()['generation']):
                    # A negative recheck is a diagnostic, not permission to swap
                    # an otherwise usable bridge. Preserve the old ledger/backup.
                    control.save('failure',dict(fingerprint=fingerprint(b),permanent=True,
                                                reason='native_chat_unavailable'))
                    return dict(audit(control,b),error=True,failurePhase='preflight',buildFailure=True,fileOutcome='unchanged')
                require(features.get('navigationBridge') and features.get('ownerWindow') and
                        (not caps.get('nativePicker') or features.get('nativePicker')) and
                        (not missing_picker or features.get('nativePicker') or
                         features.get('nativePicker') is False and features.get('nativePickerReason')) and
                        (not caps.get('readSync') or features.get('readSync')) and
                        (not caps.get('nativeChatEmbed') or features.get('nativeChatEmbed')) and
                        (not legacy_embed or features.get('nativeQuestionCard') is True and
                         features.get('nativeLiveAgent') is True) and
                        (not missing_drawer or type(features.get('nativeChatEmbed')) is bool and
                         checked_chat(features)) and
                        (not missing_reads or features.get('readSync') or features.get('readSyncReason')) and
                        control.active(b) and generation==control.consent()['generation'],
                        'bridge upgrade unavailable')
            if enable_once:
                require(generation==control.consent()['generation'],'authorization changed')
            i=control.checked_instance() if combined else control.probe()
            # Validate consent before swapping. Publish it only after verification,
            # under the same lock, so failures and concurrent revocation win.
            if combined:
                require(generation==control.consent()['generation'],'authorization changed')
                if initial:
                    require(fresh_install(control) and i==original_instance,'installation changed')
                grant=control.prepare_grant(b,i,activation='default' if initial else 'manual')
            meta.update(staleAtCommit=o.get('panels',[]),pluginInstance=dict(pluginKey=i['pluginKey'],
                        version=i['pluginVersion'],contentHash=i['pluginContentHash'],installedAt=i['installedAt']))
            state=control.commit(b,'install',candidate,token,GENERATOR,meta,on_tx=record_commit_tx)
            require(state=='verified',state)
            committed=True
            if combined:
                control.save('consent',grant)
            if control.read_raw('failure')['status']=='ok':
                control.save('failure',{})
            # This optional companion has its own ledger and explicit revoke.
            # Only maintain a previously verified installation after an upgrade.
            if mode=='auto' or combined:
                import bots_group
                try:
                    bots_group.resume_after_upgrade(control.app)
                except Exception as error:
                    if control.app.resolve()==APP.resolve():
                        bots_group.log(f'grouping recovery skipped: {type(error).__name__}: {error}')
    except ActionFailure:
        raise
    except Exception as error:
        f_out='installed' if committed else _file_outcome_from_tx(control,commit_tx_id,fallback='unchanged')
        raise ActionFailure(str(error)[:512] if isinstance(error,Incompatible) else type(error).__name__,
                            phase='commit',commit_tx_id=commit_tx_id,file_outcome=f_out,build_failure=False) from error
    return dict(audit(control),commitTxId=commit_tx_id,fileOutcome='installed')


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('mode',nargs='?',default='audit')
    parser.add_argument('--expected')
    parser.add_argument('--options',default='{}')
    args=parser.parse_args()
    app=Path(os.environ.get('BOARD_FIXTURE_APP',APP))
    state=Path(os.environ.get('BOARD_RAIL_STATE',STATE))
    if app!=APP:
        tmp=Path(tempfile.gettempdir()).resolve()
        require(app.resolve().is_relative_to(tmp) and state.resolve().is_relative_to(tmp),'temporary fixtures only')
    control=Control(app,state)
    try:
        result=action(control,args.mode,args.expected,json.loads(args.options))
        if result.get('error'):
            result.setdefault('buildFailure',False)
        print(json.dumps(result,ensure_ascii=False))
    except Exception as error:
        try:
            info=audit(control)
        except Exception:
            info={'state':'needs-diagnostic','active':False}
        info.update(error=True,reason=str(error)[:512] if isinstance(error,Incompatible) else type(error).__name__,
                    buildFailure=bool(error.build_failure) if isinstance(error,ActionFailure) else False)
        if isinstance(error,ActionFailure):
            if error.phase:
                info['failurePhase']=error.phase
            if error.revocation is not None:
                info['revocationReceipt']=error.revocation
            if error.retry_of is not None:
                info['retryOf']=error.retry_of
            if error.commit_tx_id is not None:
                info['commitTxId']=error.commit_tx_id
            if error.file_outcome is not None:
                info['fileOutcome']=error.file_outcome
        print(json.dumps(info,ensure_ascii=False))
        return 1
    return 0


if __name__=='__main__':
    sys.exit(main())
