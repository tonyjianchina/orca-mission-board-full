import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {railControls} from './rail.js'

test('左侧入口统一启用嵌入与升级恢复，保留单次授权和撤销',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  globalThis.document=window.document
  t.after(()=>{ delete globalThis.document; window.close() })
  const $=id=>document.getElementById(id)
  const calls=[]
  const initial={hash:'A',active:false,qualified:true,state:'factory',generation:1}
  const display=railControls(async (name,input)=>{
    assert.equal(name,'railChange')
    calls.push(input)
    return {...initial,changed:true}
  })
  display(initial)
  assert.equal($('residentToggle'),null)
  assert.ok($('railOffer').hidden)
  assert.equal($('railToggle').textContent,'开启左侧入口')
  assert($('railToggle').closest('header'))
  assert(!$('railOffer').closest('footer'))
  $('railToggle').click()
  assert.match($('railSummary').textContent,/严格签名校验将失败/)
  assert.equal($('railConfirm').textContent,'确认开启')
  assert($('railMore').contains($('railAuto')))
  assert.match($('railRecovery').textContent,/本机 Orca 升级/)
  assert.doesNotMatch($('railSummary').textContent,/自动恢复/)
  $('railClose').click()
  await $('railConfirm').onclick()
  assert.deepEqual(calls,[])
  $('railToggle').click()
  $('railMore').open=true
  await Promise.all([$('railAuto').onclick(),$('railAuto').onclick()])
  assert.deepEqual(calls,[{action:'enable-auto',confirm:true,hash:'A',generation:1,clearDisabled:true}])
  display({...initial,active:true,scope:'auto-heal-mac',hash:'B'})
  $('railToggle').click()
  assert.equal($('railToggle').textContent,'左侧入口已开启')
  assert.match($('railRecovery').textContent,/升级后自动恢复已开启/)
  $('railMore').open=true
  await $('railUndo').onclick()
  assert.equal(calls[1].action,'revoke-revert')
})

test('已有跳转且可更新模型时，自动恢复收进更多设置，正常升级后仅显示状态',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  globalThis.document=window.document
  t.after(()=>{ delete globalThis.document; window.close() })
  const $=id=>document.getElementById(id)
  const state={version:'1.4.326',qualified:true,active:true,hash:'X',generation:3,
    state:'recorded-installed',capabilities:{navigationBridge:true,ownerWindow:true}}
  const calls=[]
  const display=railControls(async (name,input)=>{
    calls.push(input)
    return {...state,scope:'auto-heal-mac',changed:true}
  })
  display(state)
  $('railToggle').click()
  const actions=()=>[...$('railMain').querySelectorAll('button:not([hidden])')].map(b=>b.textContent)
  assert.deepEqual(actions(),[])
  assert.equal($('railRecovery').textContent,'开启后，本机 Orca 升级时会自动恢复兼容的左侧入口。')
  assert.equal($('railAuto').textContent,'开启自动恢复')
  assert.equal($('railMore').open,false)
  assert.equal($('railOnce').textContent,'更新以启用模型切换')
  $('railMore').open=true
  await $('railAuto').onclick()
  assert.deepEqual(calls,[{action:'grant',hash:'X',generation:3,confirm:true}])
  $('railToggle').click()
  assert.deepEqual(actions(),[])
  assert.match($('railRecovery').textContent,/自动恢复已开启/)
  assert.equal($('railMore').open,false)
})
