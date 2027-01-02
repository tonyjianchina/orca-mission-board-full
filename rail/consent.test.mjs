import {test} from 'node:test'
import assert from 'node:assert/strict'
import {railController} from './lifecycle.mjs'
import {standardTarget,navigate} from '../actions.mjs'
import {setImmediate as settle} from 'node:timers/promises'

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
  const installed={...initial,scope:'auto-heal-mac',active:true,hash:'B',installDefault:false}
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
  const initial={scope:'auto-heal-mac',version:'1.4.324',hash:'A',qualified:true,active:true}
  const rail=railController(async (mode,hash,options)=>{
    calls.push(mode)
    if(mode==='revoke') return {scope:'revoked',active:false}
    if(mode==='auto') {
      assert.equal(hash,'B')
      assert.equal(options.version,'1.4.326')
      return {...initial,version:options.version,hash:'C'}
    }
    if(stamp==='326') return {...initial,active:false,version:'1.4.326',hash:'B',forward:true}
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
    const grant={scope:'auto-heal-mac',qualified:true,hash:'A'}
    const rail=railController(async mode=>{
      calls.push(mode)
      if(mode==='revoke') return {scope:'revoked',active:false}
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
    return mode==='enable'?{state:'present',hash:'B'}:{state:'available',hash:'A'}
  })
  const confirm = {action:'enable',hash:'A',confirm:true}
  const results = await Promise.allSettled([rail.change(confirm),rail.change(confirm)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  await assert.rejects(rail.change(confirm))
  assert.equal((await rail.status()).active,true)
  await rail.change({action:'revert',hash:'B',confirm:true})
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
    const base={state:'factory',installDefault:true,hash:'abc'}
    const rail=railController(async mode=>{
      if(mode==='audit') return stop==='disabled' && attempts ? {disabled:true} : base
      if(mode==='revoke') return {scope:'revoked'}
      assert.equal(mode,'install-default')
      attempts++
      if(attempts===1 || stop==='busy')
        return {...base,error:true,reason:'profile conflict',permanent:stop==='permanent'}
      return {active:true}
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
    return {active:true,scope:'auto-heal-mac',hash:'B',generation:3}
  })
  const input={action:'enable-auto',hash:'A',generation:2,confirm:true,clearDisabled:true}
  for(const patch of [{confirm:false},{generation:1},{generation:undefined},{hash:'B'}])
    await assert.rejects(rail.change({...input,...patch}))
  const results=await Promise.allSettled([rail.change(input),rail.change(input)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.deepEqual(calls,[{mode:'enable-auto',hash:'A',options:{...input,version:'1.4.326',appAsarHash:'asar'}}])
  assert.equal((await rail.status()).scope,'auto-heal-mac')
  const unsupported=railController(async()=>({state:'factory',qualified:false,hash:'A',generation:2}))
  await assert.rejects(unsupported.change(input))
})

test('same-build bridge updates need an explicit fresh click and keep recovery unchanged',async()=>{
  const calls=[]
  const status={active:true,capabilities:{navigationBridge:true},qualified:true,
    generation:2,version:'1.4.326',appAsarHash:'asar',hash:'A'}
  const input={action:'upgrade',confirm:true,generation:2,hash:'A'}
  const rail=railController(async (mode,hash,options)=>{
    if (mode==='audit') return status
    calls.push({mode,hash,options})
    return {...status,capabilities:{...status.capabilities,ownerWindow:true,nativePicker:true,readSync:true}}
  })
  for (const patch of [{generation:1},{hash:'stale'},{confirm:false}])
    await assert.rejects(rail.change({...input,...patch}))
  await rail.change({...input,clearDisabled:true})
  await assert.rejects(rail.change(input))
  for (const patch of [{active:false},{disabled:true},{qualified:false},{capabilities:{}},
    {capabilities:{navigationBridge:true,ownerWindow:true,nativePicker:false,readSync:false,readSyncReason:'contract_mismatch'}}]) {
    const other=railController(async()=>({...status,...patch}))
    await assert.rejects(other.change(input))
  }
  assert.deepEqual(calls,[{mode:'enable',hash:'A',options:{confirm:true,upgrade:true,
    generation:2,version:'1.4.326',appAsarHash:'asar'}}])
})

test('startup restores only an authorized, compatible forward upgrade',async()=>{
  for(const [scope,extra,expected] of [
    ['revoked',{},['audit']],
    ['auto-heal-mac',{forward:false},['audit','coordinate']],
    ['auto-heal-mac',{qualified:false},['audit','coordinate']],
    ['auto-heal-mac',{pausedReason:'profile conflict'},['audit','coordinate']],
    ['auto-heal-mac',{},['audit','coordinate','auto']]
  ]){
    const calls=[]
    const rail=railController(async mode=>{
      calls.push(mode)
      return {scope,state:'factory',hash:'x',forward:true,qualified:true,...extra}
    })
    await rail.status()
    assert.deepEqual(calls,expected)
  }
})

test('upgrading a verified earlier bridge is explicit and preserves recovery preferences',async()=>{
  for(const scope of ['revoked','auto-heal-mac']) {
    const calls=[]
    const prior={active:true,state:'recorded-installed',scope,qualified:true,hash:'A',version:'1.4.324',
      capabilities:{navigationBridge:true},generation:2}
    const rail=railController(async(mode,hash,opts)=>{
      if(mode==='audit'||mode==='coordinate')return prior
      calls.push(mode)
      assert.equal(hash,'A')
      assert.equal(opts.clearDisabled,undefined)
      return {...prior,hash:'B',capabilities:{navigationBridge:true,ownerWindow:true}}
    })
    await rail.status()
    const upgrade={action:'upgrade',confirm:true,hash:'A',generation:2}
    for(const patch of [{generation:1},{hash:'wrong'},{action:'enable-auto'},{confirm:false}])
      await assert.rejects(rail.change({...upgrade,...patch}))
    assert.deepEqual(calls,[])
    await rail.change(upgrade)
    assert.deepEqual(calls,['enable'])
    assert.equal((await rail.status()).scope,scope)
    await assert.rejects(rail.change({...upgrade,hash:'B'}))
  }
})

test('disable-auto stops 60s polling while keeping active install and metaBusy separated from busy',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const seen=[]
  const calls=[]
  let stamp='329'
  const gate=Promise.withResolvers()
  const base={scope:'auto-heal-mac',state:'recorded-installed',version:'1.4.329',hash:'H',
    appAsarHash:'asar',qualified:true,active:true,generation:3,lastRevokedGeneration:0,
    consentPersisted:true,bridgeGen:'0123456789ab',installEventId:'e'.repeat(32)}
  const rail=railController(async(mode,hash,opts)=>{
    calls.push({mode,hash,opts})
    if (mode==='audit' || mode==='coordinate') return base
    if (mode==='disable-auto') {
      await gate.promise
      return {...base,scope:'revoked',generation:4}
    }
    return base
  },s=>seen.push(s),()=>stamp)
  t.after(()=>rail.dispose())
  await rail.status()
  // Wrong generation, boolean generation, missing confirm rejected.
  for (const bad of [{action:'disable-auto',confirm:true,generation:2},{action:'disable-auto',confirm:true,generation:true},
    {action:'disable-auto',confirm:false,generation:3}])
    await assert.rejects(rail.change(bad))
  const pending=rail.change({action:'disable-auto',confirm:true,generation:3})
  const mid=seen.at(-1)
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
  // Advancing stamp & 60s timer must NOT trigger coordinate or auto.
  const countBefore=calls.length
  stamp='330'
  t.mock.timers.tick(120000)
  await settle()
  assert.equal(calls.length,countBefore)
})

test('cancel binds controllerId and targetActionId, and grant/disable-auto do not clear build failures',async t=>{
  let gate=Promise.withResolvers()
  const base={scope:'revoked',state:'factory',version:'1.4.329',hash:'H',appAsarHash:'asar',
    qualified:true,active:false,generation:1,lastRevokedGeneration:0,consentPersisted:true}
  let state={...base}
  const rail=railController(async(mode)=>{
    if (mode==='audit') return state
    if (mode==='enable-once') {
      await gate.promise
      return {...state,error:true,failurePhase:'preflight',reason:'preflight: shape mismatch',permanent:true}
    }
    if (mode==='grant') return {...state,scope:'auto-heal-mac',generation:2}
    if (mode==='retry') return state
    return state
  })
  t.after(()=>rail.dispose())
  await rail.status()
  const run=rail.change({action:'enable-once',confirm:true,hash:'H',generation:1,clearDisabled:true})
  const cur=await rail.status()
  assert.equal(cur.cancellable,true)
  await assert.rejects(rail.change({action:'cancel',targetActionId:cur.actionId+99,controllerId:cur.controllerId}))
  await assert.rejects(rail.change({action:'cancel',targetActionId:cur.actionId,controllerId:'wrong-controller'}))
  gate.resolve()
  const failed=await run
  assert.equal(failed.outcome,'error')
  assert.equal((await rail.status()).backoff,true)
  assert.equal((await rail.status()).backoffSource,'memory')
  // Grant does NOT clear build failure cache; explicit retry DOES.
  await rail.change({action:'grant',confirm:true,hash:'H',generation:1})
  assert.equal((await rail.status()).backoff,true)
  await rail.change({action:'retry'})
  assert.equal((await rail.status()).backoff,undefined)
})
