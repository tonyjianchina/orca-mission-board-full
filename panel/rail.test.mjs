import {test} from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {readFileSync} from 'node:fs'

test('English UI, one explicit confirmation and optional undo',async t=>{
  const {window} = new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'))
  window.orca = {locale:'en-GB'}
  Object.assign(globalThis,{window,document:window.document})
  t.after(()=>{window.close();delete globalThis.window;delete globalThis.document})
  const {translateShell} = await import('./locale.js')
  translateShell()
  const {railControls} = await import('./rail.js')
  const calls = []
  const display = railControls(async (name,input)=>{
    calls.push([name,input])
    if (name==='railChange') return {hash:'B',active:input.action.startsWith('enable'),changed:true,
      scope:input.action==='enable-auto'?'auto-heal-mac':'revoked'}
  })
  const $ = id=>document.getElementById(id)
  assert.equal($('brand').textContent,'Mission Board')
  assert.equal($('search').placeholder,'Search tasks, text or owners')
  display({hash:'A',active:false,qualified:true,state:'factory',generation:0})
  assert.ok($('railOffer').hidden)
  display({active:false})
  assert.ok($('railOffer').hidden && !$('railToggle').hidden)
  $('railToggle').click()
  assert.ok(!$('railOffer').hidden && $('railConfirm').hidden && !$('railRetry').hidden)
  display({state:'pending-recovery',transaction:'conflict-manual-recovery'})
  assert.ok($('railRecover').hidden && $('railRestore').hidden && !$('railRevoke').hidden)
  display({hash:'A',active:false,qualified:true,state:'factory',generation:0})
  assert.match($('railSummary').textContent,/Orca.app/)
  assert.deepEqual(calls,[])
  await $('railClose').onclick()
  assert.deepEqual(calls,[])
  display({hash:'A',active:false,qualified:true,state:'factory',generation:0})
  assert.ok($('railOffer').hidden)
  $('railToggle').click()
  assert.equal($('railToggle').textContent,'Enable sidebar button')
  assert.equal($('railConfirm').textContent,'Confirm and enable')
  assert.ok($('railConfirm').classList.contains('primary') && !$('railAuto').hidden && $('railOnce').hidden)
  $('railMore').open=true
  await Promise.all([$('railAuto').onclick(),$('railAuto').onclick()])
  assert.deepEqual(calls,[['railChange',{action:'enable-auto',confirm:true,hash:'A',clearDisabled:true,generation:0}]])
  $('railToggle').click()
  assert.match($('railRecovery').textContent,/Automatic recovery is on/)
  assert.ok($('railAuto').hidden && $('railOnce').hidden)
  assert.equal($('railMore').open,false)
  assert.equal($('railMain').querySelectorAll('button:not([hidden])').length,0)
  $('railMore').open=true
  assert.equal($('railUndo').textContent,'Revoke and restore')
  await $('railUndo').onclick()
  assert.deepEqual(calls[1],['railChange',{action:'revoke-revert',confirm:true,hash:'B'}])
  $('railToggle').click()
  const once={hash:'X',state:'factory',qualified:true,generation:2}
  display(once)
  await $('railConfirm').onclick()
  assert.deepEqual(calls[2],['railChange',{action:'enable',confirm:true,hash:'X',clearDisabled:true}])
  $('railToggle').click()
  display({...once,active:true,state:'recorded-installed'})
  assert.equal($('railRecovery').textContent,'When enabled, this restores the sidebar button after compatible Orca upgrades on this Mac.')
  assert.equal($('railAuto').textContent,'Turn on automatic recovery')
  assert.ok(!$('railAuto').hidden && $('railAuto').classList.contains('primary'))
  assert.ok($('railOnce').hidden)
  $('railMore').open=true
  await $('railAuto').onclick()
  assert.deepEqual(calls[3],['railChange',{action:'grant',confirm:true,hash:'X',generation:2}])
  display({...once,scope:'auto-heal-mac',active:true,pausedReason:'policy changed'})
  assert.match($('railRecovery').textContent,/recovery is paused/)
  assert.match($('railSummary').textContent,/Plugin source or permissions changed/)
  assert.ok(!$('railAuto').hidden)
  if ($('railOffer').hidden) $('railToggle').click()
  const legacy={...once,active:true,state:'recorded-installed',capabilities:{navigationBridge:true}}
  for (const [version,caps,label] of [
    ['1.4.324',{},'Update cross-window navigation'],
    ['1.4.326',{},'Update cross-window navigation and model switching'],
    ['1.4.326',{ownerWindow:true},'Update to enable model switching'],
    ['1.4.326',{nativePicker:true},'Update cross-window navigation'],
    ['1.4.326',{nativePicker:true,ownerWindow:true,readSync:false},'Update and check read sync'],
    ['1.4.326',{nativePicker:true,ownerWindow:true},'Update and check read sync']
  ]) {
    display({...legacy,version,scope:'auto-heal-mac',capabilities:{...legacy.capabilities,...caps}})
    if (version==='1.4.324') assert.match($('railNote').textContent,/does not support model switching/)
    assert.equal($('railOnce').textContent,label)
    assert.ok(!$('railOnce').hidden && $('railMore').contains($('railOnce')) && $('railAuto').hidden)
    $('railMore').open=true
    await $('railOnce').onclick()
    assert.deepEqual(calls.at(-1),['railChange',{action:'upgrade',confirm:true,hash:'X',generation:2}])
    $('railToggle').click()
  }
  display({...once,version:'1.4.324'})
  assert.doesNotMatch($('railNote').textContent,/Compatible builds also support/)
  assert.ok(!$('railConfirm').hidden)
  display({...legacy,version:'1.4.326'})
  assert.equal($('railAuto').classList.contains('primary'),true)
  for (const patch of [{disabled:true},{transaction:'conflict-manual-recovery'},
    {version:'1.4.324',capabilities:{navigationBridge:true,ownerWindow:true}},
    ...([true,false].map(nativePicker=>({capabilities:{navigationBridge:true,ownerWindow:true,nativePicker,readSync:true}})))]) {
    display({...legacy,version:'1.4.326',...patch})
    assert.ok($('railOnce').hidden)
  }
  for (const readSyncReason of ['budget_exceeded','contract_mismatch','replay_failed','unqualified_runtime']) {
    display({...legacy,version:'1.4.326',capabilities:{navigationBridge:true,ownerWindow:true,
      nativePicker:true,readSync:false,readSyncReason}})
    assert.match($('railNote').textContent,/Board-local reads/)
    assert($('railOnce').hidden)
  }
  const caps={navigationBridge:true,ownerWindow:true,nativePicker:true,readSync:true}
  const checked={...legacy,version:'1.4.328',nativeChatQualified:true,scope:'auto-heal-mac',capabilities:caps}
  const count=calls.length
  for(const patch of [{nativeChatQualified:false},{nativeChatQualified:undefined},{nativeChatQualified:'yes'},{disabled:true},{qualified:false},
    {backoff:true},{capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:false}},
    {capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true,nativeLiveAgent:true}}]){
    display({...checked,...patch})
    assert($('railOnce').hidden)
  }
  for(const version of ['1.4.329','1.5.0','2.0.1']) for(const nativeChatEmbed of [false,true]) {
    display({...checked,version,capabilities:{...caps,nativeChatEmbed}})
    assert(!$('railOnce').hidden)
    assert.match($('railOnce').textContent,/check native chat/)
    assert.equal(calls.length,count)
  }
  display({...checked,capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:true}})
  assert(!$('railOnce').hidden)
  display({...checked,capabilities:{...caps,nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true}})
  assert(!$('railOnce').hidden)
  display(checked)
  assert(!$('railOnce').hidden)
  assert.equal($('railOnce').textContent,'Update and check native chat')
  assert.match($('railNote').textContent,/wide-view native chat/)
  assert.equal(calls.length,count)
  await $('railOnce').onclick()
  assert.deepEqual(calls.at(-1),['railChange',{action:'upgrade',confirm:true,hash:'X',generation:2}])
  display({...once,qualified:false})
  assert.ok($('railConfirm').hidden && $('railOnce').hidden && $('railAuto').hidden)
})
