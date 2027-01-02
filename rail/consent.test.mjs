import {test} from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {spawn} from 'node:child_process'
import {railController,attachRailWatchdog,runRail} from './lifecycle.mjs'
import {standardTarget,navigate} from '../actions.mjs'
import {setImmediate as settle} from 'node:timers/promises'

const EV1='1'.repeat(32)
const EV2='2'.repeat(32)
const EV3='3'.repeat(32)

function confirmedRevoke(gen=2,extra={}) {
  return {
    scope:'revoked',active:false,state:'recorded-installed',generation:gen,lastRevokedGeneration:gen,
    consentPersisted:true,activeInstallEventId:EV1,activeInstallClosed:true,
    revocationReceipt:{status:'confirmed',revokedGeneration:gen,ledgerClosed:true},
    ...extra
  }
}

test('独立客户端无法审计活动栏时，任务列表仍能传输完整的 JSON 状态',async t=>{
  const rail=railController(async ()=>{throw Error('different_host')})
  t.after(()=>rail.dispose())
  const status=await rail.status()
  assert.equal(status.active,false)
  assert.equal(status.reason,'different_host')
  assert.deepEqual(JSON.parse(JSON.stringify(status)),status)
})

test('首次启动后台安装，无需打开设置或模拟点击，完成后自动检查升级',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const calls=[]
  let complete,stamp='326'
  const initial={scope:'revoked',state:'factory',version:'1.4.326',hash:'A',
    appAsarHash:'asar',qualified:true,installDefault:true}
  const installed={...initial,scope:'auto-heal-mac',state:'recorded-installed',active:true,hash:'B',
    installDefault:false,installEventId:EV1,commitTxId:EV1,fileOutcome:'installed',consentPersisted:true}
  const rail=railController(async (mode,hash,options)=>{
    calls.push({mode,hash,options})
    if(mode==='audit') return initial
    if(mode==='install-default') return new Promise(resolve=>{complete=resolve})
    return installed
  },()=>{},()=>stamp)
  t.after(()=>rail.dispose())
  assert((await rail.status()).busy)
  assert.deepEqual(calls[1],{mode:'install-default',hash:'A',options:{version:'1.4.326',appAsarHash:'asar'}})
  complete(installed)
  await settle()
  assert((await rail.status()).active)
  stamp='327'
  t.mock.timers.tick(60000)
  await settle()
  assert.deepEqual(calls.map(call=>call.mode),['audit','install-default','coordinate'])
})

test('运行中换包只在新版本通过协调检查后恢复一次，撤销后停止检查',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const calls=[]
  let stamp='324'
  const initial={scope:'auto-heal-mac',state:'recorded-installed',version:'1.4.324',hash:'A',
    qualified:true,active:true,generation:1,lastRevokedGeneration:0,consentPersisted:true,installEventId:EV1}
  const rail=railController(async (mode,hash,options)=>{
    calls.push(mode)
    if(mode==='revoke') return confirmedRevoke(2)
    if(mode==='auto') {
      assert.equal(hash,'B')
      assert.equal(options.version,'1.4.326')
      return {...initial,version:options.version,hash:'C',installEventId:EV2,commitTxId:EV2,fileOutcome:'installed'}
    }
    if(stamp==='326') return {...initial,active:false,state:'factory',version:'1.4.326',hash:'B',forward:true}
    return initial
  },()=>{},()=>stamp)
  t.after(()=>rail.dispose())
  await rail.status()
  const tick=async value=>{
    stamp=value
    t.mock.timers.tick(60000)
    await settle()
  }
  await tick('324')
  await tick(null)
  assert.deepEqual(calls,['audit','coordinate'])
  await tick('same-version-replacement')
  await tick('326')
  await tick('326')
  assert.deepEqual(calls,['audit','coordinate','coordinate','coordinate','auto'])
  assert.equal((await rail.status()).hash,'C')
  await rail.change({action:'revoke',confirm:true})
  await tick('327')
  assert.equal(calls.at(-1),'revoke')
})

test('暂时失败有界重试，永久失败等待下一次换包',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  for(const permanent of [false,true]) {
    let checks=0,stamp='326'
    const rail=railController(async mode=>{
      if(mode==='coordinate') checks++
      assert.notEqual(mode,'auto')
      return {scope:'auto-heal-mac',qualified:true,forward:true,backoff:true,permanent}
    },()=>{},()=>stamp)
    await rail.status()
    for(let i=0;i<5;i++) {
      t.mock.timers.tick(60000)
      await settle()
    }
    assert.equal(checks,permanent?1:4)
    stamp='327'
    t.mock.timers.tick(60000)
    await settle()
    assert.equal(checks,permanent?2:5)
    rail.dispose()
  }
})

test('升级检查期间撤销或停用，看板丢弃迟到的恢复结果',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  for(const stop of ['dispose','revoke']) {
    let finish,stamp='324'
    const calls=[]
    const grant={scope:'auto-heal-mac',qualified:true,hash:'A',generation:1,lastRevokedGeneration:0,consentPersisted:true}
    const rail=railController(async mode=>{
      calls.push(mode)
      if(mode==='revoke') return confirmedRevoke(2)
      if(stamp==='326') return new Promise(resolve=>{finish=resolve})
      return grant
    },()=>{},()=>stamp)
    await rail.status()
    stamp='326'
    t.mock.timers.tick(120000)
    if(stop==='dispose') rail.dispose()
    else {
      const pendingRevoke=rail.change({action:'revoke',confirm:true})
      finish({...grant,forward:true})
      await pendingRevoke
    }
    if(stop==='dispose') finish({...grant,forward:true})
    await settle()
    assert.equal(calls.filter(mode=>mode==='coordinate').length,2)
    assert.ok(!calls.includes('auto'))
    if(stop==='revoke') assert.equal((await rail.status()).scope,'revoked')
    rail.dispose()
  }
})

test('every startup is read-only, including upgrades and unavailable helpers',async()=>{
  for (const state of ['present','available',null]) {
    const calls = []
    const rail = railController(async mode=>{
      calls.push(mode)
      if (!state) throw Error()
      return {hash:'old',state}
    })
    assert.equal((await rail.status()).active,state==='present')
    for (const input of [null,{}, {action:'enable',hash:'old'}, {action:'enable',confirm:true,hash:'other'}]) {
      await assert.rejects(rail.change(input))
    }
    assert.deepEqual(calls,['audit'])
  }
})

test('a click can change one exact build once and can be undone',async()=>{
  const calls = []
  const rail = railController(async (mode,hash)=>{
    calls.push([mode,hash])
    if (mode==='audit') return {state:'factory',hash:'A',qualified:true,active:false}
    if (mode==='enable') return {state:'recorded-installed',active:true,qualified:true,hash:'B',
      installEventId:EV1,commitTxId:EV1,fileOutcome:'installed',consentPersisted:true}
    return {state:'factory',active:false,hash:'A',activeInstallEventId:null,activeInstallClosed:null,fileOutcome:'reverted',commitTxId:EV2,lastTxId:EV2,transaction:'verified'}
  })
  const confirm = {action:'enable',hash:'A',confirm:true}
  const results = await Promise.allSettled([rail.change(confirm),rail.change(confirm)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(results.find(r=>r.status==='fulfilled').value.outcome,'ok')
  await assert.rejects(rail.change(confirm))
  assert.equal((await rail.status()).active,true)
  const undone=await rail.change({action:'revert',hash:'B',confirm:true})
  assert.equal(undone.outcome,'ok')
  assert.equal((await rail.status()).active,false)
  assert.deepEqual(calls,[['audit',undefined],['enable','A'],['revert','B']])
})

test('配对会话无法直达时不在对端打开工作区，本机 Bot 可以直接打开', async()=>{
  const calls = []
  const run = async (host,args)=>calls.push([host,args])
  const bot={kind:'chat',bot:'bot',id:'folder:b',session:'s'}
  for (const jump of [{kind:'session',id:'folder:abc',session:'s'},{kind:'session',session:'s'},bot]) {
    assert.equal(standardTarget(jump).session,'s')
    const task={host:'peer',jump,children:[{jump}]}
    await assert.rejects(navigate(null,task,null,run),/精准跳转未就绪/)
    await assert.rejects(navigate(null,task,0,run,null,{retrying:true}),/请稍后再试/)
    await assert.rejects(navigate(null,task,null,run,null,{active:true,capabilities:{navigationBridge:true}}),/⌘R/)
  }
  await navigate(null,{host:'local',jump:bot},null,run)
  assert.deepEqual(calls,[['local',['bot','chats','open','s','--bot','bot','--focus']]])
})

test('首次安装遇到授权落盘延迟会复查，撤销或停用后不会补装',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  for(const stop of ['resume','revoke','dispose','cancel','permanent','disabled','busy']) {
    let attempts=0
    const base={state:'factory',installDefault:true,hash:'abc',qualified:true}
    const rail=railController(async mode=>{
      if(mode==='audit') return stop==='disabled' && attempts ? {disabled:true} : base
      if(mode==='revoke') return confirmedRevoke(1)
      assert.equal(mode,'install-default')
      attempts++
      if(attempts===1 || stop==='busy')
        return {...base,error:true,reason:'profile conflict',permanent:stop==='permanent'}
      return {active:true,state:'recorded-installed',scope:'auto-heal-mac',qualified:true,hash:'def',
        installEventId:EV1,commitTxId:EV1,fileOutcome:'installed',consentPersisted:true}
    })
    await rail.status()
    await settle()
    if(stop==='dispose') rail.dispose()
    if(stop==='revoke') await rail.change({action:'revoke',confirm:true})
    if(stop==='cancel') {
      const st=await rail.status()
      await rail.change({action:'cancel',targetActionId:st.actionId,controllerId:st.controllerId})
    }
    for(let i=0;i<5;i++) {
      t.mock.timers.tick(66000)
      await settle()
    }
    assert.equal(attempts,stop==='resume'?2:stop==='busy'?4:1,stop)
    assert.equal((await rail.status()).active,stop==='resume')
    rail.dispose()
  }
})

test('combined action requires current consent, qualification and build, and runs once',async()=>{
  const calls=[]
  const rail=railController(async (mode,hash,options)=>{
    if(mode==='audit') return {state:'factory',qualified:true,hash:'A',version:'1.4.326',appAsarHash:'asar',generation:2}
    calls.push({mode,hash,options})
    return {active:true,state:'recorded-installed',scope:'auto-heal-mac',qualified:true,hash:'B',
      generation:3,installEventId:EV1,commitTxId:EV1,fileOutcome:'installed',consentPersisted:true}
  })
  const input={action:'enable-auto',hash:'A',generation:2,confirm:true,clearDisabled:true}
  for(const patch of [{confirm:false},{generation:1},{generation:undefined},{hash:'B'}])
    await assert.rejects(rail.change({...input,...patch}))
  const results=await Promise.allSettled([rail.change(input),rail.change(input)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(results.find(r=>r.status==='fulfilled').value.outcome,'ok')
  assert.deepEqual(calls,[{mode:'enable-auto',hash:'A',options:{...input,version:'1.4.326',appAsarHash:'asar'}}])
  assert.equal((await rail.status()).scope,'auto-heal-mac')
  const unsupported=railController(async()=>({state:'factory',qualified:false,hash:'A',generation:2}))
  await assert.rejects(unsupported.change(input))
})

test('same-build bridge updates need an explicit fresh click and keep recovery unchanged',async()=>{
  const calls=[]
  const status={active:true,state:'recorded-installed',capabilities:{navigationBridge:true},qualified:true,
    generation:2,version:'1.4.326',appAsarHash:'asar',hash:'A',installEventId:EV1,consentPersisted:true}
  const input={action:'upgrade',confirm:true,generation:2,hash:'A'}
  const rail=railController(async (mode,hash,options)=>{
    if (mode==='audit') return status
    calls.push({mode,hash,options})
    return {...status,installEventId:EV2,commitTxId:EV2,fileOutcome:'installed',
      capabilities:{...status.capabilities,ownerWindow:true,nativePicker:true,readSync:true}}
  })
  for (const patch of [{generation:1},{hash:'stale'},{confirm:false}])
    await assert.rejects(rail.change({...input,...patch}))
  const res=await rail.change({...input,clearDisabled:true})
  assert.equal(res.outcome,'ok')
  await assert.rejects(rail.change(input))
  for (const patch of [{active:false},{disabled:true},{qualified:false},{capabilities:{}},
    {capabilities:{navigationBridge:true,ownerWindow:true,nativePicker:false,readSync:false,readSyncReason:'contract_mismatch'}}]) {
    const other=railController(async()=>({...status,...patch}))
    await assert.rejects(other.change(input))
  }
  assert.deepEqual(calls,[{mode:'enable',hash:'A',options:{confirm:true,upgrade:true,
    generation:2,version:'1.4.326',appAsarHash:'asar'}}])
})

test('startup restores only an authorized, compatible forward upgrade',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  for(const [scope,extra,expected] of [
    ['revoked',{},['audit']],
    ['auto-heal-mac',{forward:false},['audit','coordinate']],
    ['auto-heal-mac',{qualified:false},['audit','coordinate']],
    ['auto-heal-mac',{pausedReason:'profile conflict'},['audit']],
    ['auto-heal-mac',{},['audit','coordinate','auto']]
  ]){
    const calls=[]
    let stamp='329'
    const rail=railController(async mode=>{
      calls.push(mode)
      if (mode==='auto') return {scope,state:'recorded-installed',active:true,hash:'y',qualified:true,
        installEventId:EV1,commitTxId:EV1,fileOutcome:'installed',consentPersisted:true}
      return {scope,state:'factory',hash:'x',forward:true,qualified:true,...extra}
    },()=>{},()=>stamp)
    await rail.status()
    assert.deepEqual(calls,expected)
    if (extra.pausedReason) {
      stamp='330'
      t.mock.timers.tick(120000)
      await settle()
      assert.deepEqual(calls,['audit'])
    }
    rail.dispose()
  }
})

test('upgrading a verified earlier bridge is explicit and preserves recovery preferences',async()=>{
  for(const scope of ['revoked','auto-heal-mac']) {
    const calls=[]
    const prior={active:true,state:'recorded-installed',scope,qualified:true,hash:'A',version:'1.4.324',
      capabilities:{navigationBridge:true},generation:2,installEventId:EV1,consentPersisted:true}
    const rail=railController(async(mode,hash,opts)=>{
      if(mode==='audit'||mode==='coordinate')return prior
      calls.push(mode)
      assert.equal(hash,'A')
      assert.equal(opts.clearDisabled,undefined)
      return {...prior,hash:'B',installEventId:EV2,commitTxId:EV2,fileOutcome:'installed',
        capabilities:{navigationBridge:true,ownerWindow:true}}
    })
    await rail.status()
    const upgrade={action:'upgrade',confirm:true,hash:'A',generation:2}
    for(const patch of [{generation:1},{hash:'wrong'},{action:'enable-auto'},{confirm:false}])
      await assert.rejects(rail.change({...upgrade,...patch}))
    assert.deepEqual(calls,[])
    const up=await rail.change(upgrade)
    assert.equal(up.outcome,'ok')
    assert.deepEqual(calls,['enable'])
    assert.equal((await rail.status()).scope,scope)
    await assert.rejects(rail.change({...upgrade,hash:'B'}))
  }
})

test('disable-auto stops 60s polling while keeping active install and metaBusy separated from busy (Item 13)',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const calls=[]
  let stamp='329'
  const gate=Promise.withResolvers()
  const savingSeen=Promise.withResolvers()
  const base={scope:'auto-heal-mac',state:'recorded-installed',version:'1.4.329',hash:'H',
    appAsarHash:'asar',qualified:true,active:true,generation:3,lastRevokedGeneration:0,
    consentPersisted:true,bridgeGen:'0123456789ab',installEventId:EV1}
  const rail=railController(async(mode,hash,opts)=>{
    calls.push({mode,hash,opts})
    if (mode==='audit' || mode==='coordinate') return base
    if (mode==='disable-auto') {
      await gate.promise
      return {...base,scope:'revoked',generation:4}
    }
    return base
  },s=>{
    if (s.stage==='saving' && s.metaBusy) savingSeen.resolve(s)
  },()=>stamp)
  t.after(()=>rail.dispose())
  await rail.status()
  for (const bad of [{action:'disable-auto',confirm:true,generation:2},{action:'disable-auto',confirm:true,generation:true},
    {action:'disable-auto',confirm:false,generation:3}])
    await assert.rejects(rail.change(bad))
  const pending=rail.change({action:'disable-auto',confirm:true,generation:3})
  // Item 13: Wait for actual notify(saving) snapshot before asserting metaBusy vs busy!
  const mid=await savingSeen.promise
  assert.equal(mid.metaBusy,true)
  assert.equal(mid.busy,false)
  assert.equal(mid.cancellable,false)
  assert.equal(mid.active,true)
  // Cannot cancel non-cancellable disable-auto.
  await assert.rejects(rail.change({action:'cancel',targetActionId:mid.actionId,controllerId:mid.controllerId}))
  gate.resolve()
  const done=await pending
  assert.equal(done.outcome,'ok')
  assert.equal(done.scope,'revoked')
  assert.equal(done.active,true)
  assert.equal(done.generation,4)
  assert(done.seq>mid.seq)
  const countBefore=calls.length
  stamp='330'
  t.mock.timers.tick(120000)
  await settle()
  assert.equal(calls.length,countBefore)
})

test('cancel binds controllerId+targetActionId, and neither grant nor disable-auto clears build failures (Item 07 & 14)',async t=>{
  let gate=Promise.withResolvers()
  let state={scope:'revoked',state:'factory',version:'1.4.329',hash:'H',appAsarHash:'asar',
    qualified:true,active:false,generation:1,lastRevokedGeneration:0,consentPersisted:true}
  const rail=railController(async(mode)=>{
    if (mode==='audit') return state
    if (mode==='enable-once') {
      await gate.promise
      return {...state,error:true,failurePhase:'preflight',buildFailure:true,reason:'preflight: shape mismatch',permanent:true}
    }
    if (mode==='grant') {
      state={...state,scope:'auto-heal-mac',generation:state.generation+1,consentPersisted:true}
      return state
    }
    if (mode==='disable-auto') {
      state={...state,scope:'revoked',generation:state.generation+1,consentPersisted:true}
      return state
    }
    if (mode==='retry') return state
    return state
  })
  t.after(()=>rail.dispose())
  await rail.status()
  const run=rail.change({action:'enable-once',confirm:true,hash:'H',generation:1,clearDisabled:true})
  const cur=await rail.status()
  assert.equal(cur.cancellable,true)
  // Item 07: Missing controllerId, wrong controllerId, and wrong targetActionId ALL rejected.
  await assert.rejects(rail.change({action:'cancel',targetActionId:cur.actionId}),/控制器已重启/)
  await assert.rejects(rail.change({action:'cancel',targetActionId:cur.actionId,controllerId:'wrong-controller'}),/控制器已重启/)
  await assert.rejects(rail.change({action:'cancel',targetActionId:cur.actionId+99,controllerId:cur.controllerId}),/目标任务已结束/)
  gate.resolve()
  const failed=await run
  assert.equal(failed.outcome,'error')
  assert.equal((await rail.status()).backoff,true)
  assert.equal((await rail.status()).backoffSource,'memory')
  // Item 14: Test BOTH grant AND disable-auto with real state updates — NEITHER clears build failures!
  const granted=await rail.change({action:'grant',confirm:true,hash:'H',generation:1})
  assert.equal(granted.outcome,'ok')
  assert.equal(granted.scope,'auto-heal-mac')
  assert.equal((await rail.status()).backoff,true)
  const disabled=await rail.change({action:'disable-auto',confirm:true,generation:2})
  assert.equal(disabled.outcome,'ok')
  assert.equal(disabled.scope,'revoked')
  assert.equal((await rail.status()).backoff,true)
  // Explicit retry clears the failure key.
  const retried=await rail.change({action:'retry'})
  assert.equal(retried.outcome,'ok')
  assert.equal((await rail.status()).backoff,undefined)
})

test('Item 04: strict computeOutcome rejects partial, missing-evidence, and contradictory replies',async t=>{
  // 1) Enable missing commitTxId or mismatched installEventId -> error
  for (const reply of [
    {active:true,state:'recorded-installed',qualified:true,hash:'B',installEventId:EV1,consentPersisted:true},
    {active:true,state:'recorded-installed',qualified:true,hash:'B',installEventId:EV1,commitTxId:EV2,consentPersisted:true},
    {active:true,state:'recorded-installed',qualified:false,hash:'B',installEventId:EV1,commitTxId:EV1,consentPersisted:true}
  ]) {
    const rail=railController(async mode=>{
      if (mode==='audit') return {state:'factory',hash:'A',qualified:true,active:false}
      return {...reply,fileOutcome:'installed'}
    })
    t.after(()=>rail.dispose())
    const res=await rail.change({action:'enable',hash:'A',confirm:true})
    assert.equal(res.outcome,'error')
    assert.equal(res.changed,false)
  }
  // 2) Partial revert ({}, {state:'factory'}, mismatched commitTxId) -> error!
  for (const badRevert of [
    {},
    {state:'factory'},
    {state:'factory',active:false},
    {state:'factory',active:false,activeInstallEventId:null},
    {state:'factory',active:false,activeInstallEventId:null,activeInstallClosed:null,transaction:'verified',fileOutcome:'reverted',commitTxId:EV1,lastTxId:EV2}
  ]) {
    const revRail=railController(async mode=>{
      if (mode==='audit') return {state:'recorded-installed',hash:'B',active:true}
      return badRevert
    })
    t.after(()=>revRail.dispose())
    const revRes=await revRail.change({action:'revert',hash:'B',confirm:true})
    assert.equal(revRes.outcome,'error')
    assert.equal(revRes.changed,false)
  }
  // 3) Contradictory revoke-revert (confirmed without revokedGeneration, or confirmed + fileOutcome:'rolled_back') -> NOT ok!
  const restored=confirmedRevoke(4,{state:'factory',activeInstallEventId:null,activeInstallClosed:null,
    generation:4,lastRevokedGeneration:4,transaction:'verified',commitTxId:EV2,lastTxId:EV2,fileOutcome:'reverted'})
  for (const badCombo of [
    ...['rolled_back','unverified','conflict','unchanged'].map(fileOutcome=>({...restored,fileOutcome})),
    {...restored,revocationReceipt:{status:'confirmed',ledgerClosed:true}},
    {...restored,revocationReceipt:{status:'confirmed',ledgerClosed:true,revokedGeneration:'4'}},
    {...restored,active:undefined},{...restored,generation:5},
    {...restored,revocationReceipt:{status:'confirmed',ledgerClosed:false,revokedGeneration:4}},
    {...restored,consentPersisted:false},{...restored,lastRevokedGeneration:3},
    {...restored,activeInstallClosed:undefined},{...restored,commitTxId:null},
    {...restored,transaction:'rolled-back'},
    {state:'factory',active:false,scope:'revoked',consentPersisted:true,activeInstallEventId:null,
     revocationReceipt:{status:'confirmed',ledgerClosed:true},fileOutcome:'rolled_back'},
    {state:'factory',active:false,scope:'revoked',consentPersisted:true,activeInstallEventId:null,
     generation:4,lastRevokedGeneration:4,revocationReceipt:{status:'confirmed',ledgerClosed:true},fileOutcome:'reverted'},
    {state:'factory',active:false,scope:'revoked',consentPersisted:false,activeInstallEventId:null,
     generation:4,lastRevokedGeneration:4,revocationReceipt:{status:'confirmed',revokedGeneration:4,ledgerClosed:true},fileOutcome:'reverted'}
  ]) {
    const comboRail=railController(async mode=>{
      if (mode==='audit' || mode==='coordinate') return {state:'recorded-installed',hash:'B',active:true,scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1}
      return badCombo
    })
    t.after(()=>comboRail.dispose())
    const cRes=await comboRail.change({action:'revoke-revert',hash:'B',confirm:true})
    assert.notEqual(cRes.outcome,'ok')
    assert.equal(cRes.changed,false)
  }
  for (const swapped of [true,false]) {
    const before={state:swapped?'recorded-installed':'factory',hash:'B',active:swapped,scope:'revoked',generation:3,lastTxId:EV1}
    const result=swapped ? restored : {...restored,hash:'B',fileOutcome:'unchanged',commitTxId:null,lastTxId:EV1}
    const rail=railController(async mode=>mode==='audit'?before:result)
    t.after(()=>rail.dispose())
    const done=await rail.change({action:'revoke-revert',hash:'B',confirm:true})
    assert.equal(done.outcome,'ok')
    assert.equal(done.fileOutcome,result.fileOutcome)
  }
  // 4) Revoke without explicit revocationReceipt (even if R advanced externally!) -> unknown & error!
  const unverifiedRevoke=railController(async mode=>{
    if (mode==='audit' || mode==='coordinate') return {state:'recorded-installed',hash:'B',active:true,scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1}
    return {state:'recorded-installed',hash:'B',active:false,scope:'revoked',generation:4,lastRevokedGeneration:4}
  })
  t.after(()=>unverifiedRevoke.dispose())
  const rRes=await unverifiedRevoke.change({action:'revoke',confirm:true})
  assert.equal(rRes.revocationReceipt.status,'unknown')
  assert.equal(rRes.outcome,'error')
})

test('Item 05: preemption waits for exit and discards late fallback audit from superseded op',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const exitGate=Promise.withResolvers()
  const auditGate=Promise.withResolvers()
  const enteredFallback=Promise.withResolvers()
  const calls=[]
  let audits=0
  const base={scope:'auto-heal-mac',state:'factory',version:'1.4.329',hash:'H',appAsarHash:'asar',
    qualified:true,active:false,generation:2,lastRevokedGeneration:0,consentPersisted:true}
  const rail=railController(async(mode,hash,opts,job)=>{
    calls.push(mode)
    if (mode==='audit') {
      audits++
      if (audits===1) return base
      enteredFallback.resolve()
      return auditGate.promise
    }
    if (mode==='coordinate') return {...base,forward:false}
    if (mode==='enable-once') {
      job.exitPromise=exitGate.promise
      // Child exits first with no JSON -> runOp enters settleAction -> fallback execute('audit').
      exitGate.resolve()
      throw Error('Invalid diagnostics')
    }
    if (mode==='revoke') return confirmedRevoke(3,{state:'factory'})
    return base
  })
  t.after(()=>rail.dispose())
  await rail.status()
  const slowEnable=rail.change({action:'enable-once',confirm:true,hash:'H',generation:2,clearDisabled:true})
  await enteredFallback.promise
  // Preempt while old op is waiting in fallback audit; revoke MUST NOT run before prior settles!
  const revPromise=rail.change({action:'revoke',confirm:true})
  await settle()
  assert.ok(!calls.includes('revoke'))
  // Now resolve the stale fallback audit with old active+auto snapshot -> MUST be discarded!
  auditGate.resolve({...base,active:true,scope:'auto-heal-mac',state:'recorded-installed',generation:2})
  const rev=await revPromise
  await slowEnable
  await settle()
  assert.equal(rev.outcome,'ok')
  assert.equal(rev.scope,'revoked')
  const after=await rail.status()
  assert.equal(after.scope,'revoked')
  assert.equal(after.active,false)
  assert.equal(after.generation,3)
})

test('Item 06: unified post-exit re-audit handles both exit orders, blocks clicks during re-audit, and commit 90s watchdog never kills child',async t=>{
  t.mock.timers.enable({apis:['setInterval','setTimeout']})
  const exitGate=Promise.withResolvers()
  const reauditEntered=Promise.withResolvers()
  const reauditGate=Promise.withResolvers()
  const calls=[]
  let stamp='329',exited=false
  const base={scope:'auto-heal-mac',state:'recorded-installed',version:'1.4.329',hash:'H',appAsarHash:'asar',
    qualified:true,active:true,generation:3,lastRevokedGeneration:0,consentPersisted:true,installEventId:EV1}
  const rail=railController(async(mode,hash,opts,job)=>{
    calls.push(mode)
    if (mode==='audit') {
      if (exited) {
        reauditEntered.resolve()
        return reauditGate.promise
      }
      return base
    }
    if (mode==='coordinate') return {...base,forward:false}
    if (mode==='disable-auto') {
      job.exitPromise=exitGate.promise
      job.timedOut=true
      throw Error('timeout')
    }
    return base
  },()=>{},()=>stamp)
  t.after(()=>rail.dispose())
  await rail.status()
  const timed=await rail.change({action:'disable-auto',confirm:true,generation:3})
  assert.equal(timed.outcome,'error')
  // While childExit is still pending, 60s tick and ordinary change MUST be blocked!
  const beforeTick=calls.length
  stamp='330'
  t.mock.timers.tick(120000)
  await settle()
  assert.equal(calls.length,beforeTick)
  await assert.rejects(rail.change({action:'retry'}),/操作正在进行中/)
  // Child exits -> enters post-exit re-audit while STILL holding exclusive childExit slot!
  exited=true
  exitGate.resolve()
  await reauditEntered.promise
  await assert.rejects(rail.change({action:'retry'}),/操作正在进行中/)
  reauditGate.resolve({...base,scope:'revoked',generation:4})
  await settle()
  const after=await rail.status()
  assert.equal(after.scope,'revoked')
  assert.equal(after.generation,4)
  assert.equal((await rail.change({action:'retry'})).outcome,'ok')

  // Reverse order (Item 06): Child exits BEFORE fallback audit returns -> unified drain STILL runs post-exit audit!
  const fbEntered=Promise.withResolvers()
  const fbGate=Promise.withResolvers()
  const postAuditDone=Promise.withResolvers()
  const exitGateRev=Promise.withResolvers()
  let revAudits=0
  const railRev=railController(async(mode,hash,opts,job)=>{
    if (mode==='audit') {
      revAudits++
      if (revAudits===1) return {...base,scope:'revoked',generation:2}
      if (revAudits===2) {
        fbEntered.resolve()
        return fbGate.promise // stale fallback audit
      }
      const fresh={...base,scope:'auto-heal-mac',generation:3}
      postAuditDone.resolve(fresh)
      return fresh
    }
    if (mode==='grant') {
      job.exitPromise=exitGateRev.promise
      job.timedOut=true
      throw Error('timeout')
    }
    return base
  })
  t.after(()=>railRev.dispose())
  await railRev.status()
  const grantP=railRev.change({action:'grant',confirm:true,hash:'H',generation:2})
  await fbEntered.promise
  // Child finishes write & exits WHILE fallback audit is still in-flight!
  exitGateRev.resolve()
  await settle()
  // Now stale fallback audit resolves with old revoked state; drain MUST still run audit #3!
  fbGate.resolve({...base,scope:'revoked',generation:2})
  await grantP
  await postAuditDone.promise
  await settle()
  assert.equal((await railRev.status()).scope,'auto-heal-mac')
  assert.equal((await railRev.status()).generation,3)

  // Part 3: Preempting revoke waits for hung child exit and rejects duplicate revoke.
  const exitGate2=Promise.withResolvers()
  const calls2=[]
  const rail2=railController(async(mode,hash,opts,job)=>{
    calls2.push(mode)
    if (mode==='audit') return base
    if (mode==='coordinate') return {...base,forward:false}
    if (mode==='disable-auto') {
      job.exitPromise=exitGate2.promise
      job.timedOut=true
      throw Error('timeout')
    }
    if (mode==='revoke') return confirmedRevoke(4)
    return base
  })
  t.after(()=>rail2.dispose())
  await rail2.status()
  await rail2.change({action:'disable-auto',confirm:true,generation:3})
  const rev1=rail2.change({action:'revoke',confirm:true})
  await assert.rejects(rail2.change({action:'revoke',confirm:true}),/已有撤销操作正在进行/)
  await settle()
  assert.ok(!calls2.includes('revoke'))
  exitGate2.resolve()
  const revDone=await rev1
  assert.equal(revDone.outcome,'ok')
  assert.ok(calls2.includes('revoke'))

  // Part 4: Real 90s watchdog in commit stage reports timeout WITHOUT killing child!
  let kills=0,timedErr=null
  const fakeChild={kill(){kills++}}
  const job={committing:true,cancelled:false,userCancelled:false,timedOut:false}
  const timer=attachRailWatchdog(fakeChild,'enable',job,err=>{timedErr=err})
  assert.equal(job.userCancel(),false)
  t.mock.timers.tick(90000)
  clearTimeout(timer)
  assert.equal(kills,0)
  assert.equal(job.timedOut,true)
  assert.equal(timedErr?.message,'timeout')
})

test('Item 09: only explicit buildFailure===true enters cache; active memory backoff blocks coordinate auto on upgrade',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const calls=[]
  let stamp='329'
  const base={scope:'auto-heal-mac',state:'recorded-installed',version:'1.4.329',hash:'H',appAsarHash:'asar',
    qualified:true,active:true,generation:3,lastRevokedGeneration:0,consentPersisted:true,installEventId:EV1,
    capabilities:{navigationBridge:true}}
  let nextErr=null
  const rail=railController(async mode=>{
    calls.push(mode)
    if (mode==='audit') return base
    if (mode==='coordinate') return {...base,forward:stamp==='330'}
    if (mode==='enable') return nextErr
    return base
  },()=>{},()=>stamp)
  t.after(()=>rail.dispose())
  await rail.status()
  assert.ok(!calls.includes('auto'))
  assert.equal(calls.filter(c=>c==='coordinate').length,1)
  // 1) Non-build errors (including explicit buildFailure:false WITH 'shape' in reason!) NEVER set backoff!
  for (const errObj of [
    {...base,error:true,failurePhase:'preflight',buildFailure:false,reason:'live dependency changed'},
    {...base,error:true,failurePhase:'preflight',buildFailure:false,reason:'shape mismatch fake flag'},
    {...base,error:true,failurePhase:'preflight',reason:'preflight: missing explicit buildFailure flag'},
    {...base,error:true,failurePhase:'preflight',buildFailure:false,reason:'PermissionError'},
    {...base,error:true,failurePhase:'commit',buildFailure:true,reason:'shape mismatch'},
    {...base,error:true,reason:'IPC closed'}
  ]) {
    nextErr=errObj
    const res=await rail.change({action:'upgrade',confirm:true,hash:'H',generation:3})
    assert.equal(res.outcome,'error')
    assert.equal((await rail.status()).backoff,undefined)
  }
  // 2) Confirmed build failure (failurePhase==='preflight' && buildFailure===true) overlays memory backoff on active state!
  nextErr={...base,error:true,failurePhase:'preflight',buildFailure:true,reason:'preflight: shape mismatch',permanent:true}
  const fail=await rail.change({action:'upgrade',confirm:true,hash:'H',generation:3})
  assert.equal(fail.outcome,'error')
  const st=await rail.status()
  assert.equal(st.active,true)
  assert.equal(st.backoff,true)
  assert.equal(st.backoffSource,'memory')
  await assert.rejects(rail.change({action:'upgrade',confirm:true,hash:'H',generation:3}))
  const coordsBefore=calls.filter(c=>c==='coordinate').length
  const autosBefore=calls.filter(c=>c==='auto').length
  stamp='330'
  t.mock.timers.tick(60000)
  await settle()
  assert.equal(calls.filter(c=>c==='coordinate').length,coordsBefore+1)
  assert.equal(calls.filter(c=>c==='auto').length,autosBefore)
})

test('R3-2: failed starts release their own slot, launched commits retain it until exit',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const base={state:'factory',hash:'H',scope:'revoked',generation:1,lastRevokedGeneration:0,
    qualified:true,active:false,consentPersisted:true}
  for (const failure of ['host','arguments','launch']) {
    let fault=failure,launches=0,kills=0,audits=0
    const started=Promise.withResolvers()
    const deps={
      check(){},
      resolveHost(){
        if (fault==='host') throw Error('ENOENT')
        return '/Applications/Orca.app/Contents/MacOS/Orca'
      },
      find:async()=>'/fixture/python3',
      launch(file,args,opts,callback){
        launches++
        if (fault==='launch') throw Error('spawn failed')
        const mode=args[2]
        const child={stdin:new PassThrough(),stderr:new PassThrough(),kill(){kills++}}
        const finish=result=>{
          child.stderr.end()
          callback(null,JSON.stringify(result))
        }
        if (mode==='enable') {
          queueMicrotask(()=>{
            child.stderr.write('{"stage":"commit"}\n')
            started.resolve(finish)
          })
        } else queueMicrotask(()=>finish(mode==='revoke'?confirmedRevoke(2):base))
        return child
      }
    }
    const rail=railController(async(mode,hash,opts,job)=>{
      if (mode==='audit') {audits++;return base}
      return runRail(mode,hash,fault==='arguments'?{bad:1n}:opts,job,deps)
    },()=>{},()=>null)
    t.after(()=>rail.dispose())
    await rail.status()
    const failed=await rail.change({action:'retry'})
    assert.equal(failed.outcome,'error')
    assert.match(failed.reason,failure==='host'?/ENOENT/:failure==='launch'?/spawn failed/:/BigInt/i)
    assert.equal(launches,failure==='launch'?1:0)
    fault=null
    await settle()
    assert.equal((await rail.change({action:'retry'})).outcome,'ok')
    await settle()
    const committing=rail.change({action:'enable',hash:'H',confirm:true})
    const finish=await started.promise
    assert.equal((await rail.status()).stage,'commit')
    t.mock.timers.tick(90000)
    assert.equal((await committing).outcome,'error')
    assert.equal(kills,0)
    await settle()
    await assert.rejects(rail.change({action:'retry'}),/操作正在进行中/)
    const beforeExit=audits
    finish(base)
    await settle()
    assert.equal(audits,beforeExit+1)
    assert.equal((await rail.change({action:'revoke',confirm:true})).outcome,'ok')
    rail.dispose()
  }
})

test('R3-2: a live child owns the slot after commit timeout until its close callback', {timeout:15000},async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const base={state:'factory',active:false,qualified:true,scope:'revoked',hash:'H',generation:1}
  const commit=Promise.withResolvers(),closed=Promise.withResolvers(),audited=Promise.withResolvers()
  let child,exited=false
  const deps={
    check(){},resolveHost:()=>'/Applications/Orca.app/Contents/MacOS/Orca',find:async()=>process.execPath,
    launch(file,args,opts,callback){
      // Only the parent clock is mocked. The fixture process stays alive on
      // its private IPC channel after reading the normal commit handshake.
      child=spawn(file,['-e',`
        process.on('disconnect',()=>process.exit(0))
        process.on('message',()=>process.disconnect())
        process.stdin.resume()
        process.stderr.write(JSON.stringify({stage:'commit'})+'\\n')
      `],{stdio:['pipe','pipe','pipe','ipc']})
      child.on('error',commit.reject)
      child.once('close',(code,signal)=>{
        exited=true
        closed.resolve({code,signal})
        callback(null,JSON.stringify(base))
      })
      return child
    }
  }
  t.after(()=>{if (child?.connected) child.disconnect()})
  const rail=railController(async(mode,hash,opts,job)=>{
    if (mode==='enable') return runRail(mode,hash,opts,job,deps)
    if (mode==='audit' && exited) audited.resolve()
    return base
  },s=>{if (s.stage==='commit') commit.resolve()},()=>null)
  t.after(()=>rail.dispose())
  await rail.status()
  const work=rail.change({action:'enable',confirm:true,hash:'H'})
  await commit.promise
  t.mock.timers.tick(90000)
  assert.equal((await work).outcome,'error')
  await settle()
  assert.equal(child.killed,false)
  assert.equal(child.exitCode,null)
  await assert.rejects(rail.change({action:'retry'}),/操作正在进行中/)
  child.send('finish')
  assert.deepEqual(await closed.promise,{code:0,signal:null})
  await audited.promise
  await settle()
  assert.equal((await rail.change({action:'retry'})).outcome,'ok')
})
