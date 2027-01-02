import {workerIndex} from './worker-groups.mjs'
import {linkTarget} from './panel/session-link.js'
import {taskDataReady} from './panel/health.js'
import {readBridge,completionState,sameCompletion} from './read-state.mjs'
import {collector} from './sources.mjs'
import {createRefreshScheduler} from './refresh-scheduler.mjs'
import {readBotSidebar} from './bot-sidebar.mjs'
import {openTaskFile} from './task-files.mjs'
import {drawerBridge,fitDetail} from './drawer.mjs'
import {build,summary,badge,syncReplies,conversationKey} from './model.mjs'
import {checkRevision,copySessionLink,resolveNavigationTarget,navigate,pairedNavigation,replyHandler,showBoard,conversationLock} from './actions.mjs'
import {modelBridge} from './model-bridge.mjs'
import {sessionModels} from './session-model.mjs'
import {markdownService} from './native/client.mjs'
import {pluginKey,railController,bridgeStatus,railStatus,botBadgeStatus} from './rail/lifecycle.mjs'
import {windowReload} from './rail/reload.mjs'
import {illustrationFor,imageChunk,imageInfo} from './attachments.mjs'

let disposeBoard
export async function deactivate() {
  disposeBoard?.()
  disposeBoard = undefined
}

export default function activate(orca) {
  const collect = collector(orca)
  let workspaceChanged = false
  const schedule = createRefreshScheduler(refreshBoard)
  const refresh = () => schedule.refresh()
  let probe=0
  const rail = railController(undefined,status=>{
    if(!status.busy && !status.metaBusy) {
      const result=status.active ? 'active' : status.retrying ? 'retrying' : 'inactive'
      console.info('看板入口安装',result,status.state,status.transaction || '-',
        status.capabilities?.navigationBridge===true,status.scope || '-',
        status.reason?.split('\n')[0].slice(0,100) || '-')
    }
    orca.panels.post('rail-progress',status)
    if(!status.busy && !status.metaBusy) void refresh()
  })
  const reload=windowReload(rail.windows.reloadEvent)
  disposeBoard = () => {
    drawer.dispose()
    reload.dispose()
    rail.dispose()
    schedule.dispose()
  }
  orca.panels.handle('railChange',async input=>{
    if(input?.action?.startsWith('revoke')) navigation.cancel()
    const status = await rail.change(input)
    void refresh()
    return status
  })
  const markdown = pluginKey ? markdownService() : null
  orca.panels.handle('markdown',input=>markdown?.request(input) ?? null)
  let board
  let english = false
  const native = readBridge()
  let state
  let writes = Promise.resolve()
  async function loadState() {
    if (state) return
    state = await orca.storage.get('completion-v2') ||
      {seen:await orca.storage.get('seen') || {}, inbox:{}}
  }

  function serialize(fn) {
    const write = writes.then(fn)
    writes = write.catch(()=>{})
    return write
  }

  async function countsFor(next) {
    const status = await rail.status()
    return railStatus(badge(next,english),status)
  }

  async function publish(next, changes=[], local=false) {
    const updated = completionState(next,state,changes)
    if (JSON.stringify(updated)!==JSON.stringify(state)) {
      await orca.storage.set('completion-v2',updated)
    }
    state = updated
    // Don't change the round on rows held by in-flight detail or reply requests.
    next = {...next,rows:next.rows.map(row=>{
      const roundId = row.lane==='done' ? state.rounds[row.id].id : undefined
      return row.roundId===roundId ? row : {...row,roundId}
    })}
    if (local) native.request(changes.map(c=>c.row))
    next.counts.unread = next.rows.filter(r=>r.lane==='done' && state.seen[r.id]!==r.at).length
    const status = await countsFor(next)
    try {
      await orca.host.call('statusBar.update',status)
      await orca.host.call('statusBar.update',bridgeStatus(next.counts,await rail.status(),probe))
    }
    catch {
      if (!next.problems.some(p=>p.label==='状态栏')) next.problems.push({label:'状态栏',code:'update_failed'})
    }
    board = next
    drawer.reconcile()
    orca.panels.post('updated',{at:next.at})
    return status
  }

  async function syncBotBadges(sources,next) {
    try { await orca.host.call('statusBar.update',botBadgeStatus(sources,next)) }
    catch { console.warn('Bot 角标同步失败') }
  }

  async function update(reason) {
    const blocking=board?.problems.some(p=>!p.relationsOnly)
    const quick = reason==='timer' && !blocking
    const reloadDirectory = workspaceChanged || !!blocking
    workspaceChanged = false
    const [feed] = await Promise.all([collect({quick,reloadDirectory}),loadState()])
    const sidebar = await readBotSidebar(feed.data)
    for (const {host} of feed.data) {
      if (sidebar[host.id]?.length) host.sidebar = sidebar[host.id]
    }
    await serialize(async ()=>{
      const next = build(feed,Date.now(),state.inbox,state.rounds)
      await syncReplies(next,reply.receipts)
      const previousLog = board?.log
      const status = await publish(next)
      await syncBotBadges(feed.data,next)
      board.log = JSON.stringify({hosts:feed.data.map(d=>[d.host.name,d.bots.length,d.trees.length,d.agents.length]),
        counts:next.counts,issues:next.problems.map(p=>p.code),badge:status.text})
      if (board.log!==previousLog) console.info('看板同步',board.log)
    })
  }

  async function refreshBoard(reason) {
    try {
      await update(reason)
      return !board.problems.some(p=>!p.relationsOnly)
    } catch (error) {
      console.warn('看板同步失败', error.code || error.name)
      if (!board) board = build({data:[],problems:[]})
      board.problems = [{label:'看板同步',code:'sync_failed',at:board.rows.length ? board.at : null}]
      drawer.reconcile()
      await syncBotBadges([],board)
      await orca.host.call('statusBar.update',await countsFor(board)).catch(()=>{})
      orca.panels.post('updated',{at:board.at})
      return false
    }
  }

  function find(input) {
    const row = board?.rows.find(t=>t.id===input.id)
    if (!row) throw new Error('任务已变化，请刷新')
    return row
  }

  function mark(input) {
    return serialize(async ()=>{
      const targets = input.rows || [input]
      if (!targets.length || input.read===false) throw new Error('请选择未读的完成结果')
      const changes = targets.map(target=>{
        const row = find(target)
        if (conversationKey(row)!==(target.conversationKey??null) || !sameCompletion(row,target)) throw new Error('完成记录已变化，请刷新')
        return {row,read:true}
      })
      await publish(board,changes,true)
      return true
    })
  }

  const navigation = pairedNavigation(orca,(id,gen)=>!!gen && rail.windows.canNavigate(id,gen))
  const bridge=modelBridge(orca,rail,async()=>{
    await orca.host.call('statusBar.update',bridgeStatus(board.counts,await rail.status(),++probe))
  })
  const drawer=drawerBridge(orca,rail,()=>board,undefined,row=>{
    const round=state?.rounds?.[row.id]
    return round?.confirmed && round.id===row.roundId && state.seen[row.id]===row.at
  })
  const lock=conversationLock()
  const models=sessionModels(bridge,lock)
  const reply=replyHandler(undefined,orca.storage,lock,models.verify,(_task,input,panel)=>{
    const now=find(input)
    drawer.authorize(now,input,panel)
    checkRevision(now,input)
  })
  registerBridgeHello(orca,rail,navigation,()=>board,bridge)
  function modelRequest(name,run) {
    orca.panels.handle(name,async (input,ctx)=>{
      try {
        const task=find(input)
        drawer.authorize(task,input,ctx.panel)
        return await run(task,input,ctx.panel)
      }
      catch (error) {
        // Waking a dormant session can publish a newer timestamp. Keep the
        // strict destination check and offer that revision for explicit review.
        if (error.code==='stale_chat') void schedule.afterCurrent()
        throw error
      }
    })
  }
  modelRequest('modelState',models.state)
  modelRequest('pickModel',models.pick)
  modelRequest('switchModel',async (task,input,panel)=>{
    const valid=()=>{
      const row=find(input)
      drawer.authorize(row,input,panel)
      return taskDataReady(board,row.host) && row.canReply &&
        row.session===task.session && row.at===task.at && row.version===task.version &&
        row.question?.revision===task.question?.revision
    }
    if (!valid()) throw Error('数据不完整，请先刷新')
    try { return await models.apply(task,input,panel,valid) }
    finally { orca.panels.post('model-changed',{id:task.id}) }
  })
  orca.panels.handle('probeBridge',async(input,ctx)=>{
    const result=await rail.windows.update(ctx.panel.id,null,null,input?.fresh===true)
    const status=await rail.status()
    if(board && status.active && !result.ready)
      await orca.host.call('statusBar.update',bridgeStatus(board.counts,status,++probe)).catch(()=>{})
    return {...result,drawerReady:!!(input?.waitingDrawer && ctx.panel.surface==='editor' && ctx.panel.contributionId==='wide' &&
      rail.windows.usable(ctx.panel.id) && rail.windows.drawer(ctx.panel.id,status.bridgeGen)),reloadEvent:rail.windows.reloadEvent(ctx.panel.id)}
  })
  orca.panels.handle('prepareReload',reload.prepare)
  orca.panels.handle('reloadWindow',reload.commit)
  orca.commands.register('syncRead',input=>{
    if (!input?.turns) return schedule.afterCurrent().then(()=>'已刷新任务看板')
    return serialize(async ()=>{
      const status=await rail.status()
      const {changes,acknowledge} = native.sync(board,state,input,status)
      if (changes.length) await publish(board,changes)
      return acknowledge
    }).then(acknowledge=>{
      if (!input.panelRouting) return acknowledge
      return {acknowledge,token:null}
    })
  })

  async function open() {
    await showBoard()
    return '已请求打开任务看板'
  }
  orca.commands.register('showBoard',open)
  orca.panels.handle('wide',open)
  registerPanelWidths(orca,serialize)
  orca.panels.handle('snapshot',async (input,ctx)=>{
    if (input?.locale && english!==(input.locale==='en-US')) {
      english = input.locale==='en-US'
      if (board) await orca.host.call('statusBar.update',await countsFor(board)).catch(()=>{})
    }
    if (!board) await refresh()
    else if (input?.refresh) await schedule.afterCurrent()
    const status = await rail.status()
    // Keep the summary and its navigation targets on the same refresh.
    const {log,...snapshot} = summary(board,state?.seen || {})
    snapshot.rail = status
    {
      const ready=status.active && status.capabilities?.navigationBridge
      snapshot.modelBridge=!!(rail.windows.usable(ctx.panel.id) && status.capabilities?.nativePicker)
      snapshot.rows = snapshot.rows.map((row,i)=>{
        const target = resolveNavigationTarget(board.rows[i],null,ready)
        return {...row,jump:!!target,target:target?.kind || null}
      })
    }
    const view = ['group','status'].includes(input?.mode) ? input.mode : ''
    console.info('看板读取',ctx.panel.surface,snapshot.at,snapshot.counts.needs,snapshot.counts.running,view)
    return snapshot
  })
  orca.panels.handle('detail',async (input,ctx)=>{
    const row = find(input)
    const description = await drawer.load(row,input,ctx.panel)
    const status=await rail.status()
    const ready=status.active && status.capabilities?.navigationBridge
    const target=child=>resolveNavigationTarget(row,child,ready)
    return fitDetail({lane:row.lane,roundId:row.roundId ?? null,...description,criteria:row.criteria || '',
      urls:row.urls || [],images:imageInfo(row.question),askedAt:row.question?.askedAt || null,
      event:row.question?.event || null,actor:row.question?.actor?.kind || null,
      hasHistory:row.host==='local' && !!row.uid && !row.question?.event,
      context:row.question?.context || '',available:!!row.question?.available,
      revision:row.question?.revision || null,receipts:row.canReply ? await reply.receipts(row) : {},
      choices:row.choices || [],version:row.version ?? null,at:row.at ?? null,
      target:target(null)?.kind || null,children:(row.children || []).map((c,i)=>({key:c.key,preview:c.preview,title:c.title,lane:c.lane,workspace:c.workspace || '',jump:!!target(i)}))})
  })
  orca.panels.handle('openTaskFile',input=>{
    const row=find(input)
    if (conversationKey(row)!==(input.conversationKey??null)) throw Error('会话标识已变化，请刷新')
    return openTaskFile(row,input)
  })
  orca.panels.handle('illustration',async input=>{
    const row = find(input)
    if (conversationKey(row)!==(input.conversationKey??null) || row.question?.revision!==input.revision) return null
    return imageInfo(await illustrationFor(row))
  })
  orca.panels.handle('image',input=>{
    const row=find(input)
    if (conversationKey(row)!==(input.conversationKey??null)) throw Error('会话标识已变化，请刷新')
    return imageChunk(row,input)
  })
  orca.panels.handle('copySession',input=>copySessionLink(board,input.link))
  orca.panels.handle('jump',async (input,ctx)=>{
    const fromLink = input.link!=null
    // Queue the first click even before this panel's first heartbeat. Only a
    // verified renderer in the originating window can claim the ticket.
    const status=await rail.status()
    const ready=input.tickets && status.active && status.capabilities?.navigationBridge
    const task = fromLink ? linkTarget(board,input.link) : find(input)
    const child=workerIndex(task,input)
    if (child!=null && (!ready || !taskDataReady(board,task.host) || !taskDataReady(board,task.children[child].host || task.host))) throw Error('工作者已变化，请刷新后重试')
    const dest=resolveNavigationTarget(task,child,ready)
    if(!ready) {
      return navigate(orca,task,child,undefined,undefined,status)
    }
    // Even without a worktree hint, reveal an exact Bot session in this
    // window. A CLI focus on the paired Mac would leave the user behind.
    if (dest?.kind==='chat' && !dest.id && (task.archived || fromLink)) {
      return navigation.open(task.host,dest,ctx.panel)
    }
    return navigate(orca,task,child,undefined,(host,target)=>navigation.open(host,target,ctx.panel))
  })
  orca.panels.handle('jumpResult',input=>navigation.result(input.ticket))
  orca.panels.handle('mark',mark)
  orca.panels.handle('reply',async (input,ctx)=>{
    const task = find(input)
    drawer.authorize(task,input,ctx.panel)
    if (!taskDataReady(board,task.host)) throw new Error('数据不完整，请先刷新')
    try {
      return await reply(task,input,ctx.panel)
    } finally {
      void reply.receipts(task).then(receipts=>{
        const key = String(input.choice?.index ?? 'manual')
        if (!input.answers && !receipts[key]) return
        const state = input.answers ? {receipts} : {key,status:receipts[key]}
        orca.panels.post('reply-state',{id:task.id,at:task.at,roundId:task.roundId ?? null,conversationKey:conversationKey(task),revision:task.question?.revision || null,...state})
      }).catch(()=>console.warn('答复状态同步失败'))
      // A collection begun before submission may still contain the old question.
      void schedule.afterCurrent()
    }
  })
  orca.panels.handle('visibility',(visible,ctx)=>{
    if (visible===true) drawer.retain(ctx.panel.id)
    schedule.visibility(ctx.panel.id,visible===true)
    return true
  })
  orca.events.on('agent.status.changed',()=>schedule.signal())
  orca.events.on('workspace.changed',()=>{
    workspaceChanged = true
    schedule.signal()
  })
  void refresh()
}

export function registerBridgeHello(orca,rail,navigation,getBoard,bridge) {
  orca.panels.handle('bridgeHello',async(input,ctx)=>{
    if(!input?.generation) {
      await rail.windows.update(ctx.panel.id,null,null,true)
      return {}
    }
    const wasReady=rail.windows.canNavigate(ctx.panel.id)
    const {ready}=await rail.windows.update(ctx.panel.id,input.generation,
      ctx.panel.surface==='editor' && ctx.panel.contributionId==='wide' ? input.chat : null)
    const status=await rail.status()
    if(!ready || !rail.windows.canNavigate(ctx.panel.id,input.generation)) return {}
    const board=getBoard()
    if(!wasReady && board) orca.panels.post('updated',{at:board.at},{panel:ctx.panel.id})
    if(input.generation!==status.bridgeGen) return {token:navigation.pulse()}
    const models=status.capabilities?.nativePicker && bridge?.claim(ctx.panel,input.generation)
    return {token:navigation.pulse(),readSync:status.capabilities?.readSync,...models?.length && {models}}
  })
}

export function registerPanelWidths(orca,serialize) {
  for (const key of ['sidebarWidth','drawerWidth']) {
    orca.panels.handle(key,width=>serialize(async ()=>{
      if (width == null) return (await orca.storage.get(key)) ?? null
      // A drawer width of zero restores its responsive default.
      if (!Number.isSafeInteger(width) || width < (key==='drawerWidth' ? 0 : 1)) {
        throw new Error('侧栏宽度无效')
      }
      await orca.storage.set(key,width)
      if (key==='drawerWidth') orca.panels.post('drawer-width',width)
      return width
    }))
  }
}
