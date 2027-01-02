import {localWorkers,resolveCreators} from './worker-groups.mjs'
import {execFile,execFileSync} from 'node:child_process'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {performance} from 'node:perf_hooks'
import {requestSubject,specificTitle} from './card-text.mjs'
import {homeChatTitle} from './panel/locale.js'

const binary = '/Applications/Orca.app/Contents/Resources/bin/orca'
function localName() {
  try {
    const name = execFileSync('/bin/hostname',[],{encoding:'utf8',timeout:1000}).trim().replace(/\.local$/,'')
    return name ? '本机 ' + name : '本机'
  } catch {
    return '本机'
  }
}
const localHost = localName()
export const day = 86400000
export const boardDirectory = 'Library/Application Support/orca/mission-board/任务看板'

// Hidden projects still appear in worktree.list, including on paired Macs.
function isBoardWorkspace(workspace) {
  return workspace.path?.endsWith('/'+boardDirectory)
}

// No shell, user-provided command names or caller-selected host flags.
export function cli(host, args, timeout=9000) {
  const flags = host ? ['--environment', host] : []
  return new Promise((resolve, reject) => {
    execFile(binary, [...args, ...flags, '--json'], {
      timeout, maxBuffer: 12 * 1024 * 1024
    }, (error, out, err) => {
      let reply
      try { reply = JSON.parse(out || err) } catch { /* only return safe diagnostics */ }
      if (!error && reply?.ok) return resolve(reply.result)
      const code = reply?.error?.code || (error?.killed ? 'timeout' : error?.code || 'invalid_json')
      reject(new Error(String(code)))
    })
  })
}

function pool(limit) {
  let active = 0
  const queue = []
  return async fn => {
    if (active >= limit) await new Promise(resolve => queue.push(resolve))
    else active++
    try { return await fn() }
    finally {
      if (queue.length) queue.shift()()
      else active--
    }
  }
}

async function pages(fetch, key, stop = () => false) {
  const rows = []
  let cursor
  for (let n = 0; n < 30; n++) {
    const response = await fetch(cursor ? ['--cursor', cursor] : [])
    const page = response[key]
    if (!Array.isArray(page)) throw new Error('invalid_page')
    rows.push(...page)
    const next=response.nextCursor || response.page?.nextCursor
    if (response.page?.hasMore && !next) throw new Error('invalid_cursor')
    if (!next || stop(page)) return rows
    cursor = next
  }
  throw new Error('page_limit')
}

function required(response, field) {
  if (!Array.isArray(response?.[field])) throw new Error('invalid_response')
  if (response.truncated || response.statusTruncated) throw new Error('truncated')
  return response[field]
}

// Recent requests only supply context for anonymous Bot sessions.
async function chatSubjects(query,bots,agents,items,workers) {
  const botIds = new Map(bots.map(bot=>[bot.name,bot.id]))
  const linked = new Set(items.filter(i=>i.status!=='done').map(i=>i.chat?.id))
  // Only a recent done item replaces its session card. Older summaries are
  // not shown in the board and must not hide the session's chat metadata.
  const completed = new Set(items.filter(i=>i.status==='done' &&
    i.closedAt >= Date.now()-day).map(i=>i.chat?.id))
  const refs = new Set(items.filter(i=>i.status!=='done').flatMap(i=>(i.links || []).flatMap(l=>[l.ref,l.latest])).filter(Boolean))
  for (const w of workers) {
    if (refs.has(w.dispatch)) linked.add(w.endpoint?.replace(/^structured:/,''))
  }
  const pending = new Map()
  for (const a of agents) {
    const botId = botIds.get(a.workspace)
    if (!botId || a.kind!=='chat' || !a.worktreeId?.startsWith('folder:')) continue
    if (!a.orcaSessionId || linked.has(a.orcaSessionId)) continue
    if (a.title!=='Home' && a.title!=='主对话' && a.title!=='Home chat' &&
        a.title!==homeChatTitle(a.workspace,false) && a.title!==homeChatTitle(a.workspace,true) &&
        specificTitle(a.title,a.workspace,a.agent)) continue
    if (a.state==='done' && (completed.has(a.orcaSessionId) || a.updatedAt < Date.now()-day)) continue
    if (!pending.has(botId)) pending.set(botId,new Map())
    const sessions = pending.get(botId)
    sessions.set(a.orcaSessionId,Math.max(sessions.get(a.orcaSessionId) || 0,a.updatedAt))
  }
  const contexts = await Promise.all([...pending].map(async ([botId,sessions])=>{
    try {
      const chats = required(await query('bot','chats','--bot',botId),'chats')
      return chats.filter(c=>!c.closed && sessions.has(c.id)).map(c=>({
        id:c.id, botId, home:c.home===true || c.homeOf==='owner',
        subject:Math.abs(c.lastActivityAt-sessions.get(c.id)) < 60000 ? requestSubject(c.lastAsked) : ''
      }))
    } catch {
      return []
    }
  }))
  return contexts.flat()
}

// Read each host's schedule once. Keep automation prompts out of the board.
async function scheduleTimes(query,items) {
  const linked = items.some(item => ['waiting','planned'].includes(item.status) &&
    item.links?.some(link => link.kind==='automation' && link.active!==false))
  if (!linked) return new Map()
  try {
    const rules = required(await query('automations','list'),'automations')
    const times = new Map()
    for (const rule of rules) {
      const at = rule.nextRunAt ?? rule.once?.by
      if (rule.enabled && Number.isSafeInteger(at) && at>0 && at<=8640000000000000) {
        times.set(rule.id,at)
      }
    }
    return times
  } catch {
    // A schedule lookup failure should only affect the linked cards.
    return null
  }
}

// Only the selected card reads a transcript. Orca returns the newest 100
// *entries*, oldest first, including tools and possibly shortened messages.
const automated = /^(?:─+\s*From:|\[?ORCA:|You are (?:a dispatched worker|working inside Orca)|# AGENTS\.md instructions|<environment_context>|<system-reminder>|<developer_instructions>|<turn_aborted>|<permissions instructions>)/i

export function visibleTranscript(reply,session,archived=false) {
  if (reply?.orcaSessionId!==session || !Array.isArray(reply.entries))
    return {history:{error:'identity',messages:[]}}
  const messages=[]
  let prompt,answer,lastQuestion=-1,lastAnswer=-1
  for (const [index,entry] of reply.entries.entries()) {
    if (!entry || !['assistant','user'].includes(entry.role) || typeof entry.text!=='string') continue
    // Accept only the old, bare {role,text} shape without a kind. Unknown
    // event types and richer internal payloads are never chat messages.
    if (entry.kind!=='message' && (archived || Object.keys(entry).some(k=>k!=='role' && k!=='text'))) continue
    const text=entry.text
    const user=entry.role==='user'
    // Preserve boundaries, even when the prompt was dispatch mail or a wake.
    if (user) {
      prompt=undefined
      lastQuestion=index
    }
    if (!text.trim() || entry.hidden || entry.internal || entry.reasoning || entry.thinking ||
        entry.tool || entry.toolCallId || entry.toolResult || entry.analysis || entry.visible===false ||
        entry.visibility && entry.visibility!=='visible' ||
        entry.channel && !['final','commentary'].includes(entry.channel) ||
        automated.test(text.trim()) || /<\/?(?:think|analysis|reasoning)(?:\s|>)/i.test(text)) continue
    if (user) prompt=text.trim()
    else {answer=text; lastAnswer=index}
    messages.push({role:entry.role,text,...entry.shortened===true && {shortened:true}})
  }
  const limited=reply.limited===true || reply.entries.length>=100 || reply.entries.some(e=>e?.shortened)
  const turn=prompt ? {answer,prompt,pending:lastQuestion>lastAnswer} : {answer}
  return {turn,history:{messages,limited}}
}

export async function agentHistory(host,session,run=cli,archived=false) {
  if (!host || !/^[0-9a-f-]{8,}$/i.test(session || ''))
    return {history:{error:'identity',messages:[]}}
  try {
    const reply=await run(host,['agent','read','orca_session_id:'+session,'--limit','100'])
    return visibleTranscript(reply,session,archived)
  } catch {
    return {history:{error:'unavailable',messages:[]}}
  }
}

export async function agentTurn(host,session,run=cli,archived=false) {
  return (await agentHistory(host,session,run,archived)).turn || {}
}

// Replace the flattened preview at the end of a row's detail with the full
// message. Returns the original detail when nothing matches.
export function expandDetail(detail, full) {
  if (!detail || !full) return detail || ''
  const preview = detail.split('\n\n').at(-1)
  // The list preview can retain Markdown indentation after flattening newlines.
  // Normalize both sides for comparison only. Keep the original replacement boundary.
  const normalize = text => text.replace(/\s+/g,' ').trim()
  const prefix = normalize(preview)
  const flat = normalize(full)
  if (!prefix || !flat.startsWith(prefix)) return detail
  if (prefix.length<40 && (detail!==preview || prefix!==flat)) return detail
  return detail.slice(0,-preview.length)+full
}

// Refresh the newest page on events. An overlapping head in the same CLI
// scope can reuse the bounded tail until its independent expiry. Never treat
// an unavailable dispatch directory as a failed agent or Bot data source.
async function workerHistory(query,cache,id,quick) {
  const now=Date.now()
  const old=cache.get(id)
  if (old && ((quick && now-old.at<12000 && now<old.until) ||
      (!old.rows.length && old.warning && now<old.until))) return old
  const result={at:now,rows:[],scope:'',until:now+60000}
  const cursors=new Set()
  let cursor
  try {
    for (let page=0;page<8;page++) {
      const reply=await query('orchestration','worker-list','--full','--limit','100',...(cursor?['--cursor',cursor]:[]))
      const scope=JSON.stringify(reply?.scope || null)
      if (page && scope!==result.scope) throw Error('worker_scope_changed')
      result.scope=scope
      const raw=required(reply,'workers')
      const rows=localWorkers(raw)
      // On the execution host the resource is local, but its creator is
      // on another server. Never put these entries in the local graph.
      for (const w of raw) {
        if (typeof w.coordinatedFrom!=='string' || !w.coordinatedFrom.trim() || w.server || !w.taskId || !w.runId ||
            w.resource?.ownerDispatchId!==w.dispatchId || w.projection?.role!=='worker' ||
            w.projection?.host?.kind!=='local') continue
        const [record]=localWorkers([{...w,coordinatedFrom:null}])
        if (record?.endpoint?.startsWith('structured:') && record.endpoint.length>11)
          rows.push({...record,remote:true,releasedAt:w.resource.releaseCompletedAt})
      }
      result.rows.push(...rows)
      cursor=reply.nextCursor || reply.page?.nextCursor
      if (!cursor && reply.page?.hasMore) throw Error('invalid_cursor')
      if (!cursor) break
      if (typeof cursor!=='string' || cursors.has(cursor)) throw Error('invalid_cursor')
      cursors.add(cursor)
      if (!page && old && old.scope===scope && now<old.until && old.rows.length) {
        // The list is newest first. Keep only the suffix after a shared
        // boundary, with no duplicates when new dispatches shift a page.
        const last=rows.at(-1)
        const boundary=last ? old.rows.findIndex(w=>w.dispatch===last.dispatch && w.run===last.run && w.task===last.task) : -1
        if (boundary>=0) {
          const seen=new Set(rows.map(w=>w.dispatch))
          result.rows.push(...old.rows.slice(boundary+1).filter(w=>!seen.has(w.dispatch)))
          result.until=old.until
          result.warning=old.warning
          if (result.rows.length>800) {
            result.rows.length=800
            result.warning='worker_history_limit'
          }
          break
        }
      }
      if (page===7) result.warning='worker_history_limit'
    }
  } catch (error) {
    result.warning=error.message || 'worker_history_unavailable'
    // Retry a failed page after a short cooldown. Only this attempt's
    // verified prefix survives. A missing first page never hides any card.
    result.until=now+5000
  }
  if (result.rows.slice(100).some(w=>!['completed','failed'].includes(w.status)))
    result.until=Math.min(result.until,now+12000)
  cache.set(id,result)
  return result
}

// The execution host knows the worker session, the coordinator knows the
// creator. The CLI omits creator_orca_session_id on remote dispatches.
// Read only matching identifiers and titles, never briefs or message bodies.
export async function remoteCreators(workers, db=join(homedir(),'Library/Application Support/orca/orchestration.db')) {
  const ids=[...new Set(workers.map(w=>w.dispatch).filter(id=>/^ctx_[a-zA-Z0-9_-]{1,64}$/.test(id)))]
  if (!ids.length) return []
  const {stdout}=await promisify(execFile)('/usr/bin/sqlite3',['-init','/dev/null','-batch','-readonly','-json',db,
    "SELECT d.dispatch_id,d.task_id,d.environment_id,d.creator_orca_session_id,t.task_title FROM remote_dispatches d LEFT JOIN tasks t ON t.id=d.task_id AND t.run_id=d.run_id WHERE d.dispatch_id IN ('"+ids.join("','")+"')"],
    {timeout:1000,maxBuffer:1024*1024})
  return JSON.parse(stdout.trim() || '[]')
}

export function collector(orca, run = cli, creators=remoteCreators) {
  const cache = new Map()
  const identities = new Map()
  const histories = new Map()
  const enqueue = pool(3)
  return async function collect({quick=false,reloadDirectory=false}={}) {
    // A routine foreground tick needs live agent states, not a fan-out to
    // every Bot. Events, manual refresh and post-reply reads bypass this TTL.
    const taskTTL = quick ? 12000 : 0
    const directoryTTL = reloadDirectory ? 0 : 60000
    const problems = []
    const used = new Set()
    const failed = new Set()
    async function read(key, label, fetch, ttl = 0, scope) {
      used.add(key)
      const old = cache.get(key)
      if (old && Date.now() - old.at < ttl) return old.data
      try {
        const data = await fetch()
        cache.set(key, {at: Date.now(), data})
        return data
      } catch (error) {
        failed.add(key)
        problems.push({...scope, label, code: error.code || error.message, at: old?.at || null})
        return old?.data || []
      }
    }
    const [machines, spaces] = await Promise.all([
      read('hosts', '主机目录', async () => required(await run(null, ['host','list']), 'hosts'),taskTTL),
      read('workspace', '本机工作区', async () =>
        required(await orca.host.call('workspace.list', {includeStatus:true}), 'workspaces'))
    ])
    const hosts = await Promise.all(machines.filter(m => ['local','environment'].includes(m.kind))
      .map(async m => {
        const fallback = m.id === 'local' ? localHost : m.name
        if (m.id === 'local') {
          const name = typeof m.machineName === 'string' ? m.machineName.trim() : ''
          return {id:m.id, name:name || fallback}
        }
        const name = await read(m.id+'/name','主机名称',async ()=>{
          try {
            const status = await run(m.id, ['host','name'])
            return typeof status?.machineName === 'string' ? status.machineName.trim() : ''
          } catch {
            return ''
          }
        },taskTTL)
        return {id:m.id, name:name || fallback}
      }))
    if (!hosts.some(h => h.id === 'local')) hosts.unshift({id:'local', name:localHost})

    const data = await Promise.all(hosts.map(async host => {
      const id = host.id
      const query = (...args) => enqueue(() => run(id, args))
      const load = (part, label, fn, ttl) =>
        read(id + '/' + part, host.name + ' · ' + label, fn, ttl,
          {host:id,source:label,botSource:part.startsWith('items/')})
      const list = async (key, ...args) => required(await query(...args), key)
      const [bots, agents, trees, projects, history] = await Promise.all([
        load('bots', 'Bot 目录', async () => (await list('bots','bot','list')).filter(b => !b.server), directoryTTL),
        load('agents', 'Agent', () => list('agents','agent','list')),
        load('trees', '项目工作区', () => list('worktrees','worktree','list','--limit','500'), directoryTTL),
        id === 'local' ? [] : load('projects','项目', () => list('projects','project','list'), directoryTTL),
        workerHistory(query,histories,id,quick)
      ])
      const workers=history.rows.filter(w=>!w.remote)
      if (history.warning) problems.push({host:id,label:host.name+' · 派发关联',source:'派发关联',
        code:history.warning,at:null,relationsOnly:true})
      const staleItems=new Set()
      const groups = await Promise.all(bots.map(async bot => {
        const getItems = (closed) => pages(tail => query('bot','item','list','--bot',bot.id,
          ...(closed ? ['--status','done','--limit','16'] : ['--limit','100']),...tail),
          'items', page => closed && page.some(i => i.lastActivityAt < Date.now() - day))
        const [open, done] = await Promise.all([
          load('items/'+bot.id, bot.name, () => getItems(false),taskTTL),
          load('items/'+bot.id + '/done', bot.name + ' 完成记录', () => getItems(true),taskTTL)
        ])
        const group=[...done,...open]
        if (failed.has(id+'/items/'+bot.id) || failed.has(id+'/items/'+bot.id+'/done')) {
          for (const item of group) staleItems.add(item.uid)
        }
        return group
      }))
      const items = groups.flat()
      if (!identities.has(id)) identities.set(id,new Map())
      const stale=(!workers.length && !!history.warning) || failed.has(id+'/agents')
      // Start the shared identity deadline when the first CLI slot opens.
      // Earlier directory reads must not use up this host's entire budget.
      let deadline
      const lookup=(...args)=>enqueue(()=>{
        const started=performance.now()
        deadline ??= started+1500
        const remaining=Math.floor(deadline-started)
        return remaining>0 ? run(id,args,remaining) : null
      })
      const [relations,chats,times] = await Promise.all([
        stale ? [] : resolveCreators(lookup,workers,agents,items,identities.get(id),Date.now()),
        load('chatSubjects','会话标题',()=>chatSubjects(query,bots,agents,items,workers),taskTTL),
        load('scheduleTimes','排期',()=>scheduleTimes(query,items),taskTTL)
      ])
      const hostSpaces = spaces.filter(s => (s.hostId || 'local') === id || s.hostId === 'runtime:' + id)
      const hiddenSpaces = hostSpaces.filter(isBoardWorkspace).map(s=>({...s, hidden:true}))
      // The board's own workspace stays out of the visible directory but is
      // passed along as a hidden jump target for tasks that run inside it.
      const hiddenTrees = trees.filter(isBoardWorkspace).map(t=>({...t, hidden:true}))
      return {host, bots, items, chats, times, agents,
        trees:trees.filter(t=>!isBoardWorkspace(t)), hiddenTrees,
        projects, remoteWorkers:history.rows.filter(w=>w.remote), workers:relations, staleRelations:stale, staleItems, spaces:hostSpaces.filter(s=>!isBoardWorkspace(s)), hiddenSpaces}
    }))
    const remote=data.flatMap(d=>d.host.id==='local' ? [] : d.remoteWorkers)
    if (remote.length) {
      const owners=await creators(remote).catch(()=>{
        problems.push({host:'local',label:'跨主机派发关联',source:'派发关联',code:'remote_creator_unavailable',at:null,relationsOnly:true})
        return []
      })
      for (const d of data) d.remoteWorkers=d.remoteWorkers.map(w=>{
        const matches=owners.filter(o=>o.environment_id===d.host.id && o.dispatch_id===w.dispatch && o.task_id===w.task)
        const owner=matches.length===1 ? matches[0] : null
        return {...w,creator:owner?.creator_orca_session_id,title:owner?.task_title}
      })
    }
    for (const id of identities.keys()) if (!hosts.some(h=>h.id===id)) { identities.delete(id); histories.delete(id) }
    for (const key of cache.keys()) if (!used.has(key)) cache.delete(key)
    return {data, problems}
  }
}
