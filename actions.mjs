import {execFileSync} from 'node:child_process'
import {linkTarget,sessionLink} from './panel/session-link.js'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {copyFile,lstat,mkdir,realpath} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {questionDetails} from './model.mjs'
import {unansweredChoices} from './panel/filter.js'
import {boardDirectory,cli} from './sources.mjs'
import {pluginKey} from './rail/lifecycle.mjs'

// Orca registers the editor file's parent as a workspace. Keep it independent
// of the plugin's changing installation hash and of the user's current project.
export async function showBoard(run = cli, key = pluginKey, directory = join(homedir(),boardDirectory)) {
  if (!key) throw new Error('无法定位已安装的任务看板')
  await mkdir(directory,{recursive:true,mode:0o700})
  if (await realpath(directory)!==directory) throw new Error('看板目录指向其他位置')
  const file = join(directory,'任务看板.orcaboard')
  try {
    await copyFile(new URL('./任务看板.orcaboard',import.meta.url),file,constants.COPYFILE_EXCL)
  } catch (error) {
    if (error.code!=='EEXIST') throw error
    if (!(await lstat(file)).isFile()) throw new Error('看板文件无效')
  }
  const result = await run('local',['plugin','open',key,'--editor',file])
  try {
    const {repo} = await run('local',['repo','show','--repo','path:'+directory])
    if (repo.path===directory && repo.kind==='folder' && repo.id && !repo.hiddenAt) {
      await run('local',['repo','hide','--repo','id:'+repo.id,'--host','local'])
    }
  } catch (error) {
    // The editor may already belong to a registered parent workspace.
    if (error.message!=='repo_not_found') console.warn('无法隐藏看板目录',error.message)
  }
  return result
}

// An isolated editor can reject both Clipboard API and gesture-based copy.
// Accept only a board chat link and write its canonical form over stdin.
export function copySessionLink(board,link,write=execFileSync) {
  const address = sessionLink(linkTarget(board,link))
  if (!address) throw new Error('原对话链接无效')
  write('/usr/bin/pbcopy',[],{input:address,timeout:2000,env:{LANG:'en_US.UTF-8'}})
  return true
}

export {pairedNavigation} from './navigation-tickets.mjs'

// The CLI can open a local Bot chat. A project session must keep its ID
// until a renderer in the originating window can handle it.
export function standardTarget(dest) {
  if (dest?.kind==='chat') return {...dest,id:undefined}
  if (dest?.kind==='remote') {
    if (!dest.id) return null
    return {kind:dest.id.startsWith('folder:')?'workspace':'worktree',id:dest.id}
  }
  return dest
}

export function resolveNavigationTarget(task,child,bridgeUsable) {
  const dest=child==null ? task.jump : task.children?.[child]?.jump
  return bridgeUsable ? dest : standardTarget(dest)
}

export async function navigate(orca, task, child, run = cli, openPaired, status={}) {
  if (child!=null && task.children?.[child]?.host) task={...task,host:task.children[child].host}
  const dest = resolveNavigationTarget(task,child,!!openPaired)
  if (!dest) throw new Error('没有可用的跳转目标')
  if (!openPaired && (dest.kind==='session' || (dest.kind==='chat' && task.host!=='local'))) {
    if (status.busy || status.retrying) throw Error('正在安装左侧入口和精准跳转，请稍后再试')
    if (status.active && status.capabilities?.navigationBridge)
      throw Error('请按 ⌘R 重新加载当前 Orca 窗口后再打开原会话')
    throw Error('精准跳转未就绪，请查看看板顶部的左侧入口设置')
  }
  if (dest.kind==='session' || (dest.kind==='chat' && (dest.id || task.host!=='local')))
    return openPaired(task.host,dest)
  if (openPaired && task.host!=='local' && (['worktree','remote'].includes(dest.kind) ||
      (dest.kind==='workspace' && dest.id.startsWith('folder:')))) {
    return openPaired(task.host,dest)
  }
  if (dest.kind==='workspace' && task.host!=='local' && dest.id.startsWith('folder:')) {
    await run(task.host,['worktree','activate','--worktree','id:'+dest.id])
    return '已向配对主机请求打开工作区'
  }
  if (dest.kind === 'workspace') {
    const result = await orca.host.call('workspace.open',{workspaceId:dest.id})
    if (!result.opened) throw new Error('工作区未打开')
    return task.host === 'local' ? '已打开工作区' : '已在本机打开配对主机的工作区'
  }
  if (dest.kind === 'chat') {
    await run(task.host,['bot','chats','open',dest.session,'--bot',dest.bot,'--focus'])
    return '已请求打开会话'
  }
  if (dest.kind === 'worktree') {
    await run(task.host,['worktree','activate','--worktree','id:' + dest.id])
    return task.host==='local'?'已打开工作区':'已向配对主机请求打开工作区'
  }
  if (dest.kind === 'bot') {
    await run(task.host,['open','--new-window','--bot',dest.bot])
    return task.host === 'local' ? '已打开 Bot' : '已向配对主机请求打开 Bot'
  }
  throw new Error('无法打开此目标')
}

function choiceLine(question,choice,english) {
  const {index,picks} = choice || {}
  const decision = Number.isInteger(index) && question.choices[index]
  if (!decision?.question || !Array.isArray(picks) || !picks.length ||
      (!decision.multi && picks.length!==1) || new Set(picks).size!==picks.length ||
      [...picks].some(p=>!Number.isInteger(p) || !decision.replies[p]?.label)) {
    throw new Error('问题或选项已变化，请在原会话核对')
  }
  const labels = decision.replies.filter((_,i)=>picks.includes(i)).map(r=>r.label)
  return {index,line:decision.question+' → '+labels.join(english?', ':'、')}
}

export function checkRevision(task,input) {
  if (!task.canReply || !task.session ||
      input.version!==(task.version ?? null) || input.at!==task.at ||
      (input.roundId ?? null)!==(task.roundId ?? null) ||
      input.revision!==(task.question?.revision ?? null)) throw new Error('任务已变化，请重新打开详情')
}

function answerFor(task,input) {
  checkRevision(task,input)
  if (input.confirm!==true) throw new Error('任务已变化，请重新打开详情')
  const q = task.question
  const english = input.locale==='en-US'
  const prefix = task.number ? (english?'Item #':'关于事项 #')+task.number : ''
  const question = english ? ' (question '+q?.event+')' : '（问题 '+q?.event+'）'
  if (input.choice===undefined && input.answers===undefined) {
    const text = typeof input.text==='string' && input.text.trim()
    if (!text || text.length>2000 || text.startsWith('--')) throw new Error('请核对回复内容')
    const target = q?.event && task.lane!=='done' ? prefix+question : prefix
    return {keys:['manual'],message:target ? target+(english?': ':'：')+text : text}
  }
  const answers = input.answers===undefined ? [input.choice] : input.answers
  if (!q?.available || input.text!==undefined || (input.answers!==undefined && input.choice!==undefined) ||
      !Array.isArray(answers) || !answers.length || answers.length>q.choices.length) {
    throw new Error('问题或选项已变化，请在原会话核对')
  }
  const lines = Array.from(answers,choice=>choiceLine(q,choice,english)).sort((a,b)=>a.index-b.index)
  const keys = lines.map(answer=>String(answer.index))
  if (new Set(keys).size!==keys.length) throw new Error('同一问题只能提交一次')
  const message = prefix+question+'\n'+lines.map(answer=>answer.line).join('\n')
  return {keys,message}
}

export async function checkDestination(task,handle,run=cli,{view=false}={}) {
  const current = await run(task.host,['agent','show',handle])
  if (current.kind!=='chat' || current.orcaSessionId!==task.session || !Array.isArray(current.places))
    throw Object.assign(Error('会话标识已变化，请刷新'),{verification:'location'})
  if (task.conversation?.ambiguous || current.places?.length>1)
    throw Object.assign(Error('会话不唯一，送达待核对，请查看原会话'),{verification:'ambiguous'})
  if (task.conversation && current.places.length===1 && !sameChatPlace(task,current.places[0]))
    throw Object.assign(Error('会话标识已变化，请刷新'),{verification:'location'})
  if (task.number && !current.places?.length) {
    if (task.conversation?.paneKey) throw Object.assign(Error('会话标识已变化，请刷新'),{verification:'location'})
    const {chats,truncated} = await run(task.host,['bot','chats','--bot',task.jump.bot])
    if (truncated || chats.filter(c=>c.id===task.session && !c.closed).length!==1)
      throw Object.assign(Error('请先打开原会话'),{verification:'missing'})
  // Native chat can be receiving tokens between the board snapshot and
  // agent show. This exception belongs only to viewing that same live pane.
  // Board replies and model writes still require the exact snapshot.
  } else if (!current.places.some(a=>a.kind==='chat' && (task.number || a.updatedAt===task.at ||
      view && Number.isSafeInteger(a.updatedAt) && a.updatedAt>task.at && sameChatPlace(task,a)))) {
    throw Object.assign(Error('会话状态已变化，请在原会话中核对'),{code:'stale_chat'})
  }
  const place = current.places?.length===1 ? current.places[0] : null
  if (!task.number) return place
  const {item} = await run(task.host,['bot','item','show',String(task.number)])
  // The displayed completion time may include a later turn in the same chat.
  const changed = task.lane==='done' || task.followUp
    ? item.status!=='done' || item.closedAt!==task.closedAt
    : ['canceled','done'].includes(item.status) || (item.lastActivityAt || item.updatedAt)!==task.at
  if (item.uid!==task.uid || item.number!==task.number || item.chat?.id!==task.session ||
      item.owner?.botId!==task.jump.bot || changed || !task.followUp && questionDetails(item).revision!==task.question?.revision) {
    throw Object.assign(Error('事项或问题已变化，请重新打开详情'),{verification:'question'})
  }
  return place
}

// agent show returns the durable CLI id even after /clear. Its single chat
// place identifies the live session. The renderer verifies the entire pane key
// with Orca's decoder before using this id for any model operation.
export function sessionTarget(task,place) {
  if (place?.kind!=='chat' || place.orcaSessionId!==task.session ||
      (place.hostId && !['local',task.host,'runtime:'+task.host].includes(place.hostId))) return null
  const sessionId=/^structured-agent-session-(.+):[^:]+$/.exec(place.paneKey)?.[1]
  if (!sessionId || sessionId.startsWith('bot-group-')) return null
  return {host:task.host,sessionId,paneKey:place.paneKey}
}

// The CLI is explicitly scoped to the selected host. A remote agent show
// describes its own execution host as "local". Require the list and show
// observations to agree on this as well as the complete pane and workspace.
export function sameChatPlace(task,place) {
  const a=task.conversation
  const target=sessionTarget(task,place)
  return !!(target && a?.kind==='chat' && !a.ambiguous && a.paneKey===target.paneKey &&
    a.worktreeId && a.worktreeId===place.worktreeId && a.worktreeId===task.jump?.id &&
    task.jump.session===task.session && a.hostId && a.hostId===place.hostId &&
    (task.host!=='local' || a.hostId==='local') && a.agent && a.agent===place.agent)
}

export function conversationLock() {
  const pending = new Set()
  return async (task,fn)=>{
    const held = new Set()
    function reserve(session) {
      const key=JSON.stringify([task.host,session])
      if (held.has(key)) return
      if (pending.has(key)) throw Error('当前会话正在发送或切换模型，请稍后重试')
      pending.add(key)
      held.add(key)
    }
    try {
      reserve(task.session)
      return await fn(place=>{
        const target=sessionTarget(task,place)
        if (target) reserve(target.sessionId)
        return target
      })
    } finally { for (const key of held) pending.delete(key) }
  }
}

export function replyHandler(run=cli,storage=new Map(),lock=conversationLock(),verify,authorize) {
  // Follow-ups belong to one completion, independently of prior question receipts.
  function storageKey(task) {
    const turn = task.lane==='done' ? ['done',task.roundId ?? task.at] : task.question?.event || task.at
    return createHash('sha256').update(JSON.stringify([
      task.host,task.id,turn
    ])).digest('hex')
  }
  // Do not change this bucket when temporary duplicates appear. If an
  // item changes chats then moves back, its first delivery still counts.
  const address=task=>createHash('sha256').update(JSON.stringify([
    task.host,task.session,task.jump?.bot,task.conversation?.paneKey
  ])).digest('hex')
  function forChat(saved,task) {
    // Older installations stored one map of numeric choices per turn.
    return saved?.byChat ? saved.byChat[address(task)] || {} : saved || {}
  }
  async function receipts(task) {
    return forChat(await storage.get(storageKey(task)),task)
  }
  async function reply(task,input,panel) {
    const {keys,message} = answerFor(task,input)
    return lock(task,async reserve=>{
      const id = storageKey(task)
      const saved = await storage.get(id)
      const prior = forChat(saved,task)
      if (prior.manual || keys.some(key=>prior[key])) throw new Error('已有提交记录，请在原会话核对')
      if (input.answers && keys.length!==unansweredChoices(task.question.choices,prior).length) {
        throw new Error('请选完所有待答项后一起提交')
      }
      const handle = 'orca_session_id:'+task.session
      const target=reserve(await checkDestination(task,handle,run))
      if (verify) await verify(task,input,panel,target)
      // All answers in one message share a single reservation and receipt.
      async function save(status) {
        const record = {...prior}
        if (status) for (const key of keys) record[key] = status
        const existing=await storage.get(id)
        return storage.set(id,{byChat:{...existing?.byChat,[address(task)]:record}})
      }
      await save('unknown')
      // A new card may have replaced the grant while storage, the CLI or
      // model verification was pending. No await between this guard and
      // handing off to the CLI. Remove only our unissued reservation.
      try { authorize?.(task,input,panel) }
      catch (error) { await save(); throw error }
      try {
        const result = await run(task.host,['agent','send',handle,message])
        if (result?.status!=='accepted' || result.receipt?.orcaSessionId!==task.session ||
            !result.receipt.requestId || (input.modelRevision && result.receipt.chat?.sessionId!==target?.sessionId))
          throw new Error('invalid_receipt')
        await save('accepted')
        const received = keys.length>1 ? '原会话已接收 '+keys.length+' 项答复' : '原会话已接收'
        return result.receipt.delivery==='admitted_queued' ? received+'，正在排队' : received
      } catch {
        throw new Error('未能确认送达，请在原会话核对，已暂停重复提交')
      }
    })
  }
  reply.receipts = receipts
  return reply
}
