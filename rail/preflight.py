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
GENERATOR='1.7.1'
RESULTS=('protocolFetchResult','reactEntryResult','navigationResult','coldStartResult')


def qualified(b,results=RESULTS):
    try:
        rows=json.loads((HERE/'qualified-runtimes.json').read_bytes())
        matches=[r for r in rows if r['electronVersion']==b.electron and r['generatorVersion']==GENERATOR]
        return bool(b.electron and b.version.startswith('1.4.') and int(b.version.split('.')[2])>=323 and
                    len(matches)==1 and all(matches[0].get(k)=='pass' for k in results))
    except (OSError,TypeError,ValueError,KeyError,AttributeError):
        return False


def analyzer():
    try:
        require(sha(ANALYZER.read_bytes())==(HERE/'vendor/analyzer.cjs.sha256').read_text().strip(),'analyzer_missing')
    except OSError as exc:
        raise Incompatible('analyzer_missing') from exc
    return ANALYZER


def drawer_build(b):
    # Share a single source of truth with the upgrade UI. A renderer with
    # only a matching version or Electron release never qualifies.
    try:
        runtimes=json.loads((HERE/'qualified-runtimes.json').read_bytes())
        runtime,=[r for r in runtimes if r['electronVersion']==b.electron and r['generatorVersion']==GENERATOR]
        row,=[r for r in [runtime,*runtime.get('additionalBuilds',[])] if
              r['orcaVersion']==b.version and r['appAsarHash']==b.asar and r['userBaseHash']==sha(b.factory)]
        return row.get('nativeChatEmbed') is True and all(row[k]=='pass' for k in (*RESULTS,'readSyncResult'))
    except (OSError,TypeError,ValueError,KeyError,AttributeError):
        return False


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
        require(drawer_build(b) and bindings.get('pane') and bindings.get('feed'),'drawer host')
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
    gen=sha(b.base+GENERATOR.encode()+payload.encode())[:12]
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


def preflight(build,progress=lambda stage:None,trial=None,allow_drawer=True):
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
        if b.version=='1.4.324':
            for name in (BADGE_FILE_324,WORKTREE_FILE_324):
                path=b.target.with_name(name)
                restore[path]=b.read(path)
                path.write_bytes(companion(restore[path],b.meta(path),name))
        run('/usr/bin/codesign','--verify','--strict','-R=anchor apple generic and identifier "com.stablyai.orca" '
            'and certificate leaf[subject.OU] = "6CX3WHS9HZ"',clone)
        require(run(binary,'-p','process.versions.electron',node=True)==b.electron,'Electron mismatch')
        for path,data in restore.items():
            path.write_bytes(data)
        b.target.write_bytes(b.base)
        base=root/'baseline.js'
        base.write_bytes(b.base)
        config=root/'config.json'
        options=dict(root=str(b.root),file=b.file,version=b.version,paths=b.paths,baseline=str(base),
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

        approved=trial is not None or qualified(b,('readSyncResult',))
        # First construct the known-safe feature set. An optional drawer
        # may never consume the space needed for read sync or the picker.
        drawer=bindings.pop('drawer',None)
        candidate,gen,reason=read_candidate(b,bindings,probe,approved)
        if allow_drawer and drawer and drawer_build(b):
            bindings['drawer']=drawer
            try:
                extended,newgen=generate(b,bindings)
                if bindings['readSync']:
                    require(probe(extended)=='pass','drawer read regression')
            except (Incompatible,ValueError,KeyError,OSError,subprocess.TimeoutExpired):
                bindings.pop('drawer')
            else:
                candidate,gen=extended,newgen
        b.target.write_bytes(candidate)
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
        progress('graph')
        try:
            graph=analyze()
        except Incompatible:
            if not bindings.pop('drawer',None):
                raise
            # Re-run all installation checks for the fallback bytes.
            return preflight(build,progress,trial,allow_drawer=False)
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
        progress('navigation')
        run(binary,HERE/'verify_navigation.cjs',b.target,config,node=True)
        build.check()
        require(time.monotonic()<=deadline,'preflight timeout')
        if trial:
            trial(root,b,graph,bindings)
        return candidate,dict(bridgeGen=gen,capabilities=dict(navigationBridge=True,ownerWindow=True,readSync=bindings['readSync'],
            readSyncReason=reason,nativeChatEmbed=bool(bindings.get('drawer')),
            nativePicker=bool(bindings.get('picker') and bindings.get('rpc') and bindings.get('feed') and bindings.get('pane'))))
