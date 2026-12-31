import test from 'node:test'
import assert from 'node:assert/strict'
import {collector,day} from './sources.mjs'
import {build,summary} from './model.mjs'
import {resolveNavigationTarget,checkRevision} from './actions.mjs'
import {workerIndex} from './worker-groups.mjs'
import {progress} from './panel/workers.js'
import {select,directoryFor,initial} from './panel/filter.js'
import {completionState} from './read-state.mjs'
import {taskDataReady} from './panel/health.js'

const now=Date.now()
const item=(uid,links)=>({uid,status:'in_progress',chat:{id:'root-'+uid},title:'owner-'+uid,
  owner:{name:'bot',botId:'bot'},lastActivityAt:now,links})
const link=(ref,latest,state='completed',title='review')=>({kind:'dispatch',ref,latest,state,title})
const agent=(id,state='done',fields={})=>({kind:'chat',orcaSessionId:id,state,agent:'codex',title:'live-'+id,
  workspace:'same',worktreeId:'folder:'+id,updatedAt:now,...fields})
const step=(id,session,extra={})=>({id,session,run:'run',task:'task-'+id,...extra})
const review=[step('last','r',{previous:'mid'}),step('mid','r',{previous:'first'}),step('first','r')]
const archive=item('p',[link('first','last')])

function fixture({records=review,items=[archive],agents=[],lookup,retained={},listing}={}) {
  const calls=[]
  const read=collector({host:{call:async()=>({workspaces:[]})}},async(host,args,timeout)=>{
    if(!host&&args.join(' ')==='host list')return {hosts:[{id:'local',kind:'local'}]}
    assert.equal(host,'local')
    if(args[1]==='worker-list') {
      const source=listing?listing():records
      const start=args.includes('--cursor')?Number(args.at(-1)):0
      return {nextCursor:start+100<source.length?String(start+100):null,
        workers:source.slice(start,start+100).map(r=>({dispatchId:r.id,taskId:r.task,runId:r.run,
        workerState:r.state||'succeeded',dispatchStatus:r.state==='ready'?'dispatched':r.status||'completed',
        resource:{endpointIncarnation:r.session?'structured:'+r.session:'',worktreeId:r.session?'folder:'+r.session:''},...r.raw}))}
    }
    if(args[1]==='dispatch-show'){
      const r=records.find(v=>v.task===args.at(-1))
      calls.push([r.id,timeout])
      const patch=await lookup?.(r)
      return {dispatch:{id:r.id,task_id:r.task,run_id:r.run,host_scope:{kind:'local',hostId:'local'},
        assignee_orca_session_id:r.assignee||r.session,creator_orca_session_id:'root-p',origin_ref:'bot-item:p',
        follow_up_of_dispatch_id:r.previous,retry_of_dispatch_id:r.retry,...patch}}
    }
    if(args[1]==='item')return {items:args.includes('done')?[]:items}
    return {agents,bots:[{id:'bot',name:'bot'}],worktrees:[],chats:[]}
  })
  return async(quick=false)=>{
    calls.length=0
    const feed=await read({quick})
    const board=build(feed,Date.now(),retained)
    const panel=summary(board,{})
    const rows=board.rows.filter(r=>r.lane!=='quiet')
    const main=rows.find(r=>r.uid==='p')
    const visible=panel.rows.find(r=>r.id===main?.id)
    assert.ok(taskDataReady(board,'local'))
    assert.equal(directoryFor(panel,initial).total,rows.length)
    assert.equal(Object.values(select(panel,initial).counts).reduce((x,y)=>x+y,0),rows.length)
    assert.deepEqual(visible?.workers?.map(c=>[c.title,c.lane,c.jump])||[],
      main?.children?.map(c=>[c.title,c.lane,!!c.jump])||[])
    return {board,rows,main,panel,calls:calls.map(([id])=>id)}
  }
}

test('已结束的三次续派只有首尾链接，列表已移除会话，仍有一条明细且无直达',async()=>{
  const read=fixture()
  for(const quick of [false,true,false]){
    const {main,calls,rows}=await read(quick)
    assert.equal(main.children.length,1)
    assert.equal(main.lane,'running')
    assert.equal(rows.length,1)
    assert.equal(main.children[0].title,'review')
    assert.equal(main.children[0].lane,'done')
    assert.equal(main.children[0].jump,null)
    assert.throws(()=>workerIndex(main,{workerKey:main.children[0].key}))
    assert.deepEqual(calls,[])
  }
})

const mainLink=link('code-0','code-5','working','development')
const coding=Array.from({length:6},(_,n)=>{
  const i=5-n
  return step('code-'+i,[2,4].includes(i)?'':'dev',{assignee:'dev',previous:i?'code-'+(i-1):'',state:i===5?'ready':'succeeded'})
})
const task=item('p',[mainLink,...archive.links])
const ready=()=>agent('dev','working')
const target=(p,c)=>resolveNavigationTarget(p,workerIndex(p,{workerKey:c.key}),true)
const getChild=(p,id)=>p.children.find(c=>c.jump?.session===id)

test('同一主项六步开发和三步复核，进入、离开、全关闭和恢复仍各一人，旧目标失效',async()=>{
  const agents=[ready()]
  const read=fixture({records:[...coding,...review],items:[task],agents})
  let old
  for(const [i,list] of [[ready()],[ready(),agent('r')],[ready()],[],[agent('r')],[ready(),agent('r')]].entries()){
    agents.splice(0,agents.length,...list)
    const {main,rows,panel,calls}=await read(i!==0)
    assert.equal(rows.length,1)
    assert.equal(main.children.length,2)
    assert.equal(progress(main.children),'2 个工作者 · 1 进行中 · 1 已完成')
    assert.equal(main.children.filter(c=>c.jump).length,list.length)
    assert.equal(panel.rows[0].workers.length,2)
    for(const a of list){
      const child=getChild(main,a.orcaSessionId)
      assert.equal(target(main,child).id,a.worktreeId)
      assert.equal(child.title,a.title)
    }
    if(i===1)old=getChild(main,'r').key
    if(i===2)assert.throws(()=>workerIndex(main,{workerKey:old}))
    if(!list.length)assert.deepEqual(calls,[])
  }
})

test('已完成会话恰好 24 小时仍可核实，越界后保留标题与完成数，不占用查询额度',async t=>{
  let time=now
  t.mock.method(Date,'now',()=>time)
  const agents=[agent('r','done',{updatedAt:now-day})]
  const read=fixture({agents})
  const first=await read()
  assert.equal(target(first.main,first.main.children[0]).session,'r')
  time++
  const aged=await read(true)
  assert.equal(aged.main.children.length,1)
  assert.equal(aged.main.children[0].lane,'done')
  assert.ok(aged.main.children[0].title)
  assert.equal(aged.rows.length,1)
  assert.deepEqual(aged.calls,[])
  agents.length=0
  const closed=await read(true)
  assert.equal(closed.main.children[0].title,'review')
  assert.equal(closed.main.children[0].jump,null)
})

test('同名不同会话分别保留，重复派单与首尾别名不重计，缺首步 endpoint 仍保留',async()=>{
  const other=review.map(r=>step('x'+r.id,r.id==='first'?'':'x',{previous:r.previous?'x'+r.previous:''}))
  const i=item('p',[link('first','last'),link('first','last'),link('last'),link('xfirst','xlast')])
  for(const records of [[...review,...other,...review],[...other,...review].reverse()]){
    const {main,calls}=await fixture({items:[i],records})()
    assert.equal(main.children.length,2)
    assert.deepEqual(main.children.map(c=>c.title),['review','review'])
    assert.equal(main.children.filter(c=>c.jump).length,0)
    assert.deepEqual(calls,[])
  }
})

test('跨事项复用一个已结束会话按各自显式链接计数，不把新回合的待办挪入旧任务',async()=>{
  const records=[...review,step('other','r',{run:'another'})]
  const items=[archive,item('q',[link('other',null,'completed','另一个任务')])]
  const agents=[]
  const read=fixture({records,items,agents,lookup:r=>r.id==='other'?{origin_ref:'bot-item:q',creator_orca_session_id:'root-q'}:{}})
  for(const live of [false,true]){
    if(live)agents.push(agent('r','blocked',{lastAssistantMessage:'一个新问题？'}))
    const {rows,main}=await read()
    const other=rows.find(r=>r.uid==='q')
    assert.equal(main.children.length,1)
    assert.equal(main.children[0].title,'review')
    assert.equal(other.children.length,1)
    assert.equal(other.children[0].title,'另一个任务')
    assert.ok([main,other].every(r=>r.lane==='running'&&!r.children[0].jump))
    assert.equal(rows.length,live?3:2)
    if(live)assert.equal(rows.find(r=>r.session==='r').lane,'needs')
  }
})

test('待处理工作者和已完成者并存，保留原跳转、批复锁与归档收件箱，解除后还原',async()=>{
  const id='local/agent/old',archived={id,host:'local',source:'project',lane:'done',title:'old',at:now}
  const retained={[id]:archived}
  const agents=[agent('dev','waiting',{lastAssistantMessage:'是否继续？'})]
  const read=fixture({records:[...coding,...review],items:[task],agents,retained})
  const {main,rows,board}=await read()
  assert.equal(main.lane,'needs')
  assert.equal(main.canReply,false)
  assert.equal(progress(main.children),'2 个工作者 · 1 待我处理 · 1 已完成')
  assert.ok(getChild(main,'dev').preview)
  assert.equal(target(main,getChild(main,'dev')).session,'dev')
  assert.throws(()=>checkRevision(main,{at:main.at,revision:main.question.revision}))
  assert.equal(rows.filter(r=>r.id===id&&r.archived).length,1)
  const next=completionState(board,{since:now-1,seen:{unrelated:now},rounds:{},inbox:retained})
  assert.equal(next.seen.unrelated,now)
  assert.equal(next.inbox[id].title,archived.title)
  agents[0]=ready()
  const restored=await read(true)
  assert.equal(restored.main.lane,'running')
  assert.equal(restored.main.children.length,2)
})

test('活跃会话身份补查失败保留独立待办，显式历史仍在，恢复后仅一项可跳',async t=>{
  let time=now,fail=true
  t.mock.method(Date,'now',()=>time)
  const agents=[agent('dev','blocked')]
  const read=fixture({agents,items:[task],records:[...coding,...review],lookup:()=>{if(fail)throw Error('unavailable')}})
  const broken=await read()
  assert.equal(broken.rows.find(r=>r.session==='dev').lane,'needs')
  assert.equal(broken.main.children.filter(c=>c.lane==='done'&&!c.jump).length,1)
  assert.ok(broken.main.children.every(c=>!c.jump))
  fail=false;time+=14999
  const cached=await read(true)
  assert.deepEqual(cached.calls,[])
  assert.equal(cached.rows.find(r=>r.session==='dev').lane,'needs')
  time++
  const recovered=await read()
  assert.equal(recovered.rows.length,1)
  assert.equal(recovered.main.lane,'needs')
  assert.equal(recovered.main.children.length,2)
  assert.equal(target(recovered.main,getChild(recovered.main,'dev')).session,'dev')
})

test('同一会话同一事项重试、不同派单和旧端点不会重复计人或混淆失败与停止',async()=>{
  const links=[link('old','retry','completed','retry result'),link('task2',null,'failed','failure')]
  const records=[step('old','a',{task:'same',state:'failed',status:'failed'}),step('retry','a',{task:'same',retry:'old'}),
    step('task2','a',{state:'failed',status:'failed',run:'other'})]
  for(const list of [records,[...records].reverse()]){
    const {main}=await fixture({records:list,items:[item('p',links)]})()
    assert.equal(main.children.length,1)
    assert.equal(main.children[0].lane,'failed')
    assert.deepEqual(main.children[0].outcomes,['failed','done'])
    assert.equal(main.children[0].jump,null)
  }
  for(const state of ['cancelled','canceled','failed']){
    const entries=[{...review[0],state,status:state},...review.slice(1)]
    const {main}=await fixture({records:entries,items:[item('p',[link('first','last',state)])]})()
    assert.equal(main.children[0].lane,state==='failed'?'failed':'stopped')
  }
})

test('不采用来自其他主机、缺失父项、共享同一派单的冲突父项或失配的首尾身份',async()=>{
  for(const patch of [
    {items:[]},
    {items:[item('p',[{...archive.links[0],host:'peer'}])]},
    {items:[archive,item('q',archive.links)]},
    {records:[...review,step('last','other')]},
    {records:[review[0],review[1],step('first','r',{run:'other'})]},
    {records:[review[0],review[1],step('first','other')]}
  ]){
    const {rows}=await fixture(patch)()
    assert.ok(rows.every(r=>!r.children?.length))
  }
})

test('工作者目录首页失败时保留新鲜事项的首尾链接，不用旧数据归并或直达，恢复后重新核实',async t=>{
  let time=now,missing=false
  t.mock.method(Date,'now',()=>time)
  const records=[...coding,...review]
  const read=fixture({items:[task],records,agents:[agent('dev','blocked')],
    listing:()=>{if(missing)throw Error('unavailable');return records}})
  const good=await read()
  assert.equal(good.main.lane,'needs')
  missing=true
  for(const delay of [0,4999]){
    time+=delay
    const {main,rows,calls,board}=await read()
    assert.deepEqual(calls,[])
    assert.ok(board.problems.some(p=>p.relationsOnly))
    assert.equal(rows.find(r=>r.session==='dev').lane,'needs')
    assert.equal(main.children.length,2)
    assert.equal(progress(main.children),'2 个工作者 · 1 进行中 · 1 已完成')
    assert.ok(main.children.every(c=>!c.jump))
  }
  missing=false;time++
  const fixed=await read()
  assert.equal(fixed.rows.length,1)
  assert.equal(fixed.main.children.length,2)
  assert.equal(target(fixed.main,getChild(fixed.main,'dev')).session,'dev')
})

test('已确认的关闭会话只收起对应归档，保留未读和已读轮次，父项消失后归档重新可见',async()=>{
  const id='local/agent/r'
  const archived={id,host:'local',source:'project',lane:'done',at:now,title:'unread'}
  const retained={[id]:archived},items=[archive]
  const read=fixture({items,retained})
  const {board,main,rows}=await read()
  assert.equal(rows.length,1)
  assert.equal(main.children[0].jump,null)
  const state={since:now-1,seen:{other:now},rounds:{[id]:{id:'original',at:now}},inbox:retained}
  assert.deepEqual(completionState(board,state),state)
  items.length=0
  const restored=await read()
  assert.equal(restored.rows.length,1)
  assert.ok(restored.rows[0].archived)
  assert.equal(restored.rows[0].title,'unread')
  for(const extra of [step('foreign','r',{run:'elsewhere'}),step('new','r',{state:'ready'})]){
    const partial=await fixture({records:[...review,extra],retained})()
    assert.equal(partial.main.children.length,1)
    assert.ok(partial.rows.some(r=>r.id===id && r.archived))
  }
})

test('同一工作者重开续派后更新真实状态，旧会话键不可重用，终态不结束主任务',async t=>{
  let time=now
  t.mock.method(Date,'now',()=>time)
  const records=[...review],items=[archive],agents=[]
  const read=fixture({records,items,agents})
  assert.equal((await read()).main.children[0].lane,'done')
  records.unshift(step('again','r',{previous:'last',state:'ready'}))
  items[0]=item('p',[link('first','again','working','reopened')])
  for(const [state,lane] of [['working','running'],['blocked','needs'],['working','running']]){
    agents[0]=agent('r',state,{updatedAt:++time,lastAssistantMessage:'confirm?'})
    const {main,rows}=await read()
    assert.equal(rows.length,1)
    assert.equal(main.children.length,1)
    assert.equal(main.children[0].lane,lane)
    assert.equal(main.lane,lane)
    assert.equal(target(main,main.children[0]).session,'r')
  }
  const oldKey=(await read()).main.children[0].key
  records[0]=step('again','r',{previous:'last',state:'failed',status:'failed'})
  items[0]=item('p',[link('first','again','failed','reopened')])
  agents.length=0
  const {main}=await read()
  assert.equal(main.lane,'running')
  assert.equal(main.children.length,1)
  assert.equal(main.children[0].lane,'failed')
  assert.equal(main.children[0].title,'reopened')
  assert.throws(()=>workerIndex(main,{workerKey:oldKey}))
})

test('首尾链接别名、派单实体缺失和未知中段都不能制造第二名同一工作者',async()=>{
  for(const records of [[],[review[2]],[review[0]],review]){
    for(const links of [[link('first','last'),link('last'),link('first')],[link('first'),link('last'),link('first','last')]]){
      const {main}=await fixture({records,items:[item('p',links)]})()
      assert.equal(main.children.length,1)
      assert.equal(main.children[0].jump,null)
    }
  }
  const records=[step('new',''),...review]
  const items=[item('p',[link('first','new'),link('last')])]
  const {main}=await fixture({items,records})()
  assert.equal(main.children.length,1)
})

test('身份补查返回相斥的事项时不跳不吞待办，重复派单身份或同 UID 异 Bot 不隐式选一',async()=>{
  const conflicting=item('q',[link('first','last')])
  for(const bad of [
    {lookup:()=>({origin_ref:'bot-item:other'})},
    {records:[...review,step('last','r',{task:'mismatch'})]},
    {items:[archive,{...conflicting,uid:'p',owner:{name:'bot',botId:'other'}}]},
    {items:[item('p',[link('first','last'),link('first','another')])]}
  ]){
    const {main,rows}=await fixture({...bad,agents:[agent('r','blocked')]})()
    assert.equal(main.children.length,0)
    assert.equal(rows.find(r=>r.session==='r').lane,'needs')
  }
})

test('最新派单缺少可核实的资源时，不能让旧中段的完成状态或旧会话取代它',async()=>{
  const items=[item('p',[link('first','last','working','fresh')])]
  const records=[step('last','',{state:'ready',assignee:'r'}),...review.slice(1)]
  for(const agents of [[agent('r')],[],[agent('r','waiting')]]){
    const {main,rows}=await fixture({records,items,agents})()
    assert.equal(main.children.length,1)
    assert.equal(main.children[0].lane,'running')
    assert.equal(main.children[0].title,'fresh')
    assert.equal(main.children[0].jump,null)
    if(agents.length)assert.ok(rows.some(r=>r.session==='r'))
    if(agents[0]?.state==='waiting')assert.ok(rows.find(r=>r.session==='r').lane==='needs')
  }
})

test('同会话存在未指派的新回合时，只展示上次明确进度，不沿已失效的旧入口跳转',async()=>{
  const agents=[agent('r','working')]
  const read=fixture({agents})
  for(const state of ['working','waiting','blocked','done']){
    agents[0]=agent('r',state)
    const {main,rows}=await read()
    assert.equal(main.children.length,1)
    assert.equal(main.children[0].lane,'done')
    if(state==='done'){
      assert.equal(rows.length,1)
      assert.equal(target(main,main.children[0]).session,'r')
    }else{
      assert.equal(rows.length,2)
      assert.equal(main.children[0].jump,null)
      assert.equal(main.children[0].title,'review')
      assert.equal(rows.find(r=>r.session==='r').lane,state==='working'?'running':'needs')
    }
  }
})

test('同名主机和相同会话编号隔离，另一主机的待办、标题和跳转不流入已关闭明细',async()=>{
  const read=collector({host:{call:async()=>({workspaces:[]})}},async(host,args)=>{
    const local=host==='local'
    if(!host)return {hosts:[{id:'local',kind:'local',machineName:'same'},{id:'peer',kind:'environment',name:'same'}]}
    if(args[1]==='name')return {machineName:'same'}
    if(args[1]==='worker-list')return {workers:(local?review:[review[0]]).map(r=>({
      dispatchId:r.id,taskId:r.task,runId:r.run,workerState:local?'succeeded':'ready',
      resource:{endpointIncarnation:'structured:r',worktreeId:'folder:r'}}))}
    if(args[1]==='item')return {items:args.includes('done')?[]:[local?archive:item('p',[link('last',null,'working')])]}
    if(args[1]==='dispatch-show')throw Error('unexpected')
    return {bots:[{id:'bot',name:'bot'}],agents:local?[]:[agent('r','waiting',{hostId:'peer'})],
      worktrees:[],projects:[],chats:[]}
  })
  const {rows}=build(await read())
  assert.equal(rows.length,2)
  const p=rows.find(r=>r.host==='local'),q=rows.find(r=>r.host==='peer')
  assert.equal(p.lane,'running')
  assert.equal(p.children.length,1)
  assert.equal(p.children[0].title,'review')
  assert.equal(p.children[0].jump,null)
  assert.equal(q.lane,'needs')
  assert.equal(target(q,q.children[0]).session,'r')
  assert.throws(()=>workerIndex(q,{workerKey:p.children[0].key}))
})

test('大量已关闭的同名工作者也不占用活跃会话补查名额',async()=>{
  const links=[mainLink],records=[...coding]
  for(let i=0;i<128;i++){
    const prefix='r'+i+'-'
    links.push(link(prefix+'first',prefix+'last'))
    records.push(...review.map(r=>step(prefix+r.id,prefix,{previous:r.previous?prefix+r.previous:''})))
  }
  const read=fixture({items:[item('p',links)],records,agents:[agent('dev','blocked')]})
  for(const quick of [false,true]){
    const {calls,main,rows}=await read(quick)
    assert.equal(rows.length,1)
    assert.equal(main.lane,'needs')
    assert.equal(main.children.length,129)
    assert.equal(main.children.filter(c=>!c.jump&&c.title==='review'&&c.lane==='done').length,128)
    assert.deepEqual(calls.sort(),quick?[]:['code-1','code-2','code-3','code-4','code-5'])
    assert.equal(target(main,getChild(main,'dev')).session,'dev')
  }
})
