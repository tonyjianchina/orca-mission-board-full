import test from 'node:test'
import assert from 'node:assert/strict'
import {agentTurn,expandDetail} from './sources.mjs'

// The real task "看下代码分支有哪些": agent list only returns a 200-character
// preview with every newline collapsed to a space, so the table cannot render.
const preview = '当前仓库只有 **1 个分支**： | 分支 | 类型 | 最新提交 | |---|---|---| | `main` | 本地（当前所在） | `2976e2e` Orca 任务看板 v1.3.2 | | `origin/main` | 远程跟踪 | `2976e2e` Orca 任务看板 v1.3.2 | - 本地和远程的 `main` 指向同一个提交，状态一致。 - 没有其他本地分支，也没有'
const full = '当前仓库只有 **1 个分支**：\n\n| 分支 | 类型 | 最新提交 |\n|---|---|---|\n| `main` | 本地（当前所在） | `2976e2e` Orca 任务看板 v1.3.2 |\n| `origin/main` | 远程跟踪 | `2976e2e` Orca 任务看板 v1.3.2 |\n\n- 本地和远程的 `main` 指向同一个提交，状态一致。\n- 没有其他本地分支，也没有其他远程分支。'

test('详情用完整消息替换被压扁的 200 字预览', () => {
  const detail = '看板优化\n\ndsh\n\n'+preview
  const expanded = expandDetail(detail,full)
  assert.equal(expanded,'看板优化\n\ndsh\n\n'+full)
  assert.ok(expanded.includes('\n| `main` |'),'表格行应当保留换行')
})

test('bot 事项的详情只有预览时也替换', () => {
  assert.equal(expandDetail(preview,full),full)
})

test('完整消息与前缀对不上时保留原详情', () => {
  assert.equal(expandDetail('别的任务\n\n'+preview,'完全不同的消息内容 '.repeat(20)),'别的任务\n\n'+preview)
  assert.equal(expandDetail(preview,''),preview)
  assert.equal(expandDetail('',full),'')
})

test('agentTurn 取到最后一条助手消息的完整原文',async()=>{
  const calls = []
  const run = async (host,args) => {
    calls.push([host,...args])
    return {orcaSessionId:'e2203cc0-326c-4d61-a023-13eb6c58a8c3',entries:[
      {kind:'message',role:'user',text:'看下代码分支有哪些'},
      {kind:'tool',name:'bash'},
      {kind:'message',role:'assistant',text:'旧消息'},
      {kind:'message',role:'assistant',text:full}
    ]}
  }
  assert.equal((await agentTurn('local','e2203cc0-326c-4d61-a023-13eb6c58a8c3',run)).answer,full)
  assert.deepEqual(calls[0],['local','agent','read','orca_session_id:e2203cc0-326c-4d61-a023-13eb6c58a8c3','--limit','100'])
})

test('agentTurn 读取失败或无有效会话时不返回正文',async()=>{
  const fail = async ()=>{ throw new Error('timeout') }
  assert.equal((await agentTurn('local','e2203cc0-326c-4d61-a023-13eb6c58a8c3',fail)).answer,undefined)
  let called = false
  const records = async ()=>{ called = true; return {entries:[]} }
  assert.equal((await agentTurn('local','not a session',records)).answer,undefined)
  assert.equal(called,false)
  assert.equal((await agentTurn('local','e2203cc0-326c-4d61-a023-13eb6c58a8c3',async()=>({entries:[{role:'user',text:'只有用户'}]}))).answer,undefined)
})

test('短回复只在文字完全匹配时恢复分段和列表', () => {
  const message = '核验通过\n\n- 需求\n- 线索'
  assert.equal(expandDetail('核验通过 - 需求 - 线索',message),message)
  assert.equal(expandDetail('核验通过',message),'核验通过')
})

test('列表预览保留缩进时，恢复完整原文和末尾链接', () => {
  const message = '已完成：\n\n1. **文案说明**\n   - 已补充两种语言的参考说明。\n   - 已核对全部条目。\n\n2. **翻译订单**\n   - [订单详情](https://example.org/order)'
  const snippet = '已完成： 1. **文案说明**    - 已补充两种语言的参考说明。    - 已核对全部条目。 2. **翻译订单**'
  assert.equal(expandDetail('背景\n\n'+snippet,message),'背景\n\n'+message)
})

test('短列表也能恢复缩进，内容不同时仍保留预览', () => {
  const message = '1. 进展\n   - 已核对'
  assert.equal(expandDetail('1. 进展    - 已核对',message),message)
  assert.equal(expandDetail('1. 进展    - 已核对',message+'一部分'),'1. 进展    - 已核对')
})

test('前 40 个字符相同但后续不同时，不替换为另一条回复', () => {
  const common = '重复的开头'.repeat(9)
  assert.equal(expandDetail(common+'上次',common+'本次'),common+'上次')
})
