import {createHash,randomUUID} from 'node:crypto'
import {day} from './sources.mjs'

// A request to acknowledge is valid for one observed completion only. Never
// replay requests after a restart or use the workspace-wide read operation.
export function readBridge() {
  const observed = new Map()
  const requested = new Map()
  function accept(rows, turns, now = Date.now(), rounds = {}) {
    const changes = []
    const acknowledge = []
    if (!Array.isArray(turns)) return {changes,acknowledge}
    const targets = new Map()
    for (const row of rows) {
      if (row.lane !== 'done' || !row.native) continue
      const key = row.native.key
      targets.set(key, targets.has(key) ? null : row)
    }
    for (const [key,intent] of requested) {
      if (intent.expires < now || targets.get(key)?.native.at !== intent.at) requested.delete(key)
    }
    for (const turn of turns) {
      if (!Array.isArray(turn)) continue
      const [key, at, start, unread, manual=false] = turn
      const row = targets.get(key)
      if (!row || row.native.at !== at || !Number.isSafeInteger(start) || start <= 0 ||
          !Number.isSafeInteger(at) || typeof unread !== 'boolean' || typeof manual !== 'boolean' ||
          (manual && !unread)) continue
      const round = rounds[row.id]
      if (round && (start<=round.floor || start<round.start)) continue
      const intent = requested.get(key)
      if (intent && intent.start === start && intent.id===row.id && intent.resultAt===row.at &&
          intent.roundId===row.roundId && intent.manual===manual && unread) {
        acknowledge.push(key)
        continue
      }
      requested.delete(key)
      // Always compare with the durable snapshot in the worker. If a write
      // failed or the host declined an acknowledgement, the next poll heals it.
      changes.push({row,read:!unread,start,manual})
      observed.set(key,{id:row.id,roundId:row.roundId,resultAt:row.at,start,at,unread,manual,seen:now})
    }
    for (const [key,last] of observed) {
      if (!targets.has(key) || now-last.seen > 60000) observed.delete(key)
    }
    return {changes,acknowledge}
  }

  function request(rows, now = Date.now()) {
    for (const row of rows) {
      if (!row.native) continue
      const {key,at} = row.native
      const last = observed.get(key)
      if (last?.unread && last.at === at && last.id === row.id && last.roundId===row.roundId &&
          last.resultAt === row.at && now-last.seen <= 30000) {
        requested.set(key,{id:row.id,roundId:row.roundId,resultAt:row.at,at,start:last.start,manual:last.manual,expires:now+30000})
      }
    }
  }
  function sync(board,state,input,status,now=Date.now()) {
    if (!status.active || !status.capabilities?.readSync || !status.bridgeGen || input.generation!==status.bridgeGen ||
        !board || !state || now-board.at>90000) return {changes:[],acknowledge:[]}
    const {changes,acknowledge}=accept(board.rows,input.turns,now,state.rounds)
    const updates=changes.filter(({row,read,start,manual})=>{
      const round=state.rounds[row.id]
      return start!==round.start || ((manual || !round.confirmed) && (state.seen[row.id]===row.at)!==read)
    })
    return {changes:updates,acknowledge}
  }
  return {accept,request,sync}
}

// A timestamp is still used for old readers and for validating replies.
// Only evidence of another completion invalidates an existing read.
function completion(row, prior, change, since, seenAt, archived) {
  const {at,closedAt,resultHash} = row
  const start = change?.start
  // A Bot can reassign an item without changing its title, timestamp or
  // summary. Keep only digests. An archived entry may lose its live pane.
  const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const address=row.session && digest([row.host,row.session,row.jump?.bot])
  const pane=row.conversation?.paneKey && digest(row.conversation.paneKey)
  const moved=(address && prior?.address && address!==prior.address) ||
    (pane && prior?.pane && pane!==prior.pane)
  const fresh = prior && (moved || !prior.id ||
    (closedAt && prior.closedAt && closedAt!==prior.closedAt) ||
    (resultHash && prior.hash && resultHash!==prior.hash) ||
    (start && prior.start && start>prior.start))
  // Before 1.7 the receipt key used the completion timestamp. Adopt that
  // exact key only when a stored result matches on the first observation.
  // Subsequent rounds always get a new key, even at the same timestamp.
  const legacy = !prior && Number.isSafeInteger(at) && at>0 && (seenAt===at || archived?.at===at)
  const round = !prior || fresh
    ? {id:legacy ? at : randomUUID(),floor:moved ? 0 : prior?.start || prior?.floor || 0}
    : {...prior}
  round.at = at
  if (address) round.address=address
  if (pane) round.pane=pane
  if (closedAt) round.closedAt = closedAt
  if (row.completedChat) round.chat = row.completedChat
  if (resultHash) round.hash = resultHash
  // Legacy seen entries and the initial quiet baseline are not explicit
  // acknowledgements. The native bridge can still restore their unread state.
  let read = !fresh && (seenAt!==undefined || (!prior && !archived && at<since))
  if (start && start>round.floor && (!round.start || start>=round.start)) {
    round.start = start
    if (change.manual && !change.read) delete round.confirmed
    if (!round.confirmed) read = change.read
  } else if (change && !start) {
    read = change.read
    round.confirmed = read
  }
  return {round,read}
}

export function sameCompletion(row,target) {
  return row.id===target.id && row.lane==='done' && !!row.roundId && row.roundId===target.roundId
}

// Store the card summary for unread results that may disappear from the
// 24-hour query. Never archive reply destinations, chat history or actions.
export function completionState(board, previous, changes = []) {
  const seen = {...previous.seen}
  const inbox = {...previous.inbox}
  // Preserve the receipt, but don't resurrect a verified peer worker when
  // its dispatch ages out of the directory. Live new turns take precedence.
  for (const id of board.remoteFolded || []) {
    if (inbox[id]) inbox[id]={...inbox[id],remoteWorker:true}
  }
  const rounds = {...previous.rounds}
  const since = previous.since ?? board.at
  const changed = new Map(changes.map(c=>[c.row.id,c]))
  const present = new Set()
  for (const row of board.rows) {
    const {id,host,lane,at,title,source,owner,note,number} = row
    present.add(id)
    // Temporary worker attention does not invalidate the owner's completion.
    if (row.workerOverride==='done') continue
    if (lane!=='done') {
      // Absence (including an offline host) is not a transition. Only an
      // observed active task can end the prior round without a new result.
      if (lane!=='quiet' && (rounds[id]?.id || inbox[id] || seen[id]!==undefined)) {
        const prior = rounds[id]
        rounds[id] = {at:board.at,floor:prior?.start || prior?.floor || 0,
          ...(row.followUp && prior ? {chat:prior.chat,closedAt:prior.closedAt} : {})}
        delete seen[id]
      }
      delete inbox[id]
      continue
    }
    const {round,read} = completion(row,rounds[id],changed.get(id),since,seen[id],inbox[id])
    rounds[id] = round
    if (read) {
      seen[id] = at
      delete inbox[id]
    } else {
      delete seen[id]
      inbox[id] = {id,host,lane,at,title,source,owner:owner || '',
        ...(row.botId ? {botId:row.botId} : {}),
        ...(row.home ? {home:true} : {}),
        note:note?.slice(0,500) || '',number:number ?? null}
    }
  }
  for (const id of new Set([...Object.keys(seen),...Object.keys(rounds)])) {
    if (!present.has(id) && !inbox[id] && (rounds[id]?.at ?? seen[id]) < board.at-day) {
      delete seen[id]
      delete rounds[id]
    }
  }
  return {since,seen,inbox,rounds}
}
