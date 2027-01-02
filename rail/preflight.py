"""Tier A. No QA dependencies, network access, renderer graph evaluation or live writes."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from discover import (Build, Incompatible, require, sha, companion, encode, encode_drawer, inject, pad, unpack,
                      BADGE_FILE_324, WORKTREE_FILE_324)

HERE=Path(__file__).resolve().parent
ANALYZER=HERE/'vendor/analyzer.cjs'
GENERATOR='1.7.21-live-agent'
CHAT_PROBE=1
RESULTS=('protocolFetchResult','reactEntryResult','navigationResult','coldStartResult')


def qualified(b):
    """Cheap eligibility only. Never authorizes a write or a native view."""
    try:
        if not isinstance(b.electron,str) or not b.electron.strip():
            return False
        analyzer()
        b.status()
        for prefix in ('I18nProvider','open-existing-structured-session','worktree-activation'):
            name,=[p for p in b.paths if p.startswith('./'+prefix+'-') and p.endswith('.js')
                   and not p.startswith('./worktree-activation-visit-')]
            path=b.resolve(b.target,name)
            companion(b.read(path),b.meta(path),path.name)
        return True
    except (OSError,TypeError,ValueError,KeyError,Incompatible):
        return False


def analyzer():
    try:
        require(sha(ANALYZER.read_bytes())==(HERE/'vendor/analyzer.cjs.sha256').read_text().strip(),'analyzer_missing')
    except OSError as exc:
        raise Incompatible('analyzer_missing') from exc
    return ANALYZER


def drawer_build(b):
    # A quick way to offer an explicit upgrade to a legacy installation.
    # The view and overlay are lazy imports discovered via their real owners.
    return all(sum(p.startswith('./'+name+'-') and p.endswith('.js') for p in b.paths)==1
               for name in ('TerminalPane','use-floating-terminal-create-actions',
                            'native-chat-composer-editor-owner','native-chat-pane-lifetime',
                            'native-chat-host-outage-owner','native-chat-view-memory',
                            'activity-portal-container','PaneCard','ime-overlay-escape',
                            'use-structured-prompt-response-hold','AppShellDeferredServices'))


def chat_bindings(bindings):
    drawer=bindings.get('drawer') or {}
    modules=drawer.get('modules') or {}
    return (bindings.get('pane') and bindings.get('feed') and drawer.get('dom') and drawer.get('draft')
            and set(modules)=={'lazy','card','memory','lifetime','outage','editor','portal',
                               'scope','prepare','observe','capture'}
            and all(x.get('file') and x.get('symbol') for x in modules.values()))


def generate(b,bindings):
    args=','.join(bindings.get(k,'null') for k in ('store','workspace','host','tab','focus','frames','rpc','feed','pane'))
    module=(HERE/'vendor'/('read.js' if bindings.get('readSync') else 'bridge.js')).read_text()
    # Older builds get navigation only, with no picker imports or model RPCs.
    # Keep the factory arity and the unconditional React hook order stable.
    if not bindings.get('picker'):
        start=module.index('async function runModelJob(')
        end=module.index('async function syncBoardReads(',start) if bindings.get('readSync') else len(module)
        module=module[:start]+'async function runModelJob(){}function openModelPicker(){}'+module[end:]
    else:
        for name in ('dropdown','menu','entries'):
            slot='__MB_'+name.upper()+'__'
            binding=bindings['picker'][name]
            require(module.count(slot)==2,'picker placeholder')
            module=module.replace('./'+slot+'.js',binding['file']).replace(slot,binding['symbol'])
    dom=''
    if bindings.get('drawer'):
        drawer=bindings['drawer']
        require(chat_bindings(bindings),'drawer host')
        layer=(HERE/'vendor/drawer.js').read_text()
        for name,binding in drawer['modules'].items():
            slot='__MB_'+name.upper()+'__'
            require(layer.count(slot)==2,'drawer placeholder')
            layer=layer.replace('./'+slot+'.js',binding['file']).replace(slot,binding['symbol'])
        require('__MB_' not in layer and module.count('const generation=')==1,'drawer bindings')
        module=layer+module[module.index('const generation='):]
        args+=','+drawer['dom']+','+drawer['draft']
        dom=',__mbDOM,__mbDraft'
    source=module.replace('./__MB_OPEN__.js',bindings['open']).replace('__MB_REVEAL__',bindings['reveal']).replace(
        '__MB_INVENTORY__',bindings['inventory'])
    payload=(';const useLocalMissionBoardRail=((__mbStore,__mbActivateWorktree,__mbTabHost,__mbActivateTab,'
             '__mbFocusInput,__mbFrames,__mbRpc,__mbFeed,__mbPane'+dom+')=>{'+source+'return useLocalMissionBoardRail})('+args+');')
    require(payload.count('GENERATION12')==1,'bridge placeholder')
    gen=sha(b.base+b.asar.encode()+GENERATOR.encode()+payload.encode())[:12]
    payload=payload.replace('GENERATION12',gen)
    mixed=not any(n.endswith('.css.js') for n in b.paths)
    first=encode_drawer(b.paths) if dom else encode(b.paths,mixed,compact=bool(bindings.get('picker')))
    raw=pad(inject(first+'\n'+b.base.decode().split('\n',1)[1],payload),len(b.raw))
    require(unpack(raw)[0]==b.base,'reversibility')
    return raw,gen


def read_candidate(b,bindings,probe,approved):
    """An optional read failure must never remove navigation or the picker."""
    reason='unqualified_runtime'
    bindings['readSync']=False
    if approved:
        bindings['readSync']=True
        try:
            candidate,gen=generate(b,bindings)
        except Incompatible as error:
            if str(error)!='byte budget':
                raise
            reason='budget_exceeded'
        else:
            try:
                result=probe(candidate)
            except (Incompatible,subprocess.TimeoutExpired,OSError):
                result='replay_failed'
            if result=='pass':
                return candidate,gen,None
            reason='contract_mismatch' if result=='contract_mismatch' else 'replay_failed'
    bindings['readSync']=False
    candidate,gen=generate(b,bindings)
    return candidate,gen,reason


def grouping_for_signature(build,clone):
    """Reconstruct only a known, ledger-backed companion in the disposable copy."""
    import bots_group as bg
    from discover import verify_entry
    targets=bg.target_assets(clone.app)
    if len(targets)!=1:
        return {}
    path=targets[0]
    raw=clone.read(path)
    if not bg.is_patched(raw):
        return {}
    original=build.app/path.relative_to(clone.app)
    require(not path.samefile(original) and build.read(original)==raw,'grouping clone mismatch')
    state=bg.status(build.app)
    require(state.get('installed') and state['file']==path.name and state['hash']==sha(raw),
            'unknown grouping patch')
    entry=clone.meta(path)
    base=verify_entry(entry,bg.strip_patch(raw,entry))
    require(bg.generate(base)==raw,'unrecognized grouping payload')
    path.write_bytes(base)
    return {path:raw}


def node_mode(data):
    # Read Electron's public fuse wire format only. A host which ignores
    # ELECTRON_RUN_AS_NODE must never be launched as a diagnostic process.
    marker=b'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
    parts=data.split(marker)
    return len(parts)>1 and all(len(p)>=3 and p[0]==1 and 0<p[1]<=len(p)-2 and
                                p[2]==ord('1') for p in parts[1:])


def preflight(build,progress=lambda stage:None,trial=None):
    with tempfile.TemporaryDirectory(prefix='mb-') as tmp:
        root=Path(tmp).resolve()
        clone=root/'Orca.app'
        deadline=time.monotonic()+60
        binary=clone/'Contents/MacOS/Orca'
        def run(*args,node=False,limit=60):
            env=dict(HOME=str(root),TMPDIR=str(root),PATH='/usr/bin:/bin')
            if node:
                env['ELECTRON_RUN_AS_NODE']='1'
            result=subprocess.run(args,env=env,cwd=root,timeout=max(0.01,min(limit,deadline-time.monotonic())),capture_output=True)
            require(not result.returncode, 'preflight: '+result.stderr.decode(errors='replace')[-500:])
            return result.stdout.decode().strip()

        progress('signature')
        analyzer()
        build.status()
        runtime=build.runtime_stamp()
        try:
            run('/bin/cp','-cR',build.app,clone)
        except Incompatible:
            if clone.exists():
                shutil.rmtree(clone)
            shutil.copytree(build.app,clone,symlinks=True)
        b=Build(clone)
        require(b.evidence()==build.evidence() and b.electron==build.electron,'clone mismatch')
        b.target.write_bytes(b.factory)
        restore=grouping_for_signature(build,b)
        if BADGE_FILE_324 in b.meta(b.target.parent)['files']:
            for name in (BADGE_FILE_324,WORKTREE_FILE_324):
                path=b.target.with_name(name)
                restore[path]=b.read(path)
                path.write_bytes(companion(restore[path],b.meta(path),name))
        run('/usr/bin/codesign','--verify','--strict','-R=anchor apple generic and identifier "com.stablyai.orca" '
            'and certificate leaf[subject.OU] = "6CX3WHS9HZ"',clone)
        framework=(b.contents/'Frameworks/Electron Framework.framework/Electron Framework').resolve()
        require(node_mode(b.read(framework)),'unsupported Electron node mode')
        require(run(binary,'-p','process.versions.electron',node=True)==b.electron,'Electron mismatch')
        for path,data in restore.items():
            path.write_bytes(data)
        b.target.write_bytes(b.base)
        base=root/'baseline.js'
        base.write_bytes(b.base)
        config=root/'config.json'
        options=dict(root=str(b.root),file=b.file,paths=b.paths,baseline=str(base),
                     status=str(b.status().relative_to(b.root)),entry=str(b.entry.relative_to(b.root)))
        def analyze():
            config.write_text(json.dumps(options))
            return json.loads(run(binary,'--experimental-vm-modules',analyzer(),config,node=True))

        progress('bindings')
        bindings=analyze()
        options['bindings']=bindings
        progress('reads')
        def probe(candidate):
            provider=bindings['readProvider']
            path=b.resolve(b.target,provider['file'])
            companion(b.read(path),b.meta(path),path.name)
            candidate_file=root/'read-candidate.js'
            candidate_file.write_bytes(candidate)
            return run(binary,HERE/'verify_reads.cjs',path,provider['storeExport'],candidate_file,
                       node=True,limit=8)

        # Verify each optional contract independently. Only the exact bytes
        # that have passed all remaining checks may reach the transaction.
        drawer=bindings.pop('drawer',None)
        chat_reason='component_mismatch'
        picker_reason=None if bindings.get('picker') else 'component_mismatch'
        def assemble():
            nonlocal chat_reason,picker_reason
            bindings.pop('drawer',None)
            try:
                candidate,gen,reason=read_candidate(b,bindings,probe,True)
            except Incompatible as error:
                if str(error)!='byte budget' or not bindings.get('picker'):
                    raise
                # An optional picker must not crowd out the entire bridge.
                bindings.pop('picker')
                bindings.pop('rpc',None)
                picker_reason='budget_exceeded'
                candidate,gen,reason=read_candidate(b,bindings,probe,True)
            if drawer:
                bindings['drawer']=drawer
                try:
                    extended,newgen=generate(b,bindings)
                    if bindings['readSync']:
                        require(probe(extended)=='pass','drawer read regression')
                except (Incompatible,ValueError,KeyError,OSError,subprocess.TimeoutExpired) as exc:
                    chat_reason='budget_exceeded' if str(exc)=='byte budget' else 'contract_mismatch'
                    bindings.pop('drawer')
                else:
                    candidate,gen,chat_reason=extended,newgen,None
            return candidate,gen,reason

        # Linking reports the optional root responsible for a failure. Drop
        # it once, regenerate and check the complete fallback, without ever
        # downgrading a signature, integrity or core navigation failure.
        while True:
            candidate,gen,reason=assemble()
            b.target.write_bytes(candidate)
            progress('graph')
            try:
                graph=analyze()
                break
            except Incompatible as error:
                if str(error).rstrip().endswith('\noptional:drawer') and bindings.get('drawer'):
                    drawer,chat_reason=None,'link_failed'
                elif str(error).rstrip().endswith('\noptional:picker') and bindings.get('picker'):
                    bindings.pop('picker')
                    bindings.pop('rpc',None)
                    picker_reason='link_failed'
                else:
                    raise
        progress('asar')
        virtual=b.archive/'out/renderer'/b.file
        run(binary,'-e',"""
const fs=require('fs'),crypto=require('crypto'),[,file,size,digest]=process.argv
for(let i=0;i<2;i++) {
 const raw=fs.readFileSync(file)
 if(fs.statSync(file).size!==+size || raw.length!==+size ||
    !raw.toString().endsWith('/*mission-board:end*/') ||
    crypto.createHash('sha256').update(raw).digest('hex')!==digest) throw Error('virtual ASAR read')
}
""",virtual,str(len(candidate)),sha(candidate),node=True)
        for file in graph['files']:
            path=b.root/file
            original=build.root/file
            if file==b.file:
                require(b.read(path)==candidate and len(candidate)==b.meta(path)['size'],'candidate changed')
            else:
                raw=b.read(path)
                if path not in restore or raw!=restore[path]:
                    companion(raw,b.meta(path),path.name)
                require(build.read(original)==raw,'live dependency changed')
        # Capture the identity of the actual verified dependency closure.
        # Replacing even one import invalidates an installed bridge, including
        # on an in-place host update with the same display version.
        files=sorted(f for f in graph['files'] if f!=b.file)
        proof=build.dependency_stamp(files)
        progress('navigation')
        run(binary,HERE/'verify_navigation.cjs',b.target,config,node=True)
        build.check()
        require(build.runtime_stamp()==runtime,'host changed')
        require(time.monotonic()<=deadline,'preflight timeout')
        if trial:
            trial(root,b,graph,bindings)
        embedded=bool(bindings.get('drawer'))
        return candidate,dict(bridgeGen=gen,dependencyFiles=files,dependencyStamp=proof,runtimeStamp=runtime,
            capabilities=dict(navigationBridge=True,ownerWindow=True,readSync=bindings['readSync'],
            readSyncReason=reason,nativeChatProbe=CHAT_PROBE,nativeChatReason=chat_reason,
            nativeChatEmbed=embedded,nativeQuestionCard=embedded,nativeLiveAgent=embedded,nativePickerReason=picker_reason,
            nativePicker=bool(bindings.get('picker') and bindings.get('rpc') and bindings.get('feed') and bindings.get('pane'))))
