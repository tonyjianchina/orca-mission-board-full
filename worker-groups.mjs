import {createHash} from 'node:crypto'
import {agentText,questionNote,specificTitle} from './card-text.mjs'

const text = value => typeof value==='string' ? value.trim() : ''
const sessionOf = w => w?.endpoint?.startsWith('structured:') ? w.endpoint.slice(11) : ''
const refs = link => [link.ref,link.latest].filter(Boolean)
const dispatches = item => (item.links || []).filter(link=>link.kind==='dispatch' && link.ref && (!link.host || link.host==='local'))

// worker-list can mix a host's own rows with server observations and can
// include a previous owner of a reused terminal. Never join across servers.
export function localWorkers(rows) {
  const workers = []
  for (const w of rows) {
    const p=w.projection, r=w.resource
    if (w.server || w.coordinatedFrom || !w.dispatchId ||
        (p?.taskId && p.taskId!==w.taskId) || (p?.runId && p.runId!==w.runId) ||
        (p?.host && (p.host.kind!=='local' || p.host.id!=='local')) ||
        (p?.dispatchId && p.dispatchId!==w.dispatchId) ||
        (r?.ownerDispatchId && r.ownerDispatchId!==w.dispatchId)) continue
    workers.push({dispatch:w.dispatchId,task:w.taskId,run:w.runId,
      endpoint:text(r?.endpointIncarnation),prior:(r?.priorOwnerDispatchIds || []).filter(Boolean),
      state:w.workerState,status:w.dispatchStatus,workspaceId:r?.worktreeId || p?.workspace?.id})
  }
  return workers
}

// Only query dispatches for visible, otherwise unlinked conversations. The
// reply also contains private fields. Project to IDs before caching anything.
export async function resolveCreators(query,workers,agents,items,cache,now) {
  const visible=new Set(agents.filter(a=>a.kind==='chat' && (a.state!=='done' || a.updatedAt>=now-86400000)).map(a=>a.orcaSessionId))
  const links=items.flatMap(dispatches)
  const linked=new Set(links.flatMap(refs))
  const heads=new Set(links.map(l=>l.latest).filter(Boolean))
  const records=new Map(workers.map(w=>[w.dispatch,w]))
  const sessions=new Map()
  for (const w of workers) index(sessions,sessionOf(w),w.dispatch)
  let pending=workers.filter(w=>w.task && w.run && sessionOf(w) && visible.has(sessionOf(w)) &&
    (!linked.has(w.dispatch) || (heads.has(w.dispatch) && [...sessions.get(sessionOf(w))].some(id=>!linked.has(id)))))
  // Check blocked/waiting sessions first. Within each priority, give
  // each conversation a turn before working through its older dispatches.
  const attention=new Set(agents.filter(a=>a.kind==='chat' && ['blocked','waiting'].includes(a.state)).map(a=>a.orcaSessionId))
  const first=new Map()
  for (const w of pending) if (!first.has(w.endpoint)) first.set(w.endpoint,w)
  const priority=w=>(attention.has(sessionOf(w))?0:2)+(first.get(w.endpoint)===w?0:1)
  pending.sort((a,b)=>priority(a)-priority(b))
  const result=new Map(), requests=new Map()
  // A task lookup returns only the newest dispatch. Share that one lookup
  // across retries, but apply its data only to the exact verified dispatch.
  const initialLimit=32, chainReserve=16
  let limit=initialLimit
  async function resolve(w) {
    const old=cache.get(w.dispatch)
    if (old && old.until>now && old.endpoint===w.endpoint && old.task===w.task && old.run===w.run) {
      result.set(w.dispatch,old)
      return
    }
    if (!requests.has(w.task)) {
      if (requests.size>=limit) return
      requests.set(w.task,Promise.resolve().then(()=>query('orchestration','dispatch-show','--task',w.task)))
    }
    let identity
    try {
      const reply=await requests.get(w.task)
      if (reply===null) return // Never negative-cache a request that did not start.
      const d=reply.dispatch
      const scope=typeof d?.host_scope==='string' ? JSON.parse(d.host_scope) : d?.host_scope
      if (scope?.kind==='local' && scope.hostId==='local' && d.id===w.dispatch &&
          d.task_id===w.task && d.run_id===w.run && d.assignee_orca_session_id===sessionOf(w)) {
        identity={creator:text(d.creator_orca_session_id),origin:text(d.origin_ref),
          previous:text(d.follow_up_of_dispatch_id),retry:text(d.retry_of_dispatch_id),
          parentDispatch:text(d.creator_dispatch_id)}
      }
    } catch { /* Missing or scoped records leave a standalone card. */ }
    result.set(w.dispatch,{identity,endpoint:w.endpoint,task:w.task,run:w.run,until:now+(identity?300000:15000)})
  }
  // Reserve up to 16 extra lookups for exact predecessors of verified
  // dispatches only. A predecessor can have lost its resource or have
  // been beyond the initial budget. Never follow terminal ownership.
  while (pending.length) {
    await Promise.all(pending.map(resolve))
    limit=initialLimit+chainReserve
    const candidates=new Map()
    for (const w of pending) {
      const d=result.get(w.dispatch)?.identity
      const prior=records.get(d?.previous)
      if (!prior?.task || prior.run!==w.run || result.has(prior.dispatch)) continue
      if (prior.endpoint && (prior.endpoint!==w.endpoint || linked.has(prior.dispatch))) continue
      index(candidates,prior.dispatch,w.endpoint)
    }
    pending=[]
    for (const [id,endpoints] of candidates) {
      const endpoint=only(endpoints)
      if (endpoint) pending.push({...records.get(id),endpoint})
    }
  }
  cache.clear()
  for (const [id,entry] of result) cache.set(id,entry)
  return workers.map(w=>{
    const match=result.get(w.dispatch)
    return match?.identity ? {...w,endpoint:match.endpoint,...match.identity} : w
  })
}

function workerState(w,link,agent) {
  const state=w?.state || link?.state
  if (state==='stopped' || state==='abandoned' || state==='cancelled' || state==='canceled' || ['canceled','cancelled'].includes(w?.status)) return 'stopped'
  if (state==='failed' || w?.status==='failed') return 'failed'
  if (state==='succeeded' || state==='completed' || w?.status==='completed') return 'done'
  if (['waiting','blocked'].includes(agent?.state)) return 'needs'
  if (['working','starting','ready'].includes(state) || w?.status==='dispatched' ||
      agent?.state==='working') return 'running'
  return agent?.state==='done' ? 'done' : 'unknown'
}

function index(map,key,value) {
  if (!key) return
  if (!map.has(key)) map.set(key,new Set())
  map.get(key).add(value)
}
const only = set => set?.size===1 ? [...set][0] : undefined
const settled = lane => ['done','failed','stopped'].includes(lane)

// Several independent dispatches can address a single worker. Their
// outcomes are unordered. Choose a stable label without guessing recency.
function results(entries,live) {
  const rank={running:0,unknown:1,failed:2,stopped:3,done:4}
  const outcomes=entries.map(({w,link})=>workerState(w,link,live)).sort((a,b)=>rank[a]-rank[b])
  const dispatchIds=entries.map(e=>e.w.dispatch).sort()
  return {...entries.find(({w})=>w.dispatch===dispatchIds[0]),outcomes,dispatchIds}
}

// Build a graph *after* normal Bot/chat deduplication and visibility checks.
// Missing, conflicting and cyclic edges must never remove a conversation.
export function foldWorkers(source,rows) {
  const {items,workers,host,agents}=source
  const byItem=new Map(rows.filter(r=>r.uid).map(r=>[r.uid,r]))
  const bySession=new Map(), links=new Map(), endpoints=new Map(), owners=new Map()
  const locations=new Map(), conflicts=new Set()
  for (const a of agents) {
    if (!a.orcaSessionId || a.kind!=='chat') continue
    index(locations,a.orcaSessionId,a.worktreeId)
    if (a.hostId && !['local',host.id,'runtime:'+host.id].includes(a.hostId)) index(locations,a.orcaSessionId,false)
  }
  for (const row of rows) index(bySession,row.session,row)
  for (const item of items) {
    if (byItem.get(item.uid)?.botId!==item.owner?.botId) byItem.delete(item.uid)
  }
  for (const item of new Map(items.map(i=>[i.uid,i])).values()) {
    const parent=source.staleItems?.has(item.uid) ? undefined : byItem.get(item.uid)
    for (const link of dispatches(item)) {
      for (const id of refs(link)) {
        index(owners,id,parent)
        // A duplicate bare ref must not erase the explicit continuation.
        const prior=links.get(id)
        if (prior?.latest && link.latest && (prior.ref!==link.ref || prior.latest!==link.latest)) conflicts.add(id)
        if (!prior?.latest || link.latest) links.set(id,link)
      }
    }
  }
  const records=new Map()
  for (const w of workers) {
    if (!w.dispatch) continue
    const prior=records.get(w.dispatch)
    if (prior && (prior.task!==w.task || prior.run!==w.run)) conflicts.add(w.dispatch)
    const session=sessionOf(w)
    if (session) index(endpoints,w.dispatch,session)
    records.set(w.dispatch,w)
  }
  // A link is evidence for this item only. Reject contradictory endpoints
  // or runs even when no conversation is currently open.
  function owner(link) {
    const parent=only(owners.get(link.ref))
    const first=records.get(link.ref), last=records.get(link.latest || link.ref)
    if (!parent || refs(link).some(id=>only(owners.get(id))!==parent ||
        conflicts.has(id) || endpoints.get(id)?.size>1)) return
    if (first?.run && last?.run && first.run!==last.run) return
    if (sessionOf(first) && sessionOf(last) && sessionOf(first)!==sessionOf(last)) return
    if ([first,last].some(w=>w?.origin?.startsWith('bot-item:') && w.origin!=='bot-item:'+parent.uid)) return
    return parent
  }
  // Keep item progress separate from permission to fold or open a session.
  // A first/latest pair survives both missing intermediate steps and the
  // disappearance of an Agent. Group by parent and stable identity only.
  const linked=new Map(), unresolved=new Set(), progress=new Map(), detailsOnly=[]
  for (const link of new Set(links.values())) {
    const parent=owner(link)
    const dispatch=link.latest || link.ref
    const w=records.get(dispatch) || {dispatch}
    const first=sessionOf(records.get(link.ref)), head=sessionOf(w)
    // An older, still visible step cannot stand in for a missing head.
    if (!head || !parent) {
      for (const id of refs(link)) for (const session of endpoints.get(id) || []) unresolved.add(session)
    }
    if (!parent) continue
    linked.set(link,parent)
    const session=head || first
    if (!session) detailsOnly.push({w,parent,link})
    else if (parent.session!==session) {
      if (!progress.has(session)) progress.set(session,new Map())
      index(progress.get(session),parent,{w,parent,link})
    }
  }
  const replaced=new Set()
  for (const w of records.values()) {
    // Prior terminal ownership alone cannot prove a follow-up.
    const prior=records.get(w.previous || w.retry)
    if (!prior || prior===w || !sessionOf(w) || sessionOf(prior)!==sessionOf(w) || prior.run!==w.run) continue
    if (w.retry && (!w.run || !w.task || prior.task!==w.task)) continue
    const old=only(owners.get(prior.dispatch))
    if (owners.has(prior.dispatch) && (!old || (old!==only(owners.get(w.dispatch)) &&
        w.origin!=='bot-item:'+old.uid))) continue
    if (w.origin && prior.origin && w.origin!==prior.origin) continue
    if (w.creator && prior.creator && w.creator!==prior.creator) continue
    replaced.add(prior.dispatch)
  }
  const candidates=new Map()
  for (const w of records.values()) {
    if (replaced.has(w.dispatch)) continue
    const session=sessionOf(w)
    const link=links.get(w.dispatch)
    let parent=linked.get(link)
    if (link?.latest && link.latest!==w.dispatch) continue
    if (!link && w.origin?.startsWith('bot-item:')) {
      const uid=w.origin.slice(9)
      if (!source.staleItems?.has(uid)) parent=byItem.get(uid)
    }
    if (!link && !w.origin && w.creator) {
      // A creator identifies a chat, not one of several items in that chat.
      const creator=only(bySession.get(w.creator))
      if (creator && !creator.uid && (!w.parentDispatch || only(endpoints.get(w.parentDispatch))===w.creator))
        parent=creator
    }
    if (session && endpoints.get(w.dispatch)?.size===1) index(candidates,session,{w,parent,link})
  }

  const edges=new Map(), folded=new Set()
  for (const [session,group] of candidates) {
    const row=only(bySession.get(session))
    if (bySession.has(session) && (!row || row.uid)) continue
    if (unresolved.has(session) || locations.get(session)?.size>1 || locations.get(session)?.has(false)) continue
    const parent=only(new Set([...group].map(x=>x.parent)))
    if (!parent || parent===row || locations.get(parent.session)?.has(false)) continue
    const live=agents.find(a=>a.orcaSessionId===session && (!row || a.updatedAt===row.at) && a.kind==='chat')
    if (row && !live) continue
    const active=[...group].filter(({w,link})=>!settled(workerState(w,link,live)))
    // A new turn in a previously settled worker tab is not proof of a new dispatch.
    if (!active.length && live && live.state!=='done') continue
    // A Bot dispatch link contains the first and latest dispatch IDs, not
    // intermediate follow-ups. Prefer its explicit head only when the other
    // settled steps trace back to the same link on this exact session.
    let current=active.length ? only(new Set(active)) : only(group)
    if (!current && !active.length) {
      const head=only(new Set([...group].filter(({w,link})=>link?.latest===w.dispatch)))
      if (head && [...group].every(({w})=>{
        const visited=new Set()
        while (w && !visited.has(w.dispatch)) {
          if (w.run!==head.w.run || (sessionOf(w) && sessionOf(w)!==session)) return false
          if (!sessionOf(w) && w.dispatch!==head.link.ref) return false
          if (w.dispatch===head.w.dispatch || w.dispatch===head.link.ref) return true
          visited.add(w.dispatch)
          w=records.get(w.previous)
        }
        return false
      })) current=head
    }
    // Independent tasks may reuse one chat. Keep one entry for that
    // conversation and show all outcomes, never infer chronology.
    if (!current && !active.length) {
      const entries=[...group]
      if (!entries.every(({w})=>w.run && !w.previous && !w.retry &&
          (w.creator===parent.session || (parent.uid && w.origin==='bot-item:'+parent.uid)))) continue
      if (new Set(entries.map(({w})=>w.run)).size!==entries.length &&
          !entries.every(({w})=>w.previous==='' && w.retry==='')) continue
      if (entries.some(({w})=>w.workspaceId && live?.worktreeId && w.workspaceId!==live.worktreeId)) continue
      current=results(entries,live)
    }
    if (!current) continue
    const {w}=current
    if (live?.worktreeId && w.workspaceId && live.worktreeId!==w.workspaceId) continue
    edges.set(session,{...current,parent,live,row,session})
  }

  // A verified live edge always wins. The remaining links supply only
  // their own dispatch titles and states, never a live action or a reply.
  for (const [session,parents] of progress) {
    for (const [parent,entries] of parents) {
      if (edges.get(session)?.parent===parent) continue
      const active=[...entries].filter(({w,link})=>!settled(workerState(w,link)))
      const current=only(entries) || only(new Set(active)) || results([...entries])
      const {w,link}=current
      // An archived receipt is keyed by host and session. Suppress only
      // its duplicate card, never the receipt or an open conversation.
      const first=records.get(link.ref)
      const archived=link.latest && !unresolved.has(session) && parents.size===1 &&
        !locations.has(session) && !bySession.has(session) &&
        w.run && w.task && first?.task && w.run===first.run && sessionOf(first)===session && sessionOf(w)===session &&
        (!first.workspaceId || !w.workspaceId || first.workspaceId===w.workspaceId) &&
        [...(candidates.get(session) || [])].every(e=>e.w.task && e.w.run===w.run && settled(workerState(e.w,e.link)) &&
          (!e.w.workspaceId || !w.workspaceId || w.workspaceId===e.w.workspaceId) &&
          !conflicts.has(e.w.dispatch) &&
          (e.parent===parent || (!e.link && !e.parent && !e.w.origin && !e.w.creator)))
      detailsOnly.push(archived ? {...current,session} : current)
    }
  }

  const emitted=new Set()
  for (const edge of [...edges.values(),...detailsOnly]) {
    const {w,link,live,row,session}=edge
    let {parent}=edge
    const seen=new Set([session])
    while (edges.has(parent.session) && !seen.has(parent.session)) {
      seen.add(parent.session)
      parent=edges.get(parent.session).parent
    }
    if (parent.session && seen.has(parent.session)) continue
    const lane=edge.outcomes?.[0] || workerState(w,link,live)
    const jump=live?.worktreeId ? {kind:'session',id:live.worktreeId,session} : null
    const key=createHash('sha256').update(JSON.stringify([host.id,parent.id,parent.session,parent.source,parent.botId,
      edge.dispatchIds || w.dispatch,w.task,w.run,session,jump?.id])).digest('hex')
    if (emitted.has(key)) continue
    emitted.add(key)
    parent.children ??= []
    parent.children.push({key,dispatchIds:edge.dispatchIds || [w.dispatch],title:text(live?.title) ? live.title : text(link?.title),workspace:live?.workspace || '',
      lane,jump,...(edge.outcomes ? {outcomes:edge.outcomes} : {}),preview:lane==='needs' ? questionNote(live?.lastAssistantMessage) : ''})
    if (live && parent.lane==='running' && lane==='running' && (!parent.noteAt || parent.noteAt<live.updatedAt)) {
      const note=agentText(live,live.workspace).note
      const action=specificTitle(note || live.title,parent.title,parent.context,live.workspace,live.agent)
      if (action) { parent.note=action; parent.noteAt=live.updatedAt }
    }
    if (row) folded.add(row.id)
    else if (session) folded.add(host.id+'/agent/'+session)
    if (lane==='needs') {
      parent.agentNeedsAction=true
      if (parent.lane!=='needs') {
        parent.workerOverride=parent.lane
        parent.note=''
        parent.lane='needs'
        parent.canReply=false
        parent.hint='Agent 待处理'
      }
    }
  }
  return folded
}

// A list index from a previous snapshot may now point at another person.
// Run after restoring unread summaries. A peer-created resource proves
// task ownership even when the coordinator's feed has not arrived yet.
// A display name (including coordinatedFrom) is never a parent key.
export function foldRemoteWorkers(data,rows,now) {
  const byId=new Map(rows.map(r=>[r.id,r]))
  const local=data.find(d=>d.host.id==='local')
  const hidden=new Set()
  for (const source of data) {
    const host=source.host.id
    if (source.staleRelations || !source.remoteWorkers?.length) continue
    const sessions=new Map()
    for (const w of source.remoteWorkers) index(sessions,sessionOf(w),w)
    for (const [session,group] of sessions) {
      const active=[...group].filter(w=>!settled(workerState(w)))
      const w=active.length ? only(new Set(active)) : only(group)
      if (!w || source.workers?.some(other=>sessionOf(other)===session)) continue
      const id=host+'/agent/'+session
      const row=byId.get(id)
      const places=source.agents.filter(a=>a.orcaSessionId===session)
      const live=places[0]
      if (places.length>1 || (live && (live.kind!=='chat' || !row ||
          (live.hostId && !['local',host,'runtime:'+host].includes(live.hostId)) ||
          (w.workspaceId && live.worktreeId!==w.workspaceId))) ||
          row?.children?.length || row?.conversation?.ambiguous) continue
      // An independent turn after release no longer belongs to this dispatch.
      const stamp=text(w.releasedAt)
      const released=Date.parse(stamp.includes(' ') ? stamp.replace(' ','T')+'Z' : stamp)
      if (!row && (!w.title || released<now-86400000)) continue
      if (!active.length && ((live && live.state!=='done') ||
          (Number.isFinite(released) && row?.at>=released+1000))) continue
      const lane=workerState(w,null,live)
      let parent
      if (host!=='local' && local && !local.staleRelations && w.creator) {
        const owners=rows.filter(r=>r.host==='local' &&
          (r.session===w.creator || r.id==='local/agent/'+w.creator) && !r.conversation?.ambiguous)
        const linked=owners.filter(r=>r.uid && !local.staleItems?.has(r.uid) &&
          local.items.some(i=>i.uid===r.uid && i.links?.some(l=>l.kind==='dispatch' &&
            (l.ref===w.dispatch || l.latest===w.dispatch) && (!l.host || l.host==='local' || l.host===host))))
        if (linked.length===1) parent=linked[0]
        else if (owners.length===1 && !owners[0].uid) parent=owners[0]
      }
      // Never discard an actionable prompt without an exact route to it.
      const jump=live?.worktreeId ? {kind:'session',id:live.worktreeId,session} : null
      if (lane==='needs' && (!parent || !jump)) continue
      if (row) hidden.add(id)
      if (!parent) continue
      parent.children ??= []
      const prior=parent.children.find(c=>c.dispatchIds?.includes(w.dispatch) && !c.jump)
      const key=createHash('sha256').update(JSON.stringify([host,parent.id,w.dispatch,w.task,w.run,session,jump?.id])).digest('hex')
      const child={key,host,jump,lane,title:row?.title || prior?.title || w.title || '',
        workspace:live?.workspace || '',preview:lane==='needs' ? questionNote(live.lastAssistantMessage) : ''}
      if (prior) Object.assign(prior,child)
      else parent.children.push(child)
      if (lane==='needs') {
        parent.agentNeedsAction=true
        if (parent.lane!=='needs') {
          parent.workerOverride=parent.lane
          Object.assign(parent,{lane:'needs',note:'',canReply:false,hint:'Agent 待处理'})
        }
      }
    }
  }
  return hidden
}

export function workerIndex(task,input) {
  if (input.child!=null) throw Error('工作者已变化，请刷新后重试')
  if (!Object.hasOwn(input,'workerKey')) return null
  if (!input.workerKey) throw Error('工作者已变化，请刷新后重试')
  const index=task.children?.findIndex(c=>c.key===input.workerKey && c.jump?.session) ?? -1
  if (index<0) throw Error('工作者已变化，请刷新后重试')
  return index
}
