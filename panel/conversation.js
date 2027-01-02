import {$,el} from './dom.js'
import {renderMarkdown} from './markdown.js'
import {t} from './locale.js'

const issues={
  host:'主机数据不完整，请检查连接后刷新',
  expired:'看板数据已过期，请刷新看板',
  ambiguous:'匹配到多个会话位置，请在原会话回复',
  location:'会话位置无法核实，请打开原会话',
  question:'事项或问题已变化，请重新打开详情',
  missing:'未找到唯一可用会话，请打开原会话',
  identity:'会话标识无法核实，请打开原会话',
  lookup:'会话读取失败，请刷新后重试',
  grant:'未获得回复授权，请重新打开详情',
  invalid:'会话校验未通过，请重新打开详情',
  recheck:'会话已变更，请重新打开详情',
  refresh:'看板刷新失败，请检查连接后重试',
}
export const verificationMessage=code=>t(issues[code] || issues.invalid)

function scheduleFrame(fn) {
  const view=document.defaultView || globalThis.window
  if (typeof view?.requestAnimationFrame==='function') {
    return {type:'raf',id:view.requestAnimationFrame(fn),view}
  }
  return {type:'timeout',id:setTimeout(fn,16)}
}

function cancelFrame(handle) {
  if (!handle) return
  if (handle.type==='raf' && typeof handle.view?.cancelAnimationFrame==='function') {
    handle.view.cancelAnimationFrame(handle.id)
  } else {
    clearTimeout(handle.id)
  }
}

// The guest owns the available space and fallback history. Only the host
// can resolve a ticket and create a NativeChatView. Never place session IDs,
// paths, RPC names or snippets of transcript in the geometry message.
export function conversationPanel(api,request,changed,shortcut,recheck=()=>{},getDockMode=()=>'') {
  const drawer=$('drawer'),stage=$('chatStage'),slot=$('conversation'),thread=$('thread')
  const bar=$('chatBar'),state=$('chatState'),toggle=$('chatToggle')
  let item,sequence=0,timer,layout,layoutKey=null,retry,finalRetry,relayoutFrame,relayoutTimer
  function label(text,error=false) {
    const value=t(text)
    if (state.textContent!==value) state.textContent=value
    state.classList.toggle('error',error)
  }
  function fallback() {
    const {history,reason}=item
    if (item.checking) return label('正在重新核对会话，已暂停回复')
    if (item.issue) return label(verificationMessage(item.issue),true)
    if (reason==='unowned') return label('原会话有未标归属的草稿 · 已保留草稿')
    if (history?.error) return label('会话记录读取失败，可打开原会话',true)
    if (item.data.lane==='needs' && !item.data.choices?.length && !item.data.event && !item.readOnly)
      return label('最近消息不含实时确认项，请到原会话处理',true)
    if (history?.limited && !history.messages.length) return label('最近 100 条事件中没有可见问答，请打开原会话')
    if (!history?.messages?.length) return label('未读到可见消息，请查看原会话')
    if (item.readOnly) return label('只读记录 · 完整内容见原会话')
    if (reason==='missing') return label('未找到已打开的标签页 · 最近消息')
    if (reason==='unavailable') return label('原生聊天暂不可用 · 最近消息')
    if ($('reply').value && item.ticket) return label('保留当前草稿 · 最近消息')
    label(history.limited?'最近消息 · 记录可能不完整':'最近消息 · 仅显示用户与助手')
  }
  function renderHistory() {
    const {history}=item
    if (item.rendered || !history?.messages?.length) return
    const nodes=[]
    if (history.limited) nodes.push(el('div','history-limit',t('最近 100 条事件中可见的消息，较早或截短的内容请在原会话查看')))
    for (const entry of history.messages) {
      if (!['user','assistant'].includes(entry.role) || typeof entry.text!=='string') continue
      const user=entry.role==='user'
      const article=el('article',user?'prompt':'answer')
      article.setAttribute('aria-label',t(user?'你':'助手'))
      article.dir='auto'
      if (user) article.textContent=entry.text
      else {
        try { renderMarkdown(entry.text,article) } catch { article.textContent=entry.text }
      }
      nodes.push(article)
    }
    thread.replaceChildren(...nodes)
    item.rendered=true
    // The initial position is set once. Snapshot refreshes do not replace
    // the articles, change the selection, or move a reader back to the end.
    thread.scrollTop=thread.scrollHeight
    // The board synchronously lays out approvals and its fallback composer
    // after open(). Include that space before the first paint.
    const owner=item,top=thread.scrollTop
    queueMicrotask(()=>{
      if (item===owner && !owner.ready && !slot.hidden && thread.scrollTop===top)
        thread.scrollTop=thread.scrollHeight
    })
  }
  function clearMountTimer(owner=item) {
    clearTimeout(timer)
    timer=null
    if (owner?.mountTimer) {
      clearTimeout(owner.mountTimer)
      owner.mountTimer=null
    }
  }
  function clearLayoutTimer() {
    clearTimeout(layout)
    layout=null
    layoutKey=null
  }
  function clearRelayout() {
    cancelFrame(relayoutFrame)
    relayoutFrame=null
    clearTimeout(relayoutTimer)
    relayoutTimer=null
  }
  function clearFinalRetry() {
    clearTimeout(finalRetry)
    finalRetry=null
  }
  function clearAttemptBlocks(owner) {
    if (!owner) return
    owner.blockedAttemptKey=null
    owner.blockedRestoredKey=null
    owner.failedAttemptKey=null
    owner.restoredAttemptKey=null
    owner.failedAttemptCount=0
    owner.pendingAttemptKey=null
  }
  function signal(box,close=false) {
    const owner=item
    const cycle=owner.cycle=++sequence
    owner.box=box
    const ticket=owner.ticket
    const current=()=>owner===item && cycle===item.cycle
    async function publish() {
      if (box) {
        const ok=await request('drawerPrepare',{ticket,cycle})
        if (!current() || !ok) return false
        if (!eligible() || !geometry()?.every((n,i)=>Math.abs(n-box[i])<.5)) {
          schedule()
          return true
        }
      }
      return request('drawerSignal',{ticket,cycle,box,close})
    }
    void publish().catch(()=>null).then(ok=>{
      // A denied grant is an identity failure. An unreachable bridge alone
      // can still fall back to the separately authorized board controls.
      if (box && !ok && current()) fail(ok===false?'grant':'unavailable')
    })
  }
  function suspend(close=false) {
    clearMountTimer(item)
    clearRelayout()
    if (item?.ticket && (close || item.box)) signal(null,close)
    if (item) {
      item.ready=false
      item.pending=false
    }
    drawer.removeAttribute('data-connecting')
    thread.hidden=false
  }
  function fail(reason) {
    if (!item) return
    clearFinalRetry()
    clearAttemptBlocks(item)
    suspend()
    item.reason=reason
    if (['invalid','ambiguous','recheck','grant'].includes(reason)) {
      item.readOnly=true
      item.issue=reason
      item.checking=recheck()
    }
    draw()
    changed()
  }
  function draw() {
    if (!item) return
    const chat=item.chat && (!!item.history?.messages?.length || !!item.ticket && !item.reason)
    slot.hidden=!chat
    if (stage) stage.hidden=!chat
    drawer.toggleAttribute('data-chat',chat)
    toggle.hidden=!item.history?.messages?.length && (!item.ticket || !!item.reason)
    toggle.textContent=t(chat?'任务详情':'返回对话')
    toggle.setAttribute('aria-expanded',String(chat))
    $('jump').classList.toggle('history-jump',!item.ready &&
      (item.reason==='missing' || item.history?.limited || !item.history?.messages?.length))
    if (item.ready) label('原生会话')
    else if (item.pending) label('正在连接原生会话…')
    else fallback()
    thread.hidden=item.ready
    if (chat && !item.ready) renderHistory()
  }
  function eligible() {
    return item && item.chat && item.ticket && !item.reason && !item.reading && !item.readOnly && item.enabled &&
      !$('reply').value && document.activeElement!==$('reply') && $('modelOptions').hidden &&
      !drawer.hidden && !document.hidden && $('issues').hidden && !$('viewer').open &&
      $('railOffer').hidden && !document.querySelector('#drawerGrip.dragging,#sidebarGrip.dragging') &&
      window.innerWidth>=556 && !slot.hidden
  }
  function geometry(reserve=false) {
    const rect=slot.getBoundingClientRect()
    // When making the first decision a visible fallback editor may be
    // taking the space that the embedded chat will occupy.
    const extra=reserve && !$('compose').hidden ? $('compose').getBoundingClientRect().height : 0
    if (rect.width<380 || rect.height+extra<200 || rect.left<8 || rect.top<44 ||
        rect.right>window.innerWidth+1 || rect.bottom+extra>window.innerHeight+1) return null
    return [window.innerWidth,window.innerHeight,rect.left,rect.top,rect.width,rect.height+extra]
  }
  // Sampled in the stable fallback layout before toggling pending/compose.
  // Keeps exact raw coordinates and critical boundary booleans so subpixel
  // boundary crossings (e.g. 7.984375 -> 8) are never merged.
  function stableAttemptKey(owner) {
    const rect=slot.getBoundingClientRect()
    const extra=!$('compose').hidden ? $('compose').getBoundingClientRect().height : 0
    return JSON.stringify([
      owner.ticket,
      window.innerWidth,window.innerHeight,
      rect.left,rect.top,rect.width,rect.height,
      extra,
      getDockMode() || '',
      Boolean(eligible()),
      Boolean(geometry(true))
    ])
  }
  function scheduleKey(owner) {
    const rect=slot.getBoundingClientRect()
    const extra=!$('compose').hidden ? $('compose').getBoundingClientRect().height : 0
    return JSON.stringify([
      owner.ticket,
      window.innerWidth,window.innerHeight,
      rect.left,rect.top,rect.width,rect.height+extra,
      getDockMode() || '',
      Boolean(eligible()),
      Boolean(geometry(true))
    ])
  }
  function sendReadyLayout(owner,box,throttleMs) {
    const {ticket,cycle}=owner
    owner.box=box
    if (throttleMs===160) owner.nextLayout=performance.now()+160
    else owner.nextDiscreteLayout=performance.now()+throttleMs
    const layoutId=++owner.layoutId
    void request('drawerSignal',{ticket,cycle,box,layoutId}).catch(()=>null).then(ok=>{
      if (!ok && item===owner && owner.cycle===cycle && owner.layoutId===layoutId)
        fail(ok===false?'grant':'unavailable')
    })
  }
  function measure() {
    if (!item || !item.ticket || item.reason || item.paused || retry || item.probing) return
    const owner=item
    if (owner.box) {
      const box=eligible() && geometry(true)
      // Short-circuit identical geometry for BOTH ready AND pending-with-box
      // so waiting for a slow ready never restarts the mount cycle or leaks timeouts.
      if (box && box.every((n,i)=>Math.abs(n-owner.box[i])<.5)) return
      if (owner.ready) {
        if (box) {
          // A resize within the same visible view is geometry only. Never tear
          // down the native editor when the header, approval or host width moves.
          sendReadyLayout(owner,box,160)
          return
        }
        suspend()
        draw()
        changed()
        return
      }
      // Real geometry/eligibility change while pending: explicitly cancel old
      // mount and its 8s timer before probing the replacement geometry.
      owner.probing=true
      try {
        suspend()
        draw()
        changed()
      } finally {
        owner.probing=false
      }
      if (item!==owner) return
      owner.pendingAttemptKey=null
      if (!box) return
    }
    const key=owner.pending ? (owner.pendingAttemptKey ?? stableAttemptKey(owner)) : stableAttemptKey(owner)
    if (owner.blockedAttemptKey && (key===owner.blockedAttemptKey || key===owner.blockedRestoredKey)) {
      if (owner.pending || owner.box) {
        owner.probing=true
        try { suspend();draw();changed() } finally { owner.probing=false }
      }
      return
    }
    if (owner.blockedAttemptKey) clearAttemptBlocks(owner)
    if (!owner.pending) {
      const box=eligible() && geometry(true)
      if (!box) return
      owner.pendingAttemptKey=key
    }
    let final
    owner.probing=true
    try {
      owner.pending=true
      drawer.toggleAttribute('data-connecting',true)
      draw()
      changed()
      // Reserving the native editor hides the old composer. Send only the
      // final rectangle, after its height has been returned to the thread.
      final=eligible() && geometry()
    } finally {
      owner.probing=false
    }
    if (item!==owner) return
    if (!final) {
      owner.probing=true
      try {
        suspend()
        draw()
        changed()
      } finally {
        owner.probing=false
      }
      if (item!==owner) return
      owner.pendingAttemptKey=null
      const restoredKey=stableAttemptKey(owner)
      if (owner.failedAttemptCount>=1 && (owner.failedAttemptKey===key || owner.restoredAttemptKey===restoredKey)) {
        owner.failedAttemptCount=2
        owner.blockedAttemptKey=key
        owner.blockedRestoredKey=restoredKey
        clearFinalRetry()
      } else {
        owner.failedAttemptKey=key
        owner.restoredAttemptKey=restoredKey
        owner.failedAttemptCount=1
        clearFinalRetry()
        finalRetry=setTimeout(()=>{
          finalRetry=null
          if (item===owner && !owner.ready && !owner.paused && !owner.reason && !retry) measure()
        },80)
      }
      return
    }
    clearFinalRetry()
    clearAttemptBlocks(owner)
    clearMountTimer(owner)
    signal(final)
    const cycle=owner.cycle
    owner.mountTimer=timer=setTimeout(()=>{
      if (item===owner && item.cycle===cycle) owner.mountTimer=timer=null
      if (item===owner && item.cycle===cycle && !item.ready) fail('unavailable')
    },8000)
  }
  function schedule() {
    if (!item?.ticket || item.reason || item.paused || retry || item.probing) return
    if (item.box) {
      const box=eligible() && geometry(true)
      if (!box) {
        suspend()
        draw()
        changed()
      } else if (!item.ready && box.every((n,i)=>Math.abs(n-item.box[i])<.5)) {
        // Waiting for slow ready with identical box: do not queue a re-probe.
        clearLayoutTimer()
        return
      }
    }
    if (!item.ready && !item.pending) {
      const curKey=stableAttemptKey(item)
      if (item.blockedAttemptKey && (curKey===item.blockedAttemptKey || curKey===item.blockedRestoredKey)) return
      if (item.blockedAttemptKey) clearAttemptBlocks(item)
      // Do not allow ordinary Observer notifications for the same stable input
      // to push back or duplicate the single controlled final-geometry retry.
      if (finalRetry && (curKey===item.failedAttemptKey || curKey===item.restoredAttemptKey)) return
      if (finalRetry) {
        clearFinalRetry()
        clearAttemptBlocks(item)
      }
      // When unmounted, non-pending and currently ineligible or out-of-bounds
      // (disabled, task details view, narrow viewport, modal, draft, etc.),
      // stop without scheduling a no-op 80ms loop.
      if (!item.box && (!eligible() || !geometry(true))) {
        clearLayoutTimer()
        return
      }
    }
    if (!item.ready) {
      // Coalesce < 80ms same-value schedule notifications before first probe or while pending.
      const nextKey=scheduleKey(item)
      if (layout && layoutKey===nextKey) return
      clearLayoutTimer()
      layoutKey=nextKey
      layout=setTimeout(()=>{
        layout=null
        layoutKey=null
        measure()
      },80)
      return
    }
    clearLayoutTimer()
    const wait=Math.max(0,(item.nextLayout || 0)-performance.now())
    layout=setTimeout(()=>{
      layout=null
      layoutKey=null
      measure()
    },wait)
  }
  // Fast coalesced layoutId update exclusively for discrete Dock collapse/expand clicks.
  function relayout() {
    if (!item?.ready || !item.box || item.paused || retry || item.probing) return
    const owner=item,cycle=owner.cycle
    const run=()=>{
      relayoutFrame=null
      if (item!==owner || owner.cycle!==cycle || !owner.ready || !owner.box || owner.paused || retry) return
      clearLayoutTimer()
      const box=eligible() && geometry()
      if (!box) {
        suspend()
        draw()
        changed()
        return
      }
      if (box.every((n,i)=>Math.abs(n-owner.box[i])<.5)) return
      sendReadyLayout(owner,box,48)
    }
    const wait=Math.max(0,(owner.nextDiscreteLayout || 0)-performance.now())
    clearRelayout()
    if (wait>0) {
      relayoutTimer=setTimeout(()=>{
        relayoutTimer=null
        if (item===owner && owner.cycle===cycle) relayoutFrame=scheduleFrame(run)
      },wait)
    } else {
      relayoutFrame=scheduleFrame(run)
    }
  }
  function close() {
    if (!item) return
    clearLayoutTimer()
    clearTimeout(retry)
    clearFinalRetry()
    clearRelayout()
    retry=null
    suspend(true)
    if (!item.ticket && item.data.access)
      void request('drawerClosed',{access:item.data.access}).catch(()=>{})
    item=null
    thread.replaceChildren()
    bar.hidden=slot.hidden=true
    if (stage) stage.hidden=true
    drawer.removeAttribute('data-chat')
    $('jump').classList.remove('history-jump')
    state.textContent=''
  }
  function open(data) {
    if (item?.data===data) return
    if (item?.ticket && item.ticket===data.ticket && item.data.conversationKey===data.conversationKey) {
      Object.assign(item,{data,history:data.history,rendered:false})
      draw()
      schedule()
      return
    }
    close()
    if (!data.history && !data.ticket && !data.verification) return
    item={data,ticket:api.document && data.ticket,history:data.history,chat:true,readOnly:!!data.readOnly,layoutId:0}
    item.issue=data.verification || (data.history?.error==='identity'?'identity':null)
    if (item.issue) {
      item.readOnly=true
      item.checking=recheck()
    }
    bar.hidden=false
    draw()
  }
  function sync(enabled) {
    if (!item) return
    if (item.enabled!==enabled) {
      item.enabled=enabled
      if (!enabled) {
        clearLayoutTimer()
        clearFinalRetry()
        clearAttemptBlocks(item)
        suspend()
        draw()
      } else {
        // Reserve the slot in the first synchronous render. This also
        // avoids starting an unnecessary model read for a hidden editor.
        if (item.ticket && !item.reason && !item.paused && eligible() && geometry(true)) {
          const key=stableAttemptKey(item)
          if (item.blockedAttemptKey!==key && item.blockedRestoredKey!==key) {
            if (item.blockedAttemptKey) clearAttemptBlocks(item)
            item.pendingAttemptKey=key
            item.pending=true
            draw()
          }
        }
        schedule()
      }
    }
  }
  // When the native component is slow to load, keep the visible history
  // under the reader's control. Returning from the summary retries the mount.
  function keepReading() {
    if (!item?.pending || item.ready || thread.scrollHeight<=thread.clientHeight) return
    item.reading=true
    clearLayoutTimer()
    clearFinalRetry()
    clearAttemptBlocks(item)
    suspend()
    draw()
    changed()
  }
  thread.addEventListener('wheel',e=>{if (e.deltaY<0) keepReading()},{passive:true})
  thread.addEventListener('keydown',e=>{
    if (!e.isComposing && ['Home','PageUp','ArrowUp'].includes(e.key)) keepReading()
  })
  function showDetails() {
    if (!item || !item.chat) return
    item.reading=false
    item.chat=false
    clearLayoutTimer()
    clearFinalRetry()
    clearAttemptBlocks(item)
    suspend()
    draw()
    changed()
  }
  toggle.onclick=()=>{
    if (!item) return
    item.reading=false
    item.chat=!item.chat
    clearLayoutTimer()
    clearFinalRetry()
    clearAttemptBlocks(item)
    if (!item.chat) suspend()
    draw()
    changed()
    schedule()
  }
  api.plugin.on('drawer-state',event=>{
    if (!item?.ticket || !item.box || item.ticket!==event?.ticket || event.cycle!==item.cycle) return
    const {phase}=event
    if (phase==='ready' || phase==='renew') {
      if (phase==='renew' && !item.ready) return
      const owner=item,cycle=owner.cycle
      clearMountTimer(owner)
      owner.mountTimer=timer=setTimeout(()=>{
        if (item===owner && item.cycle===cycle) {
          owner.mountTimer=timer=null
          fail('unavailable')
        }
      },7000)
      if (phase==='renew') return
      if (!eligible()) return schedule()
      item.ready=true
      item.pending=false
      item.suspended=false
      item.suspensions=0
      drawer.removeAttribute('data-connecting')
      draw()
      changed()
    } else if (phase==='suspended') {
      // Showing the fallback composer itself triggers ResizeObserver. A
      // modal may stay open indefinitely. Do not let resizes, heartbeats
      // or an already queued measure bypass the retry delay.
      item.suspensions=(item.suspensions||0)+1
      if (item.suspensions>3) return fail('unavailable')
      const owner=item,wait=item.suspended?920:320
      item.suspended=true
      clearLayoutTimer()
      clearTimeout(retry)
      clearFinalRetry()
      retry=setTimeout(()=>{
        retry=null
        if (owner===item && !item.box && eligible()) schedule()
      },wait)
      suspend()
      draw()
      changed()
    } else if (['invalid','ambiguous','missing','unavailable','unowned','recheck'].includes(phase)) fail(phase)
    else if (item.ready) shortcut(phase)
  })
  function resume() {
    if (item) item.paused=false
    schedule()
  }
  function slotWidth() {
    const r=slot.getBoundingClientRect()
    if (r.width>0) return r.width
    const stageWidth=stage ? (stage.getBoundingClientRect().width || stage.clientWidth) : 0
    return Math.max(0,stageWidth-11)
  }
  window.addEventListener('pagehide',()=>{if (item) {item.paused=true;clearLayoutTimer();clearFinalRetry();suspend();draw();changed()}})
  window.addEventListener('pageshow',resume)
  document.addEventListener('visibilitychange',resume)
  window.addEventListener('resize',schedule)
  $('reply').addEventListener('blur',schedule)
  $('reply').addEventListener('input',schedule)
  const view=document.defaultView || globalThis.window
  if (view?.ResizeObserver) {
    const resizeObserver=new view.ResizeObserver(()=>schedule())
    for (const node of [slot,stage,drawer,bar,drawer?.querySelector('.drawer-top'),drawer?.querySelector('.sheet')]) {
      if (node) resizeObserver.observe(node)
    }
  }
  if (view?.MutationObserver) {
    const observer=new view.MutationObserver(()=>schedule())
    for (const id of ['issues','viewer','railOffer','railResult','drawerGrip','sidebarGrip','modelOptions']) {
      const node=$(id)
      if (node) observer.observe(node,{attributes:true,attributeFilter:['open','hidden','class']})
    }
    if (drawer) observer.observe(drawer,{attributes:true,attributeFilter:['style','hidden']})
    const fb=$('feedback')
    if (fb) observer.observe(fb,{childList:true,characterData:true,subtree:true})
  }
  return {open,close,sync,relayout,showDetails,resume:()=>{if (!item?.box) resume()},
    readable:()=>!item || !!(item.chat && !item.paused && (item.ready || !item.pending && !item.suspended &&
      !item.issue && !item.history?.error && (!item.reason || ['missing','unowned'].includes(item.reason)))),
    failed:()=>!!item?.issue,
    showIssue(code) {
      if (!item?.issue) return
      item.checking=false
      item.issue=code
      draw()
    },
    ready:()=>!!item?.ready,
    connecting:()=>!!(item?.pending && !item?.ready),
    willUseNative:()=>!!(item?.chat && item.ticket && !item.reason && !item.readOnly && item.enabled &&
      window.innerWidth>=556 && slotWidth()>=380),
    native:()=>!!(item?.ready || item?.pending),readOnly:()=>!!item?.readOnly}
}
