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
      nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true,nativeLiveAgent:true},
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
      `globalThis.window={orca:{locale:${JSON.stringify(locale)}}};const m=await import(${JSON.stringify(localeUrl)});console.log(JSON.stringify({english:m.english,err:m.t('控制器已重启')}));`
    ],{encoding:'utf8'}).trim()
    const parsed=JSON.parse(out)
    assert.equal(parsed.english,expectedEnglish,locale)
    if (expectedEnglish) assert.equal(parsed.err,'Controller restarted. Check again.')
    else assert.equal(parsed.err,'控制器已重启')
  }
})

test('English UI (en-GB & en-US): single-layer controls, full legacy bridge + readSyncReason + nativeChat + nativeLiveAgent regression matrix (Item 14 & v1.7.21)',async t=>{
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

      // 3) Restored baseline regression matrix (Item 14 + v1.7.21 nativeLiveAgent):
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
      // Native chat qualification + legacy nativeChatEmbed:false + nativeQuestionCard + nativeLiveAgent (v1.7.21)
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
      // v1.7.21: bridge with nativeQuestionCard=true but missing nativeLiveAgent MUST still offer upgrade!
      display({...checked,capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true},seq:++seq})
      assert.ok(!$('railOnce').hidden)
      display({...checked,seq:++seq})
      assert.equal($('railOnce').textContent,'Update and check native chat')
      assert.match($('railNote').textContent,/wide-view native chat/)
      assert.ok(!$('railOnce').hidden)
      assert.equal(calls.length,beforeCalls)
      await $('railOnce').onclick()
      assert.deepEqual(calls.at(-1),['railChange',{action:'upgrade',confirm:true,hash:'X',generation:2}])
      $('railToggle').click()
      display({...factory,qualified:false,seq:++seq})
      assert.ok($('railConfirm').hidden && $('railOnce').hidden)
    })
  }
})

test('Item 07: out-of-order broadcast before reply, retired controller A->B->late A push & reply, superseded non-collapse, and 32-entry eviction',async t=>{
  const {$}=mountDom(t,'zh-CN')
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

  // Item 08: Newer authoritative fact (re-grant) auto-clears stale revoke failure notice!
  display(baseActive({controllerId:cidA,seq:++seq,generation:5}))
  assert.doesNotMatch($('railSummary').textContent,/还原 Orca.app 失败/)
  assert.match($('railSummary').textContent,/已生效/)

  // Item 08: Active setting error (lock-timeout) IS shown in #railSummary on active state!
  replyGate=null
  display(baseActive({controllerId:cidA,seq:++seq,generation:5,error:true,reason:'lock-timeout'}))
  assert.match($('railSummary').textContent,/另一进程正在占用设置锁/)

  // Item 07: A -> B -> late A push AND late A request reply MUST both be dropped!
  replyGate=Promise.withResolvers()
  const lateAReq=$('railUndo').onclick()
  const cidB='ctrl-B'
  display(baseActive({controllerId:cidB,seq:1,generation:6}))
  assert.equal($('railToggle').textContent,'左侧入口已开启')
  // Late A push dropped
  display({controllerId:cidA,seq:999,state:'factory',active:false,scope:'revoked',generation:99})
  assert.equal($('railToggle').textContent,'左侧入口已开启')
  // Late A reply dropped (must NOT switch back to A or collapse panel!)
  replyGate.resolve({controllerId:cidA,seq:1000,state:'factory',active:false,scope:'revoked',
    generation:100,actionId:88,acceptedActionId:88,settled:true,outcome:'ok',changed:true})
  await lateAReq
  assert.equal($('railToggle').textContent,'左侧入口已开启')
  assert.ok(!$('railOffer').hidden)

  // Item 07: Strict increasing seq broadcasts (action 10 ok -> action 20 busy) BEFORE late low-seq reply for action 10!
  // Superseded request MUST NOT collapse panel, hide #railResult reload banner, or mutate retryOf!
  $('railResult').hidden=false
  replyGate=Promise.withResolvers()
  const supPromise=$('railUndo').onclick()
  display({...baseActive({controllerId:cidB,seq:2,active:false,state:'factory',scope:'revoked',
    generation:7,lastRevokedGeneration:7,actionId:10,settled:true,outcome:'ok'})})
  display(baseActive({controllerId:cidB,seq:3,generation:8,busy:true,actionId:20,settled:false}))
  // Late low-seq reply binds actionId=10 (< maxSeenActionId=20) -> superseded!
  replyGate.resolve(baseActive({controllerId:cidB,seq:1,generation:6,busy:true,actionId:10,acceptedActionId:10,settled:false}))
  await supPromise
  assert.ok(!$('railOffer').hidden,'superseded request must never collapse panel')
  assert.ok(!$('railResult').hidden,'superseded request must never hide reload banner')

})

test('terminal cache keeps the 32nd newest result but evicts the 33rd without supersession',async t=>{
  const {$}=mountDom(t,'zh-CN')
  const {railControls}=await import('./rail.js')
  for (const older of [31,32]) {
    const gate=Promise.withResolvers()
    const display=railControls(()=>gate.promise,{english:false})
    const state=baseActive({controllerId:'cache-'+older,seq:1})
    display(state)
    $('railToggle').click()
    const pending=$('railUndo').onclick()
    // Deliver the highest action first. Older, delayed terminals fill the
    // buffer without ever making the target action superseded.
    display({...state,seq:100,actionId:100,settled:true,outcome:'ok'})
    for (let i=1;i<=older;i++) {
      display({...state,seq:100-i,actionId:100-i,settled:true,outcome:'error'})
    }
    gate.resolve({...state,seq:99,busy:true,actionId:100,acceptedActionId:100,settled:false})
    await pending
    assert.equal($('railOffer').hidden,older===31)
    if (older===32) {
      display({...state,seq:101,actionId:100,settled:true,outcome:'ok'})
      assert.equal($('railOffer').hidden,true)
    }
  }
})

test('Item 08: enable-once cancel honestly distinguishes before-save, pre-existing revoked, saved+flags-remaining, saved+flags-cleared, and audit I/O failure',async t=>{
  const {window,$}=mountDom(t,'zh-CN')
  const {railControls}=await import('./rail.js')
  const cid='ctrl-cancel'
  let seq=1,aid=1,replyGate=null
  const calls=[]
  const display=railControls(async(name,input)=>{
    calls.push([name,input])
    if (replyGate) return replyGate.promise
    return {controllerId:cid,seq:++seq}
  },{english:false})

  async function runCancelCase(beforeState,terminalPatch,expectedRegex) {
    const start={version:'1.4.329',electron:'45.8.2',hash:'F0',appAsarHash:'ASAR',active:false,
      qualified:true,state:'factory',controllerId:cid,seq:++seq,...beforeState}
    display(start)
    if ($('railOffer').hidden) $('railToggle').click()
    $('railAutoToggle').checked=false
    $('railAutoToggle').onchange()
    const id=++aid
    replyGate=Promise.withResolvers()
    const enP=$('railConfirm').onclick()
    replyGate.resolve({...start,busy:true,cancellable:true,actionId:id,acceptedActionId:id,settled:false,seq:++seq})
    await enP
    replyGate=null
    await $('railCancel').onclick()
    assert.equal(calls.at(-1)[1].action,'cancel')
    assert.equal(calls.at(-1)[1].controllerId,cid)
    assert.equal(calls.at(-1)[1].targetActionId,id)
    display({...start,busy:false,cancellable:false,actionId:id,settled:true,outcome:'cancelled',seq:++seq,...terminalPatch})
    assert.match($('railSummary').textContent,expectedRegex)
  }

  // 1) Cancelled BEFORE saving settings
  await runCancelCase(
    {scope:'revoked',generation:0,lastRevokedGeneration:0,consentPersisted:false,disabled:true},
    {consentPersisted:false,disabled:true},
    /尚未写入设置或修改 Orca.app/
  )
  // 2) Pre-existing persisted revoked preference (same generation) -> MUST NOT claim "已保存本次"!
  await runCancelCase(
    {scope:'revoked',generation:3,lastRevokedGeneration:3,consentPersisted:true,disabled:false},
    {scope:'revoked',generation:3,lastRevokedGeneration:3,consentPersisted:true,disabled:false},
    /当前单次授权偏好保持不变/
  )
  assert.doesNotMatch($('railSummary').textContent,/已保存本次/)

  // 3) Saved new single-build choice, stop flags STILL remain
  await runCancelCase(
    {scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,consentPersisted:true,disabled:true},
    {scope:'revoked',generation:4,lastRevokedGeneration:1,consentPersisted:true,disabled:true},
    /已保存本次单次选择，但暂停标记仍存在/
  )
  // 4) Saved new single-build choice AND stop flags cleared
  await runCancelCase(
    {scope:'revoked',generation:0,lastRevokedGeneration:0,consentPersisted:false,disabled:true},
    {scope:'revoked',generation:1,lastRevokedGeneration:1,consentPersisted:true,disabled:false},
    /已保存本次单次选择并已清除暂停标记/
  )
  // 5) Fallback audit I/O failure / unverifiable -> MUST say "设置结果待核对", NEVER "尚未写入"!
  await runCancelCase(
    {scope:'revoked',generation:0,lastRevokedGeneration:0,consentPersisted:false,disabled:true},
    {state:'needs-diagnostic',consentPersisted:undefined,disabled:undefined},
    /设置结果待核对/
  )

  for (const patch of [{disabled:undefined},{lastRevokedGeneration:2},{generation:9},
    {state:'needs-diagnostic',consentIoError:true,manualOnly:true}]) {
    await runCancelCase(
      {scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,consentPersisted:true,disabled:true},
      {scope:'revoked',generation:4,lastRevokedGeneration:1,consentPersisted:true,disabled:false,...patch},
      /设置结果待核对/)
    assert.doesNotMatch($('railSummary').textContent,/已保存本次|尚未写入/)
  }

  // Conflict state G1 busy & Item 12 pure corrupt vs pending+corrupt + Escape focus!
  display({state:'pending-recovery',transaction:'conflict-manual-recovery',scope:'auto-heal-mac',
    generation:8,lastRevokedGeneration:1,consentPersisted:true,busy:true,controllerId:cid,seq:++seq})
  assert.ok(!$('railRevoke').hidden && $('railRevoke').disabled)
  assert.ok($('railRetry').hidden)
  display({state:'pending-recovery',transaction:'conflict-manual-recovery',scope:'auto-heal-mac',
    generation:8,lastRevokedGeneration:1,consentPersisted:true,busy:false,controllerId:cid,seq:++seq})
  assert.ok(!$('railRevoke').disabled && !$('railRetry').hidden)

  display({state:'needs-diagnostic',manualOnly:true,consentCorrupt:true,controllerId:cid,seq:++seq})
  assert.match($('railSummary').textContent,/状态账本文件已损坏/)
  assert.doesNotMatch($('railSummary').textContent,/未完成事务/)
  display({state:'pending-recovery',transaction:'swapped',manualOnly:true,consentCorrupt:true,controllerId:cid,seq:++seq})
  assert.match($('railSummary').textContent,/未完成事务/)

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

test('R3-1: a rolled-back restore reaches the primary retry button with the new transaction',async t=>{
  const {railController}=await import('../rail/lifecycle.mjs')
  const {railControls}=await import('./rail.js')
  for (const scenario of ['retry','replacement','unconfirmed','stale binding','no binding']) {
    await t.test(scenario,async st=>{
      const {$}=mountDom(st)
      const tx='a'.repeat(32),nextTx='b'.repeat(32)
      const initial=baseActive({scope:'revoked',lastTxId:EV1})
      const binding={version:initial.version,appAsarHash:initial.appAsarHash,hash:initial.hash,
        generation:4,lastRevokedGeneration:4,activeInstallEventId:EV1,activeInstallClosed:true,lastTxId:tx}
      const residual={...binding,active:false,qualified:true,state:'recorded-installed',scope:'revoked',
        transaction:'rolled-back',consentPersisted:true}
      const failed={...residual,error:true,reason:'rolled-back',fileOutcome:'rolled_back',commitTxId:tx,
        revocationReceipt:{status:'confirmed',ledgerClosed:true,revokedGeneration:4},retryOf:binding}
      if (scenario==='unconfirmed') failed.revocationReceipt.ledgerClosed=false
      if (scenario==='stale binding') failed.retryOf={...binding,lastTxId:EV1}
      if (scenario==='no binding') delete failed.retryOf
      const calls=[],inputs=[]
      let rail
      const display=railControls(async(name,input)=>{
        inputs.push(input)
        return rail.change(input)
      },{english:false})
      rail=railController(async(mode,hash,options)=>{
        calls.push({mode,hash,options})
        if (mode==='audit') return initial
        if (mode==='revoke-revert') return failed
        if (mode==='retry') return {...residual,lastTxId:nextTx}
        if (mode==='revert') return {...residual,state:'factory',hash:'base',transaction:'verified',
          activeInstallEventId:null,activeInstallClosed:null,commitTxId:nextTx,lastTxId:nextTx,fileOutcome:'reverted'}
        throw Error(mode)
      },display,()=>null)
      st.after(()=>rail.dispose())
      display(await rail.status())
      $('railToggle').click()
      await $('railUndo').onclick()
      const done=await rail.status()
      assert.equal(done.outcome,'rolled_back')
      assert.equal(done.changed,false)
      assert.equal($('railOffer').hidden,false)
      if (!['retry','replacement'].includes(scenario)) {
        assert.equal(done.retryOf,null)
        assert.notEqual($('railRestore').textContent,'重试还原')
        await assert.rejects(rail.change({action:'retry-revert',confirm:true,hash:'H1',retryOf:binding}))
        assert.equal(calls.some(c=>c.mode==='revert'),false)
        return
      }
      assert.deepEqual(done.retryOf,binding)
      assert.match($('railSummary').textContent,/已停用.*已回滚.*重试还原/)
      assert.ok($('railConfirm').hidden && !$('railRestore').hidden && !$('railRestore').disabled)
      assert.ok($('railRestore').classList.contains('primary'))
      assert.equal($('railRestore').textContent,'重试还原')
      const clickRetry=$('railRestore').onclick
      if (scenario==='replacement') {
        await rail.change({action:'retry'})
        assert.notEqual($('railRestore').textContent,'重试还原')
        assert.doesNotMatch($('railSummary').textContent,/重试还原/)
        await clickRetry()
        assert.equal(inputs.length,1)
        await assert.rejects(rail.change({action:'retry-revert',confirm:true,hash:'H1',retryOf:binding}))
        assert.equal(calls.some(c=>c.mode==='revert'),false)
        return
      }
      await clickRetry()
      assert.deepEqual(inputs.at(-1),{action:'retry-revert',confirm:true,hash:'H1',retryOf:binding})
      assert.equal(calls.at(-1).mode,'revert')
      assert.equal(calls.at(-1).options.retryRevert,true)
      assert.deepEqual(calls.at(-1).options.retryOf,binding)
      assert.equal((await rail.status()).outcome,'ok')
      assert.equal($('railOffer').hidden,true)
    })
  }
})
