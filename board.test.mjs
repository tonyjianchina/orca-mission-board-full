import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,writeFile,rm,realpath,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {imageInfo,imageChunk,latestIllustration} from './attachments.mjs'
import {build,summary,badge,syncReplies} from './model.mjs'
import {collector,day} from './sources.mjs'
import {taskDataReady} from './panel/health.js'
import {initial,select,directoryFor,ownerKey,searchDirectory} from './panel/filter.js'
import {navigate,pairedNavigation,replyHandler,showBoard} from './actions.mjs'
import {findPython,installationKey} from './rail/lifecycle.mjs'

const accepted = {status:'accepted',receipt:{orcaSessionId:'thread',requestId:'request'}}
const now = 1798289000000
const item = {uid:'unique',number:5,version:7,status:'needs_you',lastActivityAt:now,
  chat:{id:'thread'},owner:{name:'测试',botId:'a'},title:'核对结果',
  links:[{kind:'dispatch',ref:'dispatch'}]}
const data = {host:{id:'local',name:'本机'},items:[item,item],bots:[item.owner],projects:[],
  workers:[{dispatch:'dispatch',endpoint:'structured:worker'}],
  trees:[{id:'repo::/a',path:'/a',displayName:'checkout',identity:{key:'one'}}],
  spaces:[{id:'identity:one',path:'/a',status:{state:'working'},name:'checkout',project:'demo'},
    {id:'folder:quiet',name:'quiet',status:{state:'inactive'}}],
  agents:['worker','thread'].map(orcaSessionId=>({orcaSessionId,worktreeId:'repo::/a',
    kind:'chat',workspace:'checkout',state:'working',updatedAt:now,title:'并行任务'}))}
const remote = {...data,host:{id:'peer',name:'公司'},items:[{...item,status:'in_progress'}]}
const board = build({data:[data,remote],problems:[]},now)

test('详情按事件分片取图，快照和详情元数据不泄露路径，拒绝跨主机、过期和软链接',async t=>{
  const root = await realpath(await mkdtemp(join(tmpdir(),'board-images-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path = join(root,'12345678-abcd-abcd-abcd-123456789abc','preview.jpg')
  await mkdir(dirname(path))
  const bytes = Buffer.alloc(1_100_000,42)
  await writeFile(path,bytes)
  const question = {eventId:'e10',images:[{path,name:'preview.jpg',bytes:bytes.length}]}
  const snapshot = build({data:[{...data,items:[{...item,question}]}],problems:[]},now)
  const row = snapshot.rows[0]
  assert.ok(!JSON.stringify(summary(snapshot,{})).includes(path))
  const info = imageInfo(row.question)
  assert.deepEqual(info.names,['preview.jpg'])
  assert.ok(!JSON.stringify(info).includes(path))
  const input = {event:info.event,revision:row.question.revision,index:0,offset:0}
  const first = await imageChunk(row,input,root)
  assert.ok(JSON.stringify(first).length<1024*1024)
  const second = await imageChunk(row,{...input,offset:first.next},root)
  assert.equal(second.next,null)
  assert.deepEqual(Buffer.from(first.data+second.data,'base64'),bytes)
  await assert.rejects(imageChunk({...row,host:'peer'},input,root))
  await assert.rejects(imageChunk(row,{...input,event:'e9'},root))
  await assert.rejects(imageChunk(row,{...input,revision:'previous'},root))
  await assert.rejects(imageChunk(row,{...input,index:1,path},root))
  await symlink(path,path+'.jpg')
  question.images[0].path = path+'.jpg'
  await assert.rejects(imageChunk(row,input,root))
})

test('仅在没有待答提问时回看同一事项最近图文，排除历史答题选项',async ()=>{
  const row = {...item,host:'local',status:'in_progress',question:null}
  const images = [{name:'a.jpg',path:'/a.jpg',bytes:12}]
  const ask = {context:'整站预览',questions:[{prompt:'发布？',options:[{label:'是'},{label:'否'}]}]}
  const events = [
    {kind:'commented',id:'e1',data:{images,text:'更早的图'}},
    {kind:'commented',id:'e2',data:{images,ask,text:'整站预览\n发布？\n是\n否'}},
    {kind:'commented',id:'e3',data:{text:'已回复'}}
  ]
  const run = async()=>({item:row,events})
  assert.equal((await latestIllustration(row,run)).caption,'整站预览')
  assert.equal(await latestIllustration({...row,question:{event:'e4'}},run),null)
  assert.equal(await latestIllustration({...row,uid:'other'},run),null)
  assert.equal(await latestIllustration({...row,host:'peer'},run),null)
})

test('同一派发、会话、工作区只计一次，主机间同号事项独立',()=>{
  assert.deepEqual(board.counts,{needs:1,running:1,waiting:0,done:0,quiet:2})
  assert.equal(board.rows[0].children.length,1)
  assert.equal(badge(board).text,'1 待我 · 1 进行中')
  const snapshot = summary(board,{})
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)),snapshot)
  assert.deepEqual(select(snapshot,initial).counts,{needs:1,running:1,waiting:0,done:0})
})

test('切换主机、来源、分组或搜索后保留四列，单独筛选状态和静默工作区仍可用',()=>{
  const snapshot = summary(board,{})
  const state = {...initial,host:'peer',source:'bot',query:'公司 核对'}
  const view = select(snapshot,state)
  assert.deepEqual(view.groups.map(group=>group.title),['待我处理','最近完成','进行中','等待/计划'])
  assert.deepEqual(view.groups.map(group=>group.rows.length),[0,0,1,0])
  assert.equal(view.groups[2].rows[0].host,'peer')
  assert.deepEqual(select(snapshot,{...state,mode:'status'}),view)
  assert.deepEqual(select(snapshot,{...state,query:'没有此结果'}).groups.map(g=>g.rows.length),[0,0,0,0])
  assert.equal(select(snapshot,{...initial,source:'project',query:'quiet'}).quiet.length,2)
  assert.equal(select(snapshot,{...initial,lane:'needs',query:'checkout'}).groups[0].rows.length,1)
})

test('全部主机按主机分层，单机按来源分层，跨主机与跨类型同名分组互不混入',()=>{
  const snapshot = summary(board,{})
  const project = {...snapshot.rows[0],id:'project-1',source:'project',lane:'done',read:true}
  snapshot.rows.push(project)
  const tree = directoryFor(snapshot,initial)
  assert.deepEqual(tree.branches.map(b=>b.name),['本机','公司'])
  assert.deepEqual(tree.hosts.map(h=>[h.needs,h.running]),[[1,0],[0,1]])
  assert.equal(tree.total,3)
  assert.equal(directoryFor(snapshot,{...initial,hideRead:true}).total,2)
  const single = directoryFor(snapshot,{...initial,host:'local'})
  assert.deepEqual(single.branches.map(b=>b.name),['Bot','项目'])
  assert.deepEqual(single.branches.map(b=>b.children.length),[1,2])
  const [match] = searchDirectory(tree.branches,'公司  bot 测试')
  assert.equal(match.name,'公司')
  assert.equal(match.children.length,1)
  assert.equal(match.children[0].running,1)
  assert.equal(searchDirectory(tree.branches,'本机 项目 测试')[0].children[0].id,ownerKey(project))
  for (const row of snapshot.rows) {
    const owner = ownerKey(row)
    const result = select(snapshot,{...initial,owner})
    assert.equal(result.groups.length,4)
    assert.deepEqual([...result.groups.flatMap(g=>g.rows),...result.quiet],[row])
  }
  const filtered = directoryFor(snapshot,{...initial,source:'project'})
  assert.deepEqual(filtered.hosts.map(h=>[h.needs,h.running]),[[0,0],[0,0]])
  assert.ok(filtered.branches.every(b=>b.children.every(child=>child.source==='project')))
  assert.equal(select(snapshot,{...initial,owner:ownerKey(project),hideRead:true}).counts.done,0)
})

test('24 小时按关闭时间筛选，已阅匹配本次完成，取消项排除',()=>{
  const items = [0,day,day+1].map((age,i)=>({...item,status:'done',uid:String(i),closedAt:now-age}))
  items.push({...item,status:'canceled'})
  const b = build({data:[{...data,agents:[],spaces:[],trees:[],items}],problems:[]},now)
  assert.equal(b.counts.done,2)
  const first = b.rows[0]
  const snapshot = summary(b,{[first.id]:first.at})
  assert.equal(select(snapshot,{...initial,hideRead:true}).counts.done,1)
  assert.equal(summary(b,{[first.id]:first.at-1}).rows[0].read,false)
})

test('阻塞的 Agent 要求人工确认，沉默和过期任务不计入进行中',()=>{
  const agent = {...data.agents[0],state:'blocked'}
  const b = build({data:[{...data,items:[],agents:[agent]}],problems:[]},now)
  assert.equal(b.counts.needs,1)
  assert.equal(b.counts.running,0)
  assert.equal(b.counts.quiet,1)
})

test('数据源异常显示过期，首次缺失有明确标识，恢复后撤销提示',async()=>{
  let down = true
  const run = async (host,args) => {
    if (args[0]==='host') return {hosts:[{kind:'local',id:'local'}]}
    if (args[0]==='agent' && down) throw new Error('timeout')
    return {agents:data.agents,worktrees:[],bots:[],workers:[]}
  }
  const read = collector({host:{call:async()=>({workspaces:[]})}},run)
  assert.equal((await read()).problems[0].at,null)
  down = false
  assert.equal((await read()).problems.length,0)
  down = true
  const result = await read()
  assert.ok(result.problems[0].at)
  assert.equal(result.data[0].agents.length,2)
  assert.equal(badge(build(result,now)).tone,'warning')
})

test('按设备 ID 隔离同步失败，同名主机互不影响，全局失败和过期快照仍锁定',async()=>{
  const hosts = [{kind:'local',id:'local',machineName:'Mac'},{kind:'environment',id:'remote',name:'Mac'}]
  const run = async (host,args)=>{
    if (!host) return {hosts}
    if (host==='remote') throw Error('remote_runtime_unavailable')
    return {agents:[],worktrees:[],bots:[],workers:[]}
  }
  const read = collector({host:{call:async()=>({workspaces:[]})}},run)
  const board = build(await read())
  assert.ok(board.problems.length>=4)
  assert.ok(board.problems.every(p=>p.host==='remote' && p.source))
  assert.equal(taskDataReady(board,'local'),true)
  assert.equal(taskDataReady(board,'remote'),false)
  assert.equal(taskDataReady({...board,at:Date.now()-91000},'local'),false)
  board.problems.push({label:'主机目录',code:'timeout'})
  assert.equal(taskDataReady(board,'local'),false)
})

test('轻量刷新仍拉取 Agent，事件和手动刷新穿透事项缓存，工作区事件还更新目录',async t=>{
  t.mock.timers.enable({apis:['Date'],now})
  const calls = []
  const run = async (host,args)=>{
    calls.push(args.slice(0,2).join(' '))
    return {hosts:[{kind:'local',id:'local'}],bots:[{id:'a',name:'测试'}],agents:[],
      items:args.includes('done') ? [] : [item],workers:[],worktrees:[]}
  }
  const collect = collector({host:{call:async()=>({workspaces:[]})}},run)
  await collect()
  calls.length = 0
  t.mock.timers.tick(4000)
  const tick = await collect({quick:true})
  assert.deepEqual(calls,['agent list'])
  assert.equal(summary(build(tick,now),{}).rows[0].botId,'a')
  t.mock.timers.tick(8000)
  await collect({quick:true})
  assert.equal(calls.filter(c=>c==='bot item').length,2)
  assert.ok(!calls.includes('bot list'))
  calls.length = 0
  await collect({reloadDirectory:true})
  assert.ok(calls.includes('bot list') && calls.includes('worktree list'))
  assert.equal(calls.filter(c=>c==='bot item').length,2)
})

test('等待和计划按主机取最近有效排期，排期缺失与读取失败分开显示',async()=>{
  const links = ['old','paused','inactive','repeat','once'].map(ref=>({
    kind:'automation',ref,active:ref!=='inactive'
  }))
  const waiting = {...item,status:'waiting',links,wait:{at:now-1000}}
  const planned = {...item,status:'planned',uid:'plan',links:[links.at(-1)]}
  const pending = {...item,status:'waiting',uid:'pending',links:links.slice(0,3)}
  const calls = []
  let down = false
  const run = async (host,args) => {
    if (args[0]==='automations') {
      calls.push(host)
      if (down) throw new Error('timeout')
      return {automations:[
        {id:'old',enabled:true,nextRunAt:now-60000},
        {id:'paused',enabled:false,nextRunAt:now+1},
        {id:'inactive',enabled:true,nextRunAt:now+2},
        {id:'repeat',enabled:true,nextRunAt:now+60000},
        {id:'once',enabled:true,nextRunAt:null,once:{by:now+(host==='local'?120000:30000)}}
      ]}
    }
    if (args[1]==='item') return {items:args.includes('done')?[]:[waiting,planned,pending]}
    return {hosts:[{kind:'environment',id:'peer'}],bots:[{id:'a'}],
      agents:[],worktrees:[],workers:[],projects:[]}
  }
  const read = collector({host:{call:async()=>({workspaces:[]})}},run)
  const feed = await read()
  const snapshot = summary(build(feed,now),{})
  const schedule = id => snapshot.rows.find(row=>row.id===id).schedule
  assert.deepEqual(calls.sort(),['local','peer'])
  assert.equal(schedule('local/item/unique').at,now+60000)
  assert.equal(schedule('peer/item/unique').at,now+30000)
  assert.equal(schedule('local/item/plan').at,now+120000)
  assert.equal(schedule('local/item/pending').at,null)
  const due = build(feed,now+60001).rows.find(row=>row.id==='local/item/unique')
  assert.deepEqual(due.schedule,{at:now+60000,due:true})
  const later = build(feed,now+120000).rows.find(row=>row.id==='local/item/unique')
  assert.equal(later.schedule.at,now+120000)
  down = true
  const failed = summary(build(await read(),now),{})
  assert.deepEqual(failed.problems,[])
  assert.equal(failed.rows.find(row=>row.id==='local/item/plan').schedule.unavailable,true)
})

test('等待列跨主机按开始时间升序，同一时间按最近更新排序，待定与读取失败置底',()=>{
  function task(uid,status,age) {
    return {...item,uid,status,lastActivityAt:now-age,links:[{kind:'automation',ref:uid}]}
  }
  const local = {...data,agents:[],spaces:[],trees:[],items:[
    task('pending','planned',1),task('tomorrow','waiting',2),
    task('early','waiting',50),task('same','planned',30),
    task('older','in_progress',20),task('newer','in_progress',5)
  ],times:new Map([['tomorrow',now+day],['early',now+60000],['same',now+60000]])}
  const peer = {...remote,agents:[],trees:[],spaces:[],items:[task('unknown','waiting',3)],times:null}
  const snapshot = summary(build({data:[local,peer],problems:[]},now),{})
  const ids = rows=>rows.map(row=>row.id.split('/').at(-1))
  const view = select(snapshot,initial)
  assert.deepEqual(ids(view.groups.find(group=>group.lane==='waiting').rows),['same','early','tomorrow','pending','unknown'])
  assert.deepEqual(ids(view.groups.find(group=>group.lane==='running').rows),['newer','older'])
  const filtered = select(snapshot,{...initial,host:'local',lane:'waiting'})
  assert.deepEqual(ids(filtered.groups[0].rows),['same','early','tomorrow','pending'])
})

test('跳转仅使用工作进程解析的会话和工作区，独立主机路由',async()=>{
  const calls = []
  const run = async (...args)=>calls.push(args)
  await assert.rejects(navigate(null,board.rows[1],null,run),/精准跳转未就绪/)
  await navigate(null,board.rows[1],null,assert.fail,run)
  await navigate(null,board.rows[0],0,assert.fail,run)
  assert.deepEqual(calls[0],['peer',board.rows[1].jump])
  assert.deepEqual(calls[1],['local',{kind:'session',id:'repo::/a',session:'worker'}])
})

test('所有卡片都有跳转入口，隐藏看板工作区与无会话事项也解析出目标',()=>{
  const boardPath = '/Users/me/Library/Application Support/orca/mission-board/任务看板'
  const hidden = {id:'identity:board',name:'任务看板',path:boardPath,kind:'folder',
    hostId:'local',hidden:true,status:{state:'working',lastActivityAt:now}}
  const hiddenTree = {id:'repo-board::'+boardPath,path:boardPath,displayName:'任务看板',
    identity:{key:'board-tree'},hidden:true,lastActivityAt:now}
  const treeOnly = {id:'repo::/tree-only',path:'/tree-only',displayName:'tree-only',isArchived:false}
  const folder = {id:'folder:owner-bot',name:'测试',path:'/bots/测试',kind:'folder'}
  const noChat = {...item,uid:'no-chat',number:9,chat:null,owner:{name:'测试',botId:'a'},links:[]}
  const terminal = {...data.agents[0],orcaSessionId:null,paneKey:'terminal-pane',kind:'terminal',
    agent:'codex',state:'working',updatedAt:now,worktreeId:'repo::/tree-only',
    workspace:'tree-only',repo:'tree',title:'终端任务'}
  const boardAgent = {...data.agents[0],orcaSessionId:'board-session',
    worktreeId:hiddenTree.id,workspace:'任务看板',repo:'任务看板',title:'看板工作区任务'}
  const source = {...data,items:[noChat],agents:[boardAgent,terminal],
    spaces:[hidden,folder],trees:[hiddenTree,treeOnly]}
  const result = build({data:[source],problems:[]},now)
  const byId = id=>result.rows.find(row=>row.id===id)
  assert.deepEqual(byId('local/item/no-chat').jump,{kind:'workspace',id:'folder:owner-bot'})
  assert.deepEqual(byId('local/agent/board-session').jump,{kind:'session',id:hiddenTree.id,session:'board-session'})
  assert.equal(byId('local/space/identity:board'),undefined)
  assert.deepEqual(byId('local/agent/terminal-pane').jump,{kind:'worktree',id:'repo::/tree-only'})
  assert.ok(summary(result,{}).rows.every(row=>row.jump))
})

test('已关闭的项目会话按原主机与会话 ID 直达原标签页，无需读取记录',async()=>{
  const session = '12345678-abcd-abcd-abcd-123456789abc'
  const old = {id:'local/agent/'+session,host:'local',lane:'done',at:now,
    source:'project',owner:'checkout',title:'已关闭的任务'}
  const result = build({data:[data],problems:[]},now+day+1,{[old.id]:old})
  const row = result.rows.find(r=>r.id===old.id)
  assert.deepEqual(row.jump,{kind:'session',session})
  const opened = await navigate(null,row,null,assert.fail,(host,dest)=>[host,dest])
  assert.deepEqual(opened,['local',{kind:'session',session}])
})

test('缺少会话 ID 的跨天摘要按所属工作区补出跳转目标',()=>{
  const old = {id:'local/agent/retained',host:'local',lane:'done',at:now,title:'旧任务',
    source:'project',owner:'checkout',note:'',number:null}
  const result = build({data:[data],problems:[]},now+day+1,{[old.id]:old})
  const row = result.rows.find(r=>r.id===old.id)
  assert.deepEqual(summary(result,{}).rows.find(r=>r.id===old.id).jump,true)
  assert.deepEqual(row.jump,{kind:'workspace',id:'identity:one'})
})

test('隐藏的看板工作区保留为跳转目标，不生成静默工作区卡片',async()=>{
  const boardPath = '/Users/me/Library/Application Support/orca/mission-board/任务看板'
  const agent = {orcaSessionId:'board-session',kind:'chat',agent:'codex',state:'working',
    updatedAt:now,worktreeId:'repo-board::'+boardPath,workspace:'任务看板',repo:'任务看板',title:'看板工作区任务'}
  const run = async (host,args)=>{
    if (args[0]==='host') return {hosts:[{kind:'local',id:'local'}]}
    if (args[0]==='bot') return {bots:[]}
    if (args[0]==='agent') return {agents:[agent]}
    if (args[0]==='worktree') return {worktrees:[{id:agent.worktreeId,path:boardPath,
      displayName:'任务看板',identity:{key:'board'},isArchived:false,lastActivityAt:now}]}
    if (args[0]==='orchestration') return {workers:[]}
    return {}
  }
  const orca = {host:{call:async()=>({workspaces:[{id:'identity:board',name:'任务看板',
    path:boardPath,kind:'folder',hostId:'local'}]})}}
  const feed = await collector(orca,run)()
  assert.equal(feed.data[0].hiddenSpaces[0].hidden,true)
  assert.equal(feed.data[0].hiddenTrees[0].hidden,true)
  const snapshot = summary(build(feed,now),{})
  assert.ok(snapshot.rows.find(r=>r.id==='local/agent/board-session').jump)
  assert.equal(snapshot.rows.some(r=>r.id.startsWith('local/space/')),false)
})

test('本机工作树和 Bot 主页使用对应的跳转路由',async()=>{
  const calls = []
  const run = async (...args)=>calls.push(args)
  const orca = {host:{call:async (...args)=>{calls.push(args);return {opened:true}}}}
  await navigate(orca,{host:'local',jump:{kind:'worktree',id:'repo::/tree'}},null,run)
  await navigate(orca,{host:'local',jump:{kind:'bot',bot:'a'}},null,run)
  assert.deepEqual(calls,[
    ['local',['worktree','activate','--worktree','id:repo::/tree']],
    ['local',['open','--new-window','--bot','a']]
  ])
})

test('配对项目保留原始工作树和会话 ID，主卡与派发子任务都按会话定位',()=>{
  const other = {...remote.agents[0],orcaSessionId:'other'}
  const feed = {...remote,agents:[...remote.agents,other]}
  const {rows} = build({data:[feed],problems:[]},now)
  const row = rows.find(r=>r.session==='other')
  const child = rows.find(r=>r.session==='thread').children[0]
  assert.deepEqual(row.jump,{kind:'session',id:'repo::/a',session:'other'})
  assert.deepEqual(child.jump,{kind:'session',id:'repo::/a',session:'worker'})
})

test('已加载的配对 Bot 对话和关联事项按原标签定位',async()=>{
  const agents = ['thread','loose'].map(orcaSessionId=>({...remote.agents[0],
    workspace:'测试',orcaSessionId,worktreeId:'folder:peer-bot'}))
  const feed = {...remote,bots:[{id:'a',name:'测试'}],agents}
  const {rows} = build({data:[feed],problems:[]},now)
  for (const session of ['thread','loose']) {
    const row = rows.find(r=>r.session===session)
    assert.deepEqual(await navigate(null,row,null,assert.fail,(host,dest)=>[host,dest]),
      ['peer',{kind:'chat',bot:'a',session,id:'folder:peer-bot'}])
  }
})

test('共享 Bot 主会话的所有事项都定位同一标签，独立会话和其他 Bot 分开处理',async()=>{
  const agents = ['thread','other'].map(orcaSessionId=>({...remote.agents[0],
    workspace:'测试',orcaSessionId,worktreeId:'folder:peer-bot'}))
  const shared = {...remote.items[0],links:[]}
  const items = [
    {...shared,uid:'older',lastActivityAt:now-1000},
    {...shared,uid:'newer',status:'waiting',chat:{id:'orca_session_id:thread'}},
    {...shared,uid:'independent',chat:{id:'other'}},
    {...shared,uid:'mismatch',owner:{name:'其他',botId:'b'}}
  ]
  const feed = {...remote,bots:[{id:'a',name:'测试'},{id:'b',name:'其他'}],agents,items}
  const {rows} = build({data:[feed],problems:[]},now)
  const task = uid=>rows.find(row=>row.id==='peer/item/'+uid)
  for (const [uid,session] of [['older','thread'],['newer','thread'],['independent','other']]) {
    assert.deepEqual(await navigate(null,task(uid),null,assert.fail,(host,dest)=>[host,dest]),
      ['peer',{kind:'chat',bot:'a',session,id:'folder:peer-bot'}])
  }
  assert.deepEqual(task('mismatch').jump,{kind:'chat',bot:'b',session:'thread'})
})

test('只有发起跳转的面板可领取一次，过期回执、并发点击和缺失工作区不会误报成功',async()=>{
  let exchange,signal,claim
  const panel = {id:'window-A',surface:'editor'}
  const orca = {commands:{register(name,handler){
    assert.equal(name,'navigatePaired')
    exchange = handler
  }},panels:{handle(name,handler){
    assert.equal(name,'claimNavigation')
    claim = handler
  }},host:{call:async (name,input)=>{
    assert.equal(name,'statusBar.update')
    signal = input
  }}}
  const navigation = pairedNavigation(orca)
  const task = {host:'peer',jump:{kind:'remote',id:'repo::/a'},
    children:[{jump:{kind:'worktree',id:'repo::/b'}}]}
  const jump = child=>navigate(orca,task,child,assert.fail,(host,dest)=>navigation.open(host,dest,panel))
  const first = await jump()
  assert.equal(signal.visible,false)
  const token = signal.text
  assert.equal(first.ticket,token)
  assert.match(token,/^editor:/)
  assert.equal(navigation.pulse(),token)
  assert.deepEqual(await navigation.result(token),first)
  assert.equal(claim({token:'old'},{panel}),null)
  assert.equal(claim({token},{panel:{...panel,id:'window-B'}}),null)
  assert.equal(exchange({token,result:'opened'}),null)
  assert.deepEqual(claim({token},{panel}),{host:'peer',worktree:'repo::/a',session:null})
  assert.equal(claim({token},{panel}),null)
  assert.equal(navigation.pulse(),null)
  await assert.rejects(jump(0),/正在打开/)
  exchange({token,result:'opened'})
  assert.match(await navigation.result(token),/已打开工作区/)
  await assert.rejects(navigation.result(token),/过期/)
  const second = await jump(0)
  assert.equal(exchange({token,result:'opened'}),null)
  assert.equal(claim({token:signal.text},{panel}).worktree,'repo::/b')
  exchange({token:signal.text,result:'missing'})
  await assert.rejects(navigation.result(second.ticket),/找不到对应工作区/)
  const third = navigation.open('peer',{id:'repo::/a',session:'chat-id'},panel)
  assert.equal(claim({token:third.ticket},{panel}).session,'chat-id')
  exchange({token:third.ticket,result:'tab-missing'})
  await assert.rejects(navigation.result(third.ticket),/未找到原会话标签页/)
})

test('重复打开复用同一文件，只隐藏精确匹配的本机看板文件夹',async t=>{
  const root = await realpath(await mkdtemp(join(tmpdir(),'board-editor-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const directory = join(root,'任务看板')
  const file = join(directory,'任务看板.orcaboard')
  const repo = {id:'board',kind:'folder',path:directory}
  const calls = []
  const run = async (host,args)=>{
    calls.push([host,...args])
    return {repo}
  }
  const open = ()=>showBoard(run,'local.mission-board',directory)
  await open()
  assert.deepEqual(calls,[
    ['local','plugin','open','local.mission-board','--editor',file],
    ['local','repo','show','--repo','path:'+directory],
    ['local','repo','hide','--repo','id:board','--host','local']
  ])
  assert.equal(await readFile(file,'utf8'),await readFile(new URL('./任务看板.orcaboard',import.meta.url),'utf8'))
  await writeFile(file,'keep')
  repo.hiddenAt = now
  await open()
  assert.deepEqual(calls[3],calls[0])
  assert.equal(await readFile(file,'utf8'),'keep')
  delete repo.hiddenAt
  repo.path = root
  await open()
  repo.path = directory
  repo.kind = 'git'
  await open()
  assert.equal(calls.filter(call=>call[2]==='hide').length,1)
  await rm(file)
  await symlink(join(root,'other'),file)
  await assert.rejects(open,/看板文件无效/)
  await assert.rejects(showBoard(run,null,directory),/无法定位/)
  assert.equal(calls.length,9)
})

test('看板的专用工作区从本机和配对主机目录排除，保留其他同名项目',async()=>{
  const path = '/Users/test/Library/Application Support/orca/mission-board/任务看板'
  const other = {path:'/project/任务看板',displayName:'任务看板'}
  const run = async ()=>({hosts:[{kind:'environment',id:'peer'}],bots:[],agents:[],
    worktrees:[{path},other],projects:[],workers:[]})
  const collect = collector({host:{call:async()=>({workspaces:[{path},{path,hostId:'runtime:peer'},other]})}},run)
  const feed = await collect()
  assert.deepEqual(feed.problems,[])
  assert.equal(feed.data.length,2)
  for (const host of feed.data) {
    assert.deepEqual(host.trees,[other])
    assert.deepEqual(host.spaces,host.host.id==='local' ? [other] : [])
  }
})

test('活动栏可从精简 PATH 启动系统 Python，跳过无效解释器和相对目录',async()=>{
  const detect = (available,path='/usr/bin:/bin')=>findPython(async file=>{
    if (file!==available) throw new Error('unavailable')
  },path)
  assert.equal(await detect('/usr/bin/python3'),'/usr/bin/python3')
  assert.equal(await detect('/opt/homebrew/bin/python3'),'/opt/homebrew/bin/python3')
  assert.equal(await detect('/usr/local/bin/python3',''),'/usr/local/bin/python3')
  assert.equal(await detect('/custom/bin/python3',':.:/custom/bin'),'/custom/bin/python3')
  assert.equal(await detect('python3',':.'),null)
})

test('只有 Orca 当前安装的看板可启用活动栏，中间编辑区使用同一个插件键',async t=>{
  const plugins = await realpath(await mkdtemp(join(tmpdir(),'board-plugins-')))
  t.after(()=>rm(plugins,{recursive:true,force:true}))
  const directory = join(plugins,'任务看板')
  const hash = 'a'.repeat(64)
  for (const key of ['local.mission-board','tonyjianchina.mission-board','other-org.mission-board','other.plugin']) {
    const parent = join(plugins,key)
    const root = join(parent,hash)
    const script = join(root,'rail/restore.py')
    const manifest = join(root,'orca-plugin.json')
    await mkdir(dirname(script),{recursive:true})
    await writeFile(script,'')
    await writeFile(manifest,JSON.stringify({id:'mission-board',main:'worker.mjs'}))
    assert.equal(installationKey(root,plugins),null)
    await writeFile(join(parent,'current'),hash)
    assert.equal(installationKey(root),null)
    const found = installationKey(root,plugins)
    if (key==='other.plugin') {
      assert.equal(found,null)
      continue
    }
    assert.equal(found,key)
    const calls = []
    await showBoard(async (host,args)=>{
      calls.push([host,...args])
      return {repo:{path:directory,kind:'folder',id:'board',hiddenAt:now}}
    },found,directory)
    assert.deepEqual(calls[0],['local','plugin','open',key,'--editor',join(directory,'任务看板.orcaboard')])
    await writeFile(manifest,JSON.stringify({id:'wrong',main:'worker.mjs'}))
    assert.equal(installationKey(root,plugins),null)
  }
})

test('未显示为标签页的 Bot 聊天通过归属和关闭状态复核，选项只供用户选择',async()=>{
  const question = {eventId:'q1',decisions:[{question:'选哪个',replies:[{label:'方案甲',recommended:true},{label:'方案乙'}]}]}
  const row = build({data:[{...data,items:[{...item,question}]}],problems:[]},now).rows[0]
  assert.deepEqual(row.choices[0].replies.map(r=>r.label),['方案甲','方案乙'])
  assert.equal(row.choices[0].replies[0].recommended,true)
  let closed = true
  const sent = []
  const reply = replyHandler(async (host,args)=>{
    if (args[1]==='item') return {item:{...item,question}}
    if (args[1]==='show') return {kind:'chat',orcaSessionId:'thread',places:[]}
    if (args[1]==='chats') return {chats:[{id:'thread',closed}]}
    sent.push(args.at(-1))
    return accepted
  })
  const input = {version:7,at:now,revision:row.question.revision,choice:{index:0,picks:[1]},confirm:true}
  await assert.rejects(reply(row,input))
  closed = false
  await reply(row,input)
  assert.deepEqual(sent,['关于事项 #5（问题 q1）\n选哪个 → 方案乙'])
})

// Exercise reply admission with the complete identity returned by list and
// show. A title and kind alone cannot prove the current chat destination.
const addressed={...data.agents[1],workspace:item.owner.name,worktreeId:'folder:bot',
  paneKey:'structured-agent-session-thread:fixture',hostId:'local',agent:'codex'}
const replyHost={...remote,bots:[{...item.owner,id:item.owner.botId}],agents:[data.agents[0],addressed]}

test('隔离回复仅接受显式确认，防重复和过期版本，禁用自动代答',async()=>{
  const sent = []
  let version = item.version
  const reply = replyHandler(async (host,args)=>{
    if (args[0]==='bot') return {item:{...item,version}}
    if (args[1]==='show') return {kind:'chat',orcaSessionId:'thread',places:[addressed]}
    sent.push([host,args])
    return accepted
  })
  const row = build({data:[{...replyHost,host:data.host,items:[item]}],problems:[]},now).rows[0]
  const input = {version:7,at:now,revision:row.question.revision,text:'测试回复',confirm:true}
  await assert.rejects(reply(row,{...input,confirm:false}))
  version++
  await assert.rejects(reply(row,input))
  assert.equal(sent.length,0)
  version--
  const results = await Promise.allSettled([reply(row,input),reply(row,input)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  await assert.rejects(reply(row,input))
  assert.deepEqual(sent,[['local',['agent','send','orca_session_id:thread','关于事项 #5：测试回复']]])
})

const ask = {eventId:'q2',text:'本轮只检查预览。\n\n1. 要发布吗？\n   - 是\n   - 否\n\n2. 核对哪些端？\n   - 桌面\n   - 手机',
  decisions:[
    {question:'要发布吗？',replies:[{label:'是'},{label:'否'}]},
    {question:'核对哪些端？',multi:true,replies:[{label:'桌面',detail:'含窄屏'},{label:'手机'}]}
  ]}
const original = {...item,question:ask,waitingAsk:'q2',doneMeans:'检查完成。'}
function example(i=original) {
  const row = build({data:[{...replyHost,items:[i]}],problems:[]},now).rows[0]
  const input = {version:i.version,at:row.at,revision:row.question.revision,choice:{index:0,picks:[1]},confirm:true}
  return {row,input}
}

function fixture() {
  const sent = []
  const storage = new Map()
  const state = {item:original,result:accepted}
  const run = async (host,args)=>{
    assert.equal(host,'peer')
    if (args[1]==='item') return {item:state.item}
    if (args[1]==='show') return {kind:'chat',orcaSessionId:'thread',places:[addressed]}
    sent.push(args)
    return state.result
  }
  return {state,sent,storage,run,reply:replyHandler(run,storage)}
}

test('最近完成的聊天可从原会话继续，每轮独立防重，终端和无会话记录只读',async()=>{
  const agent = {...addressed,state:'done'}
  const agents = [agent,{...agent,kind:'terminal',orcaSessionId:'terminal'},
    {...agent,orcaSessionId:null,paneKey:'without-session'}]
  const result = build({data:[{...data,items:[],agents}],problems:[]},now)
  const row = result.rows.find(r=>r.session==='thread')
  assert.deepEqual(summary(result,{}).rows.filter(r=>r.canReply).map(r=>r.id),[row.id])
  const sent = []
  let updatedAt = now+1
  const reply = replyHandler(async (host,args)=>{
    if (args[1]==='show') return {kind:'chat',orcaSessionId:'thread',places:[{...addressed,updatedAt}]}
    sent.push([host,...args])
    return accepted
  })
  const input = {at:now,revision:null,version:null,confirm:true,text:'  继续检查  '}
  await assert.rejects(reply(row,input),/会话状态已变化/)
  updatedAt = now
  await reply(row,input)
  await assert.rejects(reply(row,input),/已有提交/)
  assert.deepEqual(sent,[['local','agent','send','orca_session_id:thread','继续检查']])
  assert.deepEqual(await reply.receipts({...row,at:now+1}),{})
})

test('已完成事项按完成轮次续接，保留事项号，不复用旧问题或答复',async()=>{
  const {state,reply,sent} = fixture()
  const pending = example()
  await reply(pending.row,{...pending.input,choice:undefined,text:'先检查预览'})
  const item = {...original,status:'done',closedAt:now-5}
  const completed = at=>build({data:[{...replyHost,items:[item],
    agents:[{...addressed,state:'done',updatedAt:at}]}],problems:[]},now).rows.find(r=>r.uid===item.uid)
  const row = completed(now)
  assert.equal(row.canReply,true)
  assert.deepEqual(row.choices,[])
  assert.deepEqual(await reply.receipts(row),{})
  const input = {at:row.at,revision:row.question.revision,version:row.version,confirm:true,text:'再检查移动端'}
  for (const change of [{status:'in_progress'},{status:'canceled'},{closedAt:now-3},{version:8}]) {
    state.item = {...item,...change}
    await assert.rejects(reply(row,input),/事项或问题已变化/)
  }
  state.item = item
  await assert.rejects(reply(row,{...input,text:undefined,choice:pending.input.choice}),/问题或选项已变化/)
  await reply(row,input)
  await assert.rejects(reply(row,input),/已有提交/)
  assert.equal(sent.length,2)
  assert.deepEqual(sent[1],['agent','send','orca_session_id:thread','关于事项 #5：再检查移动端'])
  assert.deepEqual(await reply.receipts(completed(now+1)),{})
})

test('单击按原问题作答，多题独立防重，多选按原顺序一次发出，持久记录不存回答正文',async()=>{
  const {row,input} = example()
  assert.equal(row.question.context,'本轮只检查预览。')
  assert.equal(row.detail,'')
  assert.equal(row.criteria,original.doneMeans)
  assert.equal(row.choices[1].replies[0].detail,'含窄屏')
  const {state,sent,storage,run,reply} = fixture()
  const res = await Promise.allSettled([reply(row,input),reply(row,input)])
  assert.equal(res.filter(r=>r.status==='fulfilled').length,1)
  const reloaded = replyHandler(run,storage)
  state.item = {...original,version:9,lastActivityAt:now+10}
  const updated = example(state.item)
  await assert.rejects(reloaded(updated.row,updated.input),/已有提交/)
  await reloaded(updated.row,{...updated.input,choice:{index:1,picks:[1,0]}})
  assert.deepEqual(sent,[
    ['agent','send','orca_session_id:thread','关于事项 #5（问题 q2）\n要发布吗？ → 否'],
    ['agent','send','orca_session_id:thread','关于事项 #5（问题 q2）\n核对哪些端？ → 桌面、手机']
  ])
  assert.doesNotMatch(JSON.stringify([...storage]),/桌面|手机|发布/)
})

function combinedInput(row) {
  return {version:row.version,at:row.at,revision:row.question.revision,confirm:true,
    answers:[{index:1,picks:[1,0]},{index:0,picks:[1]}]}
}

test('同轮两道单选一起答复，排队也只发送一条消息，重载后两项均已回复',async()=>{
  const {state,sent,storage,run,reply} = fixture()
  const second = {...ask.decisions[1],multi:false}
  state.item = {...original,question:{...ask,decisions:[ask.decisions[0],second]}}
  state.result = {...accepted,receipt:{...accepted.receipt,delivery:'admitted_queued'}}
  const {row} = example(state.item)
  const input = combinedInput(row)
  input.answers[0].picks = [0]
  const results = await Promise.allSettled([reply(row,input),reply(row,input)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.match(results.find(r=>r.status==='fulfilled').value,/排队/)
  assert.deepEqual(sent,[['agent','send','orca_session_id:thread',
    '关于事项 #5（问题 q2）\n要发布吗？ → 否\n核对哪些端？ → 桌面']])
  const reloaded = replyHandler(run,storage)
  assert.deepEqual(await reloaded.receipts(row),{0:'accepted',1:'accepted'})
  assert.doesNotMatch(JSON.stringify([...storage]),/桌面|手机|发布/)
  await assert.rejects(reloaded(row,input),/已有提交/)
  const board = build({data:[{...replyHost,items:[state.item]}],problems:[]},now)
  await syncReplies(board,reloaded.receipts)
  assert.equal(board.counts.needs,0)
  assert.equal(board.rows[0].replied,true)
  assert.equal(board.rows[0].lane,'waiting')
  const next = {...state.item,waitingAsk:'q3',question:{...ask,eventId:'q3',decisions:[second]}}
  const fresh = build({data:[{...replyHost,items:[next]}],problems:[]},now)
  await syncReplies(fresh,reloaded.receipts)
  assert.equal(fresh.counts.needs,1)
  assert.equal(sent.length,1)
})

test('一起提交按题目和选项原顺序组装，校验每一题后才允许发送',async()=>{
  const {state,sent,storage,reply} = fixture()
  const {row,input} = example()
  const combined = combinedInput(row)
  const [second,first] = combined.answers
  for (const change of [
    {confirm:false},{choice:input.choice},{text:'草稿'},{revision:'old'},{answers:null},
    {answers:[]},{answers:[first]},{answers:[first,first]},{answers:[first,null]},
    {answers:[first,,]},{answers:[first,{index:1,picks:Array(1)}]},
    {answers:[first,{index:1,picks:[]}]},{answers:[first,{index:1,picks:[1,1]}]},
    {answers:[first,{index:1,picks:[2]}]},{answers:[first,{index:'1',picks:[0]}]},
    {answers:[second,{index:0,picks:[0,1]}]},{answers:[first,{index:2,picks:[0]}]}
  ]) await assert.rejects(reply(row,{...combined,...change}))
  state.item = {...original,question:{...ask,eventId:'q3'},waitingAsk:'q3'}
  await assert.rejects(reply(row,combined))
  assert.equal(sent.length,0)
  assert.equal(storage.size,0)
  state.item = original
  await reply(row,combined)
  assert.deepEqual(sent,[['agent','send','orca_session_id:thread',
    '关于事项 #5（问题 q2）\n要发布吗？ → 否\n核对哪些端？ → 桌面、手机']])
})

test('旧回执只补发剩余选项，送达不明时整批防重',async()=>{
  const {row,input} = example()
  const combined = combinedInput(row)
  const {reply,sent} = fixture()
  await reply(row,input)
  await assert.rejects(reply(row,combined),/已有提交/)
  await reply(row,{...combined,answers:[combined.answers[0]]})
  assert.deepEqual(await reply.receipts(row),{0:'accepted',1:'accepted'})
  assert.equal(sent.length,2)
  assert.doesNotMatch(sent[1][3],/要发布吗/)
  const lost = fixture()
  lost.state.result = null
  await assert.rejects(lost.reply(row,combined),/未能确认/)
  const reloaded = replyHandler(lost.run,lost.storage)
  assert.deepEqual(await reloaded.receipts(row),{0:'unknown',1:'unknown'})
  await assert.rejects(reloaded(row,combined),/已有提交/)
  await assert.rejects(reloaded(row,input),/已有提交/)
  assert.equal(lost.sent.length,1)
})

test('单题已接收后从待我移到等待，重载和事项更新后保留，新问题重新提醒',async()=>{
  const {state,reply,storage,run,sent} = fixture()
  const question = {...ask,decisions:ask.decisions.slice(0,1)}
  state.item = {...original,question}
  const {row,input} = example(state.item)
  await reply(row,input)
  const reloaded = replyHandler(run,storage)
  const current = {...state.item,version:11,lastActivityAt:now+1}
  const feed = {data:[{...replyHost,items:[current]}],problems:[]}
  const snapshot = build(feed,now)
  await syncReplies(snapshot,reloaded.receipts)
  await syncReplies(snapshot,reloaded.receipts)
  const view = summary(snapshot,{})
  const task = view.rows.find(r=>r.number===5)
  assert.equal(task.lane,'waiting')
  assert.equal(task.replied,true)
  assert.match(task.note,/已回复/)
  assert.equal(task.schedule,null)
  assert.equal(snapshot.counts.needs,0)
  assert.equal(snapshot.counts.waiting,1)
  assert.match(badge(snapshot).text,/^0 待我/)
  assert.equal(select(view,initial).counts.needs,0)
  assert.equal(sent.length,1)
  for (const change of [
    {question:{...question,eventId:'q3'},waitingAsk:'q3'},
    {assignee:{kind:'user'}}, {status:'in_progress'}, {status:'done',closedAt:now}
  ]) {
    const next = build({data:[{...replyHost,items:[{...current,...change}]}],problems:[]},now)
    await syncReplies(next,reloaded.receipts)
    assert.equal(next.rows.find(r=>r.number===5).lane,({done:'done',in_progress:'running'})[change.status] || 'needs')
  }
})

test('逐题确认所有回执，保留未知送达和关联任务的待处理提醒',async()=>{
  const feed = {data:[{...remote,items:[original]}],problems:[]}
  for (const receipts of [{},{0:'accepted'},{0:'accepted',1:'unknown'},{manual:'unknown'}]) {
    const pending = build(feed,now)
    await syncReplies(pending,async()=>receipts)
    assert.equal(pending.counts.needs,1)
    if (receipts[0]) assert.match(pending.rows[0].note,/核对哪些端/)
  }
  for (const receipts of [{0:'accepted',1:'accepted'},{manual:'accepted'}]) {
    const answered = build(feed,now)
    await syncReplies(answered,async()=>receipts)
    assert.equal(answered.counts.needs,0)
    assert.equal(answered.counts.waiting,1)
  }
  const agents = [{...remote.agents[0],state:'blocked'}]
  const blocked = build({data:[{...remote,items:[original],agents}],problems:[]},now)
  await syncReplies(blocked,async()=>({manual:'accepted'}))
  assert.equal(blocked.counts.needs,1)
  assert.equal(blocked.rows[0].hint,'Agent 待处理')
})

test('拒绝过期问题、换主、换会话、换选项、部分作答、陈旧版本和掺入草稿',async()=>{
  const {row,input} = example()
  const {state,sent,reply} = fixture()
  const changes = [
    {uid:'other'}, {number:10}, {owner:{botId:'other'}}, {chat:{id:'other'}},
    {version:9}, {lastActivityAt:now+1}, {question:null}, {waitingAsk:'q3'},
    {status:'done'}, {question:{...ask,eventId:'q3'}}, {question:{...ask,partiallyAnswered:true}},
    {question:{...ask,decisions:[...ask.decisions].reverse()}}
  ]
  for (const change of changes) {
    state.item = {...original,...change}
    await assert.rejects(reply(row,input))
  }
  state.item = original
  for (const change of [{confirm:false},{text:'手写草稿'},{revision:'old'},{choice:{index:0,picks:[0,1]}},
    {choice:{index:1,picks:[1,1]}},{choice:{index:0,picks:[]}},{choice:{index:2,picks:[0]}},
    {choice:{index:0,picks:['1']}},{choice:{index:0,picks:[2]}}]) {
    await assert.rejects(reply(row,{...input,...change}))
  }
  assert.equal(sent.length,0)
})

test('不确定回执、错误会话和存储失败不会重复提交',async()=>{
  for (const result of [null,{status:'rejected'}, {status:'accepted',receipt:{orcaSessionId:'other',requestId:'r'}}]) {
    const {row,input} = example()
    const {state,sent,storage,run,reply} = fixture()
    state.result = result
    await assert.rejects(reply(row,input),/未能确认/)
    await assert.rejects(replyHandler(run,storage)(row,input),/已有提交/)
    assert.equal(sent.length,1)
  }
  const {row,input} = example()
  const {sent,storage,reply} = fixture()
  storage.set = ()=>{throw new Error('storage')}
  await assert.rejects(reply(row,input),/storage/)
  assert.equal(sent.length,0)
})

test('会话的工作区和 Agent 保留在元信息里，正文从助手回复开始', () => {
  const message = '执行完毕\n\n**需求重组**\n\n- 需求'
  const agent = {...data.agents[0],agent:'claude',lastAssistantMessage:message,state:'done'}
  const result = build({data:[{...data,agents:[agent],items:[]}],problems:[]},now)
  const row = result.rows.find(r=>r.lane==='done')
  assert.equal(row.detail,message)
  const card = summary(result,{}).rows.find(r=>r.id===row.id)
  assert.equal(card.workspace,agent.workspace)
  assert.equal(card.agent,'claude')
  assert.ok(!('detail' in card))
})

test('优先显示本机和配对主机设置的机器名，读取失败保留目录名称',async()=>{
  const run = async (id,args)=>{
    if (args[0]==='host' && args[1]==='name') {
      if (id==='offline') throw Error('unavailable')
      return {machineName:' 工作机 '}
    }
    return {hosts:[{kind:'local',id:'local',machineName:'便携机'},
      {kind:'environment',id:'paired',name:'peer'},
      {kind:'environment',id:'offline',name:'备用机'}],
      bots:[],agents:[],worktrees:[],projects:[],workers:[]}
  }
  const feed = await collector({host:{call:async()=>({workspaces:[]})}},run)()
  assert.deepEqual(feed.problems,[])
  assert.deepEqual(feed.data.map(row=>row.host.name),['便携机','工作机','备用机'])
})
