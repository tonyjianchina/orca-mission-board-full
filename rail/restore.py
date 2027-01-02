"""Offline rail diagnostics and explicit locked operations. Safe default: audit."""
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))

import argparse
import json
import os
import tempfile
import time
from control import Control, Token, STATE, PENDING, sync, valid_generation
from discover import APP, Build, Incompatible, require, sha
from preflight import CHAT_PROBE, GENERATOR, preflight, qualified, drawer_build


def fingerprint(b):
    try:
        runtime=b.runtime_stamp()
    except (OSError,Incompatible):
        runtime=None
    return sha(json.dumps([b.build(),b.hash,b.electron,runtime,GENERATOR],sort_keys=True).encode())


def checked_chat(caps):
    probe=caps.get('nativeChatProbe')
    return type(probe) is int and probe==CHAT_PROBE


def navigation_predecessors(records,current,consent):
    """Follow verified in-place upgrades on this exact Orca build only."""
    if not (current.get('capabilities') or {}).get('ownerWindow'):
        return []
    identity=('orcaVersion','appAsarHash','targetFile','userBaseHash')
    previous={}
    for row in records:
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


def fresh_install(control):
    # An absent preference and a deliberate revocation have the same default
    # scope. Existing transaction history also protects build-only installs.
    return not control.disabled() and not any(
        os.path.lexists(control.root/name)
        for name in ('consent.json','ledger.json','transaction.json','backups'))


def audit(control,b=None):
    tx=control.read('transaction')
    consent=control.consent()
    status=dict(active=False,transaction=tx.get('state'),scope=consent.get('scope'),
                generation=consent.get('generation',0),pausedReason=consent.get('pausedReason'),
                disabled=control.disabled(),qualified=False)
    if tx.get('state') in PENDING:
        return dict(status,state='pending-recovery')
    try:
        b=b or Build(control.app)
        row=control.active(b)
        failure=control.read('failure')
        if failure.get('fingerprint')==fingerprint(b) and (failure.get('permanent') or
                failure.get('retryAt',0)>time.time()):
            status.update(backoff=True,reason=failure.get('reason'),permanent=bool(failure.get('permanent')))
        status.update(state=b.classify(control.read('ledger')),version=b.version,electron=b.electron,nativeChatQualified=drawer_build(b),
                      hash=b.hash,appAsarHash=b.asar,qualified=qualified(b),active=bool(row))
        if row and checked_chat(row.get('capabilities') or {}):
            try:
                require(row.get('runtimeStamp')==b.runtime_stamp(),'host changed')
                status['runtimeStamp']=row['runtimeStamp']
                require(row.get('dependencyStamp')==b.dependency_stamp(row.get('dependencyFiles')),
                        'dependency changed')
                b.check()
                status['dependencyStamp']=row['dependencyStamp']
                status['rendererRoot']=str(b.root)
            except (Incompatible,OSError,ValueError):
                return dict(status,active=False,qualified=False,reason='dependency changed')
        fresh=status['qualified'] and status['state'] in ('factory','grouped-base') and fresh_install(control)
        status['installDefault']=fresh and not status.get('backoff')
        if fresh and status.get('backoff') and not status.get('permanent'):
            status['retryDefault']=True
        if row:
            status['navigationPredecessors']=navigation_predecessors(
                control.read('ledger').get('records',{}).values(),row,consent)
            status.update({k:row.get(k) for k in ('bridgeGen','installEventId','staleAtCommit',
                                                  'capabilities','firstLaunchConfirmed','noticeConsumed')})
            status['lastRevokedGeneration']=consent['lastRevokedGeneration']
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
        # A diagnostic retry is valid even while a transaction awaits recovery.
        with control.lock():
            (control.root/'failure.json').unlink(missing_ok=True)
            sync(control.root)
            return audit(control)
    if mode in ('revoke','revoke-revert','remove'):
        with control.lock():
            generation=control.revoke()
            if mode=='revoke':
                return audit(control)
            control.idle()
        mode='revert'
    else:
        generation=control.consent()['generation']
    if mode=='recover':
        with control.lock():
            begin()
            result=control.recover()
            return dict(audit(control),recovery=result)
    control.idle()
    initial=mode=='install-default'
    combined=mode=='enable-auto' or initial
    if combined:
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
    b=Build(control.app)
    if initial:
        require(not o.get('clearDisabled') and not o.get('upgrade') and
                expected==b.hash and o.get('appAsarHash')==b.asar and o.get('version')==b.version and
                audit(control,b).get('installDefault'),'default installation unavailable')
        original_instance=control.checked_instance()
    elif combined or mode=='grant':
        require(expected==b.hash and o.get('confirm') is True and
                o.get('appAsarHash')==b.asar and o.get('version')==b.version and qualified(b),
                'confirmation required')
        if combined or 'generation' in o:
            require(type(o.get('generation')) is int and o['generation']==generation,'authorization changed')
    if mode in ('consume','confirm','grant'):
        with control.lock():
            control.idle()
            b.check()
            if mode=='grant':
                require(generation==control.consent()['generation'],'authorization changed')
                control.grant(b)
                return audit(control,b)
            return dict(consumed=control.event(b,o.get('event'),mode=='confirm'))
    require(expected==b.hash or (expected is None and mode in ('verify','revert')),'target changed')
    if o.get('appAsarHash'):
        require(o['appAsarHash']==b.asar and o.get('version')==b.version,'build changed')
    if mode=='revert':
        if b.raw==b.base:
            return audit(control,b)
        token=Token(b,'revert',b.base,generation,GENERATOR)
        with control.lock():
            begin()
            state=control.commit(b,'revert',b.base,token,GENERATOR)
            require(state=='verified',state)
        return audit(control)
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
                type(o.get('generation')) is int and generation==o['generation'] and
                not o.get('clearDisabled') and not combined,'bridge upgrade unavailable')
    if mode=='enable' and o.get('clearDisabled') is True:
        with control.lock():
            require(o.get('interactive') is True and o.get('confirm') is True and
                    generation==control.consent()['generation'],'confirmation required')
            b.check()
            require(not control.disabled(True),'disabled-v2')
    if mode!='verify':
        require(not control.disabled(),'disabled-v2')
    if mode=='auto':
        with control.lock():
            require(control.coordinate(b),'automatic recovery paused')
        require(not audit(control,b).get('backoff'),'preflight backoff')
    try:
        candidate,meta=check(b,notify)
    except Exception as error:
        if mode!='verify':
            reason=str(error)[:320]
            permanent=isinstance(error,Incompatible) and any(key in reason for key in
                ('analyzer_missing','shape','binding','budget','ambiguous','AssertionError','MIXED_END','preflight:'))
            with control.lock():
                control.save('failure',dict(fingerprint=fingerprint(b),permanent=permanent,
                                            reason=reason,retryAt=time.time()+60))
        raise
    if mode=='verify':
        return dict(audit(control,b),state=b.classify(control.read('ledger'),candidate),candidate=sha(candidate))
    require(len(candidate)==len(b.raw),'candidate changed')
    token=Token(b,'install',candidate,generation,GENERATOR)
    with control.lock():
        begin()
        control.idle()
        b.check()
        require(qualified(b) and not control.disabled(),'runtime or policy changed')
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
                return dict(audit(control,b),error=True)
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
        state=control.commit(b,'install',candidate,token,GENERATOR,meta)
        require(state=='verified',state)
        if combined:
            control.save('consent',grant)
        if control.read('failure'):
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
    return audit(control)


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
        print(json.dumps(result,ensure_ascii=False))
    except Exception as error:
        try:
            info=audit(control)
        except Exception:
            info={'state':'needs-diagnostic','active':False}
        info.update(error=True,reason=str(error)[:512] if isinstance(error,Incompatible) else type(error).__name__)
        print(json.dumps(info,ensure_ascii=False))
        return 1
    return 0


if __name__=='__main__':
    sys.exit(main())
