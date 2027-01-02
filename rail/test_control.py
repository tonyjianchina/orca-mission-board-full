import json
from unittest.mock import patch
from fixtures import Fixture, fixture, BINDINGS
from discover import Build, Incompatible, sha
from control import Control, Token, exchange
from preflight import generate, GENERATOR
from restore import audit, action, navigation_predecessors


class Crash(Exception):
    pass


def fail_at(phase):
    def hook(name):
        if name==phase:
            raise Crash()
    return hook


class C1(Fixture):
    def test_navigation_predecessors_require_verified_same_build_chain(self):
        self.install()
        row=self.ctrl.read('ledger')['activeInstall']
        row['capabilities']['ownerWindow']=True
        consent=self.ctrl.consent()
        current=dict(row,beforeHash=row['afterHash'],afterHash='next',bridgeGen='bbbbbbbbbbbb')
        def generations(previous):
            return navigation_predecessors([previous,current],current,consent)
        self.assertEqual(generations(row),[self.gen])
        for change in (dict(verified=False),dict(closed=True),dict(appAsarHash='other'),
                       dict(afterHash='unrelated'),dict(userBaseHash='other'),
                       dict(capabilities=dict(navigationBridge=True)),dict(consentGeneration=-1)):
            self.assertEqual(generations(dict(row,**change)),[])

    def test_once(self):
        self.assertEqual(self.install(),'verified')
        with self.assertRaises(Incompatible):
            self.token.consume()
        self.assertTrue(audit(self.ctrl)['active'])
        self.assertEqual(self.ctrl.consent()['lastRevokedGeneration'],0)
        self.assertNotEqual(self.ctrl.consent()['scope'],'auto-heal-mac')

    def test_revoke_failed_revert_regrant(self):
        self.install()
        with self.assertRaises(Incompatible):
            action(self.ctrl,'revoke-revert','old-hash')
        c=Control(self.app,self.ctrl.root,probe=self.ctrl.probe)
        self.assertEqual(c.consent()['lastRevokedGeneration'],1)
        b=Build(self.app)
        with c.lock():
            self.assertEqual(c.grant(b)['lastRevokedGeneration'],1)
            self.assertFalse(c.active(b))
            self.assertFalse(c.event(b,c.read('ledger')['activeInstall']['installEventId'],True))
        self.assertFalse(audit(c)['active'])
        self.assertEqual(action(c,'revert',b.hash)['state'],'factory')
        self.assertEqual(c.read('transaction')['authorizedCommit']['consentGeneration'],2)

    def test_revoked_old_commit(self):
        with self.assertRaises(Crash):
            self.install(fail_at('swapped'))
        with self.ctrl.lock():
            self.ctrl.revoke()
            self.assertEqual(self.ctrl.recover(),'rolled-back')
            self.ctrl.grant(Build(self.app))
        self.assertFalse(audit(self.ctrl)['active'])

    def sequence(self,last):
        c=self.ctrl
        with c.lock():
            c.grant(self.b)
            self.plugin.update(pluginVersion='1.5.3',installedAt=20,pluginContentHash='new')
            self.assertFalse(c.coordinate(self.b))
            self.assertEqual(c.consent()['pluginVersion'],'1.5.3')
            self.plugin.update(last)
            self.assertFalse(c.coordinate(self.b))
            self.assertTrue(c.consent()['pausedReason'])
            self.assertFalse(c.coordinate(self.b))

    def test_reinstall(self):
        self.sequence(dict(installedAt=30))

    def test_downgrade(self):
        self.sequence(dict(pluginVersion='1.5.2'))

    def test_unknown_continuity(self):
        self.sequence(dict(sourceOrigin=None))

    def test_policy(self):
        for field in ('capabilityHash','machineId','sourceKind','pluginKey','publisher','policyVersion'):
            with self.ctrl.lock():
                self.ctrl.grant(self.b)
                with patch.dict(self.plugin,{field:'changed'}):
                    self.assertFalse(self.ctrl.coordinate(self.b))
                    self.assertTrue(self.ctrl.consent()['pausedReason'])

    def test_no_baseline(self):
        with self.ctrl.lock():
            for key in ('baselineBuild','lastAppliedBuild'):
                c=self.ctrl.grant(self.b)
                c[key]=None
                self.ctrl.save('consent',c)
                self.assertFalse(self.ctrl.coordinate(self.b))
                self.assertTrue(self.ctrl.consent()['pausedReason'])

    def test_high_water(self):
        c=self.ctrl
        with c.lock():
            b=fixture(self.app,'1.4.326')
            c.grant(b)
        # Synthetic older build also includes the companion file.
        self.b=fixture(self.app,'1.4.324')
        self.data,self.gen=generate(self.b,dict(BINDINGS,open=BINDINGS['open'].replace('327','324')))
        self.install()
        self.assertEqual(c.consent()['lastAppliedBuild'],b.build())
        with c.lock():
            self.assertFalse(c.coordinate(fixture(self.app,'1.4.326')))
            self.assertFalse(c.coordinate(fixture(self.app,'1.4.326',lambda s:s+' ')))

    def test_profile_or_disabled_pauses_on_startup(self):
        with self.ctrl.lock():
            self.ctrl.grant(self.b)
            with patch.object(self.ctrl,'probe',side_effect=Incompatible('profile conflict')):
                self.assertFalse(self.ctrl.coordinate(self.b))
                self.assertTrue(self.ctrl.consent()['pausedReason'])
            self.ctrl.grant(self.b)
            (self.ctrl.root/'disabled-v2').touch()
            self.assertFalse(self.ctrl.coordinate(self.b))
            self.assertTrue(self.ctrl.consent()['pausedReason'])

    def test_inflight_revoke(self):
        def check(b,_):
            with self.ctrl.lock():
                self.ctrl.revoke()
            return self.data,dict(bridgeGen=self.gen)
        with patch('restore.qualified',return_value=True), self.assertRaisesRegex(Incompatible,'writeToken'):
            action(self.ctrl,'enable',self.b.hash,dict(confirm=True),check=check)
        self.assertEqual(self.b.target.read_bytes(),self.b.raw)

    def test_missing_history_blocks_usage_but_permits_explicit_restore(self):
        self.install()
        with self.ctrl.lock():
            c=self.ctrl.consent()
            del c['lastRevokedGeneration']
            self.ctrl.save('consent',c)
        self.assertFalse(audit(self.ctrl)['active'])
        self.assertEqual(action(self.ctrl,'revert')['state'],'factory')

    def test_consumed_once(self):
        self.install()
        b=Build(self.app)
        with self.ctrl.lock():
            key=self.ctrl.active(b)['installEventId']
            self.assertTrue(self.ctrl.event(b,key,False))
            self.assertFalse(self.ctrl.event(b,key,False))
            self.assertTrue(self.ctrl.event(b,key,True))
            self.assertTrue(self.ctrl.active(b)['firstLaunchConfirmed'])


class CombinedGrant(Fixture):
    def setUp(self):
        super().setUp()
        qualified=patch('restore.qualified',return_value=True)
        qualified.start()
        self.addCleanup(qualified.stop)
        self.options=dict(confirm=True,generation=0,version=self.b.version,appAsarHash=self.b.asar)

    def check(self,b,_):
        return self.data,dict(bridgeGen=self.gen,capabilities={'navigationBridge':True})

    def enable(self,**changes):
        return action(self.ctrl,'enable-auto',self.b.hash,{**self.options,**changes},check=self.check)

    def install_default(self,check=None):
        return action(self.ctrl,'install-default',self.b.hash,
                      dict(version=self.b.version,appAsarHash=self.b.asar),check=check or self.check)

    def test_default_only_on_clean_install(self):
        self.assertTrue(audit(self.ctrl)['installDefault'])
        installed=self.install_default()
        self.assertTrue(installed['active'])
        self.assertFalse(installed['installDefault'])
        self.assertEqual(self.ctrl.consent()['activation'],'default')
        restored=action(self.ctrl,'revoke-revert',installed['hash'])
        self.assertFalse(restored['installDefault'])
        with self.assertRaises(Incompatible):
            self.install_default()
        self.assertEqual(self.b.target.read_bytes(),self.b.raw)

    def test_default_respects_stop_flag_and_build_only_history(self):
        with self.ctrl.lock():
            stop=self.ctrl.root/'disabled-v2'
            stop.touch()
        with self.assertRaises(Incompatible):
            self.install_default()
        self.assertTrue(stop.exists())
        stop.unlink()
        self.install()
        action(self.ctrl,'revert')
        self.assertFalse(audit(self.ctrl)['installDefault'])

    def test_default_rechecks_identity_and_revocation_after_preflight(self):
        def change_source(build,notify):
            self.plugin['sourceOrigin']='other'
            return self.check(build,notify)
        with self.assertRaises(Incompatible):
            self.install_default(change_source)
        def revoke(build,notify):
            with self.ctrl.lock():
                self.ctrl.revoke()
            return self.check(build,notify)
        with self.assertRaises(Incompatible):
            self.install_default(revoke)
        self.assertEqual(self.b.target.read_bytes(),self.b.raw)
        self.assertEqual(self.ctrl.consent()['scope'],'revoked')

    def test_explicit_bridge_upgrade_preserves_consent(self):
        old=self.enable()
        before=self.ctrl.consent()
        options=dict(confirm=True,generation=old['generation'],upgrade=True)
        def upgrade(**changes):
            return action(self.ctrl,'enable',old['hash'],{**options,**changes},
                          check=lambda b,_:(self.data,dict(bridgeGen=self.gen,
                              capabilities=dict(navigationBridge=True,ownerWindow=True,nativePicker=True,readSync=True))))
        for patch in (dict(generation=-1),dict(clearDisabled=True),dict(confirm=False)):
            with self.assertRaises(Incompatible):
                upgrade(**patch)
        result=upgrade()
        self.assertTrue(result['capabilities']['ownerWindow'])
        self.assertEqual(before,self.ctrl.consent())
        with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
            upgrade()

    def test_drawer_upgrade_never_trades_away_capabilities_or_changes_scope(self):
        self.b=fixture(self.app,'1.4.329')
        self.data,self.gen=generate(self.b,self.analyze(self.b))
        caps=dict(navigationBridge=True,ownerWindow=True,nativePicker=True,readSync=True)
        for file in ['MacOS/Orca','Frameworks/Electron Framework.framework/Electron Framework',
                     '_CodeSignature/CodeResources']:
            path=self.b.contents/file
            path.parent.mkdir(exist_ok=True,parents=True)
            path.write_bytes(b'fixture')
        def checked(features):
            def check(b,_):
                files=[b.status().relative_to(b.root).as_posix()]
                return self.data,dict(bridgeGen=self.gen,capabilities=features,
                    dependencyStamp=b.dependency_stamp(files),dependencyFiles=files,runtimeStamp=b.runtime_stamp())
            return check
        old=action(self.ctrl,'enable-auto',self.b.hash,dict(self.options,version=self.b.version,appAsarHash=self.b.asar),
                   check=checked(dict(caps,nativeChatEmbed=False)))
        prior=self.ctrl.consent()
        opts=dict(confirm=True,generation=old['generation'],upgrade=True)
        def upgrade(**changes):
            return action(self.ctrl,'enable',old['hash'],opts,check=checked(dict(caps,**changes)))
        with self.assertRaises(Incompatible):
            upgrade(nativeChatEmbed=True)
        with patch('restore.drawer_build',return_value=True):
            for change in ({},{'nativeChatEmbed':'yes','nativeChatProbe':1},
                           *[dict(nativeChatEmbed=True,nativeChatProbe=n) for n in (True,1.0,'1',2)],
                           *[dict(nativeChatProbe=1,nativeChatEmbed=True,**{k:False}) for k in caps]):
                with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                    upgrade(**change)
                self.assertEqual(prior,self.ctrl.consent())
            with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                upgrade(nativeChatEmbed=False)
            before=[p.read_bytes() for p in (self.ctrl.root/'ledger.json',self.b.target)]
            negative=upgrade(nativeChatEmbed=False,nativeChatProbe=1,nativeChatReason='component_mismatch')
            self.assertTrue(negative['active'] and negative['backoff'] and negative['permanent'])
            self.assertEqual(before,[p.read_bytes() for p in (self.ctrl.root/'ledger.json',self.b.target)])
            self.assertEqual(prior,self.ctrl.consent())
            with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                upgrade(nativeChatEmbed=True,nativeChatProbe=1)
            action(self.ctrl,'retry')
            result=upgrade(nativeChatEmbed=True,nativeChatProbe=1)
            # An existing 1.7.17 embed must be replaceable, but only by
            # a candidate that also handles the question-only composer.
            with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                upgrade(nativeChatEmbed=True,nativeChatProbe=1)
            question=dict(nativeChatEmbed=True,nativeChatProbe=1,nativeQuestionCard=True)
            with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                upgrade(**question)
            # Simulate the question-capable bridge already installed in 1.7.20.
            action(self.ctrl,'enable',old['hash'],dict(confirm=True),check=checked(dict(caps,**question)))
            for partial in (question,dict(question,nativeLiveAgent=False),dict(question,nativeLiveAgent=1),
                            dict(question,nativeLiveAgent=True,nativeQuestionCard=False)):
                with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                    upgrade(**partial)
            result=upgrade(**question,nativeLiveAgent=True)
            self.assertTrue(result['capabilities']['nativeLiveAgent'])
            self.assertTrue(result['capabilities']['nativeQuestionCard'])
            self.assertTrue(result['capabilities']['nativeChatEmbed'])
            self.assertEqual(prior,self.ctrl.consent())
            with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                upgrade(**question,nativeLiveAgent=True)
            # Even if the version and active renderer match, a replaced
            # dependency invalidates the old receipt without blocking restore.
            self.b.status().write_bytes(b'changed')
            revoked=audit(self.ctrl)
            self.assertFalse(revoked['active'])
            self.assertFalse(revoked['qualified'])
            self.assertEqual(revoked['reason'],'dependency changed')
            self.assertEqual(action(self.ctrl,'revoke-revert',old['hash'])['state'],'factory')

    def test_upgrade_local_reads_once(self):
        def legacy(build,progress):
            return self.data,dict(bridgeGen=self.gen,capabilities=dict(navigationBridge=True,
                ownerWindow=True,nativePicker=True,readSync=False))
        old=action(self.ctrl,'enable-auto',self.b.hash,self.options,check=legacy)
        consent=self.ctrl.consent()
        opts=dict(confirm=True,generation=old['generation'],upgrade=True)
        def fallback(build,progress):
            data,meta=legacy(build,progress)
            meta['capabilities']['readSyncReason']='contract_mismatch'
            return data,meta
        updated=action(self.ctrl,'enable',old['hash'],opts,check=fallback)
        self.assertEqual(updated['capabilities']['readSyncReason'],'contract_mismatch')
        self.assertEqual(self.ctrl.consent(),consent)
        with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
            action(self.ctrl,'enable',updated['hash'],opts,check=fallback)

    def test_combined_default_then_upgrade_and_revoke(self):
        first=self.enable()
        self.assertTrue(first['active'])
        self.assertEqual(first['scope'],'auto-heal-mac')
        self.assertEqual(self.ctrl.consent()['baselineBuild'],self.b.build())
        self.assertFalse(action(self.ctrl,'coordinate')['forward'])
        b=fixture(self.app,'1.4.328')
        self.assertTrue(action(self.ctrl,'coordinate')['forward'])
        def check(build,_):
            data,gen=generate(build,self.analyze(build))
            return data,dict(bridgeGen=gen,capabilities={'navigationBridge':True})
        after=action(self.ctrl,'auto',b.hash,check=check)
        self.assertTrue(after['active'])
        self.assertEqual(self.ctrl.consent()['lastAppliedBuild'],b.build())
        action(self.ctrl,'revoke-revert',after['hash'])
        fixture(self.app,'1.4.329')
        self.assertFalse(action(self.ctrl,'coordinate')['forward'])

    def test_upgrade_needs_current_consent_and_keeps_its_scope(self):
        first=self.enable()
        before=self.ctrl.consent()
        options=dict(self.options,generation=first['generation'],upgrade=True)
        def upgraded(b,_):
            return self.data,dict(bridgeGen=self.gen,capabilities=dict(navigationBridge=True,ownerWindow=True,nativePicker=True,readSync=True))
        def apply(check=upgraded,**changes):
            return action(self.ctrl,'enable',first['hash'],dict(options,**changes),check=check)
        for invalid in [dict(clearDisabled=True),dict(generation=0),dict(confirm=False)]:
            with self.assertRaises(Incompatible):
                apply(**invalid)
        with self.assertRaises(Incompatible):
            apply(check=self.check)
        installed=apply()
        self.assertTrue(installed['capabilities']['nativePicker'])
        self.assertEqual(self.ctrl.consent(),before)
        with self.assertRaises(Incompatible):
            apply()

    def test_new_agent_permission_requires_a_fresh_recovery_grant(self):
        first=self.enable()
        self.plugin.update(pluginVersion='1.7.0',pluginContentHash='new',capabilityHash='agent-read')
        paused=action(self.ctrl,'coordinate')
        self.assertEqual(paused['pausedReason'],'policy changed')
        self.assertFalse(paused['forward'])
        self.assertTrue(paused['active'])
        choice=dict(confirm=True,generation=first['generation'],version=self.b.version,appAsarHash=self.b.asar)
        renewed=action(self.ctrl,'grant',first['hash'],choice)
        self.assertFalse(renewed['pausedReason'])
        self.assertGreater(renewed['generation'],first['generation'])
        self.assertEqual(self.ctrl.consent()['capabilityHash'],'agent-read')
        self.assertEqual(action(self.ctrl,'revoke')['scope'],'revoked')
        self.assertFalse(action(self.ctrl,'coordinate')['forward'])

    def test_single_build_remains_single(self):
        installed=action(self.ctrl,'enable',self.b.hash,dict(confirm=True),check=self.check)
        self.assertTrue(installed['active'])
        self.assertEqual(installed['scope'],'revoked')
        fixture(self.app,'1.4.328')
        self.assertFalse(action(self.ctrl,'coordinate')['forward'])

    def test_no_grant_on_wrong_build_or_stale_confirmation(self):
        for invalid in [dict(confirm=False),dict(version='old'),dict(appAsarHash='changed'),
                        dict(generation=None),dict(generation=False),dict(generation=1)]:
            with self.assertRaises(Incompatible):
                self.enable(**invalid)
        self.assertFalse(self.ctrl.root.exists())

    def test_preflight_or_commit_failure_cannot_grant(self):
        with patch.object(self,'check',side_effect=Incompatible('preflight failed')), self.assertRaises(Incompatible):
            self.enable()
        self.assertFalse(self.ctrl.read('consent'))
        with patch.object(self.ctrl,'commit',return_value='rolled-back'), self.assertRaises(Incompatible):
            self.enable()
        self.assertFalse(self.ctrl.read('consent'))
        self.assertEqual(self.b.target.read_bytes(),self.b.raw)

    def test_revocation_wins_in_flight(self):
        original=self.check
        def revoke(b,notify):
            with self.ctrl.lock():
                self.ctrl.revoke()
            return original(b,notify)
        with patch.object(self,'check',side_effect=revoke), self.assertRaisesRegex(Incompatible,'authorization changed'):
            self.enable()
        self.assertEqual(self.ctrl.consent()['scope'],'revoked')
        self.assertEqual(self.b.target.read_bytes(),self.b.raw)

    def test_lost_grant_requires_fresh_confirmation(self):
        self.enable()
        (self.ctrl.root/'consent.json').unlink()
        info=audit(self.ctrl)
        self.assertFalse(info['active'])
        self.assertEqual(info['scope'],'revoked')
        self.assertEqual(info['generation'],self.ctrl.consent()['generation'])
        with self.assertRaisesRegex(Incompatible,'authorization changed'):
            action(self.ctrl,'enable-auto',info['hash'],self.options,check=self.check)
        fresh=action(self.ctrl,'enable-auto',info['hash'],dict(self.options,generation=info['generation']),check=self.check)
        self.assertTrue(fresh['active'])
        self.assertEqual(fresh['scope'],'auto-heal-mac')

    def test_missing_install_identity_fails_before_swap(self):
        self.plugin['sourceOrigin']=None
        with self.assertRaisesRegex(Incompatible,'continuity unknown'):
            self.enable()
        self.assertFalse(self.ctrl.read('transaction'))
        self.assertFalse(self.ctrl.read('consent'))
        self.assertEqual(self.b.target.read_bytes(),self.b.raw)


class C2(Fixture):
    def interrupted(self,phase):
        with self.assertRaises(Crash):
            self.install(fail_at(phase))
        t=self.ctrl.read('transaction')
        self.stage=self.b.target.with_name(t['stagedName'])
        self.rb=self.b.target.with_name(t['rollbackStagedName'])
        return t

    def twice(self,expected):
        with self.ctrl.lock():
            self.assertEqual(self.ctrl.recover(),expected)
            tx=self.ctrl.read('transaction')
            ledger=self.ctrl.read('ledger')
            target=self.b.target.read_bytes()
            self.assertEqual(self.ctrl.recover(),expected)
            self.assertEqual(self.ctrl.read('transaction'),tx)
            self.assertEqual(self.ctrl.read('ledger'),ledger)
            self.assertEqual(self.b.target.read_bytes(),target)
            self.assertEqual((self.ctrl.root/'backups'/tx['txId']).read_bytes(),self.b.raw)
            self.assertLessEqual(len(ledger.get('records',{})),1)

    def test_prepared_before(self):
        self.interrupted('prepared')
        self.twice('rolled-back')
        self.assertFalse(self.stage.exists())

    def test_prepared_after(self):
        self.interrupted('exchange')
        self.twice('verified')
        self.assertTrue(audit(self.ctrl)['active'])

    def test_prepared_other(self):
        self.interrupted('prepared')
        self.b.target.write_bytes(b'other')
        self.twice('conflict-manual-recovery')

    def test_swapped_before(self):
        self.interrupted('swapped')
        self.rb.write_bytes(self.b.raw)
        exchange(self.rb,self.b.target)
        self.twice('rolled-back')

    def test_swapped_after(self):
        self.interrupted('swapped')
        self.twice('verified')

    def test_swapped_other(self):
        self.interrupted('swapped')
        self.b.target.write_bytes(b'other')
        self.twice('conflict-manual-recovery')

    def test_pending_revoke_revert(self):
        original=self.interrupted('exchange')
        for mode in ('revoke-revert','remove','enable','revert','badges-install','badges-remove'):
            with self.assertRaisesRegex(Incompatible,'pending-recovery'):
                action(self.ctrl,mode)
            self.assertEqual(self.ctrl.read('transaction'),original)
        self.assertEqual(self.ctrl.consent()['lastRevokedGeneration'],2)
        self.twice('rolled-back')

    def test_missing_evidence(self):
        self.interrupted('exchange')
        self.stage.unlink()
        self.twice('conflict-manual-recovery')
        self.assertEqual(self.b.target.read_bytes(),self.data)

    def test_bad_evidence(self):
        self.interrupted('swapped')
        self.stage.write_bytes(b'external')
        self.twice('conflict-manual-recovery')
        self.assertEqual(self.stage.read_bytes(),b'external')

    def rollback(self):
        self.interrupted('swapped')
        with self.ctrl.lock():
            self.ctrl.revoke()
            with self.assertRaises(Crash):
                self.ctrl.recover(fail_at('rollback'))

    def test_rollback_crash(self):
        self.rollback()
        with patch('control.exchange',side_effect=AssertionError):
            self.twice('rolled-back')

    def test_rollback_bad(self):
        self.rollback()
        self.rb.write_bytes(b'wrong')
        self.twice('conflict-manual-recovery')

    def test_rollback_missing(self):
        self.rollback()
        self.rb.unlink()
        self.twice('conflict-manual-recovery')

    def test_ledger_before_baseline(self):
        with self.ctrl.lock():
            self.ctrl.grant(fixture(self.app,'1.4.326'))
        self.b=fixture(self.app)
        t=self.interrupted('ledger')
        self.twice('verified')
        self.assertEqual(self.ctrl.consent()['lastAppliedTxId'],t['txId'])
        self.assertEqual(list(self.ctrl.read('ledger')['records']),[t['txId']])

    def test_before_terminal(self):
        self.interrupted('baseline')
        self.twice('verified')

    def test_revert_after(self):
        self.install()
        b=Build(self.app)
        with self.ctrl.lock():
            token=Token(b,'revert',b.base,0,GENERATOR)
            with self.assertRaises(Crash):
                self.ctrl.commit(b,'revert',b.base,token,GENERATOR,hook=fail_at('swapped'))
            self.assertEqual(self.ctrl.recover(),'verified')
            self.assertEqual(self.ctrl.recover(),'verified')
        self.assertEqual(b.target.read_bytes(),b.base)
        self.assertFalse(self.ctrl.active(Build(self.app)))

    def test_race_after_last_check(self):
        def compete(stage,target):
            target.write_bytes(b'external change')
            exchange(stage,target)
        with patch('control.exchange',side_effect=compete):
            self.assertEqual(self.install(),'conflict-manual-recovery')
        t=self.ctrl.read('transaction')
        self.assertEqual(self.b.target.with_name(t['stagedName']).read_bytes(),b'external change')
        self.twice('conflict-manual-recovery')
        self.assertEqual(self.b.target.read_bytes(),self.data)

    def test_missing_backup_or_target(self):
        self.interrupted('exchange')
        self.b.target.unlink()
        with self.ctrl.lock():
            self.assertEqual(self.ctrl.recover(),'conflict-manual-recovery')
            self.assertFalse(self.b.target.exists())

    def test_forward_receipt_suffices(self):
        self.interrupted('swapped')
        self.stage.unlink()
        self.twice('verified')
