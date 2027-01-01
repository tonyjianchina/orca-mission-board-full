// Included in the local desktop renderer. All React and component references
// are supplied by the matched rail, including its current tooltip provider.
function useLocalMissionBoardRail(React, runtime, RailButton, RailTooltip, report) {
  const [item, setItem] = React.useState(null)
  const [failed, setFailed] = React.useState(false)
  const [picker,mount] = React.useState(null)
  const busy = React.useRef(false)
  React.useEffect(() => {
    const plugins = window.api?.plugins
    if (typeof plugins?.onStatusBarChanged !== 'function' ||
        typeof plugins.statusBarState !== 'function' ||
        typeof plugins.invokeCommand !== 'function') return
    let disposed = false
    let received = false
    let unsubscribe, bridge, lastNavigation
    const receive = state => {
      if (disposed) return
      received = true
      // Never send pane state to an ambiguous installation.
      const keys = Object.keys(state || {}).filter(key => /^[\w-]+\.mission-board$/.test(key) &&
        state[key]?.['board-bridge']?.text?.startsWith('MB1 '))
      const pluginKey = keys.length === 1 ? keys[0] : null
      const counts = pluginKey && state[pluginKey].counts
      const signal = pluginKey && state[pluginKey]['board-bridge']
      const [,gen,needs,unread] = signal ? signal.text.split(' ') : []
      if (!counts || counts.visible === false || bridge?.pluginKey!==pluginKey) {
        bridge?.stop()
        bridge = null
      }
      if (!counts || counts.visible === false) return setItem(null)
      bridge ??= watchBoardReads(__mbStore,plugins,pluginKey,
        (job,current)=>openModelPicker(React,runtime,mount,job,current)/* optional handshake */)
      void bridge.poll()
      if (gen!==generation) return setItem(null)
      const token = state[pluginKey].navigation?.text
      if (token && token!==lastNavigation) {
        lastNavigation=token
        void navigateBoardTask(plugins,pluginKey,token,()=>!disposed)
      }
      setItem({pluginKey,count:+needs || +unread,orange:!+needs,text:counts.text,tooltip:counts.tooltip})
    }
    try {
      unsubscribe = plugins.onStatusBarChanged(receive)
      plugins.statusBarState().then(state => {
        if (!received) receive(state)
      }).catch(() => {})
      console.debug('Mission Board rail mounted',generation)
    } catch {
      if (typeof unsubscribe === 'function') unsubscribe()
      return
    }
    return () => {
      disposed = true; bridge?.stop()
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [])
  if (!item || failed) return null

  const open = async () => {
    if (busy.current) return
    busy.current = true
    try {
      await window.api.plugins.invokeCommand({pluginKey:item.pluginKey,commandId:'showBoard'})
    } catch {
      setFailed(true)
      report('任务看板打开失败，已恢复左下角入口')
    } finally {
      busy.current = false
    }
  }
  const {jsx,jsxs,Fragment} = runtime
  const glyph = jsx('svg', {
    width:15, height:15, viewBox:'0 0 24 24', fill:'none',
    stroke:'currentColor', strokeWidth:1.75, strokeLinecap:'round',
    strokeLinejoin:'round', 'aria-hidden':true,
    children:jsx('path',{d:'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 7v7m4-7v10m4-10v4'})
  })
  const badge = item.count > 0 ? jsx('span',{
    'aria-hidden':true, children:String(item.count),
    style:{position:'absolute',top:-2,right:-3,minWidth:13,height:13,padding:'0 3px',
      borderRadius:8,fontSize:9,lineHeight:'13px',fontWeight:650,
      fontVariantNumeric:'tabular-nums',background:item.orange?'#e88309':'var(--destructive,#dc3948)',
      color:'var(--destructive-foreground,#fff)',pointerEvents:'none',boxShadow:'0 0 0 1.5px var(--worktree-sidebar)'}
  }) : null
  const button = jsx(RailButton,{
    itemId:'mission-board',label:'任务看板，'+item.text,tabStop:false,
    className:'relative',onClick:open,icon:jsxs(Fragment,{children:[glyph,badge]})
  })
  // This rule lives and dies with this window's button. Unpatched windows
  // and detached windows without a rail retain the regular status bar action.
  const hideLocalStatus = jsx('style',{
    children:'body:has([data-app-rail-item="mission-board"]) [data-plugin-status-bar-group="left"] button[aria-label*=", [MB] "]{display:none!important}'
  })
  return jsxs(Fragment,{children:[jsx(RailTooltip,{tooltip:item.tooltip,children:button}),hideLocalStatus,picker/* optional drawer */]})
}
