import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {JSDOM} from 'jsdom'
import {readFileSync} from 'node:fs'

const EV1='ev'.padEnd(32,'0')
const TX1='tx'.padEnd(32,'0')

function baseActive(overrides={}) {
  return {
    version:'1.4.329',electron:'45.8.2',state:'recorded-installed',hash:'H1',appAsarHash:'ASAR',
    active:true,qualified:true,scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,
    consentPersisted:true,consentCorrupt:false,consentIoError:false,
    activeInstallEventId:EV1,activeInstallClosed:false,lastTxId:TX1,
    installEventId:EV1,bridgeGen:'0123456789ab',
    capabilities:{navigationBridge:true,ownerWindow:true,readSync:true,nativePicker:true,
      nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true},
    ...overrides
  }
}

function mountDom(t,locale='zh-CN') {
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  window.orca={locale}
  Object.assign(globalThis,{window,document:window.document})
  t.after(()=>{window.close();delete globalThis.window;delete globalThis.document})
  return {window,$:id=>document.getElementById(id)}
}

test('Item 13: locale.js resolves zh-CN, en-GB, and en-US independently without module cache bleed',()=>{
  const localeUrl=new URL('./locale.js',import.meta.url).href
  for (const [locale,expectedEnglish] of [['zh-CN',false],['en-GB',true],['en-US',true]]) {
    const out=execFileSync(process.execPath,['--input-type=module','-e',
      `globalThis.window={orca:{locale:${JSON.stringify(locale)}}};const m=await import(${JSON.stringify(localeUrl)});console.log(JSON.stringify({english:m.english,err:m.trError('控制器已重启')}));`
    ],{encoding:'utf8'}).trim()
    const parsed=JSON.parse(out)
    assert.equal(parsed.english,expectedEnglish,locale)
    if (expectedEnglish) assert.equal(parsed.err,'Controller restarted. Check again.')
    else assert.equal(parsed.err,'控制器已重启')
  }
})

test('English UI (en-GB & en-US): single-layer controls, full legacy bridge + readSyncReason + nativeChat regression matrix (Item 14)',async t=>{
  for (const locale of ['en-GB','en-US']) {
    await t.test(locale,async st=>{
      const {$}=mountDom(st,locale)
      const {translateShell}=await import('./locale.js?'+locale)
      translateShell()
      const {railControls}=await import('./rail.js')
    const calls=[]
    let seq=0,aid=0
    const display=railControls(async (name,input)=>{
      calls.push([name,input])
      if (name!=='railChange') return {}
      const id=++aid
      if (input.action==='enable-auto') return baseActive({seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})
      if (input.action==='enable-once') return baseActive({scope:'revoked',generation:2,seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})
      if (input.action==='disable-auto') return baseActive({scope:'revoked',generation:4,seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})
      if (input.action==='grant') return baseActive({scope:'auto-heal-mac',generation:5,seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})
      if (input.action==='revoke-revert') return {
        version:'1.4.329',electron:'45.8.2',state:'factory',hash:'F0',appAsarHash:'ASAR',
        active:false,qualified:true,scope:'revoked',generation:6,lastRevokedGeneration:6,
        consentPersisted:true,activeInstallEventId:null,activeInstallClosed:null,lastTxId:'tx2'.padEnd(32,'0'),
        revocationReceipt:{status:'confirmed',revokedGeneration:6,ledgerClosed:true},
        seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true
      }
      if (input.action==='upgrade') return baseActive({seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true})
      return {seq:++seq,actionId:id,acceptedActionId:id,settled:true,outcome:'ok',changed:true}
    },{english:true})
    assert.equal($('brand').textContent,'Mission Board')
    assert.equal($('search').placeholder,'Search tasks, text or owners')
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

    // Unchecking checkbox persists across background snapshot refreshes while panel stays open.
    $('railAutoToggle').checked=false
    $('railAutoToggle').onchange()
    display({...factory,seq:++seq})
    assert.equal($('railAutoToggle').checked,false)

    // Click Enable with unchecked box -> sends enable-once with frozen targetExpect + generation + clearDisabled.
    await $('railConfirm').onclick()
    assert.equal(calls.at(-1)[1].action,'enable-once')
    assert.equal(calls.at(-1)[1].generation,0)
    assert.equal(calls.at(-1)[1].clearDisabled,true)
    assert.equal(calls.at(-1)[1].targetExpect.hash,'F0')
    assert.ok($('railOffer').hidden)

    // 2) Active (auto OFF): switch OFF, Disable and restore visible, no Revoke-only button.
    $('railToggle').click()
    assert.equal($('railToggle').textContent,'Sidebar button enabled')
    assert.equal($('railAutoToggle').getAttribute('role'),'switch')
    assert.equal($('railAutoToggle').checked,false)
    assert.equal($('railUndo').textContent,'Disable and restore')
    assert.ok(!$('railUndo').hidden && $('railRevoke').hidden)

    // Toggle switch ON -> sends grant and KEEPS #railOffer OPEN.
    $('railAutoToggle').checked=true
    $('railAutoToggle').onchange()
    await new Promise(r=>setTimeout(r,0))
    assert.equal(calls.at(-1)[1].action,'grant')
    assert.ok(!$('railOffer').hidden && $('railAutoToggle').checked)

    // Toggle switch OFF -> sends disable-auto and KEEPS #railOffer OPEN + sidebar stays active!
    $('railAutoToggle').checked=false
    $('railAutoToggle').onchange()
    await new Promise(r=>setTimeout(r,0))
    assert.equal(calls.at(-1)[1].action,'disable-auto')
    assert.ok(!$('railOffer').hidden && !$('railAutoToggle').checked)
    assert.equal($('railToggle').textContent,'Sidebar button enabled')

    // 3) Restored baseline regression matrix (Item 14): multi-version legacy bridges & capabilities.
    const legacy=baseActive({hash:'X',generation:2,scope:'auto-heal-mac',capabilities:{navigationBridge:true}})
    for (const [version,caps,label] of [
      ['1.4.324',{},'Update cross-window navigation'],
      ['1.4.326',{},'Update cross-window navigation and model switching'],
      ['1.4.326',{ownerWindow:true},'Update and check model switching'],
      ['1.4.326',{nativePicker:true},'Update cross-window navigation'],
      ['1.4.326',{nativePicker:true,ownerWindow:true,readSync:false},'Update and check read sync'],
      ['1.4.326',{nativePicker:true,ownerWindow:true},'Update and check read sync']
    ]) {
      display({...legacy,version,capabilities:{...legacy.capabilities,...caps},seq:++seq})
      if (version==='1.4.324') assert.match($('railNote').textContent,/does not support model switching/)
      assert.equal($('railOnce').textContent,label)
      assert.ok(!$('railOnce').hidden)
      await $('railOnce').onclick()
      assert.deepEqual(calls.at(-1),['railChange',{action:'upgrade',confirm:true,hash:'X',generation:2}])
      $('railToggle').click()
    }
    // Negative hide matrix for #railOnce
    for (const patch of [{disabled:true},{transaction:'conflict-manual-recovery'},
      {version:'1.4.324',capabilities:{navigationBridge:true,ownerWindow:true}},
      ...([true,false].map(nativePicker=>({capabilities:{navigationBridge:true,ownerWindow:true,nativePicker,readSync:true}})))]) {
      display({...legacy,version:'1.4.326',...patch,seq:++seq})
      assert.ok($('railOnce').hidden)
    }
    // All 4 readSyncReason codes
    for (const readSyncReason of ['budget_exceeded','contract_mismatch','replay_failed','unqualified_runtime']) {
      display({...legacy,version:'1.4.326',capabilities:{navigationBridge:true,ownerWindow:true,
        nativePicker:true,readSync:false,readSyncReason},seq:++seq})
      assert.match($('railNote').textContent,/Board-local reads/)
      assert.ok($('railOnce').hidden)
    }
    // Native chat qualification + legacy nativeChatEmbed:false + nativeQuestionCard matrix
    const caps={navigationBridge:true,ownerWindow:true,nativePicker:true,readSync:true}
    const checked={...legacy,version:'1.4.328',nativeChatQualified:true,scope:'auto-heal-mac',capabilities:caps}
    const beforeCalls=calls.length
    for (const patch of [{nativeChatQualified:false},{nativeChatQualified:undefined},{nativeChatQualified:'yes'},
      {disabled:true},{qualified:false},{backoff:true},
      {capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:false}},
      {capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true,nativeLiveAgent:true}}]) {
      display({...checked,...patch,seq:++seq})
      assert.ok($('railOnce').hidden)
    }
    for (const version of ['1.4.329','1.5.0','2.0.1']) for (const nativeChatEmbed of [false,true]) {
      display({...checked,version,capabilities:{...caps,nativeChatEmbed},seq:++seq})
      assert.ok(!$('railOnce').hidden)
      assert.match($('railOnce').textContent,/check native chat/)
      assert.equal(calls.length,beforeCalls)
    }
    display({...checked,capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:true},seq:++seq})
    assert.ok(!$('railOnce').hidden)
    display({...checked,capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true},seq:++seq})
    assert.ok(!$('railOnce').hidden)
    display({...checked,seq:++seq})
    assert.equal($('railOnce').textContent,'Update and check native chat')
    assert.match($('railNote').textContent,/wide-view native chat/)
      display({...factory,qualified:false,seq:++seq})
      assert.ok($('railConfirm').hidden && $('railOnce').hidden)
    })
  }
})

test('Async out-of-order broadcast, retired controller A->B->A, superseded non-collapse, 32-entry eviction, and Item 08 notices',async t=>{
  const {window,$}=mountDom(t,'zh-CN')
  const {railControls}=await import('./rail.js')
  let seq=10,replyGate=null
  const calls=[]
  const display=railControls(async(name,input)=>{
    calls.push([name,input])
    if (replyGate) return replyGate.promise
    return {active:false,outcome:'ok'}
  },{english:false})

  const cidA='ctrl-A'
  const activeState=baseActive({controllerId:cidA,seq:++seq})
  display(activeState)
  $('railToggle').click()

  // 1) Fast broadcast arrives BEFORE railChange IPC reply resolves!
  replyGate=Promise.withResolvers()
  const retryBinding={
    version:'1.4.329',appAsarHash:'ASAR',hash:'H1',generation:4,lastRevokedGeneration:4,
    activeInstallEventId:EV1,activeInstallClosed:true,lastTxId:TX1
  }
  const failTerminal={
    ...activeState,active:false,scope:'revoked',generation:4,lastRevokedGeneration:4,
    activeInstallClosed:true,error:true,reason:'busy',outcome:'error',settled:true,actionId:7,
    revocationReceipt:{status:'confirmed',revokedGeneration:4,ledgerClosed:true},
    currentConsent:{scope:'revoked',generation:4,lastRevokedGeneration:4},
    retryOf:retryBinding,controllerId:cidA,seq:++seq
  }
  const clickPromise=$('railUndo').onclick()
  display(failTerminal)
  display({...activeState,controllerId:cidA,seq:seq-5}) // stale lower seq ignored
  replyGate.resolve({...activeState,busy:true,actionId:7,acceptedActionId:7,settled:false,controllerId:cidA,seq:seq-1})
  await clickPromise
  assert.ok(!$('railOffer').hidden)
  assert.match($('railSummary').textContent,/已停用.*还原 Orca.app 失败/)
  assert.equal($('railRestore').textContent,'重试还原')

  // Item 08: Newer authoritative fact (re-grant or G1) auto-clears stale revoke failure notice!
  display(baseActive({controllerId:cidA,seq:++seq,generation:5}))
  assert.doesNotMatch($('railSummary').textContent,/还原 Orca.app 失败/)
  assert.match($('railSummary').textContent,/已生效/)

  // Item 08: Active setting error (lock-timeout) IS shown in #railSummary on active state!
  replyGate=null
  display(baseActive({controllerId:cidA,seq:++seq,generation:5,error:true,reason:'lock-timeout'}))
  assert.match($('railSummary').textContent,/另一进程正在占用设置锁/)

  // Item 07: A -> B -> late A push AND late A reply MUST be completely dropped!
  const cidB='ctrl-B'
  display(baseActive({controllerId:cidB,seq:1,generation:6}))
  assert.equal($('railToggle').textContent,'左侧入口已开启')
  display({controllerId:cidA,seq:999,state:'factory',active:false,scope:'revoked',generation:99})
  assert.equal($('railToggle').textContent,'左侧入口已开启')

  // Item 07: Superseded request terminal does NOT auto-collapse panel!
  replyGate=Promise.withResolvers()
  const supPromise=$('railUndo').onclick()
  // Another window starts higher actionId=20 first
  display(baseActive({controllerId:cidB,seq:2,generation:6,busy:true,actionId:20,settled:false}))
  // Our reply resolves with acceptedActionId=10 (superseded by 20)
  replyGate.resolve(baseActive({controllerId:cidB,seq:3,generation:6,busy:true,actionId:10,acceptedActionId:10,settled:false}))
  await supPromise
  // Even if historical actionId=10 settles ok, panel MUST stay open!
  display({...baseActive({controllerId:cidB,seq:4,active:false,state:'factory',scope:'revoked',
    generation:7,lastRevokedGeneration:7,actionId:10,settled:true,outcome:'ok'})})
  assert.ok(!$('railOffer').hidden)

  // Item 07: > 32 terminal buffer eviction stays bounded without crashing.
  for (let i=100;i<140;i++) {
    display(baseActive({controllerId:cidB,seq:5+i,actionId:i,settled:true,outcome:'ok'}))
  }

  // Item 08: enable-once cancel preserves original action and distinguishes before-save vs after-save!
  const factoryB={version:'1.4.329',electron:'45.8.2',hash:'F0',appAsarHash:'ASAR',active:false,
    qualified:true,state:'factory',scope:'revoked',generation:7,lastRevokedGeneration:7,
    consentPersisted:false,disabled:true,controllerId:cidB,seq:200}
  display(factoryB)
  $('railAutoToggle').checked=false
  $('railAutoToggle').onchange()
  replyGate=Promise.withResolvers()
  const enPromise=$('railConfirm').onclick()
  replyGate.resolve({...factoryB,busy:true,cancellable:true,actionId:301,acceptedActionId:301,settled:false,seq:201})
  await enPromise
  // Click cancel while enable-once is in flight -> control message does NOT overwrite activeReq.action!
  replyGate=null
  await $('railCancel').onclick()
  assert.equal(calls.at(-1)[1].action,'cancel')
  assert.equal(calls.at(-1)[1].controllerId,cidB)
  assert.equal(calls.at(-1)[1].targetActionId,301)
  // Settle cancelled after single-build choice saved & disabled cleared
  display({...factoryB,busy:false,cancellable:false,consentPersisted:true,disabled:false,
    actionId:301,settled:true,outcome:'cancelled',seq:202})
  assert.match($('railSummary').textContent,/已保存本次单次选择并已清除暂停标记/)

  // Conflict state auto-expands diagnostics; G1 busy disables all G1 buttons!
  display({state:'pending-recovery',transaction:'conflict-manual-recovery',scope:'auto-heal-mac',
    generation:8,lastRevokedGeneration:1,consentPersisted:true,busy:true,controllerId:cidB,seq:203})
  assert.ok(!$('railRevoke').hidden && $('railRevoke').disabled)
  assert.ok($('railRetry').hidden) // hidden while working
  display({state:'pending-recovery',transaction:'conflict-manual-recovery',scope:'auto-heal-mac',
    generation:8,lastRevokedGeneration:1,consentPersisted:true,busy:false,controllerId:cidB,seq:204})
  assert.ok(!$('railRevoke').disabled && !$('railRetry').hidden)

  // Item 12: Pure corrupt ledger (!pending && manualOnly) wording distinct from pending+corrupt.
  display({state:'needs-diagnostic',manualOnly:true,consentCorrupt:true,controllerId:cidB,seq:205})
  assert.match($('railSummary').textContent,/状态账本文件已损坏/)
  assert.doesNotMatch($('railSummary').textContent,/未完成事务/)
  display({state:'pending-recovery',transaction:'swapped',manualOnly:true,consentCorrupt:true,controllerId:cidB,seq:206})
  assert.match($('railSummary').textContent,/未完成事务/)

  // Escape inside #railOffer closes panel, resets #railDiag, and stops propagation.
  let bubbled=false
  document.addEventListener('keydown',()=>{bubbled=true})
  $('railDiag').open=true
  $('railOffer').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  assert.ok($('railOffer').hidden && !$('railDiag').open)
  assert.equal(bubbled,false)
})

test('Item 11 & 14: 4-state window diag, 6s/15s TTL, IPC rejection, lost-terminal snapshot, manual close, and dep-invalidated combo',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {$}=mountDom(t,'zh-CN')
  const {railControls}=await import('./rail.js')
  const calls=[]
  let failNext=false,pendingReply=null
  const display=railControls(async(name,input)=>{
    calls.push([name,input])
    if (name==='snapshot') return {rail:baseActive({controllerId:'c1',seq:50,busy:false,actionId:1,settled:true,outcome:'ok'})}
    if (failNext) { failNext=false; throw Error('控制器已重启') }
    if (pendingReply) return pendingReply.promise
    return {active:false,state:'factory',scope:'revoked',outcome:'ok',changed:true}
  },{english:false})

  const s=baseActive({controllerId:'c1',seq:1})
  display(s)
  $('railToggle').click()

  // 4-state drawerReady + 6s reload grace + 15s TTL expiry!
  display.setWindowState({probed:true,ready:false,drawerReady:'unprobed',reloadEvent:null,
    installEventId:EV1,bridgeGen:'0123456789ab',at:Date.now()})
  assert.match($('railNote').textContent,/当前窗口正在等待握手.*宽屏原生会话未探测/)
  display.setWindowState({probed:true,ready:false,drawerReady:'paused',reloadEvent:EV1,
    installEventId:EV1,bridgeGen:'0123456789ab',at:Date.now()})
  assert.match($('railNote').textContent,/请按 ⌘R.*已随设置展开暂停/)
  display.setWindowState({probed:true,ready:true,drawerReady:false,reloadEvent:null,
    installEventId:EV1,bridgeGen:'0123456789ab',at:Date.now()})
  assert.match($('railNote').textContent,/当前窗口导航已连接.*宽屏原生会话未就绪/)
  display.setWindowState({probed:true,ready:true,drawerReady:true,reloadEvent:null,
    installEventId:EV1,bridgeGen:'0123456789ab',at:Date.now()})
  assert.match($('railNote').textContent,/宽屏原生会话就绪/)
  // After 15s TTL, windowState clears back to checking.
  t.mock.timers.tick(15000)
  assert.match($('railNote').textContent,/当前窗口握手：检测中/)

  // IPC rejection restores switch to real state and displays localized error.
  failNext=true
  $('railAutoToggle').checked=false
  $('railAutoToggle').onchange()
  await new Promise(r=>setImmediate(r))
  assert.equal($('railAutoToggle').checked,true)
  assert.match($('railSummary').textContent,/控制器已重启/)

  // 15s lost-terminal fallback calls snapshot; manual close prevents late reopen.
  pendingReply=Promise.withResolvers()
  const p=$('railUndo').onclick()
  pendingReply.resolve({...s,busy:true,actionId:1,acceptedActionId:1,settled:false,seq:2})
  await p
  $('railClose').click()
  assert.ok($('railOffer').hidden)
  t.mock.timers.tick(15000)
  await new Promise(r=>setImmediate(r))
  assert.ok(calls.some(([n])=>n==='snapshot'))
  assert.ok($('railOffer').hidden)

  // Dependency-invalidated residual routes to object-bound revoke-revert.
  pendingReply=null
  display({
    version:'1.4.329',electron:'45.8.2',state:'recorded-installed',hash:'H1',appAsarHash:'ASAR',
    active:false,qualified:false,scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,
    consentPersisted:true,dependencyInvalidated:true,reason:'dependency changed',
    activeInstallEventId:EV1,activeInstallClosed:false,lastTxId:TX1,controllerId:'c1',seq:60
  })
  $('railToggle').click()
  assert.ok(!$('railUndo').hidden && $('railUndo').textContent==='关闭并还原')
  assert.ok($('railRestore').hidden)
  await $('railUndo').onclick()
  assert.equal(calls.at(-1)[1].action,'revoke-revert')
  assert.equal(calls.at(-1)[1].targetExpect.activeInstallEventId,EV1)
})
