"""Optional real release acceptance. Clone twice, never write to the source."""
from pathlib import Path
import json
import os
import subprocess
import tempfile
import unittest

from control import Control
from discover import APP, BADGE_FILE_324, WORKTREE_FILE_324, Build, companion, sha
from preflight import GENERATOR, HERE, RESULTS, qualified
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
            self.assertEqual(installed['capabilities']['nativePicker'],source.version in ('1.4.326','1.4.327','1.4.328'))
            self.assertEqual(installed['capabilities']['nativeChatEmbed'],source.version=='1.4.328')
            self.assertTrue(installed['capabilities']['readSync'],installed['capabilities'])
            self.assertIsNone(installed['capabilities']['readSyncReason'])
            self.assertEqual(installed['staleAtCommit'],['editor'])
            evidence=json.loads((HERE/'qualified-runtimes.json').read_bytes())
            # One runtime can cover multiple verified builds and grouping preferences.
            matches=[r for runtime in evidence if runtime['electronVersion']==source.electron
                     and runtime['generatorVersion']==GENERATOR
                     for r in [runtime,*runtime.get('additionalBuilds',[])]
                     if r['orcaVersion']==source.version and r['appAsarHash']==source.asar
                     and r['userBaseHash']==sha(source.base)]
            self.assertEqual(len(matches),1,'expected one loader result for the exact build and grouping')
            row=matches[0]
            for key in RESULTS:
                self.assertEqual(row[key],'pass')
            self.assertEqual(installed['hash'],row['candidateDigest'])
            self.assertEqual(installed['bridgeGen'],row['bridgeGen'])
            options=dict(event=installed['installEventId'])
            for mode,expected in [('consume',True),('consume',False),('confirm',True),('consume',False)]:
                self.assertEqual(action(lab,mode,options=options)['consumed'],expected)
            self.assertTrue(action(lab,'audit')['firstLaunchConfirmed'])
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
