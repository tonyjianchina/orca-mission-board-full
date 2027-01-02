import test from 'node:test'
import assert from 'node:assert/strict'
import {build,summary,syncReplies} from './model.mjs'
import {collector} from './sources.mjs'
import {localWorkers,resolveCreators,workerIndex} from './worker-groups.mjs'
import {navigate,checkRevision} from './actions.mjs'
import {completionState} from './read-state.mjs'
import {select,initial,directoryFor,ownerKey} from './panel/filter.js'

const now=Date.now()
const item={uid:'item',number:5,owner:{name:'同名',botId:'a'},chat:{id:'main'},
  status:'in_progress',title:'主任务',lastActivityAt:now,version:4,links:[]}
const agent=(session,state='working',patch={})=>({kind:'chat',orcaSessionId:session,
  title:'原文 '+session,agent:'codex',worktreeId:'repo::'+session,workspace:'同名',updatedAt:now,state,...patch})
const worker=(dispatch,session,patch={})=>({dispatch,endpoint:'structured:'+session,...patch})
const link=(ref,latest=null)=>({kind:'dispatch',ref,latest,title:'任务 '+ref})
const source=(patch={})=>({host:{id:'local',name:'同名'},bots:[],projects:[],trees:[],spaces:[],items:[],
  agents:[agent('main'),agent('a')],workers:[worker('d','a',{creator:'main'})],...patch})
const board=(patch={},retained={})=>build({data:[source(patch)],problems:[]},now,retained)
const main=rows=>rows.find(r=>r.session==='main')

test('精确父项、同名异主机、同标题异派单、重复行、筛选与目录计数',()=>{
  const local=source({items:[{...item,links:[link('x'),link('y')]},{...item,links:[link('x'),link('y')]}],
    workers:[worker('x','a'),worker('x','a'),worker('y','b')],
    agents:[agent('a'),agent('a'),agent('b','done',{title:'原文 a'}),agent('main')]})
  const peer={...local,host:{id:'peer',name:'同名'},items:[],workers:[]}
  const view=build({data:[local,peer],problems:[]},now)
  const p=main(view.rows)
  assert.deepEqual(p.children.map(c=>c.lane),['running','done'])
  assert.equal(p.lane,'running')
  assert.equal(view.rows.length,4)
  const snapshot=summary(view,{})
  assert.equal(directoryFor(snapshot,initial).total,4)
  assert.deepEqual(select(snapshot,{...initial,host:'local',query:'原文 a'}).counts,{needs:0,running:1,waiting:0,done:0})
  assert.equal(select(snapshot,{...initial,owner:ownerKey(p)}).groups.flatMap(g=>g.rows).length,1)
  assert.equal(select(snapshot,{...initial,host:'local',source:'project'}).groups.flatMap(g=>g.rows).length,0)
  assert.equal(snapshot.rows.find(r=>r.host==='peer' && r.sessionLink===null && r.title==='原文 main').workers,undefined)
  assert.doesNotMatch(JSON.stringify(snapshot),/repo::a/)
})

test('续派越过旧资源、乱序和历史未读记录只计一次，无父卡时恢复',()=>{
  const id='local/agent/a'
  const retained={[id]:{id,host:'local',source:'project',lane:'done',at:now,title:'旧结果'}}
  const data={agents:[agent('main'),agent('a','done')],workers:[
    worker('latest','a',{creator:'main',prior:['middle'],previous:'middle',state:'succeeded'}),
    worker('first','a',{creator:'main',state:'failed'}),
    worker('middle','a',{creator:'main',previous:'first'})]}
  const {rows}=board(data,retained)
  assert.equal(rows.length,1)
  assert.equal(rows[0].children.length,1)
  assert.equal(rows[0].children[0].lane,'done')
  assert.equal(rows[0].lane,'running')
  assert.equal(board({...data,agents:[agent('a','done')]},retained).rows[0].id,id)
  assert.equal(board({...data,workers:[]},retained).rows.length,2)
  const bot=board({...data,items:[{...item,links:[link('first','latest'),link('latest')]}]})
  assert.equal(main(bot.rows).children.length,1)
})

test('父项缺失、权限范围、同聊多事项、冲突、跨主机证据和循环均不隐藏孤立会话',()=>{
  const x=worker('x','a',{creator:'main'})
  for (const patch of [
    {workers:[worker('x','a')]},{workers:[{...x,origin:'bot-item:hidden'}]},
    {agents:[agent('main'),agent('a','working',{hostId:'peer'})]},
    {agents:[agent('main'),agent('a'),agent('a','working',{worktreeId:'different'})]},
    {workers:[x,worker('y','main',{creator:'a'})]},
    {workers:[x,worker('x','main',{creator:'a'})]},
    {items:[item,{...item,uid:'item2'}]},
    {items:[{...item,links:[link('x')]},{...item,uid:'other',links:[link('x')]}],workers:[x]},
    {items:[{...item,links:[link('x')]}],workers:[x],staleItems:new Set(['item'])},
    {workers:[{...x,workspaceId:'wrong'}]},{staleRelations:true}
  ]) assert.ok(board(patch).rows.some(r=>r.session==='a'),JSON.stringify(patch))
  const root=board({agents:[agent('main'),agent('a'),agent('b')],workers:[x,worker('y','b',{creator:'a',parentDispatch:'x'})]})
  assert.equal(root.rows.length,1)
  assert.equal(root.rows[0].children.length,2)
})

test('失败或停止不是主人决策，工作者完成不会结束主任务，缺失目标不会跳到工作区',()=>{
  const links=[link('x'),link('y'),{...link('z'),state:'completed'}]
  const result=board({items:[{...item,links}],agents:[agent('a','done'),agent('b','done')],
    workers:[worker('x','a',{state:'failed'}),worker('y','b',{state:'stopped'})]})
  assert.equal(result.rows.length,1)
  assert.deepEqual(result.rows[0].children.map(c=>c.lane),['failed','stopped','done'])
  assert.equal(result.rows[0].lane,'running')
  assert.equal(result.rows[0].children[2].jump,null)
  assert.throws(()=>workerIndex(result.rows[0],{workerKey:result.rows[0].children[2].key}))
})

test('需人处理时只引导工作者原会话，解除后恢复父状态，保留父项自己的问题和安全校验',async()=>{
  const agents=[agent('a','blocked',{lastAssistantMessage:'是否批准导出？'})]
  const parent={...item,links:[link('d')]}
  for (const [status,lane] of [['waiting','waiting'],['done','done'],['in_progress','running']]) {
    const items=[{...parent,status,closedAt:now}]
    const next=board({agents,items})
    const row=next.rows[0]
    assert.equal(row.lane,'needs')
    assert.equal(row.children[0].preview,'是否批准导出？')
    assert.equal(row.canReply,false)
    assert.throws(()=>checkRevision(row,{at:now,version:4,revision:row.question.revision}))
    const clean=board({agents:[agent('a','done')],items})
    assert.equal(clean.rows[0].lane,lane)
    if (lane==='done') {
      const before=completionState(clean,{since:now-100})
      assert.deepEqual(completionState(next,before),before)
    }
  }
  const own={...parent,status:'needs_you',question:{eventId:'e1',text:'主问题',decisions:[{question:'确认？',replies:[{label:'确认'}]}]}}
  const next=board({agents,items:[own]})
  const row=next.rows[0]
  assert.equal(row.question.available,true)
  assert.equal(row.session,'main')
  assert.equal(row.choices[0].question,'确认？')
  assert.throws(()=>checkRevision(row,{at:now,version:4,revision:'stale'}))
  await syncReplies(next,async()=>({manual:'accepted'}))
  assert.equal(next.counts.needs,1)
  const clean=board({agents:[agent('a')],items:[own]})
  await syncReplies(clean,async()=>({manual:'accepted'}))
  assert.equal(clean.rows[0].lane,'waiting')
})

test('按主机、会话和工作树跳转，排序变化不误跳，旧跳转和缺少桥接时拒绝',async()=>{
  const patch={host:{id:'peer',name:'同名'},agents:[agent('main'),agent('a'),agent('b')],
    workers:[worker('d','a',{creator:'main'}),worker('e','b',{creator:'main'})]}
  const p=board(patch).rows[0]
  const input={workerKey:p.children[0].key}
  const fresh=board({...patch,workers:[...patch.workers].reverse()}).rows[0]
  assert.equal(workerIndex(fresh,input),1)
  const calls=[]
  await navigate(null,fresh,workerIndex(fresh,input),assert.fail,(...args)=>calls.push(args))
  assert.deepEqual(calls,[['peer',{kind:'session',id:'repo::a',session:'a'}]])
  await assert.rejects(navigate(null,fresh,1,assert.fail),/精准跳转/)
  for (const invalid of [{child:0},{workerKey:undefined},{workerKey:'old'}])
    assert.throws(()=>workerIndex(p,invalid))
  assert.throws(()=>workerIndex(board().rows[0],input))
  assert.throws(()=>workerIndex({...p,children:p.children.slice(1)},input))
})

test('派发元数据只保留匹配身份，拒绝越界、错误主机及错误任务，拒绝复用失配缓存',async()=>{
  const raw={dispatchId:'d',taskId:'task',runId:'run',resource:{endpointIncarnation:'structured:a'}}
  const workers=localWorkers([raw,{...raw,server:{}},{...raw,coordinatedFrom:{}},{...raw,projection:{host:{kind:'remote'}}}])
  assert.equal(workers.length,1)
  const dispatch={id:'d',run_id:'run',task_id:'task',host_scope:'{"kind":"local","hostId":"local"}',
    creator_orca_session_id:'main',assignee_orca_session_id:'a',brief_context:'sensitive'}
  for (const change of [{id:'other'},{task_id:'other'},{run_id:'other'},{host_scope:'{}'},{assignee_orca_session_id:'b'},{}]) {
    const result=await resolveCreators(async()=>({dispatch:{...dispatch,...change}}),workers,source().agents,[],new Map(),now)
    assert.equal(result[0].creator,Object.keys(change).length?undefined:'main')
    assert.doesNotMatch(JSON.stringify(result),/sensitive/)
  }
  const hidden=await resolveCreators(async()=>{throw Error('scoped')},workers,source().agents,[],new Map(),now)
  assert.equal(board({workers:hidden}).rows.length,2)
})

test('嵌套分页游标、查询隔离及刷新失败时不以旧派单隐藏工作者',async()=>{
  let fail=false
  const calls=[]
  const run=async (host,args)=>{
    calls.push(args)
    if (args[1]==='worker-list') {
      if (fail) throw Error('unavailable')
      return args.includes('--cursor') ? {workers:[{dispatchId:'d',taskId:'task',runId:'run',
        resource:{endpointIncarnation:'structured:a'}}]} : {workers:[],page:{hasMore:true,nextCursor:'page2'}}
    }
    if (args[1]==='dispatch-show') return {dispatch:{id:'d',task_id:'task',run_id:'run',
      host_scope:{kind:'local',hostId:'local'},creator_orca_session_id:'main',assignee_orca_session_id:'a'}}
    return {hosts:[],bots:[],agents:source().agents,worktrees:[]}
  }
  const collect=collector({host:{call:async()=>({workspaces:[]})}},run)
  assert.equal(build(await collect()).rows.length,1)
  assert.equal(build(await collect({quick:true})).rows.length,1)
  assert.equal(calls.filter(a=>a[1]==='dispatch-show').length,1)
  fail=true
  assert.equal(build(await collect()).rows.length,2)
  assert.ok(calls.every(a=>['list','worker-list','dispatch-show'].includes(a[1])))
})

test('Bot 只列首尾，显式续派链中段与同会话末段不重复计数',()=>{
  const items=[{...item,links:[link('a','d')]}]
  const agents=[agent('a','done')]
  const workers=[worker('a','a'),worker('c','a',{origin:'bot-item:item',previous:'b'}),
    worker('d','a',{state:'failed'}),worker('b','a',{origin:'bot-item:item',previous:'a'})]
  const result=board({items,agents,workers})
  assert.equal(result.rows.length,1)
  assert.equal(result.rows[0].children.length,1)
  assert.equal(result.rows[0].children[0].lane,'failed')
  const conflict=board({items,agents,workers:[...workers,worker('another','a',{creator:'missing'})]})
  assert.ok(conflict.rows.some(r=>r.session==='a'))
})

test('同终端的新派单不能继承旧派单的父项，缺少工作区的明确关联只显示状态',()=>{
  const items=[{...item,links:[link('old')]}]
  const workers=[worker('new','a',{prior:['old']})]
  const separate=board({items,workers})
  assert.ok(separate.rows.some(r=>r.session==='a'))
  const fallback=board({agents:[agent('main'),agent('a','working',{worktreeId:undefined})]})
  assert.equal(fallback.rows.length,1)
  assert.equal(fallback.rows[0].children[0].jump,null)
})

function pairedFixture() {
  const remote={dispatchId:'ctx_pair',taskId:'task_pair',runId:'air-run',workerState:'failed',
    dispatchStatus:'failed',coordinatedFrom:'same',projection:{role:'worker',host:{kind:'local',id:'local'}},
    resource:{endpointIncarnation:'structured:child',ownerDispatchId:'ctx_pair',worktreeId:'repo::child',
      releaseCompletedAt:new Date(now+30000).toISOString()}}
  const owner={environment_id:'air',dispatch_id:'ctx_pair',task_id:'task_pair',creator_orca_session_id:'root'}
  const state={local:[agent('root','done')],air:[agent('child','done')],remote:[remote],owners:[owner]}
  const collect=collector({host:{call:async()=>({workspaces:[]})}},async(host,args)=>{
    if (!host) return {hosts:[{kind:'environment',id:'air',name:'same'}]}
    if (args[1]==='worker-list') return {workers:host==='air'?state.remote:[]}
    return {agents:state[host],worktrees:[],projects:[],bots:[],machineName:'same'}
  },async()=>state.owners)
  return {state,remote,read:async(retained={},quick=false)=>build(await collect({quick}),now,retained)}
}

test('跨机派发：执行机失败退出，未读摘要和主对话同时恢复时只计一张',async()=>{
  const {state,read}=pairedFixture()
  const id='air/agent/child'
  const inbox={[id]:{id,host:'air',lane:'done',at:now,source:'project',title:'回查'}}
  const live=await read()
  assert.deepEqual(live.rows.map(r=>r.session),['root'])
  assert.equal(live.rows[0].children[0].lane,'failed')
  state.air=[]
  const view=await read(inbox,true)
  assert.equal(view.counts.done,1)
  assert.equal(view.rows[0].children[0].jump,null)
  assert.equal(view.rows[0].children[0].title,'回查')
  state.local=[]
  const parent='local/agent/root'
  assert.equal((await read({...inbox,[parent]:{id:parent,host:'local',lane:'done',at:now,source:'bot'}})).rows.length,1)
})

test('跨机派发：父子先后到达、父机缺失和同名异会话',async()=>{
  const {state,read,remote}=pairedFixture()
  state.local=[]
  assert.equal((await read()).rows.length,0)
  state.local=[agent('root'),agent('child')]
  state.air.push(agent('other','working',{title:'原文 child'}))
  assert.equal((await read()).rows.length,3)
  state.remote=[]
  assert.equal((await read()).rows.length,4)
  state.remote=[remote]
  assert.equal((await read()).rows.length,3)
  state.owners[0].environment_id='wrong'
  assert.ok((await read()).rows.every(r=>!r.children?.length))
})

test('跨机待批复只提升父卡，直达执行机，缺父卡时不能吞掉问题',async()=>{
  const {state,read,remote}=pairedFixture()
  Object.assign(remote,{workerState:'working',dispatchStatus:'dispatched'})
  state.air=[agent('child','waiting',{lastAssistantMessage:'确认吗？'})]
  const view=await read()
  assert.equal(view.rows.length,1)
  const parent=view.rows[0]
  assert.equal(parent.lane,'needs')
  assert.equal(parent.canReply,false)
  const index=workerIndex(parent,{workerKey:parent.children[0].key})
  await navigate({},parent,index,null,(host,dest)=>{
    assert.equal(host,'air')
    assert.equal(dest.session,'child')
  })
  state.local=[]
  assert.equal((await read()).rows[0].session,'child')
})

test('跨机校验：已复用、冲突、错误资源和非派发记录均不折叠',async()=>{
  for (const change of [
    ({state})=>state.air[0].state='working',
    ({state})=>state.air[0].updatedAt=now+60000,
    ({state})=>state.air[0].worktreeId='other',
    ({remote})=>remote.resource.ownerDispatchId='other',
    ({remote})=>remote.coordinatedFrom=null,
    ({remote})=>remote.server={environmentId:'other'},
    ({remote})=>remote.projection.role='coordinator',
    ({state})=>state.air.push(agent('child','done'))
  ]) {
    const fixture=pairedFixture()
    change(fixture)
    assert.equal((await fixture.read()).rows.length,2)
  }
})

test('派发记录过期不恢复旧副卡，原会话有新的独立回合时照常展示',async()=>{
  const {state,read}=pairedFixture()
  state.air=[]
  const id='air/agent/child'
  const inbox={[id]:{id,host:'air',lane:'done',at:now,source:'project',title:'旧摘要'}}
  const board=await read(inbox)
  const saved=completionState(board,{since:now-1,seen:{},rounds:{},inbox})
  assert.equal(saved.inbox[id].title,'旧摘要')
  state.remote=[]
  assert.equal((await read(saved.inbox)).rows.length,1)
  state.air=[agent('child','working')]
  assert.equal((await read(saved.inbox)).rows.length,2)
})

test('同一 Bot 对话的多个事项只按明确的派发关联归入原项，保留主卡待批复',()=>{
  const parent={...item,status:'needs_you',links:[link('ctx_pair')]}
  const local=source({agents:[agent('main')],workers:[],items:[parent,{...item,uid:'other',number:6}]})
  const air=source({host:{id:'air'},agents:[agent('child','waiting')],workers:[],
    remoteWorkers:[worker('ctx_pair','child',{creator:'main',state:'working'})]})
  const {rows}=build({data:[local,air],problems:[]},now)
  assert.equal(rows.length,2)
  const root=rows.find(r=>r.uid==='item')
  assert.equal(root.children.length,1)
  assert.equal(root.children[0].host,'air')
  assert.equal(root.canReply,true)
  assert.equal(root.lane,'needs')
  assert.equal(rows.find(r=>r.uid==='other').children.length,0)
})
