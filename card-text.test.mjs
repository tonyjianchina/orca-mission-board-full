import test from 'node:test'
import assert from 'node:assert/strict'
import {collector} from './sources.mjs'
import {build,summary} from './model.mjs'
import {agentText} from './card-text.mjs'
import {homeChatTitle,formatHomeTitle,rowTitle} from './panel/locale.js'
import {completionState} from './read-state.mjs'
import {initial,select} from './panel/filter.js'

const now = Date.now()
const bot = {name:'【家】大管家',id:'home'}
const media = {name:'社媒运营',id:'editor'}
const base = {host:{id:'local',name:'本机'},bots:[bot,media],agents:[],workers:[],items:[],trees:[],spaces:[],projects:[]}
const item = {number:4,uid:'sample',owner:{botId:bot.id,name:bot.name},chat:{id:'thread'},
  title:'整理发布清单',status:'in_progress',lastActivityAt:now}
const snapshot = data=>summary(build({data:[{...base,...data}],problems:[]},now),{})
const row = changes=>snapshot({items:[{...item,...changes}]}).rows[0]
function agent(session,owner=bot) {
  return {workspace:owner.name,worktreeId:'folder:'+owner.id,kind:'chat',agent:'codex',title:owner.name,
    orcaSessionId:session,state:'working',updatedAt:now}
}

test('按状态取一条真实问题、等待原因或结果，去掉标题与摘要重复',()=>{
  const input = {description:'整理发布清单。',doneMeans:'逐项核对版本号和构建号。',closeNote:'已核对三组构建。',
    wait:{text:'等待素材。'},question:{text:'请处理',decisions:[{question:'先发哪个平台？'}]}}
  assert.equal(row(input).context,input.doneMeans)
  assert.equal(row(input).note,'')
  assert.equal(row({...input,status:'waiting'}).note,input.wait.text)
  assert.equal(row({...input,status:'needs_you'}).note,'先发哪个平台？')
  assert.equal(row({...input,status:'done',closedAt:now}).note,input.closeNote)
  assert.equal(row({...input,status:'done',closedAt:now,closeNote:input.doneMeans}).note,'')
  assert.equal(row({title:bot.name,descriptionSnippet:'核对桌面端发版清单'}).title,'核对桌面端发版清单')
  assert.equal(row({title:bot.name}).title,'事项 #4')
  assert.equal(row({}).context,'')
})

test('长标题保留尾部关键词，搜索覆盖目标和摘要，截断只在显示层发生',()=>{
  const title = '周报与实验数据'.repeat(8)+'次日留存'
  const b = snapshot({items:[{...item,title,status:'waiting',description:'比较两个渠道',wait:{text:'等待样本量达标'}}]})
  assert.equal(b.rows[0].title,title)
  for (const query of ['次日留存','两个渠道','样本量']) {
    assert.equal(select(b,{...initial,query}).counts.waiting,1)
  }
})

test('派发只取关联的活跃子任务，按更新时间选择，不串入其他会话',()=>{
  const workers = ['aa','bb'].map(dispatch=>({dispatch,endpoint:'structured:'+dispatch}))
  const links = workers.map(w=>({kind:'dispatch',ref:w.dispatch}))
  const agents = [
    {...agent('bb'),title:'核对上架地区',lastAssistantMessage:'已核对五个地区。'},
    {...agent('aa'),title:'准备截图',updatedAt:now-100},
    {...agent('cc'),title:'无关任务',updatedAt:now+100}
  ]
  const b = snapshot({items:[{...item,links}],agents,workers})
  assert.equal(b.rows.length,2)
  assert.equal(b.rows.find(r=>r.number===4).note,'已核对五个地区。')
})

test('只为匿名且未关联事项的会话按 Bot 取一次补充，按精确会话区分同名与已完成任务',async()=>{
  const calls = []
  const agents = [agent('aaaaaa'),agent('bbbbbb'),{...agent('cccccc',media),state:'done'},
    agent('thread'),{...agent('dddddd'),title:'具体任务'}]
  const read = collector({host:{call:async()=>({workspaces:[]})}},async (host,args)=>{
    const what = args.slice(0,2).join(' ')
    if (what==='bot item') return {items:args[4]===bot.id?[item]:[]}
    if (what==='bot chats') {
      calls.push(args[3])
      const chats = args[3]===bot.id ? [
        {id:'bbbbbb',lastAsked:'帮我检查长截图的首屏。',lastSaid:'不展示的原文'},
        {id:'aaaaaa',lastAsked:'请优化任务看板的卡片。'},
        {id:'dddddd',lastAsked:'核对其他资料'},
        {id:'thread',lastAsked:'整理无关资料'}
      ] : [{id:'cccccc',lastAsked:'复盘本周短视频的收藏率。'}]
      return {chats:chats.map(c=>({...c,lastActivityAt:now}))}
    }
    return {hosts:[{kind:'local',id:'local'}],bots:base.bots,worktrees:[],workers:[],agents}
  })
  const feed = await read()
  assert.deepEqual(calls.sort(),['editor','home'])
  assert.doesNotMatch(JSON.stringify(feed.data[0].chats),/lastAsked|不展示|无关|其他资料/)
  const b = summary(build(feed,now),{})
  assert.equal(b.rows.find(r=>r.id.endsWith('/aaaaaa')).context,'近期请求 · 优化任务看板的卡片')
  assert.equal(b.rows.find(r=>r.id.endsWith('/bbbbbb')).context,'近期请求 · 检查长截图的首屏')
  assert.equal(b.rows.find(r=>r.lane==='done').context,'近期请求 · 复盘本周短视频的收藏率')
  assert.equal(b.rows.length,5)
})

test('会话标题只取标签页，聊天列表和近期请求仅用于补充上下文',()=>{
  const chats = [{id:'aaaaaa',botId:bot.id,title:'不同的聊天标题',subject:'优化任务卡片'}]
  const input = {agents:[{...agent('aaaaaa'),title:'任务看板改版'}],chats}
  const card = snapshot(input).rows[0]
  assert.equal(card.title,'任务看板改版')
  assert.equal(card.context,'近期请求 · 优化任务卡片')
  input.agents[0].title = chats[0].subject
  assert.equal(snapshot(input).rows[0].context,'')
  input.agents[0].title = null
  assert.equal(snapshot(input).rows[0].title,'')
})

test('补充读取失败、陈旧请求、关闭的会话或含敏感字段时保留原标签页标题',async()=>{
  let down = true
  const agents = ['aaaaaa','bbbbbb','cccccc','dddddd'].map(id=>({...agent(id),repo:'工作区'}))
  const read = collector({host:{call:async()=>({workspaces:[]})}},async (host,args)=>{
    if (args[1]==='chats') {
      if (down) throw Error('timeout')
      return {chats:[
        {id:'aaaaaa',lastActivityAt:now-120000,lastAsked:'检查过时的任务'},
        {id:'bbbbbb',lastActivityAt:now,lastAsked:'帮我整理密码清单'},
        {id:'cccccc',lastActivityAt:now,lastAsked:'整理关闭的会话',closed:true},
        {id:'dddddd',lastActivityAt:now,lastAsked:'检查文件 /Users/example/demo'}
      ]}
    }
    return {hosts:[],bots:[bot],agents,worktrees:[],workers:[],items:[]}
  })
  for (const offline of [true,false]) {
    down = offline
    const b = summary(build(await read(),now),{})
    assert.deepEqual(b.problems,[])
    assert.equal(b.rows.length,4)
    assert.ok(b.rows.every(r=>r.title===bot.name && !r.context))
  }
})

test('原始消息、系统输出、路径、联系方式和凭据不进入列表或搜索',()=>{
  for (const value of ['[INFO] worker_done','已生成 /Users/example/demo','已完成。验证码 123456',
    '已整理 example@example.com','已同步 token=demo','已更新\n=== TASK ===','<script>demo</script>']) {
    const b = snapshot({agents:[{...agent('aa0001'),lastAssistantMessage:value}],
      items:[{...item,description:value,status:'waiting',wait:{text:value}}]})
    assert.ok(b.rows.every(r=>!r.note && !r.context && !r.detail))
    assert.equal(b.rows.find(r=>!r.number).title,bot.name)
    assert.equal(select(b,{...initial,query:'demo'}).counts.waiting,0)
  }
})

test('旧完成事项不再遮蔽主对话会话，标题带 Bot 前缀且自定义标题不受影响',async()=>{
  const oldDone = {...item,uid:'old',number:81,status:'done',closedAt:now-86400000-1,
    chat:{id:'aaaaaaaa',kind:'home',title:'Home'}}
  const agents = [{...agent('aaaaaaaa'),state:'done'}]
  let chatCalls = 0
  const read = collector({host:{call:async()=>({workspaces:[]})}},async (host,args)=>{
    if (args[1]==='chats') {
      chatCalls++
      return {chats:[{id:'aaaaaaaa',title:'Home',home:true,homeOf:'owner',
        lastActivityAt:now,lastAsked:'继续'}]}
    }
    if (args[1]==='item') return {items:args.includes('done') ? [oldDone] : []}
    return {hosts:[],bots:[bot],agents,worktrees:[],workers:[]}
  })
  const b = summary(build(await read(),now),{})
  assert.equal(chatCalls,1)
  assert.deepEqual(b.rows.map(r=>[r.lane,r.title,r.home]),[['done','【【家】大管家】-主对话',true]])
  agents[0].title = 'Home'
  assert.equal(build(await read(),now).rows[0].title,'【【家】大管家】-主对话')
  agents[0].title = '主对话'
  assert.equal(build(await read(),now).rows[0].title,'【【家】大管家】-主对话')
  agents[0].title = '【【家】大管家】-主对话'
  assert.equal(build(await read(),now).rows[0].title,'【【家】大管家】-主对话')
  agents[0].title = '自定义标题'
  const custom = build(await read(),now).rows[0]
  assert.equal(custom.title,'自定义标题')
  assert.equal(custom.home,undefined)
})

test('主对话标题按 Bot 名格式化，覆盖中英文、空 Bot 名回退、防重复前缀、跨主机与归档兼容',async()=>{
  const yuguang = {name:'余光',id:'yuguang'}
  const opc = {name:'OPC 经营看板',id:'opc'}
  const remoteHost = {id:'peer',name:'家里的Mac Air'}
  const read = collector({host:{call:async()=>({workspaces:[]})}},async (host,args)=>{
    if (args[0]==='host') return {hosts:[{kind:'local',id:'local'},{kind:'environment',id:remoteHost.id,name:remoteHost.name}]}
    if (args[1]==='name') return {machineName:remoteHost.name}
    if (args[1]==='chats') {
      const botId = args[3]
      return {chats:[
        {id:host+'-'+botId+'-home',title:'Home',home:true,homeOf:'owner',lastActivityAt:now},
        {id:host+'-'+botId+'-normal',title:'普通会话',home:false,lastActivityAt:now}
      ]}
    }
    if (args[1]==='item') return {items:[]}
    const bots = [yuguang,opc]
    const agents = [
      {...agent(host+'-yuguang-home',yuguang),title:yuguang.name,state:'done'},
      {...agent(host+'-opc-home',opc),title:'Home',state:'done'},
      {...agent(host+'-opc-normal',opc),title:'发版核对清单',state:'working'},
      {workspace:'任务看板',repo:'任务看板',worktreeId:'repo::/board',kind:'chat',agent:'codex',
        title:'主对话',orcaSessionId:host+'-project',state:'done',updatedAt:now}
    ]
    return {hosts:[],bots,agents,worktrees:[],workers:[],projects:[]}
  })
  const feed = await read()
  const archivedLegacy = {
    'local/agent/legacy-home':{id:'local/agent/legacy-home',host:'local',lane:'done',at:now-90000000,
      title:'主对话',source:'bot',owner:'OPC 经营看板',botId:'opc',note:'',number:null}
  }
  const board = build(feed,now,archivedLegacy)
  const view = summary(board,{})
  const byId = id => view.rows.find(r=>r.id===id)
  assert.equal(byId('local/agent/local-yuguang-home').title,'【余光】-主对话')
  assert.equal(byId('local/agent/local-yuguang-home').owner,'余光')
  assert.equal(byId('local/agent/local-opc-home').title,'【OPC 经营看板】-主对话')
  assert.equal(byId('local/agent/local-opc-home').owner,'OPC 经营看板')
  assert.equal(byId('peer/agent/peer-yuguang-home').title,'【余光】-主对话')
  assert.equal(byId('peer/agent/peer-opc-home').title,'【OPC 经营看板】-主对话')
  assert.equal(byId('local/agent/local-opc-normal').title,'发版核对清单')
  assert.equal(byId('local/agent/local-project').title,'主对话')
  assert.equal(byId('local/agent/legacy-home').title,'【OPC 经营看板】-主对话')
  assert.equal(byId('local/agent/legacy-home').home,true)

  // Unread archive preserves home flag and formatted title.
  const state = completionState(board,{seen:{},inbox:{},since:now-1})
  assert.equal(state.inbox['local/agent/local-opc-home'].title,'【OPC 经营看板】-主对话')
  assert.equal(state.inbox['local/agent/local-opc-home'].home,true)

  // Empty or whitespace Bot names fall back cleanly without empty brackets.
  assert.equal(agentText({title:'Home'},'',{home:true}).title,'主对话')
  assert.equal(agentText({title:'Home'},'   ',{home:true}).title,'主对话')
  assert.equal(agentText({title:'Home'},'  余光  ',{home:true}).title,'【余光】-主对话')
  assert.equal(agentText({title:'【余光】-主对话'},'余光',{home:true}).title,'【余光】-主对话')
  assert.equal(agentText({title:'明确标题'},'余光',{home:true}).title,'明确标题')

  // English formatting & idempotency.
  assert.equal(homeChatTitle('余光',true),'余光 · Home chat')
  assert.equal(homeChatTitle('OPC 经营看板',true),'OPC 经营看板 · Home chat')
  assert.equal(homeChatTitle('',true),'Home chat')
  assert.equal(homeChatTitle('   ',true),'Home chat')
  assert.equal(formatHomeTitle('【余光】-主对话','余光',{english:false}),'【余光】-主对话')
  assert.equal(formatHomeTitle('【余光】-主对话','余光',{english:true}),'余光 · Home chat')
  assert.equal(formatHomeTitle('余光 · Home chat','余光',{english:true}),'余光 · Home chat')
  assert.equal(formatHomeTitle('余光 · Home chat','余光',{english:false}),'【余光】-主对话')
  assert.equal(formatHomeTitle('普通任务','余光',{english:true}),'普通任务')
  assert.equal(rowTitle({source:'bot',owner:'OPC 经营看板',title:'主对话'},false),'【OPC 经营看板】-主对话')
  assert.equal(rowTitle({source:'bot',owner:'OPC 经营看板',title:'主对话'},true),'OPC 经营看板 · Home chat')
  assert.equal(rowTitle({source:'bot',owner:'OPC 经营看板',title:'主对话',number:7},false),'主对话')
  assert.equal(rowTitle({source:'project',owner:'看板',title:'主对话'},false),'主对话')
  assert.equal(rowTitle({source:'project',owner:'看板',title:'主对话'},true),'主对话')
})

test('项目标签页标题原样展示，缺失时不使用进展、项目名或会话编号',()=>{
  const project = {...agent('f74584'),agent:'dsh',workspace:'年度报告',repo:'项目',lastAssistantMessage:'已核对数据。'}
  for (const title of ['根据https://example.com/page/1中的资料整理周报','请把 /Users/example/demo 目录整理成周报',
    '年度报告','项目','dsh','新会话','任务：核对 [资料](https://example.com)','',null,undefined]) {
    const card = snapshot({agents:[{...project,title}]}).rows[0]
    assert.equal(card.title,title ?? '')
    assert.equal(card.note,project.lastAssistantMessage)
  }
})

test('标题在列表及跨天未读摘要中保留完整内容',()=>{
  const title = '年度报告'.repeat(70)+'尾部关键词'
  const agents = [{...agent('f74584'),workspace:'年度报告',title,state:'done'}]
  const board = build({data:[{...base,agents}],problems:[]},now)
  const state = completionState(board,{seen:{},inbox:{},since:now-1})
  assert.equal(summary(board,{}).rows[0].title,title)
  assert.equal(state.inbox[board.rows[0].id].title,title)
})

test('事项已结束而同一聊天仍在工作时，单独显示原标签页标题',async()=>{
  const finished = {...item,status:'done',closedAt:now-60000}
  const read = collector({host:{call:async()=>({workspaces:[]})}},async (host,args)=>{
    if (args[1]==='chats') return {chats:[{id:'thread',title:'发布复盘',lastActivityAt:now}]}
    if (args[1]==='item') return {items:args.includes('done')?[finished]:[]}
    return {hosts:[],bots:[bot],agents:[agent('thread')],worktrees:[],workers:[]}
  })
  const b = build(await read(),now)
  assert.deepEqual(b.rows.map(r=>[r.lane,r.title]),[['running',bot.name],['done',item.title]])
})
