"""Release-only, isolated Tier B runner. Emits observations, never grants consent."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile

from discover import Build, require, sha
from preflight import HERE, GENERATOR, RESULTS, preflight, qualified


def exercise():
    # Release QA may target a signed package in a separate test directory.
    source=Build(Path(os.environ['BOARD_TEST_APP'])) if os.environ.get('BOARD_TEST_APP') else Build()
    version=os.environ['BOARD_EXPECTED_ELECTRON']
    qa=Path(os.environ['BOARD_QA_ROOT']).resolve()
    binary=Path(os.environ.get('BOARD_ELECTRON',qa/'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')).resolve()
    require(source.electron==version and binary.is_file(),'runtime mismatch')
    require(qualified(source),'missing required rail components')
    result=dict(electronVersion=version,generatorVersion=GENERATOR,orcaVersion=source.version,
                appAsarHash=source.asar,userBaseHash=sha(source.base),**{k:'NOT_TESTED' for k in RESULTS})

    result['readSyncResult']='NOT_TESTED'
    def trial(root,b,graph,bindings):
        require(root.resolve().is_relative_to(Path(tempfile.gettempdir()).resolve()) and
                b.app==root/'Orca.app' and b.app!=source.app,'isolated copy required')
        print('Tier A',len(graph['files']),'modules',graph['edges'],'edges',graph['globals'],'global names')
        candidate=b.target.read_bytes()
        result['candidateDigest']=sha(candidate)
        from preflight import generate
        _,gen=generate(b,bindings)
        result['bridgeGen']=gen
        (root/'meta.json').write_text(json.dumps(dict(bridgeGen=gen)))
        files={Path(f).name for f in graph['files']}
        if b.version=='1.4.324':
            from discover import BADGE_FILE_324, companion
            provider=b.target.with_name(BADGE_FILE_324)
            baseline=companion(provider.read_bytes(),b.meta(provider),provider.name)
            (root/'badge-base.js').write_bytes(baseline)
            for name in ('bot-catalog-B-LK7wnD.js','use-bot-now-BMFf1ieb.js'):
                b.checked(b.target.with_name(name))
                files.add(name)
        (root/'graph.json').write_text(json.dumps(sorted(files)))
        env=dict(HOME=str(root),TMPDIR=str(root),PATH='/usr/bin:/bin',BOARD_TEST_DIR=str(root),
                 BOARD_QA_ROOT=str(qa),BOARD_EXPECTED_ELECTRON=version)
        def run(name,main=False):
            command=[shutil.which('node')]
            if main:
                profile=root/name
                profile.mkdir()
                env.update(ORCA_E2E_USER_DATA_DIR=str(profile),ORCA_USER_DATA_PATH=str(profile),
                           ORCA_E2E_HOME_DIR=str(root),ORCA_E2E_HEADLESS='1')
                command=[binary,'--no-startup-window','--disable-background-networking',
                         '--user-data-dir='+str(profile)]
            args=[*command,HERE/name]
            if name=='verify_navigation.cjs':
                args.extend([b.target,root/'config.json'])
            with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
                try:
                    p=subprocess.run(args,env=env,cwd=root,stdout=out,stderr=err,timeout=48)
                finally:
                    out.seek(0)
                    err.seek(0)
                    output=out.read().decode(errors='replace')
                    errors=err.read().decode(errors='replace')
                    print(name,output[-1800:],errors[-1800:],flush=True)
                    if main:
                        # The test app can detach a daemon. Only stop children
                        # of this disposable executable and this exact profile.
                        rows=subprocess.check_output(['/bin/ps','-axo','pid=,command='],text=True)
                        for row in rows.splitlines():
                            pid,_,cmd=row.strip().partition(' ')
                            if cmd.lstrip().startswith(str(binary.parents[1])+'/') and str(root)+'/' in cmd:
                                try:
                                    os.kill(int(pid),signal.SIGTERM)
                                except ProcessLookupError:
                                    pass
            require(not p.returncode,name)
            return output
        try:
            output=run('test_loader.cjs',True)
            reads=[json.loads(l) for l in output.splitlines() if l.startswith('{')]
            require(len(reads)==2 and reads[0]==reads[1] and reads[0]['sha256']==sha(candidate)
                    and reads[0]['electron']==version and (root/'received'/b.target.name).read_bytes()==candidate,
                    'protocol mismatch')
            result['protocolFetchResult']='pass'
        except Exception as e:
            print('Protocol:',e)
            (root/'received').mkdir(exist_ok=True)
            shutil.copyfile(b.target,root/'received'/b.target.name)
        try:
            run('test_entry.cjs')
            require(bindings['readSync'],'native read fallback during release qualification')
            run('test_native.cjs')
            result['readSyncResult']='pass'
            if b.version=='1.4.324':
                run('test_badge.cjs')
            result['reactEntryResult']='pass'
        except Exception as e:
            print('React:',e)
        try:
            run('verify_navigation.cjs')
            run('test_navigation.cjs')
            result['navigationResult']='pass'
        except Exception as e:
            print('Navigation:',e)
        try:
            if 'COLD_START_PASS '+gen in run('test_cold_start.cjs',True):
                result['coldStartResult']='pass'
        except Exception as e:
            print('Cold start:',e)

    preflight(source,lambda s:print(s,flush=True),trial)
    print(json.dumps(result,indent=2))
    return all(result[k]=='pass' for k in (*RESULTS,'readSyncResult'))


if __name__=='__main__':
    raise SystemExit(0 if exercise() else 1)
