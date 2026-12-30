import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {taskDescription,openTaskFile} from './task-files.mjs'

test('只展示本机任务工作区内的文件，打开前复核任务、文件与路径',async t=>{
  const base = await mkdtemp(join(tmpdir(),'board-files-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const root = join(base,'workspace')
  const file = '同步记录/年度报告 12月.md'
  await mkdir(join(root,'同步记录'),{recursive:true})
  await writeFile(join(root,file),'ok')
  await writeFile(join(base,'outside.md'),'outside')
  await symlink(base,join(root,'escape'))
  const session = '12345678-abcd'
  const id = 'folder:1234'
  const message = ['同步记录已写入',file,'../outside.md','escape/outside.md','/outside.md','缺失.md','.private.md','https://example.org/file.md'].join('`，`')
  const row = {at:42,host:'local',agent:'dsh',session,jump:{kind:'session',id,session},detail:'`'+message+'`'}
  const input = {at:42,file}
  const opened = []
  async function run(host,args) {
    assert.equal(host,'local')
    if (args[0]==='agent') return {entries:[{role:'assistant',text:row.detail}]}
    if (args[0]==='worktree') return {worktree:{id,path:root}}
    opened.push(args)
    return {opened:true}
  }
  assert.deepEqual((await taskDescription(row,run)).files,[file])
  assert.deepEqual((await taskDescription({...row,host:'remote'},async()=>({}))).files,[])
  await assert.rejects(openTaskFile(row,{...input,at:41},run))
  await assert.rejects(openTaskFile(row,{...input,file:'../outside.md'},run))
  await writeFile(join(root,'unmentioned.md'),'unmentioned')
  await assert.rejects(openTaskFile(row,{...input,file:'unmentioned.md'},run))
  await openTaskFile(row,input,run)
  await rm(join(root,file))
  await symlink(join(base,'outside.md'),join(root,file))
  await assert.rejects(openTaskFile(row,input,run))
  assert.deepEqual(opened,[['file','open','--path',file,'--worktree','id:'+id,'--focus']])
})

test('已归档的 Bot 和项目会话按主机读原文，跳过工具事件且不恢复写入权限', async()=>{
  const {build,summary} = await import('./model.mjs')
  const session = '12345678-abcd-abcd-abcd-123456789abc'
  const text = '巡检完成\n\n| 项目 | 数量 |\n|---|---|\n| 评论 | 1 |'
  for (const host of ['local','peer']) for (const source of ['bot','project']) {
    const old = {id:host+'/agent/'+session,host,source,owner:'巡检',lane:'done',at:1,note:'摘要'}
    const data = [{host:{id:host},bots:[{id:'bot1',name:old.owner}],agents:[],items:[],workers:[],
      spaces:[{id:'folder:one',name:old.owner}],trees:[],projects:[]}]
    const board = build({data,problems:[]},Date.now(),{[old.id]:old})
    const row = board.rows.find(r=>r.id===old.id)
    assert.equal(row.archived,true)
    assert.deepEqual(row.jump,source==='bot'?{kind:'chat',bot:'bot1',session}:{kind:'session',session})
    assert.equal(summary(board,{}).rows.find(r=>r.id===old.id).canReply,false)
    const calls = []
    const detail = await taskDescription(row,async (id,args)=>{
      calls.push([id,...args])
      return {orcaSessionId:session,entries:[
        {kind:'message',role:'assistant',text},
        {kind:'tool',role:'assistant',text:'工具事件'},
        {kind:'message',role:'assistant',text:'  '}]}
    })
    assert.deepEqual(calls,[[host,'agent','read','orca_session_id:'+session,'--limit','100']])
    assert.deepEqual(detail,{detail:text,files:[]})
    assert.equal(row.detail,undefined)
    assert.equal((await taskDescription(row,async()=>({orcaSessionId:'other',
      entries:[{kind:'message',role:'assistant',text:'串话'}]}))).detail,old.note)
    assert.match((await taskDescription({...row,note:''},async()=>{throw Error('timeout')})).detail,/无法读取/)
    assert.equal((await taskDescription({...row,id:host+'/item/'+session},assert.fail)).detail,old.note)
  }
})

test('本轮原话跨过工具和进展消息，与完整长回复一起返回，保留事项说明',async()=>{
  const session = '12345678-abcd'
  const original = '推送代码\n再打包'
  const answer = '结果\n\n'+ '正文 '.repeat(7400)+'最终链接'
  const preview = answer.replace(/\s+/g,' ').slice(0,200)
  const entries = [
    {kind:'message',role:'user',text:'上一轮问题'},
    {kind:'message',role:'assistant',text:'上一轮回复'},
    {kind:'message',role:'user',text:original},
    {kind:'message',role:'assistant',text:'正在检查'},
    ...Array(76).fill({kind:'tool',role:'user',text:'工具记录'}),
    {kind:'message',role:'assistant',text:answer}
  ]
  const run = async (host,args)=>{
    assert.equal(host,'peer')
    assert.equal(args.at(-1),'100')
    return {orcaSessionId:session,entries}
  }
  const row = {session,host:'peer',lane:'done',agent:'codex',detail:preview}
  assert.deepEqual(await taskDescription(row,run),{original,detail:answer,files:[]})
  const item = {...row,agent:null,chatPreview:preview,detail:preview+'\n\n事项说明'}
  assert.deepEqual(await taskDescription(item,run),{original,detail:answer+'\n\n事项说明',files:[]})
  const old = {...row,archived:true,id:'peer/agent/'+session,jump:{session}}
  assert.equal((await taskDescription(old,run)).original,original)
})

test('同会话新追问、通知、其他事项和错误会话不与旧结果配对',async()=>{
  const session = '12345678-abcd'
  const row = {host:'local',session,agent:'codex',lane:'done',detail:'回复'}
  const entries = [{role:'user',text:'问题'},{role:'assistant',text:'回复'}]
  const run = async()=>({orcaSessionId:session,entries})
  assert.equal((await taskDescription({...row,detail:'其他事项'},run)).original,undefined)
  assert.equal((await taskDescription(row,async()=>({orcaSessionId:'other',entries}))).original,undefined)
  entries.push({role:'user',text:'继续'})
  assert.equal((await taskDescription(row,run)).original,undefined)
  assert.deepEqual(await taskDescription({...row,lane:'running'},run),{detail:'',files:[],original:'继续'})
  entries.push({role:'user',text:'──── From: structworker_1'},{role:'assistant',text:'回复'})
  assert.equal((await taskDescription(row,run)).original,undefined)
})

test('共享 Bot 会话只给当前事项还原原话和短多行回复',async()=>{
  const {build} = await import('./model.mjs')
  const session = '12345678-abcd'
  const now = Date.now()
  const owner = {name:'管家',botId:'bot'}
  const items = ['done','done','waiting','needs_you','in_progress'].map((status,index)=>({
    status,owner,uid:'item'+index,number:index+1,title:'任务'+index,chat:{id:session},
    closedAt:now-index,lastActivityAt:now-index,description:index ? '已完成 是' : '原事项说明'
  }))
  const agent = {kind:'chat',state:'done',agent:'codex',orcaSessionId:session,
    workspace:owner.name,updatedAt:now,lastAssistantMessage:'已完成 是'}
  const data = [{host:{id:'local'},agents:[agent],items,bots:[],projects:[],trees:[],spaces:[],workers:[]}]
  const {rows} = build({data,problems:[]},now)
  assert.equal(rows.length,5)
  for (const row of rows.filter(r=>r.uid!=='item0')) {
    let called=false
    const value=await taskDescription(row,async()=>{called=true})
    assert.equal(called,false)
    assert.equal(value.original,undefined)
    assert.equal(value.detail,row.detail)
  }
  const run = async()=>({orcaSessionId:session,entries:[
    {role:'user',text:'第一条的原话'},{role:'assistant',text:'已完成\n是'}
  ]})
  const value = await taskDescription(rows.find(r=>r.uid==='item0'),run)
  assert.equal(value.original,'第一条的原话')
  assert.equal(value.detail,'已完成\n是\n\n原事项说明')
})
