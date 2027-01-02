// Runs in the same React tree as the rail. Guest IPC is only a wake-up
// and geometry hint. The installed worker vouches for the destination using
// this renderer's own wide-editor session. No guest-supplied RPC or import.
// A generation number proves neither that this document is current nor
// that its native APIs are available. Never publish a draft or a session ID.
let drawerInstance
function drawerHello(React,plugins) {
  try {
    const o=window.api.ownership
    if (React.Activity && o?.windowKey &&
        [React.Component,React.useLayoutEffect,React.useContext,__mbDOM?.createPortal,
         __mbTabHost,__mbStore?.getState,__mbStore?.subscribe,__mbFeed,__mbPane,__mbDraft,
         plugins.readCustomEditorEntry,plugins.panelAction,o.onChanged,o.get,o.listOtherWindowTabs,
         document.addEventListener,document.elementFromPoint].every(f=>typeof f==='function'))
      return drawerInstance??=window.crypto.randomUUID()
  } catch {}
  drawerInstance=null
  return null
}

function drawerTab(state,job) {
  const {host,sessionId,paneKey,worktree,agent}=job
  if (!host || !sessionId || !worktree || !agent || __mbPane(paneKey)!==sessionId ||
      sessionId.startsWith('bot-group-')) throw 'invalid'
  // The native composer indexes some drafts by session alone, so even a
  // second tab on a different host is unsafe for this embedded editor.
  const matches=[]
  for (const [id,tabs] of Object.entries(state.unifiedTabsByWorktree)) {
    for (const tab of tabs) if (tab.contentType==='agent-session' && tab.entityId===sessionId)
      matches.push([id,tab])
  }
  if (!matches.length) throw 'missing'
  if (matches.length!==1) throw 'ambiguous'
  const [[id,tab]]=matches
  const execution=host==='local'?'local':'runtime:'+encodeURIComponent(host)
  if (id!==worktree || tab.worktreeId!==worktree || !tab.id || !tab.groupId ||
      !tab.agentSessionAgent || __mbTabHost(state,tab)!==execution ||
      tab.paneKey && tab.paneKey!==paneKey) throw 'invalid'
  // An in-place switch can leave the tab naming the previous agent.
  // The worker grant and live feed must agree before mount and on input.
  const draft=__mbDraft('agent-session:'+sessionId)
  if (draft.text || draft.unsavedText || draft.images?.length || draft.targetSelection ||
      draft.document || draft.skillOrigin || Object.keys(draft.pastedTextFiles || {}).length) {
    if (!draft.owner) throw 'unowned'
    if (draft.owner.workspaceId!==worktree || draft.owner.executionHostId!==execution) throw 'invalid'
  }
  return tab
}

// The host filters its own inventory, but detached groups may be in flight.
// Require the current ownership snapshot and refuse duplicates in other windows.
async function drawerWindow(job,tab,owner,revoke) {
  const api=window.api.ownership
  if (!api?.windowKey || !api.onChanged || !api.get || !api.listOtherWindowTabs) throw 'unavailable'
  const workspace=(job.host==='local'?'local':'runtime:'+encodeURIComponent(job.host))+'|'+job.worktree
  function owns(s) {
    if (!s?.ownerByWorkspace) return false
    const groups=(s.splitByWorkspace?.[workspace]||[]).filter(g=>
      g.tabIds?.includes(tab.id) || g.agentSessionIds?.includes(job.sessionId) ||
      g.tabIds?.includes('structured-agent-session-'+job.sessionId) || g.tabIds?.includes('agent-session:'+job.sessionId))
    if (groups.length) return groups.length===1 && groups[0].windowKey===api.windowKey
    return (s.ownerByWorkspace[workspace]??'main')===api.windowKey
  }
  const unique=async()=>{
    const others=await api.listOtherWindowTabs()
    if (!Array.isArray(others) || others.some(t=>t.contentType==='agent-session' && t.entityId===job.sessionId))
      throw 'ambiguous'
  }
  owner.cleanup.push(api.onChanged(s=>{
    if (!owns(s)) revoke()
    else void unique().catch(revoke)
  }))
  const [snapshot]=await Promise.all([api.get(),unique()])
  if (!owns(snapshot)) throw 'invalid'
}

function drawerRect(frame,guest,box,state,full) {
  const [width,height,x,y,w,h]=box
  const file=frame.closest('[data-plugin-editor-surface]')?.dataset.pluginEditorSurface
  const work=state.activeWorktreeId,active=state.getActiveTab(work)
  const board=tab=>tab?.contentType==='editor' && tab.entityId===file && tab.worktreeId===work
  // A neighboring split can have focus. Require the actual board to be
  // selected and visible in a separate group in this workspace.
  const focused=board(active) && state.activeFileId===file && state.activeTabType==='editor'
  const split=active && state.groupsByWorktree?.[work]?.some(g=>
    g.id!==state.activeGroupIdByWorktree?.[work] && g.tabIds?.includes(g.activeTabId) &&
    state.unifiedTabsByWorktree[work]?.some(t=>board(t) && t.groupId===g.id && t.id===g.activeTabId))
  if (document.hidden || !frame.isConnected || !file || state.activeView!=='terminal' ||
      !focused && !split ||
      !guest?.url || !guest.partition || frame.src!==guest.url ||
      frame.getAttribute('partition')!==guest.partition || !frame.checkVisibility({visibilityProperty:true,opacityProperty:true}) ||
      full && (frame.getURL()!==guest.url ||
        [...document.querySelectorAll('webview')].filter(v=>v.src===guest.url && v.closest('[data-plugin-editor-surface]')).length!==1))
    throw 'suspended'
  const rect=frame.getBoundingClientRect(),scale=rect.width/width
  if (box.length!==6 || !box.every(Number.isFinite) || width<556 || height<240 ||
      w<380 || h<200 || x<8 || y<44 || x+w>width+1 || y+h>height+1 ||
      !Number.isFinite(scale) || scale<0.4 || scale>3)
    throw 'suspended'
  if (Math.abs(height*scale-rect.height)>3) throw 'layout'
  return {left:rect.left+x*scale,top:rect.top+y*scale,width:w*scale,height:h*scale}
}

// Let the native editor, popovers and the input method consume their keys
// before offering a board shortcut. No desktop-level keyboard listener.
function drawerKey(e,send) {
  if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode===229 || e.repeat) return
  const editing=e.target.closest('input,textarea,select,[contenteditable=true],[role=textbox]')
  const phase=e.key==='Escape'?'close':editing?null:
    (e.metaKey || e.ctrlKey) && e.key.toLowerCase()==='k'?'search':
    !e.altKey && !e.metaKey && !e.ctrlKey &&
      ({ArrowLeft:'previous',ArrowRight:'next','[':'previousGroup',']':'nextGroup'})[e.key]
  if (phase) {e.stopPropagation();e.preventDefault();void send(phase)}
}

// A cold, restored native chat may have no completion marker, yet still
// appear unread in the sidebar. The normal sync handles marked turns. Use
// only the observation issued by this view and still registered by Orca.
function drawerRead(state,job,at,view,capture) {
  const key=job.paneKey,agent=state.agentStatusByPaneKey.get(key)
  if (job.host!=='local' || agent?.state!=='done' || agent.updatedAt!==at || agent.restoredUnconfirmed ||
      agent.mainAgent && agent.mainAgent.state!=='done' || state.unreadAgentCompletionPanes[key] ||
      state.manuallyUnreadTurnsByPaneKey[key] || state.acknowledgedAgentsByPaneKey[key]>=at) return
  const [read]=capture([key]),current=read?.structured
  const matches=e=>e?.target?.kind==='local' && e.sessionId===job.sessionId
  if (read?.subjectKey===key && matches(view) && matches(current) && view.observationKey &&
      view.observationKey===current.observationKey && view.observedCursor?.epoch &&
      view.observedCursor.epoch===current.observedCursor?.epoch &&
      view.observedCursor.sequence>0 && view.observedCursor.sequence===current.observedCursor.sequence)
    state.acknowledgeAgents([key],[read])
}

async function drawerView(React,jsx,tab,owner,target,agent) {
  const [{__MB_LAZY__:Lazy},{__MB_CARD__:Card},{__MB_MEMORY__:Memory},
    {__MB_LIFETIME__:Lifetime},{__MB_OUTAGE__:Outage},{__MB_EDITOR__:Editor},{__MB_PORTAL__:Portal},{__MB_SCOPE__:Scope},
    {__MB_PREPARE__:useSession},{__MB_OBSERVE__:observe},{__MB_CAPTURE__:capture}]=
    await Promise.all([import('./__MB_LAZY__.js'),import('./__MB_CARD__.js'),
      import('./__MB_MEMORY__.js'),import('./__MB_LIFETIME__.js'),import('./__MB_OUTAGE__.js'),
      import('./__MB_EDITOR__.js'),import('./__MB_PORTAL__.js'),import('./__MB_SCOPE__.js'),import('./__MB_PREPARE__.js'),
      import('./__MB_OBSERVE__.js'),import('./__MB_CAPTURE__.js')])
  if (!Lazy?.WithFallback || !Card || !Memory || !Lifetime || !Outage || !Editor || !Portal || !Scope ||
      [useSession,observe,capture].some(f=>typeof f!=='function')) throw 'unavailable'
  const {id:tabId,worktreeId,groupId,entityId:sessionId}=tab
  const conversation=__mbTabHost(__mbStore.getState(),tab)+':'+sessionId
  // Do not activate the source group or run the tab's onShown callback.
  // The editor takes input when clicked without requesting desktop focus.
  function Content() {
    const portal=React.useContext(Scope)
    const [visible,show]=React.useState(false)
    // Activate the shared history without publishing an observedCursor.
    // The native view takes over after the panel confirms readiness.
    useSession({sessionId,target,isVisible:!visible,isViewed:false})
    React.useLayoutEffect(()=>{
      owner.portal=portal
      owner.show=show
      if (target.kind==='local') {
        owner.capture=capture
        return observe(view=>{
          if (!owner.wait && owner.root && !owner.root.inert && view.sessionId===sessionId && view.target?.kind==='local') {
            owner.observed=view
            owner.observedAt=Date.now()
          }
        })
      }
    },[portal])
    return jsx(Lazy.WithFallback,{mode:'structured',fallback:null,tabId,groupId,
      sessionId,agent,isVisible:visible,isFocusedGroup:false,target})
  }
  return jsx(Card,{children:jsx(Memory,{value:{tabId,worktreeId,conversation},
    children:jsx(Lifetime,{isVisible:true,children:jsx(Outage,{target,children:jsx(Editor,{
      children:jsx(Portal,{visible:true,children:jsx(React.Activity,{mode:'visible',children:jsx(Content,{})})})
    })})},conversation)})})
}

function EmbeddedChat({React,jsx,pluginKey}) {
  const [node,mount]=React.useState(null)
  React.useLayoutEffect(()=>{
    if (!['local.mission-board','tonyjianchina.mission-board'].includes(pluginKey) ||
        !document.addEventListener || !__mbDOM?.createPortal) return
    const plugins=window.api.plugins
    let current
    function stop(owner,reason) {
      if (!owner || owner!==current) return
      current=null
      if (owner.root) {
        owner.root.inert=true
        owner.root.style.display='none'
      }
      if (owner.portal) owner.portal.inert=true
      for (const cleanup of owner.cleanup) try { cleanup() } catch {}
      mount(null)
      if (reason) void owner.send?.(reason)
    }
    async function start(owner) {
      const {ticket,cycle,frame}=owner
      function listen(el,name,fn) {
        el.addEventListener(name,fn,true)
        owner.cleanup.push(()=>el.removeEventListener(name,fn,true))
      }
      const active=()=>current===owner
      const leave=()=>stop(owner,'suspended')
      try {
        if (!drawerHello(React,plugins)) return stop(owner)
        const entry=await plugins.readCustomEditorEntry({pluginKey,editorId:'wide'})
        if (!active() || !entry?.sessionToken || entry.guest?.dev || frame.src!==entry.guest?.url) return stop(owner)
        const send=owner.send=async phase=>{
          try {
            const r=await plugins.panelAction({sessionToken:entry.sessionToken,action:'plugin.request',
              params:{name:'claimDrawer',input:{generation,ticket,cycle,phase,chat:drawerInstance}}})
            return r?.ok && r.value?.output
          } catch {}
        }
        const get=()=>__mbStore.getState()
        const rect=full=>drawerRect(frame,entry.guest,owner.box,get(),full)
        const initial=rect(true)
        let ready=false,admitted=false,last=Date.now(),id,checked=0,settled=0,area=initial
        if (!check(true)) return
        for (const event of ['destroyed','did-start-navigation','render-process-gone']) listen(frame,event,leave)
        listen(document,'visibilitychange',leave)
        const job=await send('mount')
        if (!active() || !job) return stop(owner,'invalid')
        const tab=drawerTab(get(),job)
        await drawerWindow(job,tab,owner,()=>stop(owner,'invalid'))
        if (!active()) return
        const {host,sessionId,agent}=job
        const target=host==='local'?{kind:'local'}:{kind:'environment',environmentId:host}
        const feed=__mbFeed(target)
        owner.cleanup.push(feed.activate())
        const live=()=>{
          const value=feed.getSnapshot().get(sessionId)
          if (feed.getSessionObservation(sessionId)!=='live' || !value) return false
          if (value.sessionId!==sessionId || !value.agent ||
              value.worktreeId && value.worktreeId!==job.worktree ||
              value.workspaceId && value.workspaceId!==job.worktree) throw 'invalid'
          if (value.agent!==agent) throw 'recheck'
          return true
        }
        const view=await drawerView(React,jsx,tab,owner,target,agent)
        for (let i=0;active() && !live() && i<30;i++) await new Promise(r=>setTimeout(r,50))
        if (!active()) return
        if (!live()) throw 'unavailable'
        const validate=()=>{
          try {
            const next=drawerTab(get(),job)
            if (next.id!==tab.id || next.groupId!==tab.groupId || !live()) throw 'invalid'
            return true
          } catch (e) {stop(owner,e==='recheck'||e==='unowned'?e:'invalid');return false}
        }
        function check(full=false) {
          if (!active()) return false
          try {
            const r=rect(full)
            if (Date.now()-last>6000) throw 'suspended'
            const root=owner.root
            if (root) {
              if (owner.wait) {
                owner.wait=0
                root.style.opacity=root.style.pointerEvents=''
                full=true
              }
              for (const k in r) if (area[k]!==r[k]) root.style[k]=r[k]+'px'
              area=r
            }
            if (full || Date.now()-checked>=80) {
              checked=Date.now()
              // A native menu can live in the chat's activity portal. Other
              // surfaces covering the slot must dismiss this editor.
              const own=node=>root?.contains(node) || owner.portal?.contains(node)
              for (const popup of document.querySelectorAll(':modal,[aria-modal=true],[role=menu],[role=listbox],[role=dialog],[data-radix-popper-content-wrapper]')) {
                if (own(popup) || !popup.checkVisibility({visibilityProperty:true,opacityProperty:true})) continue
                const p=popup.getBoundingClientRect()
                if (popup.matches(':modal,[aria-modal=true]') ||
                    p.left<r.left+r.width && p.right>r.left && p.top<r.top+r.height && p.bottom>r.top) throw 'suspended'
              }
              if (!owner.portal?.querySelector('[role=menu],[role=listbox],[role=dialog]')) {
                for (const x of [.08,.5,.92]) for (const y of [.08,.5,.92]) {
                  const hit=document.elementFromPoint(r.left+r.width*x,r.top+r.height*y)
                  if (!own(hit) && (root && !root.inert || hit!==frame)) throw 'suspended'
                }
              }
            }
            return true
          } catch (e) {
            // A host resize can lead the webview's new measurement by a
            // frame. Keep the editor alive, invisible and non-interactive.
            if (e==='layout' && owner.root && Date.now()-(owner.wait||=Date.now())<300) {
              owner.root.style.opacity='0'
              owner.root.style.pointerEvents='none'
              return false
            }
            leave()
            return false
          }
        }
        async function renew(phase) {
          // While the host and guest resize independently, the editor
          // stays hidden. Refresh only the lease, never the presentation.
          if (!check(true) && !(phase==='renew' && active() && owner.wait) || !validate()) return
          const reply=await send(phase)
          if (!reply) return stop(owner,'invalid')
          if (!active()) return
          if (phase==='ready') admitted=true
          last=Date.now()
          if (reply.readAt && owner.observed && last-owner.observedAt>=280 &&
              owner.root && !owner.root.inert && check(true) && validate()) {
            const view=owner.observed
            owner.observed=null
            try {drawerRead(get(),job,reply.readAt,view,owner.capture)} catch {}
          }
        }
        function tick() {
          if (!check()) {
            if (active()) id=requestAnimationFrame(tick)
            return
          }
          // Re-check after admission on a visible frame. A transient layout
          // mismatch must not consume the only chance to enable this editor.
          if (admitted && owner.root && check(true) && validate()) {
            admitted=false
            owner.root.inert=false
            if (check(true)) {
              owner.show(true)
              void renew('visible')
            }
          }
          if (!ready && owner.show && owner.root?.querySelector('[data-composer-field],[data-native-chat-approval-card],[data-native-chat-question-card]') &&
              (!job.hasMessages || owner.root.querySelector('[data-native-chat-message-id],[data-native-chat-turn-key]'))) {
            if (Date.now()-(settled||=Date.now())>=240) {
              ready=true
              void renew('ready')
            }
          }
          id=requestAnimationFrame(tick)
        }
        function guard(e) {
          if (!owner.root?.contains(e.target) && !owner.portal?.contains(e.target)) return
          if (owner.root?.inert || !check(true) || !validate()) {e.preventDefault();e.stopImmediatePropagation()}
        }
        if (!check(true) || !validate()) return
        owner.cleanup.push(feed.subscribeSession(sessionId,validate))
        const timer=setInterval(()=>void renew('renew'),2000)
        owner.cleanup.push(()=>clearInterval(timer),()=>cancelAnimationFrame(id),__mbStore.subscribe((s,old)=>{
          if (!active()) return
          if (s.activeView!=='terminal' || s.activeWorktreeId!==old.activeWorktreeId ||
              s.activeWorkspaceExecutionHostId!==old.activeWorkspaceExecutionHostId) return leave()
          if (s.activeFileId!==old.activeFileId || s.groupsByWorktree!==old.groupsByWorktree) check(true)
          if (s.unifiedTabsByWorktree!==old.unifiedTabsByWorktree) validate()
        }))
        for (const name of ['keydown','pointerdown','click','beforeinput','paste','drop']) listen(window,name,guard)
        class Boundary extends React.Component {
          static getDerivedStateFromError(){return {failed:true}}
          componentDidCatch(){stop(owner,'unavailable')}
          render(){return this.state?.failed?null:view}
        }
        const layer=jsx('div',{'data-mission-chat':'',className:'flex flex-col bg-background text-foreground',
          style:{...initial,position:'fixed',overflow:'hidden',overscrollBehavior:'contain',zIndex:1},
          ref:el=>{owner.root=el},inert:true,onKeyDown:e=>drawerKey(e,send),children:jsx(Boundary,{})},ticket+':'+cycle)
        mount(__mbDOM.createPortal(layer,document.body))
        id=requestAnimationFrame(tick)
      } catch (err) {
        stop(owner,['ambiguous','missing','invalid','suspended','recheck','unowned'].includes(err)?err:err==='layout'?'suspended':'unavailable')
      }
    }
    function signal(e) {
      const frame=e.target,msg=e.args?.[0]
      if (frame?.tagName!=='WEBVIEW' || e.channel!=='orca-plugin-frame' ||
          msg?.orca!==1 || msg.kind!=='req' || msg.method!=='plugin.request' ||
          msg.params?.name!=='drawerSignal' || !frame.closest('[data-plugin-editor-surface]')) return
      const {ticket,cycle,box,layoutId}=msg.params.input||{}
      if (typeof ticket!=='string' || ticket.length!==36 || !Number.isSafeInteger(cycle)) return
      if (layoutId!==undefined) {
        if (current?.frame===frame && current.ticket===ticket && current.cycle===cycle &&
            Number.isSafeInteger(layoutId) && layoutId>current.layoutId && Array.isArray(box)) {
          current.layoutId=layoutId
          current.box=box
          // Consecutive samples of a live drag can all arrive one frame
          // behind. Expire only if their stream actually stalls.
          if (current.wait) current.wait=Date.now()
        }
        return
      }
      if (current && (current.frame!==frame || current.cycle>=cycle ||
          current.ticket!==ticket && !Array.isArray(box))) return
      stop(current)
      if (Array.isArray(box)) void start(current={ticket,cycle,frame,box,layoutId:0,cleanup:[]})
    }
    document.addEventListener('ipc-message',signal,true)
    return ()=>{document.removeEventListener('ipc-message',signal,true);stop(current)}
  },[pluginKey])
  return node
}
