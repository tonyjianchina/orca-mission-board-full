"""Optional real release acceptance. Clone twice, never write to the source."""
from pathlib import Path
import json
import os
import subprocess
import tempfile
import unittest

from control import Control
from discover import APP, BADGE_FILE_324, WORKTREE_FILE_324, Build, companion, sha
from preflight import CHAT_PROBE, HERE, preflight, qualified
from restore import action


@unittest.skipUnless(os.environ.get('BOARD_RUN_ISOLATED_INTEGRATION')=='1','explicit macOS clone test')
class MacClone(unittest.TestCase):
    def test_migration_revoke_restore(self):
        source=Build(Path(os.environ.get('BOARD_TEST_APP',APP)))
        self.assertTrue(qualified(source))
        # A signed release starts clean. A previously customized source may
        # carry grouping alone or a known installation of the old bridge.
        expected=('factory' if source.raw==source.factory else
                  'grouped-base' if source.raw==source.base else 'recorded-installed')
        self.assertEqual(source.classify({}),expected)
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve()
            app=root/'Orca.app'
            subprocess.run(['/bin/cp','-cR',source.app,app],check=True)
            self.assertNotIn(app.resolve(),(source.app,APP))
            lab=Control(app,root/'state',probe=lambda:dict(pluginKey='lab.mission-board',
                pluginVersion=json.loads((HERE.parent/'orca-plugin.json').read_bytes())['version'],
                pluginContentHash='isolated',installedAt=1,machineId='lab',
                publisher='lab',sourceKind='git',sourceOrigin='repo',policyVersion=1,capabilityHash='test'))
            before=action(lab,'audit')
            self.assertEqual(before['state'],expected)
            self.assertEqual(before['hash'],source.hash)
            self.assertFalse(before['active'])
            self.assertFalse(lab.root.exists())
            self.assertTrue(before['installDefault'])
            installed=action(lab,'install-default',before['hash'],dict(panels=['editor'],
                version=before['version'],appAsarHash=before['appAsarHash']))
            self.assertFalse(installed['installDefault'])
            self.assertEqual(lab.consent()['activation'],'default')
            self.assertEqual(installed['scope'],'auto-heal-mac')
            self.assertFalse(action(lab,'coordinate')['forward'])
            self.assertTrue(installed['active'])
            self.assertTrue(installed['capabilities']['ownerWindow'])
            # Explicit test expectations, independent of the host version.
            for feature,env in [('nativePicker','BOARD_EXPECT_PICKER'),('nativeChatEmbed','BOARD_EXPECT_CHAT')]:
                self.assertEqual(installed['capabilities'][feature],os.environ.get(env,'1')=='1',feature)
            self.assertTrue(installed['capabilities']['readSync'],installed['capabilities'])
            self.assertIsNone(installed['capabilities']['readSyncReason'])
            self.assertEqual(installed['staleAtCommit'],['editor'])
            self.assertEqual(installed['capabilities']['nativeChatProbe'],CHAT_PROBE)
            expected_bytes,expected_meta=preflight(source)
            self.assertEqual(installed['hash'],sha(expected_bytes))
            self.assertEqual(installed['bridgeGen'],expected_meta['bridgeGen'])
            self.assertEqual(installed['capabilities'],expected_meta['capabilities'])
            self.assertEqual(Build(app).raw,expected_bytes)
            self.assertEqual(installed['dependencyStamp'],Build(app).dependency_stamp(expected_meta['dependencyFiles']))
            options=dict(event=installed['installEventId'])
            for mode,expected in [('consume',True),('consume',False),('confirm',True),('consume',False)]:
                self.assertEqual(action(lab,mode,options=options)['consumed'],expected)
            self.assertTrue(action(lab,'audit')['firstLaunchConfirmed'])
            # Verify disable-auto keeps target bytes, active sidebar & bridgeGen intact, then re-grant works.
            disabled_auto=action(lab,'disable-auto',options=dict(confirm=True,generation=installed['generation']))
            self.assertTrue(disabled_auto['active'])
            self.assertEqual(disabled_auto['scope'],'revoked')
            self.assertEqual(disabled_auto['bridgeGen'],installed['bridgeGen'])
            self.assertEqual(disabled_auto['installEventId'],installed['installEventId'])
            self.assertEqual(Build(app).raw,expected_bytes)
            regranted=action(lab,'grant',disabled_auto['hash'],dict(confirm=True,generation=disabled_auto['generation'],
                version=disabled_auto['version'],appAsarHash=disabled_auto['appAsarHash']))
            self.assertTrue(regranted['active'] and regranted['scope']=='auto-heal-mac')
            self.assertEqual(regranted['bridgeGen'],installed['bridgeGen'])
            restored=action(lab,'revoke-revert',installed['hash'])
            self.assertEqual(restored['state'],'factory' if source.base==source.factory else 'grouped-base')
            self.assertFalse(restored['active'])
            self.assertFalse(restored['installDefault'])
            self.assertEqual(restored['scope'],'revoked')
            reverted=Build(app)
            self.assertEqual(reverted.raw,source.base)
            self.assertEqual(reverted.factory,source.factory)
            # Reversion keeps independent customizations. Verify they survived
            # byte-for-byte before normalizing the disposable clone for codesign.
            if source.version=='1.4.324':
                for name in (BADGE_FILE_324,WORKTREE_FILE_324):
                    path=reverted.target.with_name(name)
                    data=path.read_bytes()
                    self.assertEqual(data,source.target.with_name(name).read_bytes())
                    factory=companion(data,reverted.meta(path),name)
                    if data!=factory:
                        path.write_bytes(factory)
            if reverted.raw!=reverted.factory:
                reverted.target.write_bytes(reverted.factory)
            subprocess.run(['/usr/bin/codesign','--verify','--strict',app],check=True)
            source.check()
            self.assertEqual(source.target.read_bytes(),source.raw)
