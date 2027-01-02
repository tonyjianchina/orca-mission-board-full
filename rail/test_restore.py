"""Offline regression suites. All mutations are confined to TemporaryDirectory."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from fixtures import Fixture, BINDINGS, fixture, DEFAULT_LAZY
from discover import (Build, APP, Incompatible, END, START, encode, pad, unpack, sha,
                      dependency_table, verify_entry, LEGACY_RAIL, BADGE_RAIL_324, BADGE_GROUPED_324)
from preflight import HERE, GENERATOR, generate, qualified, analyzer, RESULTS, read_candidate
from restore import action, audit, fingerprint


class PureFixture(Fixture):
    def test_audit_read_only(self):
        with patch('subprocess.run',side_effect=AssertionError):
            self.assertEqual(audit(self.ctrl)['state'],'factory')
        self.assertFalse(self.ctrl.root.exists())

    def test_retry_clears_only_failure(self):
        control=self.ctrl
        # Produce a complete rolled-back transaction with the real writer.
        with self.assertRaises(InterruptedError):
            self.install(lambda stage: (_ for _ in ()).throw(InterruptedError()) if stage=='prepared' else None)
        with control.lock():
            self.assertEqual(control.recover(),'rolled-back')
            control.revoke()
            control.save('ledger',{'records':{}})
            control.save('failure',dict(fingerprint=fingerprint(self.b),permanent=True,reason='old failure'))
        def protected():
            paths=[control.root/(key+'.json') for key in ('consent','ledger','transaction')]
            return [(path.stat().st_ino,path.stat().st_mtime_ns,path.read_bytes()) for path in paths+[self.b.target]]
        before=protected()
        self.assertTrue(audit(control)['backoff'])
        self.assertEqual(audit(control)['reason'],'old failure')
        for _ in range(2):
            result=action(control,'retry',options={'confirm':True,'clearDisabled':True},check=self.fail)
            self.assertNotIn('backoff',result)
            self.assertNotIn('reason',result)
            self.assertFalse(result['active'])
            self.assertEqual(result['scope'],'revoked')
            self.assertFalse((control.root/'failure.json').exists())
            self.assertEqual(protected(),before)

    def test_grouping_preserved(self):
        b=self.b
        b.target.write_bytes(b.raw.replace(b'preferProjectGrouping:!0',b'preferProjectGrouping:!1'))
        self.assertEqual(audit(self.ctrl)['state'],'grouped-base')
        grouped=Build(self.app)
        data,_=generate(grouped,BINDINGS)
        b.target.write_bytes(data)
        action(self.ctrl,'revert')
        self.assertEqual(b.target.read_bytes(),grouped.base)

    def test_six_states(self):
        b=self.b
        self.assertEqual(b.classify({}),'factory')
        b.target.write_bytes(self.data)
        b=Build(self.app)
        self.assertEqual(b.classify({},self.data),'current-candidate')
        self.assertEqual(b.classify({}),'unrecognized-reconstructable')
        self.assertEqual(b.classify({'records':{'x':dict(b.evidence(),verified=True)}},b'other'),'recorded-legacy')
        self.assertEqual(b.classify({'records':{'x':dict(b.evidence(),verified=False)}}),'unrecognized-reconstructable')
        b.target.write_bytes(self.data.replace(START.encode(),b' '*len(START),1))
        self.assertEqual(audit(self.ctrl)['state'],'corrupted-or-third-party')

    def test_independent_restore(self):
        self.b.target.write_bytes(self.data)
        self.b.status().unlink()
        self.b.target.with_name('structured-agent-session-tab-activation-N327.js').unlink()
        self.b.target.with_name('open-existing-structured-session-N327.js').unlink()
        with patch('subprocess.run',side_effect=AssertionError),patch('restore.qualified',return_value=False):
            self.assertEqual(action(self.ctrl,'revert')['state'],'factory')
        self.assertEqual(self.b.target.read_bytes(),self.b.base)

    def test_manifest_limits(self):
        for extra in [dict(offset='0'),dict(link='x'),dict(unpacked=False),dict(size=0)]:
            with self.assertRaises(Incompatible):
                verify_entry(dict(self.b.meta(self.b.entry),**extra),self.b.entry.read_bytes())
        self.b.archive.write_bytes(self.b.archive.read_bytes()[:-2])
        with self.assertRaises(Incompatible):
            Build(self.app)

    def test_runtime_gate_is_structural_and_read_only(self):
        for version in ('1.4.329','1.5.0','2.3.4'):
            b=fixture(self.app,version)
            b.electron='other-release'
            with patch('subprocess.run',side_effect=AssertionError):
                self.assertTrue(qualified(b))
                self.assertFalse(audit(self.ctrl,b)['active'])
            b.electron=None
            self.assertFalse(qualified(b))
        b=fixture(self.app)
        entry=b.status()
        entry.write_bytes(b'broken')
        with patch.dict(os.environ,BOARD_ALLOW_UNQUALIFIED_TEST='1'):
            self.assertFalse(qualified(b))
            self.assertFalse(audit(self.ctrl,b)['installDefault'])
        self.assertEqual(b.target.read_bytes(),b.raw)

    def test_dependency_stamp_closes_on_changed_same_size_module(self):
        b=self.b
        file=b.status()
        name=file.relative_to(b.root).as_posix()
        proof=b.dependency_stamp([name])
        modified=file.stat()
        file.write_bytes(file.read_bytes().replace(b'true',b'null'))
        os.utime(file,ns=(modified.st_atime_ns,modified.st_mtime_ns))
        self.assertNotEqual(b.dependency_stamp([name]),proof)
        for names in ([],['../foreign.js'],['/foreign.js'],[b.file],None):
            with self.assertRaises(Incompatible):
                b.dependency_stamp(names)

    def test_unknown_or_disabled_node_mode_never_launches(self):
        from preflight import node_mode
        mark=b'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
        healthy=mark+bytes([1,3])+b'101'
        self.assertTrue(node_mode(healthy))
        self.assertTrue(node_mode(healthy+healthy))
        for bad in (b'',b'foo',mark,mark+bytes([1,1]),mark+bytes([1,2])+b'1',
                    mark+bytes([1,1])+b'0',mark+bytes([2,1])+b'1',healthy+mark+bytes([1,1])+b'0'):
            self.assertFalse(node_mode(bad))

    def test_analyzer_integrity(self):
        with patch.object(Path,'read_bytes',return_value=b'tampered'):
            with self.assertRaisesRegex(Incompatible,'analyzer_missing'):
                analyzer()
        with patch.object(Path,'read_bytes',side_effect=FileNotFoundError):
            with self.assertRaisesRegex(Incompatible,'analyzer_missing'):
                analyzer()

    def test_disabled(self):
        with self.ctrl.lock():
            self.ctrl.legacy.mkdir()
            for p in (self.ctrl.root,self.ctrl.legacy):
                (p/'disabled-v2').touch()
            self.assertTrue(self.ctrl.disabled())
            self.assertFalse(self.ctrl.disabled(True))

    def test_lock_timeout_raises_cleanly(self):
        import fcntl
        self.ctrl.root.mkdir(parents=True,exist_ok=True)
        with (self.ctrl.root/'rail.lock').open('a') as held:
            fcntl.flock(held,fcntl.LOCK_EX|fcntl.LOCK_NB)
            with self.assertRaisesRegex(Incompatible,'lock-timeout'):
                with self.ctrl.lock(timeout=0.08):
                    pass

    def test_audit_reports_stable_identity_and_integrity_fields(self):
        info=audit(self.ctrl)
        self.assertFalse(info['consentPersisted'])
        self.assertFalse(info['consentCorrupt'])
        self.assertFalse(info['consentIoError'])
        self.assertFalse(info['manualOnly'])
        self.assertEqual(info['generation'],0)
        self.assertEqual(info['lastRevokedGeneration'],0)
        self.assertIsNone(info['activeInstallEventId'])
        self.assertIsNone(info['activeInstallClosed'])

    def test_registered(self):
        for prefix in ('4b9fd5f5117b','59d1ecc84679','104c6294338d'):
            self.assertTrue(any(h.startswith(prefix) for h in LEGACY_RAIL))
        self.assertFalse(any(h.startswith('48754a4bcc5e') for h in LEGACY_RAIL))


class Synthetic327(Fixture):
    def test_renamed_graph(self):
        self.assertEqual(self.analyze(self.b),BINDINGS)
        self.assertNotIn(b'agentSession.',self.data[self.data.rfind(b';const useLocalMissionBoardRail='):])
        self.b.target.write_bytes(self.data)
        graph=self.analyze(self.b,BINDINGS)
        self.assertEqual(len(graph['files']),8)
        self.assertEqual(unpack(self.data)[0],self.b.base)
        self.assertEqual(generate(self.b,BINDINGS),(self.data,self.gen))

    def test_read_fallback_preserves_navigation(self):
        roomy=fixture(self.app,lazy=1900)
        for result in ('contract_mismatch','replay_failed','unqualified_runtime','budget_exceeded'):
            with self.subTest(result=result):
                bindings=dict(BINDINGS)
                def probe(data):
                    self.assertIn(b'async function syncBoardReads(',data)
                    return result
                b=self.b if result=='budget_exceeded' else roomy
                data,gen,reason=read_candidate(b,bindings,probe,result!='unqualified_runtime')
                self.assertEqual(reason,result)
                self.assertFalse(bindings['readSync'])
                self.assertEqual((data,gen),generate(b,BINDINGS))

    def test_exact_budget(self):
        raw=self.data.decode()[:-len(END)].rstrip(' ')+END
        space=len(self.data)-len(raw.encode())
        # A JS path saves seven bytes. A CSS path saves four. Vary actual
        # signed slot size via the full table, not the padding helper alone.
        for delta in (0,1,-1):
            css=next(i for i in range(7) if (space-delta+4*i)%7==0)
            lazy=DEFAULT_LAZY-(space-delta+4*css)//7
            b=fixture(self.app,lazy=lazy,css=css)
            if delta<0:
                with self.assertRaisesRegex(Incompatible,'budget'):
                    generate(b,BINDINGS)
            else:
                data,_=generate(b,BINDINGS)
                self.assertEqual(len(data),len(b.raw))
                self.assertEqual(len(data)-len(data[:-len(END)].rstrip(b' '))-len(END),delta)
                self.assertEqual(unpack(data)[0],b.base)

    def test_native_dependency_table(self):
        paths=['./workspace-one.js','./use-worktree-runtime.js','./terminal-menu.js','./native.css']
        packed=encode(paths,True,compact=True)
        self.assertEqual(dependency_table(packed),paths)
        self.assertTrue(packed.count('replaceAll')>0)
        with self.assertRaises((ValueError,Incompatible)):
            dependency_table(packed.replace('workspace','changed'))
        with self.assertRaises(Incompatible):
            encode(['./module!.js'],True,compact=True)

    def test_drawer_dependency_table_only_accepts_exact_reversible_dictionary(self):
        from discover import (encode_drawer, DRAWER_PREFIX, DRAWER_SUFFIX, DRAWER_WORDS,
                              COMPACT_PREFIX, HASH_PREFIX, DEPS, DEPS_END, SHORT_TOKENS, DRAWER_ENCODE)
        paths=['./NativeChatView-000.js','./workspace-menu.js','./use-worktree-runtime.js',
               './native-chat-pane.js','./window.css','./editor-Bot-BCcccc12.js','./native-C12345_-.js',
               './file-Dctivity.js','./icon-C1111111.css','./file-BBBBBBBB.js','./-Css.js','./end-D1234567.js']
        packed=encode_drawer(paths)
        self.assertEqual(dependency_table(packed),paths)
        self.assertTrue(packed.startswith(DEPS+HASH_PREFIX))
        plain='|'.join(p[2:].removesuffix('.js') for p in paths)
        for word,token in DRAWER_ENCODE.items():
            plain=plain.replace(word,token)
        compact=DEPS+COMPACT_PREFIX+json.dumps(plain,ensure_ascii=False)+DRAWER_SUFFIX+DEPS_END
        self.assertEqual(dependency_table(compact),paths)
        with self.assertRaises((ValueError,Incompatible)):
            dependency_table(packed.replace('{7}','{6}',1))
        old='|'.join(p[2:].removesuffix('.js') for p in paths)
        for i,word in enumerate(DRAWER_WORDS.split('|')):
            old=old.replace(word,chr(256+i))
        previous=DEPS+DRAWER_PREFIX+json.dumps(old,ensure_ascii=False)+DRAWER_SUFFIX+DEPS_END
        self.assertEqual(dependency_table(previous),paths)
        for text,shift in ((packed,256-len(SHORT_TOKENS)),(compact,256-len(SHORT_TOKENS)),(previous,256)):
            for bad in (text.replace('orkspace','edited',1),text.replace('charCodeAt','call',1),
                        text.replace(str(shift),str(shift-1),1)):
                self.assertNotEqual(bad,text)
                with self.assertRaises((ValueError,Incompatible)):
                    dependency_table(bad)
        for name in ('./problem.css.js','./dir/name.js','./other!.js'):
            with self.assertRaises(Incompatible):
                encode_drawer([name])

    def test_drawer_is_optional_and_version_is_not_sufficient(self):
        from preflight import drawer_build
        b=fixture(self.app,'1.4.328')
        self.assertFalse(drawer_build(b))
        self.assertNotIn('drawer',self.analyze(b))
        self.assertNotIn(b'claimDrawer',generate(b,BINDINGS)[0])
        with self.assertRaisesRegex(Incompatible,'drawer host'):
            generate(b,dict(BINDINGS,drawer={'probe':True}))

    def test_only_a_complete_unique_component_set_offers_a_probe(self):
        from preflight import drawer_build, chat_bindings
        b=fixture(self.app,'1.4.329')
        names=['TerminalPane','use-floating-terminal-create-actions','native-chat-composer-editor-owner',
               'native-chat-pane-lifetime','native-chat-host-outage-owner','native-chat-view-memory',
               'activity-portal-container','PaneCard','ime-overlay-escape','use-structured-prompt-response-hold',
               'AppShellDeferredServices']
        components=['./'+n+'-renamed.js' for n in names]
        paths=b.paths
        for version in ('1.4.328','1.4.329','2.0.0'):
            b.version=version
            b.paths=paths+components
            self.assertTrue(drawer_build(b))
            self.assertTrue(audit(self.ctrl,b)['nativeChatQualified'])
            self.assertFalse(audit(self.ctrl,b)['active'])
        for part in components:
            for changed in (components+[part], [c for c in components if c!=part]):
                b.paths=paths+changed
                self.assertFalse(drawer_build(b))
        modules={name:dict(file='./chunk.js',symbol='fn') for name in
            ('lazy','card','memory','lifetime','outage','editor','portal','scope','prepare','observe','capture')}
        d=dict(dom='dom',draft='draft',modules=modules)
        for part in modules:
            incomplete={**modules}
            del incomplete[part]
            self.assertFalse(chat_bindings(dict(pane='p',feed='f',drawer=dict(d,modules=incomplete))))

    def test_old_negative_cache_does_not_follow_a_new_detector(self):
        b=self.b
        with patch('restore.GENERATOR','previous'):
            old=fingerprint(b)
        with self.ctrl.lock():
            self.ctrl.save('failure',dict(fingerprint=old,permanent=True))
        self.assertTrue(audit(self.ctrl,b)['installDefault'])
        self.assertNotIn('backoff',audit(self.ctrl,b))

    def test_failed_probe_is_bound_to_the_host_not_just_its_version(self):
        b=self.b
        with patch.object(b,'runtime_stamp',return_value='one'):
            with self.ctrl.lock():
                self.ctrl.save('failure',dict(fingerprint=fingerprint(b),permanent=True))
            self.assertTrue(audit(self.ctrl,b)['backoff'])
        with patch.object(b,'runtime_stamp',return_value='two'):
            self.assertTrue(audit(self.ctrl,b)['installDefault'])

    def test_combined_picker_table_and_previous_format(self):
        from discover import DEPS, DEPS_END, MIXED_END, LEGACY_EXPAND, PICKER_EXPAND, EXPAND
        paths=['./native-chat-formatter.js','./agent-workspace.js','./x.css']
        line=encode(paths,True,compact=True)
        self.assertEqual(dependency_table(line.replace(EXPAND,PICKER_EXPAND)),paths)
        self.assertIn(EXPAND,line)
        self.assertEqual(dependency_table(line),paths)
        previous=DEPS+'"native-chat-formatter|agent-!|x.css"'+LEGACY_EXPAND+MIXED_END+DEPS_END
        self.assertEqual(dependency_table(previous),paths)
        with self.assertRaises((Incompatible, ValueError)):
            dependency_table(previous.replace('formatter','#'))
        with self.assertRaises((Incompatible, ValueError)):
            dependency_table(line.replace('native-chat-', 'chat-'))

    def test_css_js(self):
        paths=['./style.css.js','./real.css']
        with self.assertRaisesRegex(Incompatible,'MIXED_END'):
            encode(paths,True)
        self.assertEqual(dependency_table(encode(paths,False)),paths)

    def test_prefix_removed(self):
        self.b.paths=[p.replace('worktree-activation-N','other-N') for p in self.b.paths]
        with self.assertRaisesRegex(ValueError,'worktree-activation'):
            self.analyze(self.b)

    def test_missing_binding(self):
        args=b'(planet,travel,ownerKey,selectChat,null,revisions,null,null,null)'
        for injected in (args.replace(b'selectChat',b'null'),args.replace(b'travel',b'freeName'),
                         args.replace(b'revisions,null',b'revisions,planet'),args[:-6]+b')'):
            altered=self.data.replace(args,injected)
            self.assertNotEqual(altered,self.data)
            self.b.target.write_bytes(altered)
            with self.assertRaises(ValueError):
                self.analyze(self.b,BINDINGS)

    def test_duplicate_anchor(self):
        b=fixture(self.app,transform=lambda s:s.replace('appRail.toolsLabel','appRail.navigationLabel'))
        with self.assertRaises(Incompatible):
            generate(b,BINDINGS)

    def test_call_graph_mutation(self):
        for before,after in [('session.tabs.activate','wrong'),('workspace-missing','gone'),
                             ('reveal:resume','reveal:refusalMapper'),('extract(dispatch','extract(tree')]:
            b=fixture(self.app,transform=lambda s:s.replace(before,after))
            with self.assertRaises(ValueError):
                self.analyze(b)

    def test_missing_dynamic_export_is_rejected_even_when_the_module_exists(self):
        for name in ('reveal','inventory'):
            bad=dict(BINDINGS,**{name:'absentSymbol'})
            self.b.target.write_bytes(generate(self.b,bad)[0])
            with self.assertRaisesRegex(ValueError,'missing dynamic export'):
                self.analyze(self.b,bad)

    def test_missing_paired(self):
        self.b.target.with_name('paired-chat-tab-reply-N327.js').unlink()
        self.b.target.write_bytes(self.data)
        with self.assertRaises(ValueError):
            self.analyze(self.b,BINDINGS)

    def test_auto_upgrade(self):
        with self.ctrl.lock():
            self.ctrl.grant(fixture(self.app,'1.4.326'))
        b=fixture(self.app)
        def check(b,_):
            data,gen=generate(b,self.analyze(b))
            return data,dict(bridgeGen=gen,capabilities={'navigationBridge':True})
        with patch('restore.qualified',return_value=True):
            result=action(self.ctrl,'auto',b.hash,check=check)
            self.assertTrue(result['active'])
            self.assertEqual(self.ctrl.consent()['lastAppliedBuild'],b.build())
            with self.assertRaises(Incompatible):
                action(self.ctrl,'auto',result['hash'],check=check)


@unittest.skipUnless(Path(os.environ.get('BOARD_TEST_APP',APP)).is_dir(),'local Orca not installed')
class LocalReadOnly(unittest.TestCase):
    def test_installed_build(self):
        b=Build(Path(os.environ.get('BOARD_TEST_APP',APP)))
        if b.version=='1.4.326':
            self.assertEqual(sha(b.factory),'6c4916d684d0318127edd20fc6e5efba75dc2a299445b3090bbdea24f25f982b')
            self.assertTrue(b.status().name.startswith('StatusBar-'))
        self.assertEqual(len(b.base),len(b.raw))

    def test_historical_324(self):
        root=Path(os.environ.get('BOARD_HISTORICAL_324',Path.home()/'Documents/备份/Orca/mission-board/1.4.324'))
        samples=list(root.glob('*/App-*.js'))
        if not samples:
            self.skipTest('no historical snapshot')
        for file in samples:
            with self.subTest(snapshot=file.parent.name):
                base=unpack(file.read_bytes())[0]
                self.assertIn(sha(base),(BADGE_RAIL_324[3],BADGE_GROUPED_324[3]))
                self.assertEqual(sha(base.replace(b'preferProjectGrouping:!1',b'preferProjectGrouping:!0')),
                                 BADGE_RAIL_324[3])
