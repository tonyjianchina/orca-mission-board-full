import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {build, syncReplies} from './model.mjs'
import {replyHandler} from './actions.mjs'
import {botBadgeStatus} from './rail/lifecycle.mjs'

const now = 1798354371273
const local = {id:'local', name:'本机'}
const peer = {id:'paired', name:'配对主机'}
const makeItem = (number,botId,event,extra={}) => ({
  uid:'item-'+number, number, title:'事项 '+number, lastActivityAt:now, version:1,
  owner:{name:'同名 Bot',botId}, chat:{id:'chat-'+number}, status:'needs_you',
  question:{eventId:'e'+event,decisions:[{question:'继续？',replies:[{label:'继续'}]}]},
  othersLastEventId:'e'+(event+1), snoozedUntil:null, ...extra
})
const social = makeItem(213,'social',3524)
const home = makeItem(241,'home',3496,{othersLastEventId:'e3511'})
const data = (items,host=local) => ({
  host,items,bots:[],workers:[],agents:[],trees:[],spaces:[],projects:[]
})
const accepted = {0:'accepted'}

// Isolate the adapter with a clock and the desktop catalog's two subscriptions.
function desktop() {
  const callbacks = new Set()
  const listeners = new Set()
  let clock = now
  let push
  const plugins = {onStatusBarChanged(fn){push=fn},statusBarState:async()=>({})}
  const code = readFileSync(new URL('./rail/bot-badges.js',import.meta.url),'utf8')
  const read = runInNewContext(code+'\nboardCount', {
    window:{api:{plugins}}, Sve:bot=>bot.last, ma:{notify:()=>listeners.forEach(fn=>fn())},
    aa:new Set(), Date:{now:()=>clock}, setTimeout(fn){callbacks.add(fn);return fn},
    clearTimeout(fn){callbacks.delete(fn)}
  })
  return {
    feed(signal){push({'local.mission-board':{'bot-replies':signal}})},
    count(botId,count,last,hostId='local'){
      return read({id:botId,hostId,last},count)
    },
    watch(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    expire(){clock+=91000;for (const cb of [...callbacks]) cb()}
  }
}

async function replay(sources,read,problems=[]) {
  const board=build({data:sources,problems},now)
  await syncReplies(board,read)
  const signal=botBadgeStatus(sources,board)
  const display=desktop()
  display.feed(signal)
  return {board,signal,display}
}

test('两个 Bot 各一条，完整回执只消去所属 Bot 当前那条原生角标',async()=>{
  const {board,display}=await replay([data([social,home])],async row=>row.number===241?accepted:{})
  assert.equal(board.counts.needs,1)
  assert.equal(display.count('social',1,3525),1)
  assert.equal(display.count('home',1,3511),0)
})

test('多条事项按当前问题扣减，保留另一条、其他主机及后续重提的问题',async()=>{
  const second=makeItem(242,'home',3516)
  const {display}=await replay([data([home,home,second]),data([home],peer)],
    async row=>row.host==='local' && row.number===241?accepted:{})
  assert.equal(display.count('home',2,3517),1)
  assert.equal(display.count('home',1,3511,'runtime:paired'),1)
  assert.equal(display.count('home',2,3533),2)
  assert.equal(display.count('home',1,3517),1)
  assert.equal(display.count('home',2,null),2)
  const other=await replay([data([home],peer)],async()=>({manual:'accepted'}))
  assert.equal(other.display.count('home',1,3511,'runtime:paired'),0)
  assert.equal(other.display.count('home',1,3511),1)
})

test('按真实回执键匹配，旧题已回复后同一事项的新问题继续显示',async()=>{
  const store=new Map()
  const handler=replyHandler(async (_host,args)=>{
    if (args[0]==='bot' && args[1]==='chats') {
      assert.deepEqual(args.slice(2),['--bot',home.owner.botId])
      return {chats:[home.chat]}
    }
    if (args[0]==='bot') return {item:home}
    if (args[1]==='show') return {kind:'chat',orcaSessionId:home.chat.id,places:[]}
    assert.equal(args[1],'send')
    return {status:'accepted',receipt:{requestId:'test',orcaSessionId:home.chat.id,delivery:'admitted_queued'}}
  },store)
  const original=build({data:[data([home])],problems:[]},now).rows[0]
  await handler(original,{at:original.at,version:original.version,revision:original.question.revision,
    choice:{index:0,picks:[0]},confirm:true})
  const read=replyHandler(undefined,store).receipts
  const first=await replay([data([home])],read)
  assert.equal(first.display.count('home',1,3511),0)
  const refreshed=[data([makeItem(241,'home',3532)])]
  // A collection crossing a submission must not apply an old row to a new event.
  first.display.feed(botBadgeStatus(refreshed,first.board))
  assert.equal(first.display.count('home',1,3533),1)
  const next=await replay(refreshed,read)
  assert.equal(next.display.count('home',1,3533),1)
  assert.equal(store.size,1)
})

test('同一 Bot 的两条回执合并，暂缓和已结束的事项不参与原生计数',async()=>{
  const items=[home,makeItem(242,'home',3516),
    makeItem(243,'home',3520,{snoozedUntil:now+30000}),
    makeItem(244,'home',3530,{status:'in_progress'}),
    makeItem(245,'home',3534,{status:'done',closedAt:now})]
  const {display}=await replay([data(items)],async()=>accepted)
  assert.equal(display.count('home',2,3517),0)
  assert.equal(display.count('home',3,3521),3)
  assert.equal(display.count('home',null,3517),null)
  assert.equal(display.count('home',0,3517),0)
})

test('状态栏容量不足时只传完整的记录，其他 Bot 沿用原生数字',async()=>{
  const ids=Array.from({length:7},(_,i)=>'a'.repeat(35)+i)
  const {signal,display}=await replay([data(ids.map((id,i)=>makeItem(250+i,id,3520+i)))],async()=>accepted)
  const entries=signal.tooltip.split(';')
  assert.ok(signal.tooltip.length<=256 && entries.length>0 && entries.length<ids.length)
  for (const [index,id] of ids.entries()) {
    const included=entries.includes(['local',id,1,3521+index,1].join('/'))
    assert.equal(display.count(id,1,3521+index),included?0:1)
  }
})

test('部分作答、回执未明、指派给用户、Agent 阻塞及异常数据不消角标',async()=>{
  const dual={...home,question:{...home.question,decisions:[...home.question.decisions,...home.question.decisions]}}
  const blocked={...data([home]),agents:[{orcaSessionId:home.chat.id,state:'blocked',kind:'chat',
    title:'确认',updatedAt:now,workspace:'工作区'}]}
  const variants=[
    [data([dual]),accepted],
    [data([dual]),{...accepted,1:'unknown'}],
    [data([home]),{manual:'unknown'}],
    [data([{...home,assignee:{kind:'user'}}]),accepted],
    [data([{...home,othersLastEventId:undefined}]),accepted],
    [data([{...home,snoozedUntil:now+60000}]),accepted],
    [blocked,accepted],
    [data([home]),accepted,[{code:'timeout'}]]
  ]
  for(const [src,receipts,issues] of variants){
    const {display}=await replay([src],async()=>receipts,issues)
    assert.equal(display.count('home',1,3511),1)
  }
  const all=await replay([data([dual])],async()=>({...accepted,1:'accepted'}))
  assert.equal(all.display.count('home',1,3511),0)
})

test('快照失效、插件停用或信号损坏后立即回到原生数，状态中不带提问或答案',async()=>{
  const {display,signal}=await replay([data([home])],async()=>accepted)
  assert.equal(signal.visible,false)
  assert.ok(signal.text.length<=64 && signal.tooltip.length<=256)
  assert.doesNotMatch(JSON.stringify(signal),/事项|同名|继续|chat-|accepted/)
  let changed=0
  const off=display.watch(()=>changed++)
  display.expire()
  assert.equal(display.count('home',1,3511),1)
  assert.ok(changed>0)
  off()
  const fresh=desktop()
  for(const invalid of [undefined,{...signal,visible:true},{...signal,tooltip:'broken'},
    {...signal,text:'0'},{...signal,text:String(now+300000)}]){
    fresh.feed(signal)
    assert.equal(fresh.count('home',1,3511),0)
    fresh.feed(invalid)
    assert.equal(fresh.count('home',1,3511),1)
  }
})
