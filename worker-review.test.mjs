import test from 'node:test'
import assert from 'node:assert/strict'
import {build,summary} from './model.mjs'
import {collector} from './sources.mjs'
import {resolveCreators} from './worker-groups.mjs'
import {initial,select} from './panel/filter.js'
import {taskDataReady} from './panel/health.js'

const now=Date.now()
const agent=(id,state='done')=>({kind:'chat',agent:'codex',orcaSessionId:id,state,updatedAt:now,
  title:'title-'+id,workspace:'workspace-'+id,worktreeId:'repo::'+id})
const agents=[agent('root','working'),agent('a')]
const item={uid:'i',owner:{botId:'bot',name:'bot'},chat:{id:'root'},number:1,status:'waiting',
  wait:'旧等待原因',lastActivityAt:now,links:[{kind:'dispatch',ref:'first',latest:'last',title:'原派单标题'}]}
const w=(dispatch,patch={})=>({dispatch,task:'t-'+dispatch,run:'r',endpoint:'structured:a',state:'succeeded',...patch})
const data={host:{id:'local',name:'host'},bots:[],items:[],agents,workers:[w('last',{creator:'root'})],trees:[],spaces:[],projects:[]}
const board=patch=>build({data:[{...data,...patch}],problems:[]},now)
const parent=patch=>board(patch).rows.find(r=>r.session==='root')
const dispatchQuery=map=>async(...args)=>{
  const id=args.at(-1).slice(2)
  return {dispatch:{id,task_id:'t-'+id,run_id:'r',host_scope:{kind:'local',hostId:'local'},
    assignee_orca_session_id:'a',creator_orca_session_id:'root',...map[id]}}
}
const enrich=(workers,map,items=[])=>resolveCreators(dispatchQuery(map),workers,agents,items,new Map(),now)

test('P1-2 父工作区保持原值，搜索仍匹配子工作区和子标题',()=>{
  const s=summary(board(),{})
  assert.equal(s.rows[0].workspace,'workspace-root')
  assert.equal(select(s,{...initial,query:'workspace-a title-a'}).counts.running,1)
})

function paged(max,failAt=Infinity) {
  let calls=0
  const read=collector({host:{call:async()=>({workspaces:[]})}},async(host,args)=>{
    if(args[1]!=='worker-list')return {hosts:[],agents,bots:[],worktrees:[]}
    calls++
    const page=args.includes('--cursor') ? Number(args.at(-1)) : 1
    if(page===failAt) throw Error('timeout')
    return {workers:Array.from({length:100},(_,i)=>({dispatchId:'d'+page+'-'+i,workerState:'succeeded'})),
      page:{hasMore:page<max,nextCursor:page<max?String(page+1):null}}
  })
  return {read,calls:()=>calls}
}
for (const [total,failure] of [[31,Infinity],[50,1],[50,2]]) test('P1-3 超限和查询失败仅影响关联 '+total+'/'+failure,async()=>{
  const {read}=paged(total,failure)
  const source=await read()
  const result=build(source)
  assert.equal(taskDataReady(result,'local'),true)
  assert.ok(result.rows.find(r=>r.session==='root').canReply)
  assert.equal(result.rows.length,2)
  assert.ok(result.problems.some(p=>p.relationsOnly))
})
test('P1-3 恰满三千条及频繁事件下限制历史查询',async()=>{
  const {read,calls}=paged(30)
  for(let i=0;i<20;i++)await read()
  assert.ok(calls()<=28,'calls='+calls())
})
test('P2-1 首步缺失 endpoint，明确 ref 和 latest 仍归并',()=>{
  const workers=[w('first',{endpoint:''}),w('second',{previous:'first',origin:'bot-item:i'}),w('last')]
  assert.equal(board({items:[item],workers}).rows.length,1)
})
test('P2-1 共享 Bot 会话以 latest 的显式前驱确认无 origin 的中段',async()=>{
  const items=[item,{...item,uid:'other',number:2,links:[]}]
  const workers=await enrich([w('first'),w('second'),w('last')],{
    second:{follow_up_of_dispatch_id:'first'},last:{follow_up_of_dispatch_id:'second'}},items)
  assert.equal(board({items,workers}).rows.length,2)
})
test('P2-1 迭代恢复连续缺失的端点，仅按已验证的派单链归并',async()=>{
  const raw=[w('first'),w('two',{endpoint:'',prior:['first']}),w('three',{endpoint:'',prior:['two']}),w('last',{prior:['three']})]
  const map={two:{follow_up_of_dispatch_id:'first'},three:{follow_up_of_dispatch_id:'two'},last:{follow_up_of_dispatch_id:'three'}}
  const workers=await enrich(raw,map)
  assert.equal(board({workers}).rows.length,1)
  assert.equal(workers.find(w=>w.dispatch==='two').endpoint,'structured:a')
  const conflict=await enrich(raw,{...map,two:{assignee_orca_session_id:'other'}})
  assert.equal(board({workers:conflict}).rows.length,2)
})
test('P2-1 同任务重试只取核对过的同一会话，不吸收另一个会话',async()=>{
  const head=w('last'),old=w('old',{task:head.task,state:'failed'})
  const workers=await enrich([old,head],{last:{retry_of_dispatch_id:'old'}})
  assert.equal(board({workers}).rows.length,1)
  const other=await enrich([{...old,endpoint:'structured:b'},head],{last:{retry_of_dispatch_id:'old'}})
  assert.ok(board({workers:other,agents:[...agents,agent('b')]}).rows.some(r=>r.session==='b'))
})
test('P2-2 同一主任务的独立派单复用同一会话，收尾仍保留一个工作者和失败结果',()=>{
  const workers=[w('first',{creator:'root'}),w('last',{creator:'root',run:'other',state:'failed'})]
  for(const list of [workers,[...workers].reverse()]){
    assert.equal(board({workers:list}).rows.length,1)
    assert.equal(parent({workers:list}).children[0].lane,'failed')
  }
})
test('P2-3 canceled 和 cancelled 都是停止',()=>{
  for(const state of ['canceled','cancelled']) assert.equal(parent({workers:[w('x',{state,creator:'root'})]}).children[0].lane,'stopped')
})
test('P2-3 待处理不显示旧备注，主项自己的问题保留',()=>{
  for (const status of ['done','waiting','needs_you']) {
    const owner={...item,status,closeNote:'旧完成备注',closedAt:now,question:status==='needs_you'?{text:'主项决策？'}:null}
    const p=parent({items:[owner],agents:[agent('a','blocked')],workers:[w('last',{state:'ready'})]})
    assert.equal(p.lane,'needs')
    assert.equal(p.note,status==='needs_you'?'主项决策？':'')
  }
})
test('P2-3 空会话标题可显示显式派单标题，不编造会话名',()=>{
  const p=parent({items:[item],agents:[{...agent('a'),title:'  '}],workers:[w('last')]})
  assert.equal(p.children[0].title,'原派单标题')
})

test('P1-3 部分页保留可复核目标，失联页独立，恢复后合并；真实数据故障仍阻断',async t=>{
  let mode='partial', time=now
  t.mock.method(Date,'now',()=>time)
  const read=collector({host:{call:async()=>({workspaces:[]})}},async(host,args)=>{
    if(args[0]==='agent' && mode==='hard') throw Error('agent_error')
    if(args[1]==='dispatch-show'){
      const id=args.at(-1).slice(2)
      return dispatchQuery({[id]:{assignee_orca_session_id:id}})(...args)
    }
    if(args[1]!=='worker-list')return {hosts:[],agents:[...agents,agent('b')],bots:[],worktrees:[]}
    const second=args.includes('--cursor')
    if((mode==='partial' && second)||mode==='first') throw Error('timeout')
    const id=second?'b':'a'
    return {workers:[{dispatchId:id,taskId:'t-'+id,runId:'r',workerState:'succeeded',dispatchStatus:'completed',
      resource:{endpointIncarnation:'structured:'+id}}],nextCursor:second?null:'tail'}
  })
  for (const [next,expected] of [['partial',2],['ok',1],['first',3],['ok',1],['hard',3]]) {
    mode=next
    time+=6000
    const b=build(await read(),time)
    assert.equal(b.rows.length,expected)
    assert.equal(taskDataReady(b,'local'),mode!=='hard')
    if(next==='partial'){
      assert.equal(b.rows.find(r=>r.session==='root').children[0].jump.session,'a')
      assert.ok(b.rows.some(r=>r.session==='b'))
    }
  }
})
test('P2-1 重试不跨 task 继承历史，不因无标识匹配',async()=>{
  const rows=await enrich([w('old'),w('last')],{last:{retry_of_dispatch_id:'old'}})
  assert.equal(board({workers:rows}).rows.length,2)
  const noId=await resolveCreators(()=>assert.fail('empty session'),[w('x',{endpoint:''})],
    [agent('')],[item],new Map(),now)
  assert.equal(noId[0].creator,undefined)
})
