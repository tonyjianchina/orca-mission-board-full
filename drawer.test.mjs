import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build,conversationKey,questionDetails,summary} from './model.mjs'
import {agentHistory,visibleTranscript} from './sources.mjs'
import {conversation,drawerBridge,fitDetail} from './drawer.mjs'
import {replyHandler} from './actions.mjs'
import {completionState} from './read-state.mjs'
import {railController} from './rail/lifecycle.mjs'

const a='11000000-0000-4000-8000-000000000001'
const b='11000000-0000-4000-8000-000000000002'
const generation='123456abcdef'
const panel={id:'editor-A',surface:'editor',contributionId:'wide'}
const box=[1200,800,550,110,650,690]
const message=(role,text,extra={})=>({kind:'message',role,text,...extra})
const entries=[message('user','第一问'),message('assistant','第一答'),message('user','第二问'),
  message('assistant','第二答'),message('user','第三问'),message('assistant','第三答')]
function sample(session=a,host='local') {
  const at=Date.now(),id=host+'/agent/'+session
  const place={kind:'chat',worktreeId:'folder:W',paneKey:'structured-agent-session-'+session+':nonce',
    orcaSessionId:session,hostId:'local',updatedAt:at,agent:'codex'}
  return {id,host,at,session,canReply:true,conversation:place,agent:place.agent,title:'重名',detail:'第三答',
    owner:'helper',lane:'done',roundId:'turn',source:'bot',jump:{kind:'chat',bot:'bot',id:place.worktreeId,session}}
}
function fixture(t,rows=[sample(a),sample(b)]) {
  const board={rows,at:Date.now(),problems:[]}
  const handlers={},events=[],calls=[]
  const status={active:true,qualified:true,bridgeGen:generation,installEventId:'grant-1',
    capabilities:{nativeChatProbe:1,nativeChatEmbed:true,navigationBridge:true}}
  const check={usable:true,chat:'7068917c-d93e-4b49-92b6-8eadefcfda19'}
  const rail={windows:{drawer:(id,gen)=>check.usable && gen===generation && id===panel.id && check.chat},status:async()=>status}
  const api={panels:{handle:(key,fn)=>handlers[key]=fn,post:(name,data,to)=>events.push({name,data,to})}}
  const harness={board,status,check,handlers,events,calls,rail}
  async function run(host,args) {
    calls.push({host,args})
    const row=rows.find(r=>r.host===host && 'orca_session_id:'+r.session===args[2])
    assert(row)
    if (harness.hook) await harness.hook(row,args)
    if (args[1]==='show') return {kind:'chat',orcaSessionId:row.session,
      places:[{orcaSessionId:row.session,updatedAt:row.at,...row.conversation}]}
    assert.equal(args[1],'read')
    return {orcaSessionId:row.session,entries}
  }
  const bridge=drawerBridge(api,rail,()=>board,run,()=>check.read)
  t.after(()=>bridge.dispose())
  const load=(row=rows[0],p=panel)=>bridge.load(row,{conversationKey:conversationKey(row)},p)
  const exec=(name,input,p=panel)=>handlers[name](name==='claimDrawer'?{chat:check.chat,...input}:input,{panel:p})
  return Object.assign(harness,{bridge,load,exec})
}

test('last 100 events stay ordered, with only user and assistant message text and a truncation notice',async()=>{
  const filtered=[
    {kind:'tool',role:'assistant',text:'tool'},
    {kind:'reasoning',role:'assistant',text:'reasoning'},
    message('system','system'),message('developer','policy'),message('tool','secret'),
    message('user','──── From: worker'),message('user','[ORCA:bot]'),
    message('assistant','thought',{channel:'analysis'}),message('assistant','hidden',{hidden:true}),
    message('assistant','internal',{visibility:'private'}),message('assistant','analysis',{reasoning:true}),
    message('assistant','prefix <think>not public</think>'),message('assistant','tool',{toolCallId:4}),
    {role:'assistant',type:'reasoning',text:'internal'},null
  ]
  const historyEntries=[...Array.from({length:100-filtered.length-6},()=>({kind:'status'})),
    ...filtered,...entries.slice(0,5),message('assistant','第三答',{shortened:true})]
  const seen=[]
  const value=await agentHistory('paired',a,async(host,args)=>{
    seen.push([host,...args])
    return {orcaSessionId:a,entries:historyEntries}
  })
  assert.deepEqual(seen,[['paired','agent','read','orca_session_id:'+a,'--limit','100']])
  assert.equal(value.history.limited,true)
  assert.deepEqual(value.history.messages.map(x=>x.text),entries.map(x=>x.text))
  assert.equal(value.history.messages.at(-1).shortened,true)
  assert.deepEqual(value.turn,{answer:'第三答',prompt:'第三问',pending:false})
  const legacy={orcaSessionId:a,entries:[{role:'user',text:'unmodified\n 原文 '}]}
  assert.equal(visibleTranscript(legacy,a).history.messages[0].text,legacy.entries[0].text)
  assert.deepEqual(visibleTranscript(legacy,a,true).history.messages,[])
  assert.deepEqual(visibleTranscript({orcaSessionId:a,entries:[...entries,message('user','ORCA:mail')]},a).turn,
    {answer:'第三答'})
  assert.equal(visibleTranscript({orcaSessionId:a,entries:[...entries,message('user','新问题')]},a).turn.pending,true)
})

test('multi-byte, escaped and oversized replies still fit a single SDK response without hiding the newest turn',()=>{
  const text=('💡测试\n"\u0001').repeat(60000)
  const data={history:{messages:[...entries,message('assistant',text)]},original:text,detail:text,choices:[{question:'go?'}]}
  const value=fitDetail(data)
  assert(Buffer.byteLength(JSON.stringify(value))<1024*1024)
  assert(value.history.limited && value.history.messages.at(-1).shortened)
  assert(value.history.messages.at(-1).text.endsWith('…'))
  assert.equal(value.choices,data.choices)
  assert.equal(data.detail,text)
  const list=Array.from({length:100},(_,i)=>message('user',String(i)+' '+text.slice(0,8000)))
  const shorter=fitDetail({history:{messages:list}})
  assert(shorter.history.limited)
  assert(shorter.history.messages.length>1)
  assert.deepEqual(shorter.history.messages,list.slice(-shorter.history.messages.length))
  assert(Buffer.byteLength(JSON.stringify(shorter))<1024*1024)
  for (const history of [null,{messages:[],error:'read'},{messages:entries}]) {
    const oversized=fitDetail({history,detail:text,original:text,context:text,criteria:text})
    assert(Buffer.byteLength(JSON.stringify(oversized))<960*1024)
    assert.equal(oversized.history?.error,history?.error)
    assert.equal(oversized.history?.messages.length,history?.messages.length)
    assert(oversized.context.endsWith('…') && oversized.criteria.endsWith('…'))
  }
  assert.throws(()=>fitDetail({history:{messages:entries},choices:[{question:text}]}),/任务详情过长/)
})

test('wrong and absent session receipts never disclose text, transport errors never try another host',async()=>{
  for (const id of [undefined,b]) {
    const result=await agentHistory('peer',a,async()=>({orcaSessionId:id,entries}))
    assert.deepEqual(result,{history:{error:'identity',messages:[]}})
  }
  const calls=[]
  const result=await agentHistory('peer',a,async(host)=>{calls.push(host);throw Error('private info')})
  assert.deepEqual(result,{history:{error:'unavailable',messages:[]}})
  assert.deepEqual(calls,['peer'])
  assert.equal((await agentHistory('peer','--help',()=>calls.push('wrong'))).history.error,'identity')
  assert.deepEqual(calls,['peer'])
})

test('loading only one selected chat reads its history once, even with equal titles',async t=>{
  const h=fixture(t)
  const [one,two]=h.board.rows
  const view=summary(h.board,{})
  assert.notEqual(view.rows[0].conversationKey,view.rows[1].conversationKey)
  assert(!JSON.stringify(view).includes('nonce'))
  assert.equal(h.calls.length,0)
  const data=await h.load(two)
  assert.deepEqual(h.calls.map(c=>c.args[1]),['show','read','show'])
  assert(h.calls.every(c=>c.args[2]==='orca_session_id:'+b))
  assert.equal(data.history.messages.length,6)
  assert.equal(data.original,'第三问')
  assert(data.access && data.ticket)
  assert.throws(()=>h.bridge.authorize(one,data,panel))
  assert.throws(()=>h.bridge.authorize(two,{...data,access:null},panel))
  assert.throws(()=>h.bridge.authorize(two,data,{...panel,id:'editor-B'}))
  h.bridge.authorize(two,data,panel)
  await assert.rejects(h.bridge.load(two,{conversationKey:conversationKey(one)},panel))
})

test('show must confirm the exact host, session, workspace, pane, agent, and unique place before read',async()=>{
  const row=sample(a,'remote')
  const original=row.conversation
  for (const places of [[],[original,original],...[{worktreeId:'other'},{hostId:'unrelated'},
    {orcaSessionId:b},{paneKey:'other'},{updatedAt:0},{agent:'other'},{kind:'terminal'}]
    .map(p=>[{...original,...p}])]) {
    let read=false
    const result=await conversation(row,true,async(host,args)=>{
      assert.equal(host,'remote')
      if (args[1]!=='show') read=true
      return {kind:'chat',orcaSessionId:a,places}
    })
    assert.equal(read,false)
    assert(result.readOnly && result.history.error==='identity')
    assert(!result.target)
  }
  const unhealthy=await conversation(row,false,()=>assert.fail())
  assert(unhealthy.readOnly)
})

test('a Bot item with no pane can use its existing verified CLI reply, never a synthetic native target',async()=>{
  const row=sample()
  row.id='local/item/private'
  row.number=17
  row.uid='private'
  row.conversation={}
  row.closedAt=row.at
  delete row.jump.id
  const item={number:17,uid:row.uid,owner:{botId:'bot'},chat:{id:a},status:'done',closedAt:row.at}
  row.question=questionDetails(item)
  for (const bad of [null,'owner','item','closed','duplicate','truncated']) {
    const calls=[]
    const result=await conversation(row,true,async(host,args)=>{
      calls.push(args[1])
      if (args[1]==='show') return {kind:'chat',orcaSessionId:a,places:[]}
      if (args[1]==='chats') return {truncated:bad==='truncated',chats:[{id:b},{id:a,closed:bad==='closed'},
        ...bad==='duplicate'?[{id:a}]:[]]}
      if (args[1]==='item') return {item:{...item,owner:{botId:bad==='owner'?'other':'bot'},
        chat:{id:bad==='item'?b:a}}}
      return {orcaSessionId:a,entries}
    })
    assert.equal(result.target,undefined)
    assert.equal(result.readOnly,!!bad)
    assert.equal(calls.includes('read'),!bad)
  }
})

test('unavailable, unpaired, old, unqualified or revoked hosts and narrow panels offer verified history without a ticket',async t=>{
  for (const patch of [{active:false},{qualified:false},{disabled:true},{busy:true},{bridgeGen:'stale'},
    {capabilities:{navigationBridge:true}},{installEventId:null},{offline:true},{narrow:true},{shared:true}]) {
    const h=fixture(t)
    Object.assign(h.status,patch)
    h.check.usable=!patch.offline
    if (patch.shared) h.board.rows[0].conversation.sharedSession=true
    const owner=patch.narrow?{...panel,surface:'panel',contributionId:'board'}:panel
    const data=await h.load(undefined,owner)
    assert(!data.ticket && data.access && !data.readOnly)
    assert.equal(data.history.messages.length,6)
    h.bridge.authorize(h.board.rows[0],data,owner)
    h.exec('drawerClosed',{access:data.access},owner)
    assert.throws(()=>h.bridge.authorize(h.board.rows[0],data,owner))
  }
})

test('two hosts sharing a native session keep independent fallback keys, duplicates in one list lock replies',()=>{
  const row=sample(),agent={...row.conversation,workspace:'bot',state:'done',lastAssistantMessage:'ok'}
  const sources=(id,agents)=>({host:{id,name:'same'},agents,workers:[],spaces:[],trees:[],items:[],projects:[],bots:[]})
  const pair=build({data:[sources('local',[agent]),sources('peer',[agent])],problems:[]})
  assert(pair.rows.every(r=>r.canReply && r.conversation.sharedSession))
  assert.deepEqual(pair.rows.filter(r=>r.native).map(r=>r.host),['local'])
  assert.notEqual(conversationKey(pair.rows[0]),conversationKey(pair.rows[1]))
  const duplicate=build({data:[sources('local',[agent,{...agent,paneKey:agent.paneKey+'2'}])],problems:[]})
  assert.equal(duplicate.rows.length,1)
  assert(duplicate.rows[0].conversation.ambiguous && !duplicate.rows[0].native && !duplicate.rows[0].canReply)
})

test('capture before SDK delivery is safe, closed cycles and unknown methods cannot mount or navigate',async t=>{
  const h=fixture(t)
  const data=await h.load()
  const token={ticket:data.ticket,cycle:1,generation}
  const claim=(phase,input={},p)=>h.exec('claimDrawer',{...token,phase,...input},p)
  assert.equal(await claim('mount'),null)
  assert.equal(h.exec('drawerPrepare',token),true)
  assert.equal(await claim('mount',{generation:'wrong'}),null)
  assert.equal(await claim('mount',{ticket:'unverified'}),null)
  assert.equal(await claim('mount',{}, {...panel,id:'foreign'}),null)
  const target=await claim('mount',{host:'other',sessionId:b,worktree:'other'})
  assert.deepEqual(target,{host:'local',sessionId:a,worktree:'folder:W',agent:'codex',
    paneKey:h.board.rows[0].conversation.paneKey,hasMessages:true})
  assert.equal(h.exec('drawerSignal',{...token,box}),true)
  assert.equal(await claim('arbitrary-api'),null)
  assert.equal(await claim('visible'),null)
  assert.equal(await claim('ready'),true)
  assert.deepEqual(h.events,[],'authorization alone must not mark the card read')
  assert.equal(await claim('visible'),true)
  assert.equal(await claim('visible'),null)
  assert.deepEqual(h.events,[{name:'drawer-state',data:{ticket:data.ticket,cycle:1,phase:'ready'},to:{panel:panel.id}}])
  assert.equal(h.exec('drawerSignal',{...token,box:null,cycle:2}),true)
  assert.equal(await claim('mount'),null)
  assert.equal(h.exec('drawerPrepare',token),false)
  assert.equal(h.exec('drawerSignal',{...token,box}),false)
  assert.equal(h.exec('drawerPrepare',{...token,cycle:3}),true)
  assert.equal(await claim('visible',{cycle:3}),null)
  assert.equal(await claim('ready',{cycle:3}),null)
  assert.equal((await claim('mount',{cycle:3})).sessionId,a)
  assert.equal(await claim('ready',{cycle:3}),true)
  assert.equal(h.exec('drawerPrepare',{...token,cycle:4}),true)
  assert.equal(await claim('visible',{cycle:3}),null)
  assert.equal(await claim('visible',{cycle:4}),null)
  assert.equal(h.events.length,1)
  assert.equal(await claim('ambiguous',{cycle:4}),true)
  assert.throws(()=>h.bridge.authorize(h.board.rows[0],data,panel))
  assert.equal(h.exec('drawerPrepare',{...token,cycle:5}),false)
})

test('a delayed A or B cannot revive after A → B → A, even across close/reopen in the same window',async t=>{
  const h=fixture(t),[one,two]=h.board.rows
  const pause=Promise.withResolvers()
  h.hook=async()=>pause.promise
  const first=h.load(one),second=h.load(two)
  h.hook=null
  const current=await h.load(one)
  pause.resolve()
  for(const r of await Promise.allSettled([first,second])) assert.equal(r.status,'rejected')
  h.bridge.authorize(one,current,panel)
  const token={ticket:current.ticket,cycle:3,generation}
  h.exec('drawerPrepare',token)
  const flight=Promise.withResolvers()
  h.rail.status=()=>flight.promise
  const late=h.exec('claimDrawer',{...token,phase:'mount'})
  h.exec('drawerSignal',{...token,cycle:4,box:null,close:true})
  flight.resolve(h.status)
  assert.equal(await late,null)
  const reopened=await h.load()
  assert.notEqual(reopened.ticket,current.ticket)
  assert.notEqual(reopened.access,current.access)
  assert.throws(()=>h.bridge.authorize(one,current,panel))
  h.exec('drawerClosed',{access:current.access})
  h.bridge.authorize(one,reopened,panel)
})

test('installation replacement, bad feed, pane or host change invalidates an existing grant',async t=>{
  for (const change of [h=>h.status.installEventId='replacement',h=>h.status.active=false,
    h=>h.board.problems.push({host:'local'}),h=>h.check.usable=false,h=>h.board.at-=100000,
    h=>h.board.rows[0].conversation.worktreeId='moved',h=>h.board.rows[0].host='changed']) {
    const h=fixture(t),d=await h.load()
    const input={ticket:d.ticket,cycle:1,generation}
    h.exec('drawerPrepare',input)
    change(h)
    assert.equal(await h.exec('claimDrawer',{...input,phase:'renew'}),null)
    assert.equal(h.events.at(-1).data.phase,'invalid')
    assert.throws(()=>h.bridge.authorize(h.board.rows[0],d,panel))
  }
})

test('real railController metaBusy during delayed grant/disable-auto keeps Window B 2s renewal, readAt, reply and nav intact while revoke invalidates all',async t=>{
  // Item 13: Real controller + Window B independent handshake + native.key read fixture + 2s timer advance + real reply dispatch!
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:Date.now()})
  const panelB={id:'editor-B',surface:'editor',contributionId:'wide'}
  const chatB='9068917c-d93e-4b49-92b6-8eadefcfda99'
  let gate=null,inFlight=null
  let backendState={
    active:true,qualified:true,state:'recorded-installed',version:'1.4.329',hash:'H1',appAsarHash:'ASAR',
    scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,consentPersisted:true,
    bridgeGen:generation,installEventId:'grant-1',activeInstallEventId:'grant-1',activeInstallClosed:false,
    capabilities:{nativeChatProbe:1,nativeChatEmbed:true,navigationBridge:true,readSync:true}
  }
  const rail=railController(async(mode)=>{
    if (mode==='audit' || mode==='coordinate') return {...backendState}
    if (mode==='disable-auto') {
      inFlight.resolve()
      await gate.promise
      backendState={...backendState,scope:'revoked',generation:4}
      return {...backendState}
    }
    if (mode==='grant') {
      inFlight.resolve()
      await gate.promise
      backendState={...backendState,scope:'auto-heal-mac',generation:5}
      return {...backendState}
    }
    if (mode==='revoke') {
      backendState={...backendState,active:false,scope:'revoked',generation:6,lastRevokedGeneration:6,activeInstallClosed:true}
      return {...backendState,revocationReceipt:{status:'confirmed',revokedGeneration:6,ledgerClosed:true}}
    }
    return {...backendState}
  })
  t.after(()=>rail.dispose())
  await rail.status()
  await rail.windows.update(panelB.id,generation,chatB)

  const rowA=sample(a)
  rowA.native={key:rowA.conversation.paneKey,at:rowA.at}
  const rows=[rowA,sample(b)]
  const board={rows,at:Date.now(),problems:[]}
  const handlers={},events=[],sent=[]
  const api={panels:{handle:(key,fn)=>handlers[key]=fn,post:(name,data,to)=>events.push({name,data,to})}}
  const run=async(host,args)=>{
    if (args[1]==='show')
      return {kind:'chat',orcaSessionId:a,places:[{orcaSessionId:a,updatedAt:rows[0].at,...rows[0].conversation}]}
    if (args[1]==='read') return {orcaSessionId:a,entries}
    sent.push(args[2])
    return {status:'accepted',receipt:{orcaSessionId:a,requestId:'req-'+sent.length}}
  }
  const bridge=drawerBridge(api,rail,()=>board,run,()=>true)
  t.after(()=>bridge.dispose())
  const reply=replyHandler(run,new Map(),undefined,undefined,bridge.authorize)

  const d=await bridge.load(rows[0],{conversationKey:conversationKey(rows[0])},panelB)
  assert.ok(d.ticket,'Window B must receive a valid native drawer ticket')
  const exec=(name,input)=>handlers[name](name==='claimDrawer'?{chat:chatB,...input}:input,{panel:panelB})
  const token={ticket:d.ticket,cycle:1,generation}
  assert.equal(exec('drawerPrepare',token),true)
  assert.ok(await exec('claimDrawer',{...token,phase:'mount'}))
  assert.equal(exec('drawerSignal',{...token,box}),true)
  assert.equal(await exec('claimDrawer',{...token,phase:'ready'}),true)
  assert.equal(await exec('claimDrawer',{...token,phase:'visible'}),true)

  const renewals=[]
  const renewalTimer=setInterval(()=>{
    renewals.push(exec('claimDrawer',{...token,phase:'renew',readAt:rowA.at}))
  },2000)
  t.after(()=>clearInterval(renewalTimer))

  // Window A runs delayed disable-auto across a 2s renewal interval -> Window B readAt, nav & real reply survive!
  gate=Promise.withResolvers(); inFlight=Promise.withResolvers()
  const pOff=rail.change({action:'disable-auto',confirm:true,generation:3})
  await inFlight.promise
  t.mock.timers.tick(2000)
  const midOff=await rail.status()
  assert.equal(midOff.metaBusy,true)
  assert.equal(midOff.busy,false)
  assert.equal(renewals.length,1)
  assert.deepEqual(await renewals.shift(),{readAt:rowA.at})
  assert.equal(rail.windows.canNavigate(panelB.id,generation),true)
  await reply(rowA,{...d,confirm:true,text:'ok during metaBusy',at:rowA.at,roundId:rowA.roundId,version:null,revision:null},panelB)
  assert.deepEqual(sent,['orca_session_id:'+a])
  gate.resolve()
  assert.equal((await pOff).outcome,'ok')

  // Window A runs delayed grant across another 2s renewal interval -> readAt & authorize still survive!
  gate=Promise.withResolvers(); inFlight=Promise.withResolvers()
  const pOn=rail.change({action:'grant',confirm:true,hash:'H1',generation:4})
  await inFlight.promise
  t.mock.timers.tick(2000)
  assert.equal((await rail.status()).metaBusy,true)
  assert.equal(renewals.length,1)
  assert.deepEqual(await renewals.shift(),{readAt:rowA.at})
  bridge.authorize(rowA,d,panelB)
  gate.resolve()
  assert.equal((await pOn).outcome,'ok')

  // Real revoke immediately invalidates Window B renewal, authorization, AND reply dispatch!
  assert.equal((await rail.change({action:'revoke',confirm:true})).outcome,'ok')
  assert.equal(rail.windows.canNavigate(panelB.id,generation),false)
  t.mock.timers.tick(2000)
  assert.equal(renewals.length,1)
  assert.equal(await renewals.shift(),null)
  assert.equal(events.at(-1).data.phase,'invalid')
  assert.throws(()=>bridge.authorize(rowA,d,panelB))
  const replyAfterRevoke=replyHandler(run,new Map(),undefined,undefined,bridge.authorize)
  await assert.rejects(replyAfterRevoke(rowA,{...d,confirm:true,text:'blocked after revoke',at:rowA.at,roundId:rowA.roundId,version:null,revision:null},panelB),/会话标识已变化/)
  assert.deepEqual(sent,['orca_session_id:'+a])
})

test('an item changing chats or live panes cannot inherit an old read at the same timestamp',()=>{
  const row=sample()
  row.id='local/item/same'
  const input={rows:[row],at:row.at}
  const before=completionState(input,{inbox:{},seen:{}},[{row,read:true}])
  assert.equal(before.seen[row.id],row.at)
  assert.equal(completionState(input,before).rounds[row.id].id,before.rounds[row.id].id)
  for (const other of [{...row,session:b},{...row,conversation:{...row.conversation,paneKey:'replacement'}}]){
    const after=completionState({rows:[other],at:row.at},before)
    assert.notEqual(before.rounds[row.id].id,after.rounds[row.id].id)
    assert.equal(after.seen[row.id],undefined)
    assert(after.inbox[row.id])
    assert(!JSON.stringify(after).includes(other.session))
  }
})

test('conversation receipts survive A → B → A with one ID and event, without inheriting another chat',async()=>{
  const one=sample(),two=sample(b)
  two.id=one.id
  const storage=new Map()
  const sent=[]
  const reply=replyHandler(async(host,args)=>{
    const row=args[2]==='orca_session_id:'+a?one:two
    if(args[1]==='show')return {kind:'chat',orcaSessionId:row.session,places:[row.conversation]}
    sent.push(row.session)
    return {status:'accepted',receipt:{orcaSessionId:row.session,requestId:'receipt-'+row.session}}
  },storage)
  const send=r=>reply(r,{confirm:true,at:r.at,version:null,revision:null,roundId:r.roundId,text:'local fixture'})
  await send(one)
  assert.deepEqual(await reply.receipts(two),{})
  await send(two)
  one.conversation.sharedSession=true
  await assert.rejects(send(one),/已有提交/)
  assert.deepEqual(sent,[a,b])
  assert.deepEqual(await reply.receipts(one),{manual:'accepted'})
  assert(!JSON.stringify([...storage]).includes('local fixture'))
})

test('replacing a grant while persisting a reservation cancels the unissued reply even after A → B → A',async t=>{
  const h=fixture(t),[one,two]=h.board.rows
  const storage=new Map(),sendStarted=Promise.withResolvers(),resume=Promise.withResolvers()
  const sent=[]
  const reply=replyHandler(async(host,args)=>{
    if (args[1]==='show') return {kind:'chat',orcaSessionId:one.session,places:[one.conversation]}
    sent.push(args[2])
    return {status:'accepted',receipt:{orcaSessionId:one.session,requestId:'local'}}
  },{
    get:key=>storage.get(key),
    async set(key,value) {
      storage.set(key,value)
      sendStarted.resolve()
      await resume.promise
    }
  },undefined,undefined,h.bridge.authorize)
  const submit=data=>reply(one,{...data,confirm:true,text:'test',at:one.at,roundId:one.roundId,
    version:null,revision:null},panel)
  const late=submit(await h.load(one))
  await sendStarted.promise
  await h.load(two)
  const fresh=await h.load(one)
  resume.resolve()
  await assert.rejects(late,/会话标识已变化/)
  assert.deepEqual(sent,[])
  assert.deepEqual(await reply.receipts(one),{})
  await submit(fresh)
  assert.deepEqual(sent,['orca_session_id:'+one.session])
})

test('a clear or a move during history loading cannot publish the new conversation under the old address',async()=>{
  for (const change of [{paneKey:'structured-agent-session-'+b+':nonce'}, {worktreeId:'elsewhere'},
    {hostId:'runtime:x'}, {agent:'other'}, null]) {
    const row=sample(),before=row.conversation
    let didRead=false
    const result=await conversation(row,true,async(host,args)=>{
      if (args[1]==='read') {
        didRead=true
        return {orcaSessionId:a,entries:[message('user','must not reach the panel')]}
      }
      const places=didRead ? change ? [{...before,...change}] : [] : [before]
      return {kind:'chat',orcaSessionId:a,places}
    })
    assert(didRead)
    assert.deepEqual(result,{verification:'location',readOnly:true,history:{error:'identity',messages:[]}})
  }
})

test('live progress during admission may update the same native pane, never a stale board reply',async t=>{
  const row=sample()
  row.lane='running'
  delete row.roundId
  const h=fixture(t,[row])
  const at=row.at
  h.hook=async(_,args)=>{
    if (args[1]==='read') h.board.rows=[{...row,at:at+2}]
  }
  row.conversation.updatedAt=at+1
  const data=await h.load(row)
  assert(data.ticket && data.history.messages.length===6)
  const send=replyHandler(async(_host,args)=>{
    assert.equal(args[1],'show')
    return {kind:'chat',orcaSessionId:a,places:[row.conversation]}
  })
  await assert.rejects(send(row,{at,confirm:true,text:'not sent',revision:null,version:null}),/会话状态已变化/)
})

test('a revised question keeps the view but revokes replies until a new reviewed detail is issued',async t=>{
  const h=fixture(t),[row,other]=h.board.rows
  const first=await h.load(row)
  const input={ticket:first.ticket,cycle:1,generation}
  assert(h.exec('drawerPrepare',input))
  assert.equal((await h.exec('claimDrawer',{...input,phase:'mount'})).sessionId,a)
  const renew=()=>h.exec('claimDrawer',{...input,phase:'renew'})
  const resume=d=>h.bridge.load(row,{conversationKey:conversationKey(row),access:d.access,resume:d.ticket},panel)
  row.question={revision:'changed'}
  h.bridge.reconcile()
  assert.deepEqual(h.events,[])
  assert(await renew())
  assert.throws(()=>h.bridge.authorize(row,first,panel))
  const second=await resume(first)
  assert.equal(second.ticket,first.ticket)
  assert.notEqual(second.access,first.access)
  assert.throws(()=>h.bridge.authorize(row,first,panel))
  h.bridge.authorize(row,second,panel)
  await assert.rejects(resume(first))
  assert(await renew())
  row.version=42
  assert.throws(()=>h.bridge.authorize(row,second,panel))
  const pending=Promise.withResolvers()
  h.hook=()=>pending.promise
  const late=resume(second)
  h.hook=null
  const bDetail=await h.load(other)
  pending.resolve()
  await assert.rejects(late)
  assert.equal(await renew(),null)
  h.bridge.authorize(other,bDetail,panel)
})

test('same-pane agent change requires reauthorization, but no draft identity migration',async t=>{
  const h=fixture(t),[row]=h.board.rows
  const prior=await h.load(row)
  const input={ticket:prior.ticket,cycle:1,generation}
  assert(h.exec('drawerPrepare',input))
  row.conversation.agent=row.agent='claude'
  assert.equal(conversationKey(row),prior.conversationKey)
  h.bridge.reconcile()
  assert.equal(h.events.at(-1).data.phase,'recheck')
  assert.throws(()=>h.bridge.authorize(row,prior,panel))
  assert.equal(await h.exec('claimDrawer',{...input,phase:'mount'}),null)
  assert.equal(await h.exec('claimDrawer',{...input,phase:'renew'}),null)
  const next=await h.load(row)
  assert.notEqual(next.ticket,prior.ticket)
  const fresh={...input,ticket:next.ticket}
  assert(h.exec('drawerPrepare',fresh))
  assert.equal(await h.exec('claimDrawer',{...input,phase:'mount'}),null)
  assert.equal((await h.exec('claimDrawer',{...fresh,phase:'mount'})).agent,'claude')
  h.bridge.authorize(row,next,panel)
  row.conversation.paneKey+='-replacement'
  assert.notEqual(conversationKey(row),prior.conversationKey)
  h.bridge.reconcile()
  assert.throws(()=>h.bridge.authorize(row,next,panel))
})

test('unowned draft rejects embedding only, known conflicts revoke all actions',async t=>{
  for(const phase of ['unowned','invalid','ambiguous']) {
    const h=fixture(t),[row]=h.board.rows
    const d=await h.load(row)
    const input={ticket:d.ticket,cycle:1,generation}
    assert(h.exec('drawerPrepare',input))
    assert(await h.exec('claimDrawer',{...input,phase}))
    assert.equal(await h.exec('claimDrawer',{...input,phase:'mount'}),null)
    if (phase==='unowned') h.bridge.authorize(row,d,panel)
    else assert.throws(()=>h.bridge.authorize(row,d,panel))
  }
})

test('folding and unfolding a same-title worker never redirects its parent editor, even under an attention override',async t=>{
  const at=Date.now()
  const feed=(state,fold=true,host='local')=>({host:{id:host,name:'同名'},bots:[],trees:[],spaces:[],items:[],projects:[],
    agents:[a,b].map((session,i)=>({...sample(session,host).conversation,workspace:'同名',title:'同名',
      worktreeId:'workspace-'+session,state:i?state:'done',updatedAt:at-i})),
    workers:fold?[{dispatch:'d',endpoint:'structured:'+b,creator:a}]:[]})
  const view=(...data)=>build({data,problems:[]},at)
  const parent=view(feed('done')).rows[0]
  assert.equal(parent.session,a)
  assert.equal(parent.children[0].jump.session,b)
  assert.equal(parent.jump.id,'workspace-'+a)
  const h=fixture(t,[parent])
  const input=await h.load()
  const claim={ticket:input.ticket,generation,cycle:1}
  assert(h.exec('drawerPrepare',claim))
  const target=await h.exec('claimDrawer',{...claim,phase:'mount'})
  assert.equal(target.sessionId,a)
  assert.equal(target.worktree,'workspace-'+a)
  assert.deepEqual(h.calls.map(call=>call.args[2]),Array(3).fill('orca_session_id:'+a))
  // A 1.7.15 worker can aggregate multiple independent, settled dispatches.
  // Adding an outcome cannot change the parent's address or editor lease.
  const multiple=feed('done')
  multiple.workers=['succeeded','failed'].map((state,i)=>({
    ...multiple.workers[0],dispatch:'d'+i,run:'run'+i,state,workspaceId:'workspace-'+b
  }))
  const combined=view(multiple)
  assert.equal(combined.rows.length,1)
  const [owner]=combined.rows
  assert.equal(owner.children.length,1)
  assert.deepEqual(owner.children[0].outcomes,['failed','done'])
  assert.equal(owner.children[0].jump.session,b)
  assert.equal(conversationKey(owner),conversationKey(parent))
  h.board.rows=[owner]
  h.bridge.reconcile()
  assert(await h.exec('claimDrawer',{...claim,phase:'ready'}))
  assert(await h.exec('claimDrawer',{...claim,phase:'visible'}))
  const separated=view({...multiple,staleRelations:true})
  assert.deepEqual(separated.rows.map(r=>r.session),[a,b])
  assert(!separated.rows[0].children?.length)
  assert.equal(conversationKey(separated.rows[0]),conversationKey(parent))
  assert.notEqual(conversationKey(separated.rows[1]),conversationKey(parent))
  h.board.rows=separated.rows
  h.bridge.reconcile()
  assert(await h.exec('claimDrawer',{...claim,phase:'renew'}))
  assert.equal(h.calls.length,3)
  const blocked=view(feed('blocked')).rows[0]
  assert.equal(blocked.workerOverride,'done')
  assert.equal(blocked.canReply,false)
  assert.equal(conversationKey(blocked),conversationKey(parent))
  h.board.rows=[blocked]
  h.bridge.reconcile()
  assert.throws(()=>h.bridge.authorize(parent,input,panel))
  assert.equal(await h.exec('claimDrawer',{...claim,phase:'renew'}),null)
  const independent=view(feed('done',false))
  const child=independent.rows.find(r=>r.session===b)
  assert.notEqual(conversationKey(child),conversationKey(parent))
  const other=fixture(t,independent.rows)
  const d=await other.load(child)
  const next={ticket:d.ticket,generation,cycle:1}
  assert(other.exec('drawerPrepare',next))
  assert.equal((await other.exec('claimDrawer',{...next,phase:'mount'})).sessionId,b)
  const peers=view(feed('done',false),feed('done',true,'paired'))
  const collision=peers.rows.find(r=>r.session===b)
  assert(collision.conversation.sharedSession)
  assert.equal((await fixture(t,peers.rows).load(collision)).ticket,null)
})

test('only a visibly admitted, previously confirmed local completion can reconcile an unmarked native turn',async t=>{
  const row=sample(a)
  row.native={key:row.conversation.paneKey,at:row.at}
  const h=fixture(t,[row])
  const data=await h.load()
  const token={ticket:data.ticket,cycle:1,generation}
  const claim=phase=>h.exec('claimDrawer',{...token,phase,readAt:row.at,sessionId:b})
  assert(h.exec('drawerPrepare',token))
  assert((await claim('mount')).sessionId===a)
  assert(await claim('ready'))
  h.status.capabilities.readSync=true
  h.check.read=true
  assert.equal(await claim('renew'),true)
  assert.equal(await claim('visible'),true)
  h.status.capabilities.readSync=false
  assert.equal(await claim('renew'),true)
  h.status.capabilities.readSync=true
  h.check.read=false
  assert.equal(await claim('renew'),true)
  h.check.read=true
  for (const change of [{roundId:'other'},{lane:'running'},{at:row.at+1000},
      {native:{...row.native,key:'unrelated'}},{native:{...row.native,at:row.at-1}}]){
    h.board.rows[0]={...row,...change}
    assert.equal(await claim('renew'),true)
  }
  h.board.rows[0]=row
  assert.deepEqual(await claim('renew'),{readAt:row.at})
  assert(h.exec('drawerClosed',{access:data.access}))
  assert.equal(await claim('renew'),null)
})

test('a live wide document must own every grant, including after reload and loss of its heartbeat',async t=>{
  const h=fixture(t)
  h.status.capabilities.nativeChatProbe=undefined
  assert.equal((await h.load()).ticket,null)
  h.status.capabilities.nativeChatProbe=1
  h.check.chat=null
  const recent=await h.load()
  assert(!recent.ticket && recent.history.messages.length && recent.access)
  h.check.chat='7068917c-d93e-4b49-92b6-8eadefcfda19'
  const data=await h.load(),input={ticket:data.ticket,cycle:1,generation}
  assert(data.ticket && await h.exec('drawerPrepare',input))
  for (const chat of [undefined,null,'other']) {
    assert.equal(await h.exec('claimDrawer',{...input,phase:'mount',chat}),null)
  }
  assert((await h.exec('claimDrawer',{...input,phase:'mount'})).sessionId===a)
  const chat=h.check.chat
  h.check.chat='145a6748-cec3-451d-b7ac-ecd69cdfc1fb'
  assert.equal(await h.exec('claimDrawer',{...input,phase:'ready',chat}),null)
  assert.equal(await h.exec('claimDrawer',{...input,phase:'visible'}),null)
  assert(!h.events.some(e=>e.data.phase==='ready'))
})

test('verification distinguishes expired and incomplete snapshots, lookup failures and multiple places',async t=>{
  const h=fixture(t)
  h.board.at-=91000
  assert.equal((await h.load()).verification,'expired')
  h.board.at=Date.now()
  h.board.problems=[{host:'local'}]
  assert.equal((await h.load()).verification,'host')
  h.board.problems=[]
  h.hook=()=>{throw Error('private CLI details')}
  const denied=await h.load()
  assert.equal(denied.verification,'lookup')
  assert(!denied.access && !denied.ticket)
  assert(!JSON.stringify(denied).includes('private CLI details'))
  const row=sample()
  const result=await conversation(row,true,async()=>({kind:'chat',orcaSessionId:a,places:[row.conversation,row.conversation]}))
  assert.equal(result.verification,'ambiguous')
  row.conversation.ambiguous=true
  row.canReply=false
  const blocked=await fixture(t,[row]).load()
  assert.equal(blocked.verification,'ambiguous')
  assert(!blocked.access && !blocked.ticket)
})
