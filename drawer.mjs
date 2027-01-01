import {randomUUID} from 'node:crypto'
import {agentHistory,cli} from './sources.mjs'
import {checkDestination,sameChatPlace,sessionTarget} from './actions.mjs'
import {conversationKey} from './model.mjs'
import {taskDataReady,taskDataIssue} from './panel/health.js'
import {taskDescription} from './task-files.mjs'

const refused=(verification='location')=>({verification,history:{error:'identity',messages:[]},readOnly:true})

// A session name is never an address. Compare the host-scoped list row
// with agent show and, for Bot items, the actual item and owner.
export async function conversation(row,ready,run=cli) {
  const session=row.archived ? row.jump?.session : row.session
  if (!session || row.archived && row.id!==row.host+'/agent/'+session) return {}
  if (!ready) return refused('host')
  if (row.conversation?.ambiguous) return refused('ambiguous')
  if (!row.host ||
      row.jump?.session && row.jump.session!==session) return refused()
  let target,verified=false,place
  const handle='orca_session_id:'+session
  if (row.canReply || row.followUp) {
    try {
      place=await checkDestination(row,handle,run,{view:true})
      if (place && !sameChatPlace(row,place)) return refused()
      const address=sessionTarget(row,place)
      if (address && row.canReply) target={...address,worktree:row.jump.id,agent:place.agent}
      // A verified item can still answer via its own Bot chat. Never invent
      // a native tab when agent show has no place.
      verified=row.canReply && (!!target || !!row.number && !place)
    } catch (error) {
      return refused(error?.verification || (error?.code==='stale_chat'?'location':'lookup'))
    }
  }
  const {history,turn}=await agentHistory(row.host,session,run,row.archived)
  if (history.error==='identity') return refused('identity')
  // The CLI reports the durable ID even across /clear. Do not publish
  // messages or a ticket if the live destination changed during the read.
  if (place) {
    try {
      const now=await run(row.host,['agent','show',handle])
      if (now.places?.length>1) return refused('ambiguous')
      if (now.kind!=='chat' || now.orcaSessionId!==session || !Array.isArray(now.places) ||
          now.places.length!==1 || !sameChatPlace(row,now.places[0])) return refused()
    } catch { return refused('lookup') }
  }
  return {history,turn,target,readOnly:!verified}
}

// SDK replies have a 1 MiB limit. Budget the actual JSON, including
// duplicated summary fields and escaped multibyte content. Preserve the
// newest contiguous slice and keep a visible route to the full transcript.
export function fitDetail(data) {
  const bytes=value=>Buffer.byteLength(JSON.stringify(value))
  const budget=960*1024
  if (bytes(data)<=budget) return data
  const history=data.history && {...data.history,messages:[],limited:true}
  const result={...data,history}
  function clipped(text,max) {
    if (!text || bytes(text)<=max) return text
    let first=0,last=text.length
    while (first+1<last) {
      const mid=(first+last)>>>1
      if (bytes(text.slice(0,mid)+'…')<=max) first=mid
      else last=mid
    }
    return text.slice(0,first).replace(/[\uD800-\uDBFF]$/,'')+'…'
  }
  if (bytes(result)>budget/2) {
    result.original=clipped(data.original,128*1024)
    result.detail=clipped(data.detail,192*1024)
    result.criteria=clipped(data.criteria,64*1024)
    result.context=clipped(data.context,128*1024)
  }
  let room=budget-bytes(result)
  // Do not shorten or reorder decisions, links and execution identifiers.
  // A response too large even without history must never be actionable.
  if (room<0) throw Error('任务详情过长，请打开原会话查看')
  for (let i=(data.history?.messages?.length || 0)-1;i>=0;i--) {
    const entry=data.history.messages[i],size=bytes(entry)+1
    if (room<size) {
      if (!history.messages.length && room>128)
        history.messages.push({...entry,text:clipped(entry.text,room-100),shortened:true})
      break
    }
    history.messages.unshift(entry)
    room-=size
  }
  return result
}

const phases=new Set(['unavailable','missing','ambiguous','invalid','close',
  'previous','next','previousGroup','nextGroup','search','suspended','renew','unowned','recheck'])
const editor=p=>p?.surface==='editor' && p.contributionId==='wide' && !!p.id
const changed=()=>Error('会话标识已变化，请刷新')
const trusted=s=>s?.active && s.qualified && !s.disabled && !s.busy &&
  s.capabilities?.navigationBridge && s.capabilities?.nativeChatProbe===1 && s.capabilities.nativeChatEmbed===true &&
  !!s.installEventId && /^[a-f\d]{12}$/.test(s.bridgeGen)

// One replaceable grant per public panel ID (unique to the window and
// contribution). A guest can name only its own opaque grant, never a target.
// The ordinary reply/model handlers also need the latest verified detail.
export function drawerBridge(orca,rail,getBoard,run=cli,confirmed=()=>false) {
  const grants=new Map()
  function remove(id) {
    clearTimeout(grants.get(id)?.timer)
    grants.delete(id)
  }
  function retain(id) {
    const grant=grants.get(id)
    if (!grant) return
    clearTimeout(grant.timer)
    grant.timer=setTimeout(()=>remove(id),120000)
    grant.timer.unref?.()
  }
  function current(grant,panel) {
    const board=getBoard()
    const row=board?.rows.find(r=>r.id===grant.id)
    return grants.get(panel.id)===grant && row?.canReply && grant.allowed &&
      conversationKey(row)===grant.key && !row.conversation?.ambiguous &&
      taskDataReady(board,row.host) && row
  }
  // A question changes independently of the chat. The native lease can
  // survive a new decision, but a board action requires its own fresh grant.
  function valid(grant,panel) {
    const row=current(grant,panel)
    return !!row && row.conversation?.agent===grant.agent
  }
  function reconcile() {
    for (const [id,grant] of grants) {
      if (!grant.allowed || valid(grant,{id})) continue
      const phase=current(grant,{id})?'recheck':'invalid'
      grant.allowed=false
      if (grant.shown) orca.panels.post('drawer-state',{ticket:grant.ticket,cycle:grant.cycle,phase},{panel:id})
      grant.shown=false
    }
  }
  function authorize(row,input,panel) {
    const grant=grants.get(panel.id)
    const latest=grant && current(grant,panel)
    if (!grant?.access || input.access!==grant.access || row.id!==grant.id ||
        grant.key!==input.conversationKey || conversationKey(row)!==grant.key ||
        !latest || latest.conversation?.agent!==grant.agent || latest.question?.revision!==grant.revision ||
        latest.at!==grant.at || latest.version!==grant.version || latest.roundId!==grant.roundId ||
        row.conversation?.agent!==grant.agent || row.question?.revision!==grant.revision) throw changed()
  }
  async function load(row,input,panel) {
    const key=conversationKey(row)
    if (!panel?.id || (input.conversationKey??null)!==key) throw changed()
    const previous=grants.get(panel.id)
    // A late refresh of A must never clear a more recent B or reopened A.
    if (input.resume && (input.resume!==previous?.ticket || input.access!==previous.access ||
        previous.id!==row.id || previous.key!==key || !valid(previous,panel))) throw changed()
    const grant=input.resume ? previous : {id:row.id,key,cycle:0}
    const request=grant.request={}
    if (!input.resume) {
      remove(panel.id)
      grants.set(panel.id,grant)
    }
    retain(panel.id)
    const issue=taskDataIssue(getBoard(),row.host)
    const data=await conversation(row,!issue,run)
    const description=await taskDescription(row,run,data.turn || {})
    const status=await rail.status()
    const latest=getBoard()?.rows.find(r=>r.id===row.id)
    const streaming=!!data.target && !row.number && row.lane==='running' &&
      latest?.lane==='running' && latest.at>=row.at
    if (grants.get(panel.id)!==grant || request!==grant.request || !latest || conversationKey(latest)!==key ||
        latest.conversation?.agent!==row.conversation?.agent || input.resume && !valid(grant,panel) ||
        !streaming && latest.at!==row.at || latest.question?.revision!==row.question?.revision ||
        latest.roundId!==row.roundId || latest.version!==row.version)
      throw Error('任务已变化，请重新打开详情')
    Object.assign(grant,{allowed:!!(row.canReply && key && data.history && !data.readOnly),
      revision:row.question?.revision,agent:row.conversation?.agent,at:row.at,roundId:row.roundId,version:row.version})
    const embed=editor(panel) && data.target && !row.conversation?.sharedSession &&
      trusted(status) && rail.windows.drawer(panel.id,status.bridgeGen)
    if (input.resume && (!embed || grant.chat!==embed || grant.install!==status.installEventId || grant.generation!==status.bridgeGen))
      grant.allowed=false
    if (valid(grant,panel)) {
      grant.access=randomUUID()
      if (embed && !input.resume)
        Object.assign(grant,{target:{...data.target,hasMessages:!!data.history?.messages?.length},
          ticket:randomUUID(),generation:status.bridgeGen,install:status.installEventId,chat:embed})
    } else {
      delete grant.access
      delete grant.ticket
      remove(panel.id)
    }
    return {...description,conversationKey:key,history:data.history??null,
      verification:issue || data.verification || (row.canReply && !grant.access
        ? taskDataIssue(getBoard(),row.host) || (data.readOnly?'location':'grant') : null),
      readOnly:!!data.readOnly || !!row.canReply && !grant.access,
      ticket:grant.ticket??null,access:grant.access??null}
  }
  orca.panels.handle('drawerClosed',(input,{panel})=>{
    const grant=grants.get(panel.id)
    if (grant?.access && input?.access===grant.access) remove(panel.id)
    return true
  })
  // A capture listener in the host can run before the SDK delivers the
  // same IPC to the worker. Arm the cycle first, then publish the rectangle.
  // Closing never waits for that round trip and fences a late preparation.
  function advance(input,panel,shown) {
    const grant=grants.get(panel.id)
    if (!editor(panel) || !grant?.ticket || grant.ticket!==input?.ticket ||
        !Number.isSafeInteger(input.cycle) || input.cycle<=grant.cycle ||
        shown && !valid(grant,panel)) return false
    if (input.close) remove(panel.id)
    else {
      grant.cycle=input.cycle
      grant.shown=shown
      grant.presentation=shown?'armed':null
      retain(panel.id)
    }
    return true
  }
  orca.panels.handle('drawerPrepare',(input,{panel})=>advance(input,panel,true))
  orca.panels.handle('drawerSignal',(input,{panel})=>{
    if (input?.box==null) return advance(input,panel,false)
    const grant=grants.get(panel.id)
    return !!(editor(panel) && grant?.shown && grant.ticket===input.ticket &&
      grant.cycle===input.cycle && valid(grant,panel))
  })
  orca.panels.handle('claimDrawer',async(input,{panel})=>{
    const grant=grants.get(panel.id)
    if (!editor(panel) || !grant?.ticket || input?.ticket!==grant.ticket ||
        input.generation!==grant.generation || input.chat!==grant.chat) return null
    const status=await rail.status()
    if (grants.get(panel.id)!==grant || input.cycle!==grant.cycle || !grant.shown) return null
    const notify=phase=>orca.panels.post('drawer-state',{ticket:grant.ticket,cycle:grant.cycle,phase},{panel:panel.id})
    if (!trusted(status) || status.installEventId!==grant.install || !valid(grant,panel) ||
        rail.windows.drawer(panel.id,grant.generation)!==grant.chat || status.bridgeGen!==grant.generation) {
      const phase=current(grant,panel) && grant.agent!==current(grant,panel).conversation?.agent?'recheck':'invalid'
      grant.shown=grant.allowed=false
      notify(phase)
      return null
    }
    retain(panel.id)
    if (input.phase==='mount') {
      if (grant.presentation!=='armed') return null
      grant.presentation='mounting'
      return grant.target
    }
    // The host may be resizing or covered when the admission reply arrives.
    // Only a visible, interactive editor in this same cycle can start the
    // guest's read timer. A stale or duplicated acknowledgement is inert.
    if (input.phase==='ready') {
      if (grant.presentation!=='mounting') return null
      grant.presentation='admitted'
      return true
    }
    if (input.phase==='visible') {
      if (grant.presentation!=='admitted') return null
      grant.presentation='visible'
      notify('ready')
      return true
    }
    if (!phases.has(input.phase)) return null
    if (['ambiguous','invalid','recheck'].includes(input.phase)) grant.allowed=false
    if (['ambiguous','invalid','recheck','unowned','unavailable','missing','suspended'].includes(input.phase)) grant.shown=false
    notify(input.phase)
    // The host's on-screen tab observer ignores a view embedded over the
    // board. Permit it to reconcile a missing marker only after this exact
    // completion has its own persisted board read. No guest-supplied key.
    if (input.phase==='renew' && grant.presentation==='visible' && status.capabilities.readSync &&
        grant.target.hasMessages && grant.target.host==='local') {
      const row=current(grant,panel)
      if (row?.lane==='done' && !row.number && row.native?.key===grant.target.paneKey &&
          row.session===grant.target.sessionId && row.at===row.native.at && row.at===grant.at &&
          row.roundId && row.roundId===grant.roundId && confirmed(row)) return {readAt:row.at}
    }
    return true
  })
  return {load,authorize,retain,reconcile,dispose(){for (const id of grants.keys()) remove(id)}}
}
