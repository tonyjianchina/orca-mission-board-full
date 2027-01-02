import {test} from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {readFileSync} from 'node:fs'

function baseActive(overrides={}) {
  return {
    version:'1.4.329',electron:'45.8.2',state:'recorded-installed',hash:'H1',appAsarHash:'ASAR',
    active:true,qualified:true,scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,
    consentPersisted:true,consentCorrupt:false,consentIoError:false,
    activeInstallEventId:'ev'.padEnd(32,'0'),activeInstallClosed:false,lastTxId:'tx'.padEnd(32,'0'),
    installEventId:'ev'.padEnd(32,'0'),bridgeGen:'0123456789ab',
    capabilities:{navigationBridge:true,ownerWindow:true,readSync:true,nativePicker:true,
      nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true},
    ...overrides
  }
}

test('English UI: single-layer controls, default auto-recovery checkbox, instant switch, and diagnostics collapse',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  window.orca={locale:'en-GB'}
  Object.assign(globalThis,{window,document:window.document})
  t.after(()=>{window.close();delete globalThis.window;delete globalThis.document})
  const {translateShell}=await import('./locale.js?en-rail')
  translateShell()
  const {railControls}=await import('./rail.js?en-rail')
  const calls=[]
  let seq=0,aid=0
  const display=railControls(async (name,input)=>{
    calls.push([name,input])
    if (name!=='railChange') return {}
    const id=++aid
    if (input.action==='enable-auto') return {...baseActive({seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})}
    if (input.action==='enable-once') return {...baseActive({scope:'revoked',generation:2,seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})}
    if (input.action==='disable-auto') return {...baseActive({scope:'revoked',generation:4,seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})}
    if (input.action==='grant') return {...baseActive({scope:'auto-heal-mac',generation:5,seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})}
    if (input.action==='revoke-revert') return {
      version:'1.4.329',electron:'45.8.2',state:'factory',hash:'F0',appAsarHash:'ASAR',
      active:false,qualified:true,scope:'revoked',generation:6,lastRevokedGeneration:6,
      consentPersisted:true,activeInstallEventId:null,activeInstallClosed:null,lastTxId:'tx2'.padEnd(32,'0'),
      revocationReceipt:{status:'confirmed',revokedGeneration:6,ledgerClosed:true},
      seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true
    }
    if (input.action==='upgrade') return {...baseActive({seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})}
    return {seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true}
  })
  const $=id=>document.getElementById(id)
  assert.equal($('brand').textContent,'Mission Board')
  assert.equal($('railDiag').querySelector('summary').textContent,'Diagnostics')

  // 1) Clean factory state: single primary Enable button + default checked checkbox; no Restore button.
  const factory={version:'1.4.329',electron:'45.8.2',hash:'F0',appAsarHash:'ASAR',active:false,
    qualified:true,state:'factory',scope:'revoked',generation:0,lastRevokedGeneration:0,consentPersisted:false,seq:++seq}
  display(factory)
  assert.ok($('railOffer').hidden)
  assert.equal($('railToggle').textContent,'Enable sidebar button')
  $('railToggle').click()
  assert.ok(!$('railOffer').hidden)
  assert.equal($('railConfirm').textContent,'Enable sidebar button')
  assert.equal($('railAutoToggle').checked,true)
  assert.ok($('railRestore').hidden && $('railRevoke').hidden && $('railUndo').hidden)

  // Unchecking checkbox persists across background snapshot refreshes while panel stays open!
  $('railAutoToggle').checked=false
  $('railAutoToggle').onchange()
  display({...factory,seq:++seq})
  assert.equal($('railAutoToggle').checked,false)

  // Click Enable with unchecked box -> sends enable-once with generation & clearDisabled.
  await $('railConfirm').onclick()
  assert.equal(calls.at(-1)[1].action,'enable-once')
  assert.equal(calls.at(-1)[1].generation,0)
  assert.equal(calls.at(-1)[1].clearDisabled,true)
  assert.ok($('railOffer').hidden) // auto-collapsed on ok enable-once

  // 2) Reopen active (auto OFF): switch is OFF, Disable and restore visible, no Revoke-only button!
  $('railToggle').click()
  assert.equal($('railToggle').textContent,'Sidebar button enabled')
  assert.equal($('railAutoToggle').getAttribute('role'),'switch')
  assert.equal($('railAutoToggle').checked,false)
  assert.equal($('railUndo').textContent,'Disable and restore')
  assert.ok(!$('railUndo').hidden && $('railRevoke').hidden)

  // Toggle switch ON -> sends grant and KEEPS #railOffer OPEN (auto-collapse whitelist).
  $('railAutoToggle').checked=true
  $('railAutoToggle').onchange()
  await new Promise(r=>setTimeout(r,0))
  assert.equal(calls.at(-1)[1].action,'grant')
  assert.ok(!$('railOffer').hidden)
  assert.equal($('railAutoToggle').checked,true)

  // Toggle switch OFF -> sends disable-auto and KEEPS #railOffer OPEN + sidebar stays active!
  $('railAutoToggle').checked=false
  $('railAutoToggle').onchange()
  await new Promise(r=>setTimeout(r,0))
  assert.equal(calls.at(-1)[1].action,'disable-auto')
  assert.ok(!$('railOffer').hidden)
  assert.equal($('railAutoToggle').checked,false)
  assert.equal($('railToggle').textContent,'Sidebar button enabled')

  // Three-state window diagnostics (unprobed -> ready -> unprobed on clear)
  display.setWindowState({probed:true,ready:true,drawerReady:'unprobed',reloadEvent:null,
    installEventId:'ev'.padEnd(32,'0'),bridgeGen:'0123456789ab',at:Date.now()})
  assert.match($('railNote').textContent,/navigation connected.*not probed/)

  // 3) Disable and restore -> sends revoke-revert with frozen targetExpect and collapses on ok.
  await $('railUndo').onclick()
  assert.equal(calls.at(-1)[1].action,'revoke-revert')
  assert.equal(calls.at(-1)[1].targetExpect.hash,'H1')
  assert.ok($('railOffer').hidden)
})

test('Async out-of-order broadcast before reply, conflict non-collapse, retry-revert binding, and Escape focus',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  window.orca={locale:'zh-CN'}
  Object.assign(globalThis,{window,document:window.document})
  t.after(()=>{window.close();delete globalThis.window;delete globalThis.document})
  const {railControls}=await import('./rail.js?zh-async')
  const $=id=>document.getElementById(id)
  let seq=10,replyGate
  const calls=[]
  const display=railControls(async(name,input)=>{
    calls.push([name,input])
    if (replyGate) return replyGate.promise
    return {active:false}
  })

  const cid='ctrl-1'
  const activeState=baseActive({controllerId:cid,seq:++seq})
  display(activeState)
  $('railToggle').click()

  // Fast broadcast arrives BEFORE railChange IPC reply resolves!
  replyGate=Promise.withResolvers()
  const retryBinding={
    version:'1.4.329',appAsarHash:'ASAR',hash:'H1',generation:4,lastRevokedGeneration:4,
    activeInstallEventId:activeState.activeInstallEventId,activeInstallClosed:true,lastTxId:activeState.lastTxId
  }
  const failTerminal={
    ...activeState,active:false,scope:'revoked',generation:4,lastRevokedGeneration:4,
    activeInstallClosed:true,error:true,reason:'busy',outcome:'error',settled:true,actionId:7,
    revocationReceipt:{status:'confirmed',revokedGeneration:4,ledgerClosed:true},
    currentConsent:{scope:'revoked',generation:4,lastRevokedGeneration:4},
    retryOf:retryBinding,controllerId:cid,seq:++seq
  }
  const clickPromise=$('railUndo').onclick()
  // Broadcast terminal first while sending===true
  display(failTerminal)
  // Stale lower-seq snapshot must be ignored!
  display({...activeState,controllerId:cid,seq:seq-5})
  // Now resolve IPC reply with busy status + acceptedActionId=7
  replyGate.resolve({...activeState,busy:true,actionId:7,acceptedActionId:7,settled:false,controllerId:cid,seq:seq-1})
  await clickPromise

  // Panel MUST stay open, report confirmed revocation + failed restore, and offer Retry restore bound to retryOf!
  assert.ok(!$('railOffer').hidden)
  assert.match($('railSummary').textContent,/已停用.*还原 Orca.app 失败/)
  assert.equal($('railRestore').textContent,'重试还原')
  assert.ok(!$('railRestore').hidden)

  // Clicking Retry restore sends retry-revert with exact retryOf.
  replyGate=null
  await $('railRestore').onclick()
  assert.equal(calls.at(-1)[1].action,'retry-revert')
  assert.deepEqual(calls.at(-1)[1].retryOf,retryBinding)

  // Conflict state auto-expands diagnostics and does NOT offer revoke-revert in offline note.
  display({state:'pending-recovery',transaction:'conflict-manual-recovery',scope:'auto-heal-mac',
    generation:5,lastRevokedGeneration:1,consentPersisted:true,controllerId:cid,seq:++seq})
  assert.ok(!$('railOffer').hidden)
  assert.equal($('railDiag').open,true)
  assert.ok(!$('railRevoke').hidden && $('railUndo').hidden && $('railRecover').hidden)
  assert.doesNotMatch($('railNote').textContent,/revoke-revert/)

  // Worker restart with new controllerId resets seq cleanly.
  display(baseActive({controllerId:'ctrl-2',seq:1,pausedReason:'policy changed',
    capabilities:{navigationBridge:true,ownerWindow:true}}))
  assert.match($('railSummary').textContent,/自动恢复已暂停.*插件来源或权限已变更/)
  assert.ok(!$('railDiagStopAuto').hidden)
  assert.ok(!$('railOnce').hidden) // Paused + bridge upgrade coexist!

  // Escape inside #railOffer closes panel, resets #railDiag, and stops propagation.
  let bubbled=false
  document.addEventListener('keydown',()=>{bubbled=true})
  $('railDiag').open=true
  $('railOffer').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  assert.ok($('railOffer').hidden && !$('railDiag').open)
  assert.equal(bubbled,false)
})

test('Dependency-invalidated residual routes to object-bound revoke-revert and manualOnly hides futile buttons',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  window.orca={locale:'zh-CN'}
  Object.assign(globalThis,{window,document:window.document})
  t.after(()=>{window.close();delete globalThis.window;delete globalThis.document})
  const {railControls}=await import('./rail.js?zh-edge')
  const $=id=>document.getElementById(id)
  const calls=[]
  const display=railControls(async(name,input)=>{
    calls.push([name,input])
    return {active:false,state:'factory',scope:'revoked',outcome:'ok',changed:true}
  })

  // Dependency-invalidated recorded install (active=false, qualified=false, unclosed activeInstall)
  display({
    version:'1.4.329',electron:'45.8.2',state:'recorded-installed',hash:'H1',appAsarHash:'ASAR',
    active:false,qualified:false,scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,
    consentPersisted:true,dependencyInvalidated:true,reason:'dependency changed',
    activeInstallEventId:'e'.repeat(32),activeInstallClosed:false,lastTxId:'t'.repeat(32)
  })
  $('railToggle').click()
  assert.ok(!$('railUndo').hidden && $('railUndo').textContent==='关闭并还原')
  assert.ok($('railRestore').hidden)
  await $('railUndo').onclick()
  assert.equal(calls.at(-1)[1].action,'revoke-revert')
  assert.equal(calls.at(-1)[1].targetExpect.activeInstallEventId,'e'.repeat(32))

  // manualOnly (pending + corrupt consent) hides recover AND revoke buttons.
  display({state:'pending-recovery',transaction:'swapped',consentCorrupt:true,manualOnly:true,
    recoverableByRevoke:false,scope:null,generation:null})
  $('railToggle').click()
  assert.ok($('railRecover').hidden && $('railRevoke').hidden && $('railUndo').hidden)
  assert.equal($('railDiag').open,true)
})
