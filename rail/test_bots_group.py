"""Tests for rail/bots_group.py: Bots sidebar host grouping patch.

All mutations stay inside a TemporaryDirectory; the installed Orca.app is never
touched.  The fixture app mimics the real build: an ASAR manifest entry for the
lazy chunk plus the chunk itself, with the exact anchor strings the generator
rewrites.  A separate Node check exercises the payload logic (grouping order,
pinned block, offline hosts, labels, folders fallback).
"""
import json
import os
import plistlib
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

import bots_group as bg
from discover import sha, dependency_table

HERE = Path(__file__).resolve().parent
NODE = shutil.which('node') or '/opt/homebrew/bin/node'

import hashlib as _hashlib
_DEPS_NAMES = (['rolldown-runtime-X', 'other-chunk-X'] +
               ['workspace-runtime-worktree-terminal-%03d-{}-X'.format(_hashlib.sha1(str(i).encode()).hexdigest()[:20]) % i
                for i in range(160)])
DEPS_LINE = ('const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f='
             + json.dumps(['./' + n + '.js' for n in _DEPS_NAMES], separators=(',', ':'))
             + ')))=>i.map(i=>d[i]);')

PSEUDO_BUNDLE = DEPS_LINE + '\n' + (
    'import{o as e}from"./rolldown-runtime-X.js";'
    'var $=jsxRuntime,q=React;'
    'function o2(e){let{id:t}=e;return t}'
    'function m9(e){return e}'
    'function r3(e,t,n,r,i){return e}'
    'function p9(e){let t=cache();'
    'let me=r3(L,k,D,x,re);'
    'let et=me.rows;'
    'return jsx("div",{children:[et.length>0?jsx(mx,{gapBefore:me.topCount,'
    'renderEntry:(e,t,r,i)=>{if(e.kind===`folder`)return jsx(gv,{row:e});'
    'return d($.jsx(d9,{fallback:r,recoveryEnabled:de,...f}))}}):null,ne.map(m9)]})}'
    'export{p9 as SidebarBotsSectionContent};'
    # Slack so the equal-length payload fits a small fixture (the real chunk
    # reclaims ~5 KB by compacting its 520-entry dependency table).
    ';var filler="' + ('x' * 16000) + '";'
)


def make_app(root, version='9.9.9', text=PSEUDO_BUNDLE):
    app = root / 'Orca.app'
    contents = app / 'Contents'
    resources = contents / 'Resources'
    assets = resources / 'app.asar.unpacked/out/renderer/assets'
    assets.mkdir(parents=True, exist_ok=True)
    (contents / 'Info.plist').write_bytes(plistlib.dumps(dict(
        CFBundleShortVersionString=version, CFBundleIdentifier='com.stablyai.orca')))
    data = text.encode()
    (assets / 'SidebarBotsSectionContent-TEST.js').write_bytes(data)
    tree = {'files': {'out': {'files': {'renderer': {'files': {'assets': {'files': {
        'SidebarBotsSectionContent-TEST.js': dict(
            size=len(data), unpacked=True,
            integrity=dict(algorithm='SHA256', hash=sha(data)))}}}}}}}}
    header = json.dumps(tree).encode()
    padded = header + b'\0' * (-len(header) % 4)
    (resources / 'app.asar').write_bytes(
        struct.pack('<4I', 4, len(padded) + 8, len(padded) + 4, len(header)) + padded)
    return app


class BotsGroupFixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.app = make_app(self.root)
        self.assets = bg.assets_dir(self.app)
        self.target = self.assets / 'SidebarBotsSectionContent-TEST.js'
        # fixture apps keep state/backups next to themselves (never the real home)
        self.state = self.root / 'bots-host-state'
        self.backups = self.root / 'bots-host-backups'


class Generation(BotsGroupFixture):
    def test_generate_same_length_and_roundtrip(self):
        raw = self.target.read_bytes()
        patched = bg.generate(raw)
        self.assertEqual(len(patched), len(raw))
        self.assertNotEqual(patched, raw)
        self.assertIn(bg.START.encode(), patched)
        self.assertTrue(patched.endswith((bg.END + ' ').encode()) or patched.endswith(bg.END.encode()))
        base = bg.strip_patch(patched, {'size': len(raw)})
        self.assertEqual(base, raw)

    def test_generate_includes_edits_once(self):
        raw = self.target.read_bytes()
        patched = bg.generate(raw).decode()
        self.assertEqual(patched.count('__mbWrap((e,t,r,i)=>{'), 1)
        self.assertEqual(patched.count('},$,F,S)}):null'), 1)
        self.assertEqual(patched.count('__mbGroup(r3(L,k,D,x,re),tl(),at(`workspaceHostOrder`)'), 1)
        self.assertEqual(patched.count('\nme=r3(L,k,D,x,re)'), 0)
        # dependency table still parses to the same paths
        paths = dependency_table(patched.split('\n', 1)[0])
        self.assertEqual(paths, ['./' + n + '.js' for n in _DEPS_NAMES])

    def test_generate_is_idempotent(self):
        raw = self.target.read_bytes()
        once = bg.generate(raw)
        twice = bg.generate(once)
        self.assertEqual(once, twice)

    def test_missing_anchor_is_rejected(self):
        broken = PSEUDO_BUNDLE.replace('me=r3(L,k,D,x,re)', 'me=other(L,k,D,x,re)')
        self.target.write_bytes(broken.encode())
        with self.assertRaises(bg.PatchError):
            bg.generate(broken.encode())

    def test_syntax_check(self):
        if not Path(NODE).exists():
            self.skipTest('node missing')
        raw = self.target.read_bytes()
        patched = bg.generate(raw)
        bg.verify_syntax(patched)


class InstallFlow(BotsGroupFixture):
    def test_install_backup_ledger_and_revert(self):
        raw = self.target.read_bytes()
        result = bg.install(self.app)
        self.assertTrue(result['ok'])
        patched = self.target.read_bytes()
        self.assertEqual(sha(patched), result['after'])
        self.assertNotEqual(patched, raw)
        self.assertTrue(Path(result['backup']).is_file())
        self.assertEqual(Path(result['backup']).read_bytes(), raw)
        ledger = json.loads((self.state / 'ledger.json').read_bytes())
        row = ledger['records']['SidebarBotsSectionContent-TEST.js']
        self.assertEqual(row['before'], sha(raw))
        self.assertEqual(row['after'], sha(patched))
        self.assertEqual(row['baseHash'], sha(raw))
        st = bg.status(self.app)
        self.assertEqual(st['state'], 'installed')
        reverted = bg.revert(self.app)
        self.assertTrue(reverted['ok'])
        self.assertEqual(self.target.read_bytes(), raw)
        self.assertEqual(bg.status(self.app)['state'], 'factory')
        # installing again after revert works
        self.assertTrue(bg.install(self.app)['ok'])
        self.assertTrue(bg.is_patched(self.target.read_bytes()))

    def test_repatch_upgrades_stale_patch_without_touching_original_backup(self):
        raw = self.target.read_bytes()
        first = bg.install(self.app)
        backup_path = Path(first['backup'])
        backup_bytes = backup_path.read_bytes()
        # simulate an older payload: same edits, different payload body
        current = self.target.read_bytes()
        stale = current.replace(b'data-bot-host-group', b'data-bot-host-grouq')
        self.assertNotEqual(stale, current)
        self.assertEqual(len(stale), len(current))   # same length as the manifest entry
        self.target.write_bytes(stale)
        result = bg.install(self.app)
        self.assertTrue(result.get('repatch'))
        self.assertEqual(Path(result['backup']), backup_path)
        self.assertEqual(backup_path.read_bytes(), backup_bytes)   # original backup untouched
        patched = self.target.read_bytes()
        self.assertIn(b'data-bot-host-group', patched)
        self.assertNotIn(b'data-bot-host-grouq', patched)
        self.assertNotEqual(sha(patched), sha(stale))
        self.assertEqual(bg.strip_patch(patched, {'size': len(raw)}), raw)
        self.assertTrue(bg.revert(self.app)['ok'])
        self.assertEqual(self.target.read_bytes(), raw)

    def test_install_twice_is_noop(self):
        first = bg.install(self.app)
        second = bg.install(self.app)
        self.assertTrue(second.get('already'))
        self.assertEqual(sha(self.target.read_bytes()), first['after'])

    def test_install_rejects_manifest_mismatch(self):
        self.target.write_bytes(self.target.read_bytes() + b' ')
        with self.assertRaises(bg.PatchError):
            bg.install(self.app)
        # untouched after refusal
        self.assertEqual(self.target.read_bytes()[-1:], b' ')

    def test_revert_when_factory_is_noop(self):
        raw = self.target.read_bytes()
        result = bg.revert(self.app)
        self.assertTrue(result.get('already'))
        self.assertEqual(self.target.read_bytes(), raw)

    def test_status_reports_factory_before_install(self):
        st = bg.status(self.app)
        self.assertEqual(st['state'], 'factory')
        self.assertFalse(st['patched'])


class PayloadLogic(unittest.TestCase):
    """Exercise the injected JS logic with node (no React needed)."""

    def run_node(self, script):
        if not Path(NODE).exists():
            self.skipTest('node missing')
        result = subprocess.run([NODE, '--input-type=module', '-e', script],
                                capture_output=True, text=True, timeout=30,
                                cwd=str(HERE))
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])
        return result.stdout

    def test_grouping_order_pinned_and_offline(self):
        script = r"""
import fs from 'node:fs'; import vm from 'node:vm';
const src=fs.readFileSync('bots_group_payload.js','utf8');
const ctx={}; vm.createContext(ctx);
vm.runInContext(src+'\nthis.mbGroup=__mbGroup;this.mbWrap=__mbWrap;this.getState=()=>__mbHostState;',ctx);
const FRAG=Symbol('react.fragment');
const jsx={jsx:(type,props)=>props===undefined?{type}:({type,props}),jsxs:(type,props)=>props===undefined?{type}:({type,props}),Fragment:FRAG};
const clsx=(...a)=>a.filter(Boolean).join(' ');
const row=(id,host,name)=>({id,kind:'bot',bot:{id,name,hostId:host},home:{id:'h'+id}});
const rows=[row('p1','local','P'),row('a1','local','A1'),row('b1','runtime:air','B1'),
 row('c1','ssh:office','C1'),row('a2','local','A2'),row('b2','runtime:air','B2'),
 row('d1','runtime:gone','D1')];
const me={rows,topCount:1};
const opts=[{id:'local',label:'此电脑'},{id:'runtime:air',label:'家里 Mac Air'},
 {id:'ssh:office',label:'公司 Mac Air'}];
const t=(k,fb)=>k.includes('thisComputer')?'This Computer':fb;
const out=ctx.mbGroup(me,{hostOptions:opts},['runtime:air','local','ssh:office'],new Map(),[],new Map(),t);
const order=out.rows.map(r=>r.id).join(',');
const heads=[...ctx.getState().heads.entries()].map(([k,v])=>k+':'+v.label).join('|');
const wrap=ctx.mbWrap((e)=>({type:'Row',id:e.id}),jsx,clsx);
const headerOf=id=>{const el=wrap(out.rows.find(r=>r.id===id),0,null,null);return el.type===FRAG?el.props.children[0].props.children.props.children:null};
console.log(JSON.stringify({order,heads,headerB1:headerOf('b1'),headerA1:headerOf('a1'),
 headerA2:headerOf('a2'),headerD1:headerOf('d1'),headerP1:headerOf('p1'),
 groups:out.hostGroups}));
"""
        out = json.loads(self.run_node(script))
        # pinned block stays first, then host order: runtime:air, local, ssh:office, unknown last
        self.assertEqual(out['order'], 'p1,b1,b2,a1,a2,c1,d1')
        self.assertIn('b1:家里 Mac Air', out['heads'])
        self.assertIn('a1:此电脑', out['heads'])
        self.assertIn('c1:公司 Mac Air', out['heads'])
        # offline host (no label in options) keeps its group with a fallback label
        self.assertEqual(out['headerB1'], '家里 Mac Air')
        self.assertEqual(out['headerA1'], '此电脑')
        self.assertIsNone(out['headerA2'], 'only the first row of a group carries the header')
        self.assertEqual(out['headerD1'], 'gone')
        self.assertIsNone(out['headerP1'], 'pinned rows keep the existing pinned section')
        self.assertEqual(out['groups'], ['runtime:air', 'local', 'ssh:office', 'runtime:gone'])

    def test_wrapper_uses_jsx_runtime_object_not_callable(self):
        """Regression: Orca's `$` is the jsx-runtime object ({jsx,jsxs,Fragment}).

        Calling it as a function threw `TypeError: jsx is not a function` inside
        __mbHostHeader in the real renderer.  The wrapper must call rt.jsx(...)
        and rt.jsxs(rt.Fragment, ...) like the bundle does.
        """
        script = r"""
import fs from 'node:fs'; import vm from 'node:vm';
const src=fs.readFileSync('bots_group_payload.js','utf8');
const ctx={}; vm.createContext(ctx);
vm.runInContext(src+'\nthis.mbGroup=__mbGroup;this.mbWrap=__mbWrap;this.getState=()=>__mbHostState;',ctx);
const FRAG=Symbol('react.fragment');
const rt={jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props}),Fragment:FRAG};
const clsx=(...a)=>a.filter(Boolean).join(' ');
const row=(id,host,name)=>({id,kind:'bot',bot:{id,name,hostId:host},home:{id:'h'+id}});
const rows=[row('a1','local','A1'),row('b1','runtime:air','B1')];
const me={rows,topCount:0};
const out=ctx.mbGroup(me,{hostOptions:[{id:'local',label:'此电脑'},{id:'runtime:air',label:'家里 Mac Air'}]},[],new Map(),[],new Map(),()=>'');
const wrap=ctx.mbWrap((e)=>({type:'Row',id:e.id}),rt,clsx);
const el=wrap(out.rows[1],0,null,null);
const header=el.type===FRAG?el.props.children[0]:null;
const span=header&&header.props&&header.props.children;
console.log(JSON.stringify({wrapped:el.type===FRAG, hdr:span&&span.props?span.props.children:null, group:header&&header.props&&header.props['data-bot-host-group']}));
"""
        out = json.loads(self.run_node(script))
        self.assertTrue(out['wrapped'], 'header + row must be wrapped in a Fragment')
        self.assertEqual(out['hdr'], '家里 Mac Air')
        self.assertEqual(out['group'], 'runtime:air')

    def test_folder_rows_keep_original_layout(self):
        script = r"""
import fs from 'node:fs'; import vm from 'node:vm';
const src=fs.readFileSync('bots_group_payload.js','utf8');
const ctx={}; vm.createContext(ctx);
vm.runInContext(src+'\nthis.mbGroup=__mbGroup;this.getState=()=>__mbHostState;',ctx);
const row=(id,host)=>({id,kind:'bot',bot:{id,hostId:host},home:{id:'h'+id}});
const folder={id:'folder:f1',kind:'folder',folder:{id:'f1',keys:['a1']}};
const rows=[row('a1','local'),folder,row('b1','runtime:air')];
const me={rows,topCount:0};
const out=ctx.mbGroup(me,{hostOptions:[]},[],new Map(),[],new Map(),()=>'');
console.log(JSON.stringify({same:out===me,heads:ctx.getState().heads.size}));
"""
        out = json.loads(self.run_node(script))
        self.assertTrue(out['same'])
        self.assertEqual(out['heads'], 0)

    def test_empty_rows_and_error_inputs_are_safe(self):
        script = r"""
import fs from 'node:fs'; import vm from 'node:vm';
const src=fs.readFileSync('bots_group_payload.js','utf8');
const ctx={}; vm.createContext(ctx);
vm.runInContext(src+'\nthis.mbGroup=__mbGroup;this.getState=()=>__mbHostState;',ctx);
const r=ctx.mbGroup(null,{hostOptions:[]},[],null,null,null,null);
console.log(JSON.stringify({ok:r===null,heads:ctx.getState().heads.size}));
"""
        out = json.loads(self.run_node(script))
        self.assertTrue(out['ok'])
        self.assertEqual(out['heads'], 0)


class ExistingCompanion(BotsGroupFixture):
    def test_signature_clone_rejects_unregistered_or_changed_payload(self):
        from types import SimpleNamespace
        from preflight import grouping_for_signature
        from discover import Incompatible
        def fixture(app):
            return SimpleNamespace(app=app,read=Path.read_bytes,meta=lambda path:bg.asar_entry(app,path.name))
        source=fixture(self.app)
        clone=fixture(self.root/'clone/Orca.app')
        factory=self.target.read_bytes()
        bg.install(self.app)
        raw=self.target.read_bytes()
        shutil.copytree(self.app,clone.app)
        asset=bg.target_assets(clone.app)[0]
        with self.assertRaises(Incompatible):
            grouping_for_signature(source,source)
        self.assertEqual(grouping_for_signature(source,clone),{asset:raw})
        self.assertEqual(asset.read_bytes(),factory)
        self.assertEqual(self.target.read_bytes(),raw)
        asset.write_bytes(raw)
        (self.state/'ledger.json').unlink()
        with self.assertRaises(Incompatible):
            grouping_for_signature(source,clone)
        self.assertEqual(asset.read_bytes(),raw)

    def test_auto_resume_only_for_verified_previous_upgrade(self):
        factory=self.target.read_bytes()
        bg.resume_after_upgrade(self.app)
        self.assertFalse(self.state.exists())
        bg.install(self.app)
        raw=self.target.read_bytes()
        self.target.write_bytes(factory)
        bg.resume_after_upgrade(self.app)
        self.assertEqual(self.target.read_bytes(),factory)
        info=self.app/'Contents/Info.plist'
        info.write_bytes(plistlib.dumps(dict(plistlib.loads(info.read_bytes()),CFBundleShortVersionString='10.0.0')))
        self.target.write_bytes(factory[:-1]+b'Z')
        from discover import Incompatible
        with self.assertRaises(Incompatible):
            bg.resume_after_upgrade(self.app)
        self.target.write_bytes(factory)
        bg.resume_after_upgrade(self.app)
        self.assertEqual(self.target.read_bytes(),raw)
        bg.revert(self.app)
        info.write_bytes(plistlib.dumps(dict(plistlib.loads(info.read_bytes()),CFBundleShortVersionString='10.0.1')))
        bg.resume_after_upgrade(self.app)
        self.assertEqual(self.target.read_bytes(),factory)


if __name__ == '__main__':
    unittest.main()
