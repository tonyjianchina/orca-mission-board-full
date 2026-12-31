import test from 'node:test'
import assert from 'node:assert/strict'
import {collector} from './sources.mjs'
import {build,summary} from './model.mjs'
import {workerIndex} from './worker-groups.mjs'
import {resolveNavigationTarget} from './actions.mjs'
import {initial,select,directoryFor} from './panel/filter.js'
import {taskDataReady} from './panel/health.js'

const now=Date.now()
const agent=(id,state='done')=>({kind:'chat',orcaSessionId:id,agent:'codex',state,updatedAt:now,
  workspace:'project',title:'title-'+id,worktreeId:'repo::'+id})
const chain=(name,n,missing=[],patch={})=>Array.from({length:n},(_,j)=>{
  const i=n-1-j
  return {id:name+i,session:name,run:name,missing:missing.includes(i),previous:i?name+(i-1):'',...patch}
})
const singles=n=>Array.from({length:n},(_,i)=>chain('single-'+i,1)[0])

function sample(records,{agents=[],items=[],lookup,omit=[]}={}) {
  const ids=[...new Set(records.map(r=>r.session))]
  const visible=[agent('root','working'),...ids.filter(s=>!agents.some(a=>a.orcaSessionId===s)).map(s=>agent(s)),...agents]
    .filter(a=>!omit.includes(a.orcaSessionId))
  const calls=[]
  const read=collector({host:{call:async()=>({workspaces:[]})}},async(host,args,timeout)=>{
    if(args[1]==='worker-list')return {workers:records.map(r=>({
      dispatchId:r.id,taskId:'task-'+r.id,runId:r.run,workerState:r.active?'ready':'succeeded',
      resource:{endpointIncarnation:r.missing?'':'structured:'+r.session,worktreeId:'repo::'+r.session,
        priorOwnerDispatchIds:r.prior || []}}))}
    if(args[1]==='dispatch-show'){
      const r=records.find(r=>'task-'+r.id===args.at(-1))
      calls.push({id:r.id,timeout})
      const patch=await lookup?.(r,timeout)
      return {dispatch:{id:r.id,task_id:'task-'+r.id,run_id:r.run,host_scope:{kind:'local',hostId:'local'},
        assignee_orca_session_id:r.session,creator_orca_session_id:'root',origin_ref:r.origin,
        follow_up_of_dispatch_id:r.previous,...patch}}
    }
    if(args[1]==='item')return {items:args.includes('done')?[]:items}
    return {agents:visible,bots:items.length?[{id:'bot',name:'bot'}]:[],hosts:[],worktrees:[]}
  })
  return async(quick=false)=>{
    calls.length=0
    const board=build(await read({quick}))
    const s=summary(board,{})
    assert.ok(taskDataReady(board,'local'))
    assert.equal(directoryFor(s,initial).total,board.rows.length)
    assert.equal(Object.values(select(s,initial).counts).reduce((a,b)=>a+b,0),board.rows.length)
    return {board,rows:board.rows,calls:[...calls],root:board.rows.find(r=>r.session==='root')}
  }
}

test('冷采集一次补齐两条已核实的续派链，首屏和后续刷新计数与原会话一致',async()=>{
  const item={uid:'item',owner:{botId:'bot',name:'bot'},chat:{id:'bot-chat'},title:'owner',status:'waiting',lastActivityAt:now,
    links:[{kind:'dispatch',ref:'linked0',latest:'linked7'}]}
  const read=sample([...singles(27),...chain('chat',4,[0,2]),...chain('linked',8,[],{origin:'bot-item:item'})],{items:[item]})
  for(const [i,quick] of [false,true,false,false].entries()){
    const {rows,root,calls}=await read(quick)
    assert.equal(rows.length,2)
    assert.equal(root.children.length,28)
    const parent=rows.find(r=>r.uid==='item')
    assert.equal(parent.children.length,1)
    assert.equal(parent.lane,'waiting')
    for(const [owner,session] of [[root,'chat'],[parent,'linked']]){
      const child=owner.children.find(c=>c.jump.session===session)
      const idx=workerIndex(owner,{workerKey:child.key})
      assert.deepEqual(resolveNavigationTarget(owner,idx,true),{kind:'session',session,id:'repo::'+session})
    }
    assert.equal(calls.length,i===0?38:0)
    assert.equal(new Set(calls.map(c=>c.id)).size,calls.length)
  }
})

test('81 个独立会话仍按 32/32/17/0 补查，待处理优先且不丢卡',async()=>{
  const records=singles(81)
  records.at(-1).active=true
  const read=sample(records,{agents:[agent('single-80','blocked')]})
  let n=0
  for(const expected of [32,32,17,0]){
    const {rows,root,calls}=await read()
    n+=expected
    assert.equal(calls.length,expected)
    assert.equal(root.children.length,n)
    assert.equal(rows.length,82-n)
    assert.equal(root.lane,'needs')
    assert.equal(root.canReply,false)
    assert.ok(root.children.some(c=>c.jump.session==='single-80'&&c.lane==='needs'))
  }
})

test('长链、缺父项与身份冲突均有界，未证实的会话和无关操作保留',async()=>{
  const read=sample(chain('long',80))
  const cold=await read()
  assert.equal(cold.calls.length,48)
  assert.equal(cold.rows.length,2)
  assert.ok(cold.root.canReply)
  const next=await read(true)
  assert.equal(next.calls.length,32)
  assert.equal(next.rows.length,1)
  for(const patch of [{creator_orca_session_id:'missing'},{host_scope:{kind:'local',hostId:'other'}},{run_id:'other'},
    {assignee_orca_session_id:'other'},{task_id:'other'},{id:'other'}]){
    const bad=sample([...singles(31),...chain('pending',4,[2],{active:true})],{
      agents:[agent('pending','waiting')],lookup:r=>r.session==='pending'?patch:{}})
    const {rows,root,calls}=await bad()
    assert.equal(rows.find(r=>r.session==='pending').lane,'needs')
    assert.ok(root.canReply && root.jump.session==='root')
    // An absent parent still has a verified dispatch. Only that case can
    // authorize the one missing predecessor, never a failed identity check.
    assert.equal(calls.length,patch.creator_orca_session_id?33:32)
  }
  const orphan=await sample(chain('orphan',1,[],{active:true}),{agents:[agent('orphan','blocked')],omit:['root']})()
  assert.equal(orphan.rows.length,1)
  assert.equal(orphan.rows[0].lane,'needs')
})

test('补查只走同一 run 和会话中的明确前驱，不跟随历史终端所有者或错误来源',async()=>{
  for(const kind of ['different-session','different-run','owner-only','failed']){
    const rows=chain('child',2)
    const head=rows[0],tail=rows[1]
    if(kind==='different-session')tail.session='other'
    if(kind==='different-run')tail.run='other'
    if(kind==='owner-only'){head.previous='';head.prior=[tail.id]}
    const read=sample([head,...singles(31),tail],{lookup:r=>{if(kind==='failed' && r===head)throw Error('scoped')}})
    const {calls,root}=await read()
    assert.equal(calls.length,32)
    assert.ok(!calls.some(c=>c.id===tail.id))
    assert.ok(root.canReply)
  }
})

test('身份查询共用剩余时限，到期不再启动排队任务，下一轮立即补齐未发出的查询',async t=>{
  let clock=0
  t.mock.method(performance,'now',()=>clock)
  const read=sample(singles(10),{lookup:()=>{clock=2000}})
  const {rows,calls,root}=await read()
  assert.ok(calls.length>0 && calls.length<=3)
  assert.ok(calls.every(c=>c.timeout>0 && c.timeout<=1500))
  assert.equal(rows.length,11-calls.length)
  assert.ok(root.canReply && root.jump.session==='root')
  const recovered=await read(true)
  assert.equal(recovered.calls.length,10-calls.length)
  assert.equal(recovered.rows.length,1)
})

test('其他目录查询先占用队列时，首个身份查询仍有完整时间窗口',async t=>{
  let clock=0, timeout=0, chats=0
  t.mock.method(performance,'now',()=>clock)
  const read=collector({host:{call:async()=>({workspaces:[]})}},async(host,args,remaining)=>{
    if(args[1]==='worker-list')return {workers:[{dispatchId:'head',taskId:'task',runId:'run',
      workerState:'succeeded',resource:{endpointIncarnation:'structured:worker'}}]}
    if(args[1]==='chats'){
      chats++
      clock+=3000
      return {chats:[]}
    }
    if(args[1]==='dispatch-show'){
      timeout=remaining
      return {dispatch:{id:'head',task_id:'task',run_id:'run',assignee_orca_session_id:'worker',
        creator_orca_session_id:'root',host_scope:{kind:'local',hostId:'local'}}}
    }
    return {hosts:[],worktrees:[],bots:[{id:'bot',name:'bot'}],items:[],
      agents:[agent('root','working'),agent('worker'),{...agent('home','working'),title:'Home',workspace:'bot',worktreeId:'folder:bot'}]}
  })
  const board=build(await read())
  assert.equal(chats,1)
  assert.equal(timeout,1500)
  assert.equal(board.rows.find(r=>r.session==='root').children[0].jump.session,'worker')
  assert.equal(board.rows.length,2)
})
