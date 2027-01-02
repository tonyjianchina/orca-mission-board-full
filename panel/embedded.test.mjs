import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {railControls} from './rail.js'

test('单层左侧入口设置：默认勾选自动恢复一步开启，已开启直出开关与关闭并还原，诊断收进折叠区',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  globalThis.document=window.document
  t.after(()=>{ delete globalThis.document; window.close() })
  const $=id=>document.getElementById(id)
  const calls=[]
  const initial={
    version:'1.4.329',electron:'45.8.2',hash:'A',appAsarHash:'ASAR',active:false,
    qualified:true,state:'factory',scope:'revoked',generation:1,lastRevokedGeneration:1,consentPersisted:false
  }
  const activeAuto={
    ...initial,active:true,state:'recorded-installed',scope:'auto-heal-mac',hash:'B',
    generation:2,consentPersisted:true,activeInstallEventId:'e'.repeat(32),activeInstallClosed:false,lastTxId:'t'.repeat(32),
    installEventId:'e'.repeat(32),bridgeGen:'0123456789ab',
    capabilities:{navigationBridge:true,ownerWindow:true,readSync:true,nativePicker:true,nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true}
  }
  const display=railControls(async (name,input)=>{
    assert.equal(name,'railChange')
    calls.push(input)
    if (input.action==='enable-auto') return {...activeAuto,outcome:'ok',changed:true}
    if (input.action==='disable-auto') return {...activeAuto,scope:'revoked',generation:3,outcome:'ok',changed:true}
    if (input.action==='revoke-revert') return {...initial,generation:4,lastRevokedGeneration:4,outcome:'ok',changed:true,
      revocationReceipt:{status:'confirmed',revokedGeneration:4,ledgerClosed:true}}
    return {...initial,outcome:'ok',changed:true}
  },{english:false})
  display(initial)
  assert.equal($('railMore'),null)
  assert.ok($('railOffer').hidden)
  assert.equal($('railToggle').textContent,'开启左侧入口')
  assert($('railToggle').closest('header'))
  assert(!$('railOffer').closest('footer'))
  $('railToggle').click()
  assert.match($('railSummary').textContent,/严格签名将失败/)
  assert.equal($('railConfirm').textContent,'开启左侧入口')
  assert.equal($('railAutoToggle').checked,true)
  assert.equal($('railDiag').open,false)
  $('railClose').click()
  await $('railConfirm').onclick()
  assert.deepEqual(calls,[])
  $('railToggle').click()
  await Promise.all([$('railConfirm').onclick(),$('railConfirm').onclick()])
  // Item 03: Interactive enable-auto freezes targetExpect at click time!
  assert.deepEqual(calls,[{
    action:'enable-auto',confirm:true,hash:'A',generation:1,clearDisabled:true,
    targetExpect:{
      version:'1.4.329',appAsarHash:'ASAR',hash:'A',generation:1,lastRevokedGeneration:1,
      activeInstallEventId:null,activeInstallClosed:null,lastTxId:null
    }
  }])
  $('railToggle').click()
  assert.equal($('railToggle').textContent,'左侧入口已开启')
  assert.equal($('railAutoToggle').checked,true)
  assert.equal($('railUndo').textContent,'关闭并还原')
  assert.ok($('railRevoke').hidden)
  $('railAutoToggle').checked=false
  $('railAutoToggle').onchange()
  await new Promise(r=>setTimeout(r,0))
  assert.equal(calls[1].action,'disable-auto')
  assert.ok(!$('railOffer').hidden)
  await $('railUndo').onclick()
  assert.equal(calls[2].action,'revoke-revert')
})

test('已有跳转且可更新模型时，单层直接呈现能力更新按钮与自动恢复开关，诊断默认收起',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  globalThis.document=window.document
  t.after(()=>{ delete globalThis.document; window.close() })
  const $=id=>document.getElementById(id)
  const state={
    version:'1.4.326',electron:'45.8.2',qualified:true,active:true,hash:'X',appAsarHash:'ASAR',
    generation:3,lastRevokedGeneration:1,scope:'revoked',consentPersisted:true,
    state:'recorded-installed',activeInstallEventId:'e'.repeat(32),activeInstallClosed:false,lastTxId:'t'.repeat(32),
    capabilities:{navigationBridge:true,ownerWindow:true}
  }
  const calls=[]
  const display=railControls(async (name,input)=>{
    calls.push(input)
    return {...state,scope:'auto-heal-mac',generation:4,outcome:'ok',changed:true}
  },{english:false})
  display(state)
  $('railToggle').click()
  assert.equal($('railDiag').open,false)
  assert.equal($('railOnce').textContent,'更新并检测模型切换')
  assert.ok(!$('railOnce').hidden)
  assert.equal($('railAutoToggle').checked,false)
  $('railAutoToggle').checked=true
  $('railAutoToggle').onchange()
  await new Promise(r=>setTimeout(r,0))
  assert.deepEqual(calls,[{action:'grant',hash:'X',generation:3,confirm:true}])
  assert.ok(!$('railOffer').hidden)
  assert.equal($('railAutoToggle').checked,true)
  assert.equal($('railDiag').open,false)
})

test('Item 04: changed=true without explicit outcome=ok never auto-collapses panel',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  globalThis.document=window.document
  t.after(()=>{ delete globalThis.document; window.close() })
  const $=id=>document.getElementById(id)
  const initial={
    version:'1.4.329',electron:'45.8.2',hash:'A',appAsarHash:'ASAR',active:false,
    qualified:true,state:'factory',scope:'revoked',generation:1,lastRevokedGeneration:1,consentPersisted:false
  }
  const display=railControls(async ()=>({...initial,active:true,changed:true}),{english:false})
  display(initial)
  $('railToggle').click()
  await $('railConfirm').onclick()
  assert.ok(!$('railOffer').hidden)
})
