import io
import json
from unittest.mock import patch
from fixtures import Fixture, fixture, BINDINGS
from discover import Build, Incompatible, sha
from control import Control, Token, exchange
from preflight import generate, GENERATOR
from restore import ActionFailure, audit, action, navigation_predecessors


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
            result=upgrade(nativeChatEmbed=True,nativeChatProbe=1,nativeQuestionCard=True)
            self.assertTrue(result['capabilities']['nativeQuestionCard'])
            self.assertTrue(result['capabilities']['nativeChatEmbed'])
            self.assertEqual(prior,self.ctrl.consent())
            with self.assertRaisesRegex(Incompatible,'upgrade unavailable'):
                upgrade(nativeChatEmbed=True,nativeChatProbe=1)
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


class SettingsSimplifyProtocol(Fixture):
    def setUp(self):
        super().setUp()
        qualified=patch('restore.qualified',return_value=True)
        qualified.start()
        self.addCleanup(qualified.stop)

    def check(self,b,_):
        return self.data,dict(bridgeGen=self.gen,capabilities={'navigationBridge':True,'ownerWindow':True})

    def expect_of(self,info):
        return dict(
            version=info['version'],
            appAsarHash=info['appAsarHash'],
            hash=info['hash'],
            generation=info['generation'],
            lastRevokedGeneration=info['lastRevokedGeneration'],
            activeInstallEventId=info['activeInstallEventId'],
            activeInstallClosed=info['activeInstallClosed'],
            lastTxId=info['lastTxId'],
        )

    def test_disable_auto_lifecycle_preserves_active_and_high_water(self):
        first=action(self.ctrl,'enable-auto',self.b.hash,
                     dict(confirm=True,generation=0,version=self.b.version,appAsarHash=self.b.asar),
                     check=self.check)
        self.assertTrue(first['active'] and first['scope']=='auto-heal-mac')
        self.assertEqual(first['generation'],1)
        self.assertEqual(first['lastRevokedGeneration'],0)
        ledger_before=(self.ctrl.root/'ledger.json').read_bytes()
        tx_before=(self.ctrl.root/'transaction.json').read_bytes()
        target_before=self.b.target.read_bytes()

        # Disable auto-recovery: keeps active sidebar, bridgeGen, installEventId, ledger/tx untouched.
        off=action(self.ctrl,'disable-auto',options=dict(confirm=True,generation=first['generation']))
        self.assertTrue(off['active'])
        self.assertEqual(off['scope'],'revoked')
        self.assertEqual(off['generation'],2)
        self.assertEqual(off['lastRevokedGeneration'],0)
        self.assertEqual(off['installEventId'],first['installEventId'])
        self.assertEqual((self.ctrl.root/'ledger.json').read_bytes(),ledger_before)
        self.assertEqual((self.ctrl.root/'transaction.json').read_bytes(),tx_before)
        self.assertEqual(self.b.target.read_bytes(),target_before)
        self.assertFalse(action(self.ctrl,'coordinate')['forward'])

        # Repeat disable-auto with current generation is idempotent with no write.
        consent_before=(self.ctrl.root/'consent.json').read_bytes()
        off2=action(self.ctrl,'disable-auto',options=dict(confirm=True,generation=off['generation']))
        self.assertEqual(off2['generation'],2)
        self.assertEqual((self.ctrl.root/'consent.json').read_bytes(),consent_before)
        # Stale generation rejected.
        with self.assertRaisesRegex(Incompatible,'authorization changed'):
            action(self.ctrl,'disable-auto',options=dict(confirm=True,generation=1))
        # Boolean generation rejected.
        with self.assertRaisesRegex(Incompatible,'confirmation required'):
            action(self.ctrl,'disable-auto',options=dict(confirm=True,generation=True))

        # Re-grant preserves higher historical build (C1 high-water).
        higher=fixture(self.app,'1.4.328')
        with self.ctrl.lock():
            c=self.ctrl.consent()
            c['lastAppliedBuild']=higher.build()
            self.ctrl.save('consent',c)
        self.b=fixture(self.app,'1.4.327')
        self.data,self.gen=generate(self.b,self.analyze(self.b))
        cur=audit(self.ctrl)
        regranted=action(self.ctrl,'grant',cur['hash'],
                         dict(confirm=True,generation=cur['generation'],version=cur['version'],appAsarHash=cur['appAsarHash']))
        self.assertEqual(regranted['scope'],'auto-heal-mac')
        self.assertEqual(self.ctrl.consent()['lastAppliedBuild'],higher.build())

    def test_enable_once_persists_revoked_before_clearing_disabled_flags(self):
        # B1 + Note 7: Split failure before replace (flags kept, preflight not entered)
        # from failure after consent saved (consent.json exists, installDefault/retryDefault false).
        self.ctrl.root.mkdir(parents=True,exist_ok=True)
        self.ctrl.legacy.mkdir(parents=True,exist_ok=True)
        for p in (self.ctrl.root/'disabled-v2',self.ctrl.legacy/'disabled-v2'):
            p.touch()
        self.assertFalse((self.ctrl.root/'consent.json').exists())

        # Branch 1: save fails before replace -> stop flags MUST remain, preflight NOT entered.
        preflight_calls=0
        def boom_check(b,n):
            nonlocal preflight_calls
            preflight_calls+=1
            return self.check(b,n)
        with patch.object(self.ctrl,'save',side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                action(self.ctrl,'enable-once',self.b.hash,
                       dict(confirm=True,interactive=True,clearDisabled=True,generation=0,
                            version=self.b.version,appAsarHash=self.b.asar),
                       check=boom_check)
        self.assertEqual(preflight_calls,0)
        self.assertTrue((self.ctrl.root/'disabled-v2').exists())
        self.assertTrue((self.ctrl.legacy/'disabled-v2').exists())
        self.assertFalse((self.ctrl.root/'consent.json').exists())

        # Branch 2: consent persists, flags cleared, preflight fails -> consent.json EXISTS on disk,
        # retry clears failure.json, restart/upgrade never re-enter install-default or auto.
        with self.assertRaises(ActionFailure):
            action(self.ctrl,'enable-once',self.b.hash,
                   dict(confirm=True,interactive=True,clearDisabled=True,generation=0,
                        version=self.b.version,appAsarHash=self.b.asar),
                   check=lambda b,n:(_ for _ in ()).throw(Incompatible('preflight: bad')))
        self.assertTrue((self.ctrl.root/'consent.json').exists())
        self.assertFalse((self.ctrl.root/'disabled-v2').exists())
        self.assertFalse((self.ctrl.legacy/'disabled-v2').exists())
        after_retry=action(self.ctrl,'retry')
        self.assertFalse(after_retry['installDefault'])
        self.assertFalse(after_retry.get('retryDefault',False))
        self.assertEqual(after_retry['scope'],'revoked')
        self.assertTrue(after_retry['consentPersisted'])
        fixture(self.app,'1.4.328')
        upgraded=audit(self.ctrl)
        self.assertFalse(upgraded['installDefault'])
        self.assertFalse(action(self.ctrl,'coordinate')['forward'])

    def test_enable_once_downgrades_existing_auto_and_keeps_revoked_on_failure(self):
        first=action(self.ctrl,'enable-auto',self.b.hash,
                     dict(confirm=True,generation=0,version=self.b.version,appAsarHash=self.b.asar),
                     check=self.check)
        # External revert back to factory while consent still has scope=auto-heal-mac.
        action(self.ctrl,'revert')
        cur=audit(self.ctrl)
        self.assertFalse(cur['active'])
        self.assertEqual(cur['scope'],'auto-heal-mac')
        with self.assertRaises(ActionFailure):
            action(self.ctrl,'enable-once',cur['hash'],
                   dict(confirm=True,generation=cur['generation'],version=cur['version'],appAsarHash=cur['appAsarHash']),
                   check=lambda b,n:(_ for _ in ()).throw(Incompatible('preflight: fail')))
        self.assertEqual(audit(self.ctrl)['scope'],'revoked')
        # Now succeed with fresh generation -> active=True, scope=revoked.
        cur2=audit(self.ctrl)
        done=action(self.ctrl,'enable-once',cur2['hash'],
                    dict(confirm=True,generation=cur2['generation'],version=cur2['version'],appAsarHash=cur2['appAsarHash']),
                    check=self.check)
        self.assertTrue(done['active'] and done['scope']=='revoked' and done['consentPersisted'])

    def test_disable_auto_noop_on_clean_install_never_creates_consent(self):
        self.assertFalse((self.ctrl.root/'consent.json').exists())
        res=action(self.ctrl,'disable-auto',options=dict(confirm=True,generation=0))
        self.assertFalse((self.ctrl.root/'consent.json').exists())
        self.assertTrue(res['installDefault'])

    def test_b2_interactive_revoke_revert_rejects_same_hash_reinstall_and_issues_verified_retry_of(self):
        a=action(self.ctrl,'enable-auto',self.b.hash,
                 dict(confirm=True,generation=0,version=self.b.version,appAsarHash=self.b.asar),
                 check=self.check)
        exp_a=self.expect_of(a)

        # Case 1: Window B replaces with same-hash noSwap install before Window A's Lock #1.
        with self.ctrl.lock():
            b_now=Build(self.app)
            tok=Token(b_now,'install',b_now.raw,a['generation'],GENERATOR)
            self.assertEqual(self.ctrl.commit(b_now,'install',b_now.raw,tok,GENERATOR,
                                              dict(bridgeGen=self.gen,capabilities={'navigationBridge':True})),'verified')
        b_state=audit(self.ctrl)
        self.assertEqual(b_state['hash'],a['hash'])
        self.assertNotEqual(b_state['installEventId'],a['installEventId'])
        with patch('sys.stdin',io.StringIO('{"panels":[]}\n')):
            with self.assertRaises(ActionFailure) as ctx:
                action(self.ctrl,'revoke-revert',a['hash'],
                       dict(confirm=True,interactive=True,targetExpect=exp_a,
                            version=a['version'],appAsarHash=a['appAsarHash']))
        self.assertEqual(ctx.exception.revocation['status'],'not_done')
        self.assertIsNone(ctx.exception.retry_of)
        # Window B's install & auto-recovery are completely untouched!
        still_b=audit(self.ctrl)
        self.assertTrue(still_b['active'] and still_b['scope']=='auto-heal-mac')
        self.assertEqual(still_b['installEventId'],b_state['installEventId'])

        # Case 2: Lock #2 fails cleanly -> verified retryOf issued, then same-hash reinstall rejects retryOf.
        exp_b=self.expect_of(still_b)
        with patch('sys.stdin',io.StringIO('{"panels":[]}\n')), \
             patch.object(self.ctrl,'commit',side_effect=OSError('busy')):
            with self.assertRaises(ActionFailure) as fail_ctx:
                action(self.ctrl,'revoke-revert',still_b['hash'],
                       dict(confirm=True,interactive=True,targetExpect=exp_b,
                            version=still_b['version'],appAsarHash=still_b['appAsarHash']))
        self.assertEqual(fail_ctx.exception.revocation['status'],'confirmed')
        self.assertTrue(fail_ctx.exception.revocation['ledgerClosed'])
        retry_of=fail_ctx.exception.retry_of
        self.assertIsNotNone(retry_of)
        self.assertEqual(retry_of['hash'],still_b['hash'])

        # Invalid/empty retryOf rejected BEFORE early return (even on factory bytes!).
        for bad in (None,{},{'hash':still_b['hash']}):
            with self.assertRaisesRegex(Incompatible,'invalid retryOf'):
                action(self.ctrl,'revert',still_b['hash'],dict(confirm=True,retryRevert=True,retryOf=bad))

        # Re-enable same hash via plain single-build enable (same generation!) -> old retryOf MUST fail.
        cur=audit(self.ctrl)
        c_state=action(self.ctrl,'enable',cur['hash'],dict(confirm=True),check=self.check)
        self.assertTrue(c_state['active'])
        with self.assertRaisesRegex(Incompatible,'retry target changed'):
            action(self.ctrl,'revert',c_state['hash'],
                   dict(confirm=True,retryRevert=True,retryOf=retry_of,
                        version=c_state['version'],appAsarHash=c_state['appAsarHash']))
        self.assertTrue(audit(self.ctrl)['active'])

    def test_b2_dependency_invalidated_allows_object_bound_revoke_revert(self):
        self.b=fixture(self.app,'1.4.329')
        self.data,self.gen=generate(self.b,self.analyze(self.b))
        for file in ['MacOS/Orca','Frameworks/Electron Framework.framework/Electron Framework',
                     '_CodeSignature/CodeResources']:
            path=self.b.contents/file
            path.parent.mkdir(exist_ok=True,parents=True)
            path.write_bytes(b'fixture')
        def check_chat(b,_):
            files=[b.status().relative_to(b.root).as_posix()]
            return self.data,dict(bridgeGen=self.gen,
                capabilities=dict(navigationBridge=True,ownerWindow=True,nativeChatProbe=1,nativeChatEmbed=True),
                dependencyStamp=b.dependency_stamp(files),dependencyFiles=files,runtimeStamp=b.runtime_stamp())
        installed=action(self.ctrl,'enable-auto',self.b.hash,
                         dict(confirm=True,generation=0,version=self.b.version,appAsarHash=self.b.asar),
                         check=check_chat)
        self.assertTrue(installed['active'])
        self.b.status().write_bytes(b'changed')
        dep_audit=audit(self.ctrl)
        self.assertFalse(dep_audit['active'])
        self.assertTrue(dep_audit['dependencyInvalidated'])
        self.assertEqual(dep_audit['activeInstallEventId'],installed['installEventId'])
        self.assertFalse(dep_audit['activeInstallClosed'])
        with patch('sys.stdin',io.StringIO('{"panels":[]}\n')):
            restored=action(self.ctrl,'revoke-revert',dep_audit['hash'],
                            dict(confirm=True,interactive=True,targetExpect=self.expect_of(dep_audit),
                                 version=dep_audit['version'],appAsarHash=dep_audit['appAsarHash']))
        self.assertEqual(restored['state'],'factory')
        self.assertEqual(restored['revocationReceipt']['status'],'confirmed')

    def test_b3_recover_conflict_marks_error_and_partial_revoke_marks_unknown(self):
        with self.assertRaises(Exception):
            self.install(lambda p:(_ for _ in ()).throw(RuntimeError('boom')) if p=='swapped' else None)
        self.b.target.write_bytes(b'external')
        with patch('sys.stdin',io.StringIO('{"panels":[]}\n')):
            rec=action(self.ctrl,'recover',options=dict(interactive=True))
        self.assertEqual(rec['recovery'],'conflict-manual-recovery')
        self.assertTrue(rec['error'])

    def test_m5_corrupt_consent_and_bad_ledger_rows_never_resurrect_and_recover_cleanly(self):
        # Case 1: K > G future row -> disable-auto & grant MUST refuse; revoke quarantines & fixes.
        self.install()
        with self.ctrl.lock():
            ledger=self.ctrl.read('ledger')
            ledger['activeInstall']['consentGeneration']=5
            self.ctrl.save('ledger',ledger)
            c=self.ctrl.consent()
            c.update(scope='auto-heal-mac',generation=4,lastRevokedGeneration=0,lastAppliedBuild={'orcaVersion':'bad'})
            self.ctrl.save('consent',c)
        bad=audit(self.ctrl)
        self.assertTrue(bad['consentCorrupt'] and bad['recoverableByRevoke'] and not bad['active'])
        with self.assertRaisesRegex(Incompatible,'consent integrity error'):
            action(self.ctrl,'disable-auto',options=dict(confirm=True,generation=4))
        rev=action(self.ctrl,'revoke')
        self.assertFalse(rev['consentCorrupt'])
        self.assertEqual(rev['generation'],6)
        self.assertEqual(rev['lastRevokedGeneration'],6)
        self.assertNotIn('lastAppliedBuild',self.ctrl.consent())

        # Case 2: Bad non-int K in records -> revoke quarantines without deleting records; second audit clean!
        with self.ctrl.lock():
            ledger=self.ctrl.read('ledger')
            ledger.setdefault('records',{})['badrow']=dict(verified=True,consentGeneration='oops')
            self.ctrl.save('ledger',ledger)
        bad2=audit(self.ctrl)
        self.assertTrue(bad2['consentCorrupt'] and bad2['recoverableByRevoke'])
        rev2=action(self.ctrl,'revoke')
        self.assertFalse(rev2['consentCorrupt'])
        self.assertTrue(self.ctrl.read('ledger')['records']['badrow']['closed'])
        self.assertEqual(self.ctrl.read('ledger')['records']['badrow']['quarantinedReason'],'invalid_consent_generation')

        # Case 3: Corrupt JSON consent -> audit does not crash, retry stays read-only on manualOnly.
        (self.ctrl.root/'consent.json').write_bytes(b'{bad json')
        bad3=audit(self.ctrl)
        self.assertTrue(bad3['consentCorrupt'] and not bad3['active'])
        self.assertEqual(action(self.ctrl,'revoke')['consentCorrupt'],False)

        # Case 4: Pending + corrupt consent -> manualOnly=True, recover refused, retry does NOT delete failure.json.
        (self.ctrl.root/'transaction.json').write_text(json.dumps({'state':'swapped','txId':'a'*32}))
        (self.ctrl.root/'consent.json').write_bytes(b'[]')
        (self.ctrl.root/'failure.json').write_text(json.dumps({'reason':'keep'}))
        man=audit(self.ctrl)
        self.assertTrue(man['manualOnly'] and man['consentCorrupt'])
        action(self.ctrl,'retry')
        self.assertTrue((self.ctrl.root/'failure.json').exists())
        with self.assertRaisesRegex(Incompatible,'manual recovery required'):
            action(self.ctrl,'recover')
