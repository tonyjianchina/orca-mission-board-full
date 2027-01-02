import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {registerBridgeHello} from '../worker.mjs'
import {windowReload} from './reload.mjs'
import {bridgeWindows,bridgeStatus,parseRail,railController,targetDigestCache,dependencyStamp,buildStamp} from './lifecycle.mjs'
import {pairedNavigation} from '../navigation-tickets.mjs'
import {navigate,resolveNavigationTarget} from '../actions.mjs'
const gen='0123456789ab'
function windows(stale=[]) {
  let time=0
  const events=[]
  const status={active:true,bridgeGen:gen,installEventId:'id',staleAtCommit:stale,
    capabilities:{navigationBridge:true}}
  const api=bridgeWindows(()=>status,async (...entry)=>{
    await new Promise(resolve=>setImmediate(resolve))
    events.push(entry)
    return true
  },()=>time)
  return {...api,status,events,advance:ms=>time+=ms}
}
test('重载仅限仍未接通的面板，其他窗口已接通或旧提示已读也可恢复',async()=>{
  const w=windows()
  await w.update('A',gen)
  await w.update('B')
  assert.equal(w.reloadEvent('B'),null)
  w.advance(6500)
  assert.equal(w.reloadEvent('B'),'id')
  assert.equal(w.reloadEvent('A'),null)
  assert.equal(w.reloadEvent('unknown'),null)
  w.status.busy=true
  assert.equal(w.reloadEvent('B'),null)
  w.status.busy=false
  w.advance(9000)
  assert.equal(w.reloadEvent('B'),null)
})
test('仅原面板能确认一次重载，撤销、重连或安装变化会中止',async()=>{
  let event='install',pressed=0
  const reload=windowReload(()=>event,async()=>({
    read:async()=>pressed?'requested':'ready',confirm(){pressed++},stop(){}
  }))
  const ctx={panel:{id:'A'},signal:new AbortController().signal}
  const request=async()=>({...await reload.prepare({event},ctx),confirm:true})
  const stale=await request()
  event=null
  assert.equal(await reload.commit(stale,ctx),'cancelled')
  event='install2'
  assert.equal(await reload.commit({...await request(),confirm:false},ctx),'cancelled')
  const input=await request()
  assert.equal(await reload.commit(input,{...ctx,panel:{id:'B'}}),'cancelled')
  assert.equal(pressed,0)
  assert.equal(await reload.commit(input,ctx),'requested')
  assert.equal(await reload.commit(input,ctx),'cancelled')
  assert.equal(pressed,1)
})
test('unknown window never asks for reload, heartbeat TTL is per window and generation',async()=>{
  const w=windows()
  await w.update('A')
  w.advance(7000)
  assert.equal((await w.update('A')).notice,false)
  assert.deepEqual(w.events,[])
  await w.update('A',gen)
  assert(w.usable('A'))
  assert(!w.usable('B'))
  assert(!w.usable('A','ffffffffffff'))
  w.advance(5000)
  await w.update('A',gen)
  w.advance(14999)
  assert(w.usable('A'))
  w.advance(1)
  assert(!w.usable('A'))
  assert.deepEqual(w.events,[['confirm','id']])
})
test('two stale panels serialize durable consumption before a single delivery',async()=>{
  const w=windows(['A','B'])
  await Promise.all(['A','B'].map(id=>w.update(id)))
  w.advance(5999)
  assert.equal((await w.update('A')).notice,false)
  w.advance(1)
  const results=await Promise.all(['A','B'].map(id=>w.update(id)))
  assert.equal(results.filter(r=>r.notice).length,1)
  assert.deepEqual(w.events,[['consume','id']])
  await w.update('C',gen)
  assert(w.status.firstLaunchConfirmed)
  assert.equal((await w.update('B')).notice,false)
  w.status.active=false
  assert(!w.usable('C'))
})
test('old generation is evidence and cannot claim the new ticket',async()=>{
  const w=windows()
  await w.update('A','aaaaaaaaaaaa')
  w.advance(6000)
  assert(!w.usable('A'))
  assert((await w.update('A')).notice)
})
test('an upgrade preserves the first click through a verified navigation-only heartbeat',async()=>{
  const w=windows(['A'])
  const old='aaaaaaaaaaaa'
  w.status.navigationPredecessors=[old]
  Object.assign(w.status.capabilities,{nativePicker:true,readSync:true})
  const handlers={}
  const register=(name,handler)=>{handlers[name]=handler}
  const orca={panels:{handle:register,post(){}},commands:{register},host:{call:async()=>{}}}
  const navigation=pairedNavigation(orca,(id,generation)=>w.canNavigate(id,generation))
  registerBridgeHello(orca,{windows:w,status:async()=>w.status},navigation,()=>null,
    {claim:()=>assert.fail('old renderer cannot pick models')})
  const panel={id:'A',surface:'editor'}
  const {ticket:token}=navigation.open('peer',{session:'target'},panel)
  const input={generation:old,token}
  assert.equal(handlers.claimNavigation(input,{panel}),null)
  assert.deepEqual(await handlers.bridgeHello(input,{panel}),{token})
  assert.equal(handlers.claimNavigation(input,{panel:{id:'B'}}),null)
  assert.equal(handlers.claimNavigation(input,{panel}).session,'target')
  handlers.navigatePaired({...input,result:'opened'})
  assert.equal(await navigation.result(token),'已打开原会话')
  w.advance(6000)
  assert.equal((await w.update('A')).notice,false)
  assert.equal(w.reloadEvent('A'),null)
  w.status.capabilities.nativeChatEmbed=true
  assert.equal(w.reloadEvent('A'),'id')
  assert(!w.usable('A'))
  assert.deepEqual(w.events,[])
  w.advance(9000)
  assert(!w.canNavigate('A'))
  await handlers.bridgeHello(input,{panel})
  assert(w.canNavigate('A'))
  w.status.active=false
  assert(!w.canNavigate('A'))
})
test('bridgeHello immediately refreshes only the newly ready panel, never on renewal',async()=>{
  const w=windows(), posts=[]
  let hello
  const panels={
    handle(name,handler){assert.equal(name,'bridgeHello');hello=handler},
    post(...args){posts.push(args)}
  }
  const rail={windows:w,status:async()=>w.status}
  registerBridgeHello({panels},rail,{pulse:()=>null},()=>({at:37}))
  const ctx={panel:{id:'A'}}
  assert.equal((await w.update('A')).ready,false)
  await hello({generation:'aaaaaaaaaaaa'},ctx)
  assert.deepEqual(posts,[])
  await hello({generation:gen},ctx)
  assert.deepEqual(posts,[['updated',{at:37},{panel:'A'}]])
  assert(!w.usable('B'))
  w.advance(5000)
  await hello({generation:gen},ctx)
  assert.equal(posts.length,1)
  w.advance(15000)
  await hello({generation:gen},ctx)
  assert.equal(posts.length,2)
})
test('renderer digest expires after five seconds and misses on every identity change',()=>{
  let time=0,reads=0
  const identity={dev:1n,ino:2n,mtimeNs:3n,size:4n}
  const digest=targetDigestCache((_,opts)=>{
    assert.equal(opts.bigint,true)
    return identity
  },()=>String(++reads),()=>time)
  const first=digest('app')
  for(time=1;time<5000;time+=17) assert.equal(digest('app'),first)
  assert.equal(reads,1)
  time=5000
  assert.notEqual(digest('app'),first)
  assert.equal(reads,2)
  for(const key of Object.keys(identity)) {
    const previous=digest('app')
    identity[key]++
    assert.notEqual(digest('app'),previous,key)
  }
  assert.equal(reads,6)
  digest('replacement')
  assert.equal(reads,7)
})
test('cached renderer cannot mask revocation, pending swaps, ledger changes, stop flags or replacement',async t=>{
  const root=mkdtempSync(join(tmpdir(),'board-status-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=name=>join(root,name)
  const write=(name,data)=>writeFileSync(file(name),JSON.stringify(data))
  const info={active:true,installEventId:'id',targetPath:file('App.js'),consentPath:file('consent.json'),
    lastRevokedGeneration:0,disabledPaths:[file('disabled-v2')],hash:createHash('sha256').update('abc').digest('hex')}
  const mutations=[
    ()=>write('consent.json',{lastRevokedGeneration:1}),
    ()=>write('transaction.json',{state:'prepared'}),
    ()=>write('ledger.json',{activeInstall:{verified:true,installEventId:'other'}}),
    ()=>{writeFileSync(file('new'),'xyz');renameSync(file('new'),info.targetPath)},
    ()=>write('disabled-v2',true)
  ]
  for(const mutate of mutations) {
    writeFileSync(info.targetPath,'abc')
    write('consent.json',{lastRevokedGeneration:0})
    write('transaction.json',{state:'verified'})
    write('ledger.json',{activeInstall:{verified:true,installEventId:'id'}})
    const rail=railController(async()=>info)
    assert((await rail.status()).active)
    mutate()
    assert.equal((await rail.status()).active,false)
  }
})
test('ASCII IPC and minimum permissions',()=>{
  const m=JSON.parse(readFileSync(new URL('../orca-plugin.json',import.meta.url)))
  assert.deepEqual(m.capabilities.map(c=>c.kind),['agent:read','workspace:read','workspace:write','storage:own'])
  assert.deepEqual(m.contributes.events.map(e=>e.on),['agent.status.changed','workspace.changed'])
  const signal=bridgeStatus({needs:99999999999,unread:1},{active:true,bridgeGen:gen},98765)
  assert.match(signal.text,/^[\x20-\x7e]{1,64}$/)
  assert(signal.tooltip.length<=256 && !signal.visible)
})
test('negative JSON still carries diagnostics, retry never grants',async()=>{
  assert.equal(parseRail('{"state":"needs-diagnostic","error":true}').state,'needs-diagnostic')
  const calls=[]
  const c=railController(async name=>{calls.push(name);return {state:'needs-diagnostic'}})
  await c.change({action:'retry'})
  assert.deepEqual(calls,['audit','retry'])
})
test('有会话 ID 时保留目标，纯工作区仍可用 CLI 打开',async()=>{
  const task={host:'peer',jump:{kind:'session',session:'s'},children:[{jump:{kind:'remote',id:'tree'}}]}
  assert.equal(resolveNavigationTarget(task,null,false),task.jump)
  assert.equal(resolveNavigationTarget(task,0,false).kind,'worktree')
  assert.equal(await navigate(null,task,0,async()=>{}),'已向配对主机请求打开工作区')
})
test('首次安装完成后才打开的面板也能收到一次重载提示',async()=>{
  const w=windows()
  w.status.installedAtStartup=true
  await w.update('later')
  w.advance(6000)
  assert((await w.update('later')).notice)
  assert.equal((await w.update('later')).notice,false)
})
test('all terminal responses include a bilingual message and unknown errors fail',async()=>{
  const locale=readFileSync(new URL('../panel/locale.js',import.meta.url),'utf8')
  let claim,finish
  const panel={id:'a',surface:'editor'}
  const navigation=pairedNavigation({panels:{handle:(_,f)=>claim=f},commands:{register:(_,f)=>finish=f},host:{call:async()=>{}}})
  for(const result of ['opened','opened-local','opened-owner','overridden','cancelled','gone','missing','unsupported','unreachable',
    'ambiguous','tab-missing','timeout','unclaimed','unavailable','failed','wrong']) {
    const {ticket:token}=navigation.open('peer',{session:'S'},panel)
    claim({token},{panel})
    finish({token,result})
    let message
    try {message=await navigation.result(token);assert(result.startsWith('opened'))}
    catch(e){assert(!result.startsWith('opened'));message=e.message}
    assert(locale.includes('"'+message+'":'),message)
    assert.equal(message.includes('⌘R'),['timeout','unclaimed','unavailable','failed','wrong'].includes(result))
  }
})
test('Native read adapter preserves manual read checks and exact turn evidence',async()=>{
  const {runInNewContext}=await import('node:vm')
  const sync=runInNewContext(readFileSync(new URL('./native.js',import.meta.url),'utf8')+'\nsyncBoardReads',{generation:gen,__mbTabHost:()=> 'local'})
  const key='structured-agent-session-x:pane',acks=[]
  const agent={state:'done',stateStartedAt:10,updatedAt:11}
  const state={unifiedTabsByWorktree:{one:[{contentType:'agent-session',entityId:'x'}]},agentStatusByPaneKey:new Map([[key,agent]]),unreadAgentCompletionPanes:{[key]:'agent-completion'},
    manuallyUnreadTurnsByPaneKey:{},acknowledgedAgentsByPaneKey:{},acknowledgeAgents:keys=>acks.push(...keys)}
  for(const stale of [false,true]) await sync({getState:()=>state},{invokeCommand:async({args})=>{
    assert.equal(args.generation,gen)
    assert.equal(args.turns[0][0],key)
    if(stale) agent.updatedAt++
    return [key]
  }},'publisher.mission-board',()=>true)
  assert.deepEqual(acks,[key])
})

test('native chat requires a new, complete hello per wide window and installation',async()=>{
  const w=windows(),chat='98a27d8e-e248-428a-a7fb-9f91c0823963'
  const cap=w.status.capabilities
  Object.assign(cap,{nativeChatEmbed:true,nativeChatProbe:1})
  const handlers={}
  registerBridgeHello({panels:{handle:(name,fn)=>handlers[name]=fn}},
    {windows:w,status:async()=>w.status},{pulse:()=>null},()=>null)
  const hello=(input,panel={})=>handlers.bridgeHello({generation:gen,...input},
    {panel:{id:'A',surface:'editor',contributionId:'wide',...panel}})
  for(const patch of [{surface:'panel'},{contributionId:'board'}]) {
    await hello({chat},patch)
    assert(!w.drawer('A',gen))
    assert(w.canNavigate('A',gen))
  }
  await hello({chat})
  assert.equal(w.drawer('A',gen),chat)
  assert(!w.drawer('B',gen))
  for(const generation of [null,undefined,false,'',1,'broken']) {
    await hello({chat,generation})
    assert(!w.drawer('A',gen))
    assert(!w.canNavigate('A',gen))
    await hello({chat})
    assert.equal(w.drawer('A',gen),chat)
  }
  for(const invalid of [null,{},1,true,'untrusted',undefined]) {
    await hello({chat:invalid})
    assert(!w.drawer('A',gen))
    await hello({chat})
    assert.equal(w.drawer('A',gen),chat)
  }
  await w.update('A',null,null,true)
  assert(!w.drawer('A',gen))
  await hello({chat})
  w.status.installEventId='new-install'
  assert(!w.drawer('A',gen))
  await hello({chat})
  w.advance(15000)
  await w.update('A')
  assert(!w.drawer('A',gen))
})

test('Electron reads physical ASAR metadata and refuses a missing or virtual host file',()=>{
  const files=[]
  const runtime={versions:{electron:'test'},getBuiltinModule:name=>{
    assert.equal(name,'original-fs')
    return {statSync:(file,opts)=>{
      assert.deepEqual(opts,{bigint:true})
      files.push(file)
      return {isFile:()=>true,nlink:1n,ino:BigInt(files.length),size:10n,mtimeNs:20n,ctimeNs:30n}
    }}
  }}
  const folder='/synthetic/Contents'
  assert.equal(buildStamp(folder,runtime),'1:10:20:30/2:10:20:30/3:10:20:30/4:10:20:30/5:10:20:30/6:10:20:30')
  assert.deepEqual(files,['Info.plist','Resources/app.asar','MacOS/Orca',
    'Frameworks/Electron Framework.framework/Resources/Info.plist',
    'Frameworks/Electron Framework.framework/Electron Framework','_CodeSignature/CodeResources'].map(f=>join(folder,f)))
  assert.equal(buildStamp(folder,{versions:runtime.versions}),null)
  for(const patch of [{isFile:()=>false},{nlink:2n}]) {
    const getBuiltinModule=()=>({statSync:file=>({isFile:()=>true,nlink:1n,ino:1n,size:1n,mtimeNs:2n,ctimeNs:3n,
      ...file.endsWith('.asar')&&patch})})
    assert.equal(buildStamp(folder,{...runtime,getBuiltinModule}),null)
  }
})

test('a same-version replacement invalidates a checked native grant without running discovery on refresh',async t=>{
  const root=mkdtempSync(join(tmpdir(),'board-proof-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=name=>join(root,name),files=['hook.js']
  const write=(n,data)=>writeFileSync(file(n),JSON.stringify(data))
  write('hook.js','aaa')
  const proof=dependencyStamp(root,files),chat='ca9ec282-9dff-497e-83a1-fb1d516fecbd'
  assert(proof)
  for(const names of [[],['..'],['../test.js'],['/other.js'],null]) assert.equal(dependencyStamp(root,names),null)
  const info={active:true,capabilities:{nativeChatEmbed:true,nativeChatProbe:1,navigationBridge:true},
    bridgeGen:gen,installEventId:'event',firstLaunchConfirmed:true,dependencyStamp:proof,
    rendererRoot:root,targetPath:file('App.js'),consentPath:file('consent.json'),
    lastRevokedGeneration:0,hash:createHash('sha256').update('abc').digest('hex')}
  const run=async(mode)=>{ assert.equal(mode,'audit');return info }
  writeFileSync(info.targetPath,'abc')
  write('consent.json',{lastRevokedGeneration:0})
  write('transaction.json',{state:'verified'})
  write('ledger.json',{activeInstall:{verified:true,installEventId:'event',dependencyFiles:files,dependencyStamp:proof}})
  let stamp='original'
  for(const mutate of [()=>{stamp='replacement'},()=>{write('new','bbb');renameSync(file('new'),file('hook.js'))}]) {
    const rail=railController(run,()=>{},()=>stamp)
    t.after(()=>rail.dispose())
    assert((await rail.status()).active)
    await rail.windows.update('A',gen,chat)
    assert.equal(rail.windows.drawer('A',gen),chat)
    for(let i=0;i<10;i++) assert((await rail.status()).active)
    mutate()
    assert(!rail.windows.drawer('A',gen))
    assert(!(await rail.status()).active)
  }
})

test('frozen snapshots publish new seq on confirm/consume and ignore stale writes after install replacement',async()=>{
  let time=0,seq=1
  let current=Object.freeze({active:true,bridgeGen:gen,installEventId:'ev1',staleAtCommit:['A'],
    capabilities:{navigationBridge:true},seq})
  let gate=Promise.withResolvers()
  let entered=Promise.withResolvers()
  const events=[]
  const api=bridgeWindows(()=>current,async(mode,event)=>{
    events.push([mode,event])
    if (mode==='consume' && event==='ev1') {
      entered.resolve()
      await gate.promise
    }
    return true
  },()=>time,(event,confirm)=>{
    if (current.installEventId!==event) return
    current=Object.freeze({...current,seq:++seq,
      ...(confirm?{firstLaunchConfirmed:true,noticeConsumed:true}:{noticeConsumed:true})})
  })
  // Item 13: Wait until ev1 genuinely enters persist('consume') before replacing with ev2!
  await api.update('A')
  time+=6000
  const pending=api.update('A')
  await entered.promise
  current=Object.freeze({active:true,bridgeGen:gen,installEventId:'ev2',staleAtCommit:['B'],
    capabilities:{navigationBridge:true},seq:++seq})
  gate.resolve()
  const res=await pending
  assert.equal(res.notice,false)
  assert.equal(current.noticeConsumed,undefined)
  // Same-event consume on ev2 succeeds and publishes new seq on frozen snapshot.
  await api.update('B')
  time+=6000
  const seqBeforeConsume=current.seq
  const res2=await api.update('B')
  assert.equal(res2.notice,true)
  assert.equal(current.noticeConsumed,true)
  assert(current.seq>seqBeforeConsume)
  // Confirm on frozen snapshot publishes new seq cleanly without TypeError.
  const seqBeforeConfirm=current.seq
  await api.update('A',gen)
  assert.equal(current.firstLaunchConfirmed,true)
  assert(current.seq>seqBeforeConfirm)
  assert.deepEqual(events,[['consume','ev1'],['consume','ev2'],['confirm','ev2']])
})
