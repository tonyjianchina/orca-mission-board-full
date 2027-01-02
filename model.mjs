import {createHash} from 'node:crypto'
import {day} from './sources.mjs'
import {foldWorkers,foldRemoteWorkers} from './worker-groups.mjs'
import {itemText,agentText,questionNote} from './card-text.mjs'
import {sessionLink} from './panel/session-link.js'
import {fullyReplied} from './panel/filter.js'
import {homeChatTitle} from './panel/locale.js'

const lanes = {needs_you:'needs', in_progress:'running', planned:'waiting', waiting:'waiting', done:'done'}
const agentLanes = {working:'running', blocked:'needs', waiting:'needs', done:'done'}
const rank = ['needs','running','waiting','done','quiet']
const describe = value => typeof value === 'string' ? value : value?.text || value?.question || ''
const sid = value => value?.replace(/^(chat:)?(orca_session_id:|structured:)/, '')
const recent = (at, now) => at && at >= now - day && at <= now + 60000

export function questionDetails(item) {
  const q = item.question
  const decisions = q?.decisions || []
  const choices = decisions.map(d=>({
    question:d.question, multi:d.multi===true,
    replies:(d.replies || []).map(r=>({label:r.label,detail:r.detail || '',recommended:r.recommended===true}))
  }))
  // Orca serializes the context, prompts and option list together in text.
  let context = describe(q) || q?.gist || ''
  if (choices.length) {
    const prompt = (choices.length>1 ? '1. ' : '') + choices[0].question
    const start = ('\n'+context).lastIndexOf('\n'+prompt)
    context = start>=0 ? context.slice(0,start).trim() : q.gist || ''
  }
  const event = q?.eventId || null
  const available = Boolean(event && item.status==='needs_you' && !q.partiallyAnswered &&
    (!item.waitingAsk || item.waitingAsk===event))
  const revision = createHash('sha256').update(JSON.stringify([
    item.uid,item.version,item.chat?.id,item.owner.botId,item.status,event,available,choices,context
  ])).digest('hex')
  return {event,available,revision,choices,context,askedAt:q?.asked?.at || null,actor:q?.asked?.actor,
    images:Array.isArray(q?.images) ? q.images : []}
}

function workspaceIndex({spaces,trees,hiddenSpaces=[],hiddenTrees=[],projects,agents}, now) {
  const byId = new Map()
  const byPath = new Map()
  const rows = []
  const indexed = []
  // Hidden rows (the board's own folder workspace) are indexed as jump
  // targets for their agents and tasks, but never shown as workspace cards.
  function add(space, hidden=false) {
    indexed.push(space)
    if (!hidden) rows.push(space)
    byId.set(space.id,space)
    if (space.path) byPath.set(space.path,space)
  }
  const allSpaces = [...hiddenSpaces.map(space=>({...space,hidden:true})), ...spaces]
  const allTrees = [...hiddenTrees.map(tree=>({...tree,hidden:true})), ...trees]
  for (const space of allSpaces) add({...space, sdk:true}, space.hidden)
  const names = new Map(projects.map(p=>[p.id,p.displayName]))
  for (const tree of allTrees) {
    if (tree.isArchived) continue
    const match = byId.get(tree.id) || byId.get('identity:' + tree.identity?.key) || byPath.get(tree.path)
    if (match) {
      if (tree.hidden) match.hidden = true
      byId.set(tree.id,match)
      if (match.hidden) {
        const index = rows.indexOf(match)
        if (index >= 0) rows.splice(index,1)
      }
      continue
    }
    add({id:tree.id, name:tree.displayName || tree.branch || tree.path.split('/').pop(),
      project:names.get(tree.projectId), status:{lastActivityAt:tree.lastActivityAt}}, tree.hidden)
  }
  for (const a of agents) {
    if (!a.worktreeId || byId.has(a.worktreeId)) continue
    if (a.state==='done' && !recent(a.updatedAt,now)) continue
    add({id:a.worktreeId,name:a.workspace,project:a.repo})
  }
  for (const space of indexed) {
    // workspace.list rows open through the host API; folder-shaped agent
    // fallbacks keep the same id shape. Local worktrees activate through CLI.
    if (space.sdk || space.id.startsWith('folder:')) space.jump = {kind:'workspace',id:space.id}
    else space.jump = {kind:'worktree',id:space.id}
  }
  return {rows,byId,indexed}
}

function nextStart(item,times,now) {
  // The scheduler can advance nextRunAt partway through the due minute.
  const minute = Math.floor(now/60000)*60000
  let start = null
  for (const link of item.links || []) {
    if (link.kind!=='automation' || link.active===false) continue
    if (times===null) return {unavailable:true}
    const at = times?.get(link.ref)
    if (at>=minute && (start===null || at<start)) start = at
  }
  return {at:start,due:start!==null && start<=now}
}

function nativeTurn(host, agent, session) {
  if (host.id!=='local' || agent.kind!=='chat' || !session ||
      agent.hostId && agent.hostId!=='local' ||
      !agent.paneKey?.startsWith('structured-agent-session-'+session+':')) return
  return {key:agent.paneKey, at:agent.updatedAt}
}

function resultHash(agent) {
  const text = agent.lastAssistantMessage?.trim()
  return text ? createHash('sha256').update(text).digest('hex') : undefined
}

function hostRows(source, now, retained, rounds) {
  const {host,bots,items,agents} = source
  const {rows,byId,indexed} = workspaceIndex(source,now)
  const result = []
  const used = new Set()
  const botIds = new Map(bots.map(b=>[b.name,b.id]))
  const chats = new Map((source.chats || []).map(c=>[c.id,c]))
  const uniqueAgents = new Map()
  const repeated = new Set()
  for (const a of agents) {
    const key = sid(a.orcaSessionId) || a.paneKey
    if (!key) continue
    if (uniqueAgents.has(key)) repeated.add(key)
    if (!uniqueAgents.has(key) || uniqueAgents.get(key).updatedAt < a.updatedAt) uniqueAgents.set(key,a)
  }
  // Several items can share a Bot tab. Only child activity needs a single parent.
  function itemJump(bot,session,folder) {
    if (!session) return folder?.jump || (bot ? {kind:'bot',bot} : null)
    const jump = {kind:'chat',bot,session}
    const agent = uniqueAgents.get(session)
    if (agent?.kind==='chat' && sid(agent.orcaSessionId)===session && bot &&
        botIds.get(agent.workspace)===bot && agent.worktreeId?.startsWith('folder:')) {
      jump.id = agent.worktreeId
    }
    return jump
  }
  const linked = new Map()
  const uniqueItems = new Map(items.map(item => [item.uid,item]))
  for (const item of uniqueItems.values()) {
    let lane = lanes[item.status]
    const at = lane === 'done' ? item.closedAt : item.lastActivityAt || item.updatedAt
    if (!lane || (lane === 'done' && !recent(at,now) && retained[host.id+'/item/'+item.uid]?.at!==at)) continue
    if (lane !== 'done' && item.assignee?.kind === 'user') lane = 'needs'
    const session = sid(item.chat?.id)
    const owner = item.owner.name
    const folder = rows.find(s=>s.id.startsWith('folder:') && s.name===owner)
    const question = questionDetails(item)
    const task = {
      id:host.id + '/item/' + item.uid, host:host.id, lane, at, owner, source:'bot', botId:item.owner.botId,
      ...itemText(item,lane,owner), number:item.number,
      version:item.version, uid:item.uid, closedAt:item.closedAt, session, canReply:Boolean(session),
      jump:itemJump(item.owner.botId,session,folder),
      hint:({planned:'计划',waiting:'等待',needs_you:'需回复'})[item.status],
      schedule:lane==='waiting' ? nextStart(item,source.times,now) : null,
      question, choices:lane==='done' ? [] : question.choices,
      urls:(item.links || []).filter(link=>link.kind==='url').map(link=>link.ref),
      awaitingAnswer:question.available && item.assignee?.kind!=='user',
      detail:[describe(item.wait),item.description,item.closeNote]
        .filter(text=>text && text!==question.context && text!==item.title).join('\n\n'),
      criteria:item.doneMeans || '',
      children:[]
    }
    result.push(task)
    if (session && (!linked.has(session) || linked.get(session).at < at)) linked.set(session,task)
  }

  for (const [key,a] of uniqueAgents) {
    const space = byId.get(a.worktreeId)
    const lane = agentLanes[a.state]
    if (!lane || (lane === 'done' && !recent(a.updatedAt,now) &&
        retained[host.id+'/agent/'+key]?.at!==a.updatedAt)) continue
    if (space) used.add(space)
    const session = sid(a.orcaSessionId)
    const parent = linked.get(session)
    const isBot = botIds.has(a.workspace) && a.worktreeId?.startsWith('folder:')
    const owner = isBot ? a.workspace : a.repo || space?.project || a.workspace || a.agent
    const chat = isBot && chats.get(session)
    const text = agentText(a,owner,chat?.botId===botIds.get(a.workspace) ? chat : null)
    let jump = isBot && session && a.kind === 'chat'
      ? {kind:'chat',bot:botIds.get(a.workspace),session,id:a.worktreeId}
      : space?.jump || (a.worktreeId
        ? (a.worktreeId.startsWith('folder:') ? {kind:'workspace',id:a.worktreeId} : {kind:'worktree',id:a.worktreeId})
        : null)
    // The renderer indexes remote tabs by the runtime's worktree ID. The
    // SDK may have replaced it with an identity selector in the directory.
    if (!isBot && a.kind==='chat' && session && a.worktreeId) {
      jump = {kind:'session',id:a.worktreeId,session}
    }
    const native = lane==='done' ? nativeTurn(host,a,session) : undefined
    // A Bot chat may host unrelated items. Only move the card if we saw this
    // exact item and chat finish together before the chat became active.
    const ownChat = parent?.lane==='done' && session && session===parent.session && a.kind==='chat'
    const prior = ownChat && rounds[parent.id]
    if (ownChat && lane!=='done' && prior && prior.closedAt===parent.closedAt &&
        prior.chat===chatKey(session) && a.updatedAt>=parent.closedAt) {
      Object.assign(parent,{lane,at:a.updatedAt,question:null,choices:[],canReply:false,
        followUp:true,awaitingAnswer:false,detail:a.lastAssistantMessage || '',context:text.context || '',
        note:text.note || '',hint:lane==='needs'?'待确认':a.agent})
      continue
    }
    if (parent && (parent.lane !== 'done' || lane === 'done')) {
      if (ownChat) {
        parent.native = native
        parent.completedChat = chatKey(session)
        parent.chatPreview = a.lastAssistantMessage
        parent.resultHash = resultHash(a)
        // A follow-up can finish after the Bot closed the original item.
        parent.at = Math.max(parent.at,a.updatedAt)
        if (a.lastAssistantMessage && !parent.detail.includes(a.lastAssistantMessage)) {
          parent.detail = [a.lastAssistantMessage,parent.detail].filter(Boolean).join('\n\n')
        }
      }
      if (lane === 'needs') parent.agentNeedsAction = true
      if (lane === 'needs' && parent.lane !== 'needs') {
        parent.lane = lane
        parent.note = ''
        parent.hint = 'Agent 待处理'
      }
      continue
    }
    result.push({
      id:host.id + '/agent/' + key, host:host.id, lane, at:a.updatedAt, native, ...text,
      owner, source:isBot ? 'bot':'project', botId:isBot ? botIds.get(a.workspace) : null,
      session, jump, canReply:Boolean(session && a.kind === 'chat'),
      hint:lane === 'needs' ? '待确认' : a.agent, workspace:a.workspace,
      agent:a.agent, detail:a.lastAssistantMessage || '',resultHash:lane==='done'?resultHash(a):undefined
    })
  }
  for (const space of rows) {
    if (used.has(space) || (space.id.startsWith('folder:') && botIds.has(space.name))) continue
    const {state,lastActivityAt:at} = space.status || {}
    let lane = ({working:'running',permission:'needs',done:'done'})[state] || 'quiet'
    if (lane === 'done' && !recent(at,now)) lane = 'quiet'
    result.push({id:host.id + '/space/' + space.id, host:host.id, lane, at:at || null,
      title:space.name, owner:space.project || space.name, source:'project',
      jump:space.jump, detail:[space.name,space.branch].filter(Boolean).join('\n')})
  }
  // Retain the full address privately. A title, owner name, or latest
  // timestamp must never resolve a duplicate chat place for the drawer.
  for (const row of result) {
    if (!row.session) continue
    const a=uniqueAgents.get(row.session)
    const ambiguous=repeated.has(row.session)
    row.conversation={kind:a?.kind,paneKey:a?.paneKey,hostId:a?.hostId,
      worktreeId:a?.worktreeId,agent:a?.agent,ambiguous}
    if (ambiguous) {
      row.canReply=false
      delete row.native
    }
  }
  // Fresh item links still describe progress when the dispatch directory
  // is unavailable. No stale worker may fold a row or enable navigation.
  const folded=foldWorkers(source.staleRelations ? {...source,workers:[]} : source,result)
  return {rows:result.filter(row=>!folded.has(row.id)),folded,workspaces:indexed,bots}
}

function compareRows(a,b) {
  if (a.lane!==b.lane) return rank.indexOf(a.lane)-rank.indexOf(b.lane)
  if (a.lane==='waiting') {
    const first = a.schedule?.at ?? Number.MAX_SAFE_INTEGER
    const second = b.schedule?.at ?? Number.MAX_SAFE_INTEGER
    if (first!==second) return first-second
  }
  return b.at-a.at
}

function archivedJump(old, feed) {
  // The original host can resolve a closed session without a workspace hint.
  const prefix = old.host+'/agent/'
  if (['project','bot'].includes(old.source) && old.id.startsWith(prefix)) {
    const session = old.id.slice(prefix.length)
    if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(session)) {
      if (old.source==='bot') {
        const owners = feed?.bots.filter(bot=>bot.name===old.owner) || []
        if (owners.length===1 && owners[0].id) return {kind:'chat',bot:owners[0].id,session}
      }
      return {kind:'session',session}
    }
  }
  if (old.jump) return old.jump
  if (!feed) return null
  const owner = old.owner || ''
  const candidates = feed.workspaces
    .filter(space=>space.jump)
    .map(space=>({space, score:
      (space.name===owner ? 4 : 0) +
      (space.project===owner ? 1 : 0) +
      (space.status?.lastActivityAt===old.at ? 2 : 0)}))
    .sort((a,b)=>b.score-a.score)
  return candidates[0]?.score > 0 ? {...candidates[0].space.jump} : null
}

function chatKey(session) {
  return createHash('sha256').update(session).digest('hex')
}

export function build({data,problems}, now = Date.now(), retained = {}, rounds = {}) {
  const hosts = data.map(d=>d.host)
  const feeds = data.map(d=>({host:d.host, ...hostRows(d,now,retained,rounds)}))
  let rows = feeds.flatMap(feed=>feed.rows)
  // Native editor drafts have a session-scoped key. A duplicate across
  // hosts keeps its host-specific CLI fallback, never a shared text editor.
  const owners=new Map(),shared=new Set()
  // Include folded workers. An invisible sibling still owns a native draft.
  for (const source of data) for (const a of source.agents) {
    const id=/^structured-agent-session-(.+):[^:]+$/.exec(a.paneKey)?.[1]
    if (!id) continue
    if (owners.has(id) && owners.get(id)!==source.host.id) shared.add(id)
    owners.set(id,source.host.id)
  }
  for (const row of rows) {
    const sid=/^structured-agent-session-(.+):[^:]+$/.exec(row.conversation?.paneKey)?.[1]
    if (sid && shared.has(sid)) row.conversation.sharedSession=true
  }
  const ids = new Set(rows.map(r=>r.id))
  const feedFor = host => feeds.find(feed=>feed.host.id===host)
  for (const old of Object.values(retained)) {
    if (old.lane==='done' && !ids.has(old.id) && hosts.some(h=>h.id===old.host)) {
      const feed = feedFor(old.host)
      if (feed.folded.has(old.id)) continue
      const candidates = old.source==='bot' && !old.botId ? feed.bots.filter(b=>b.name===old.owner) : []
      const botId = old.botId || (candidates.length===1 ? candidates[0].id : null)
      const home = old.source==='bot' && !old.number && (old.home===true || old.title==='主对话' || old.title==='Home chat')
      const title = home ? homeChatTitle(old.owner, false) : old.title
      rows.push({...old, title, ...(home ? {home:true} : {}), botId, archived:true, jump:archivedJump(old,feed)})
    }
  }
  const remoteFolded=foldRemoteWorkers(data,rows,now)
  rows=rows.filter(r=>!remoteFolded.has(r.id) && !(r.archived && r.remoteWorker))
  rows.sort(compareRows)
  const counts = Object.fromEntries(rank.map(lane=>[lane,rows.filter(r=>r.lane===lane).length]))
  return {hosts,rows,counts,problems,at:now,remoteFolded}
}

// A chat receipt belongs to the question event, even after unrelated item edits.
export async function syncReplies(board,readReceipts) {
  const pending = board.rows.filter(row=>row.awaitingAnswer && row.canReply && !row.replied)
  const records = await Promise.all(pending.map(row=>readReceipts(row)))
  for (const [index,row] of pending.entries()) {
    const receipts = records[index]
    if (!fullyReplied(row.choices,receipts)) {
      if (receipts[0]==='accepted') {
        const next = row.choices.find((_,i)=>receipts[i]!=='accepted')
        row.note = questionNote(next?.question) || '还有问题待处理'
      }
      continue
    }
    row.replied = true
    if (row.agentNeedsAction) {
      row.hint = 'Agent 待处理'
      row.note = '问题已回复，仍有 Agent 待处理'
      continue
    }
    row.lane = 'waiting'
    row.hint = '已回复'
    row.note = '已回复，等待原会话处理'
    board.counts.needs--
    board.counts.waiting++
  }
  if (pending.length) board.rows.sort(compareRows)
}

// Keep drafts, outstanding reads and image requests scoped even across /clear.
export function conversationKey(row) {
  const session=row.session || (row.archived && row.jump?.session)
  return session ? chatKey(JSON.stringify([row.host,session,row.jump?.id,row.jump?.bot,
    row.conversation?.paneKey,row.conversation?.worktreeId,row.conversation?.hostId,row.conversation?.kind,
    !!row.conversation?.ambiguous,!!row.conversation?.sharedSession])) : null
}

export function summary(board, read) {
  const {remoteFolded,...publicBoard}=board
  return {...publicBoard, rows:board.rows.map(row=>({
    id:row.id,host:row.host,lane:row.lane,source:row.source,owner:row.owner,agent:row.agent || '',
    botId:row.botId || null,
    title:row.title,context:row.context || '',note:row.note || '',
    ...(row.home ? {home:true} : {}),
    at:row.at ?? null,hint:row.hint || '',number:row.number || null,
    replied:!!row.replied,awaitingAnswer:!!row.awaitingAnswer && !row.agentNeedsAction,
    schedule:row.lane==='waiting' ? row.schedule : null,
    workspace:row.workspace || '',
    ...(row.children?.length ? {workers:row.children.map(c=>({key:c.key,lane:c.lane,title:c.title,workspace:c.workspace,preview:c.preview,
      ...(c.outcomes ? {outcomes:c.outcomes} : {}),
      jump:!!c.jump}))} : {}),
    read:row.lane==='done' && read[row.id]===row.at,roundId:row.roundId ?? null,
    jump:!!row.jump,target:row.jump?.kind || null,sessionLink:sessionLink(row),
    // Some chats can receive a reply but have no copyable session URL.
    conversationKey:conversationKey(row),conversationAgent:row.conversation?.agent || null,archived:!!row.archived,
    replySession:row.canReply && row.session ? chatKey(row.session) : null,
    canReply:!!row.canReply,revision:row.question?.revision || null
  }))}
}

export function badge({counts,problems,at},english=false) {
  const warning = problems.length > 0
  const numbers = english
    ? counts.needs+' to review · '+counts.running+' running'+(counts.unread==null?'':' · '+counts.unread+' unread')
    : counts.needs + ' 待我 · ' + counts.running + ' 进行中' +
    (counts.unread==null ? '' : ' · '+counts.unread+' 未读')
  return {id:'counts',visible:true,icon:warning?'warning':'layers',
    text:numbers + (warning?(english?' · Incomplete':' · 缺数'):''),
    tone:warning ? 'warning' : counts.needs ? 'danger' : 'neutral',
    tooltip:[english?'Open Mission Board':'打开跨主机任务看板',numbers,new Date(at).toLocaleTimeString(english?'en-US':'zh-CN'),
      ...problems.map(p=>p.label + (english ? (p.at?' stale':' missing') : (p.at?' 已过期':' 缺失')))].join(' · ').slice(0,256)}
}
