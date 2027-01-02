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

// The guest owns the available space and fallback history. Only the host
// can resolve a ticket and create a NativeChatView. Never place session IDs,
// paths, RPC names or snippets of transcript in the geometry message.
export function conversationPanel(api,request,changed,shortcut,recheck=()=>{}) {
  const drawer=$('drawer'),slot=$('conversation'),thread=$('thread')
  const bar=$('chatBar'),state=$('chatState'),toggle=$('chatToggle')
  let item,sequence=0,timer,layout,retry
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
    clearTimeout(timer)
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
  function measure() {
    if (!item || !item.ticket || item.reason || item.paused || retry) return
    const box=eligible() && geometry(true)
    if (box && item.box && box.every((n,i)=>Math.abs(n-item.box[i])<.5)) return
    if (box && item.ready && item.box) {
      // A resize within the same visible view is geometry only. Never tear
      // down the native editor when the header, approval or host width moves.
      const owner=item,{ticket,cycle}=owner
      owner.box=box
      // Layout notifications share the editor's IPC quota with replies,
      // permissions and snapshots. Sample a drag, including its final frame.
      owner.nextLayout=performance.now()+160
      const layoutId=++owner.layoutId
      void request('drawerSignal',{ticket,cycle,box,layoutId}).catch(()=>null).then(ok=>{
        if (!ok && item===owner && owner.cycle===cycle && owner.layoutId===layoutId)
          fail(ok===false?'grant':'unavailable')
      })
      return
    }
    if (item.box) suspend()
    if (!box) {
      if (item.pending) suspend()
      draw()
      changed()
      return
    }
    item.pending=true
    drawer.toggleAttribute('data-connecting',true)
    draw()
    changed()
    // Reserving the native editor hides the old composer. Send only the
    // final rectangle, after its height has been returned to the thread.
    const final=eligible() && geometry()
    if (!final) return fail('unavailable')
    signal(final)
    const owner=item,cycle=item.cycle
    timer=setTimeout(()=>{
      if (item===owner && item.cycle===cycle && !item.ready) fail('unavailable')
    },8000)
  }
  function schedule() {
    if (!item?.ticket || item.reason || item.paused || retry) return
    if (item.box && (!eligible() || !geometry())) {
      suspend()
      draw()
      changed()
    }
    clearTimeout(layout)
    const wait=item.ready?Math.max(0,(item.nextLayout || 0)-performance.now()):80
    layout=setTimeout(measure,wait)
  }
  function close() {
    if (!item) return
    clearTimeout(layout)
    clearTimeout(retry)
    retry=null
    suspend(true)
    if (!item.ticket && item.data.access)
      void request('drawerClosed',{access:item.data.access}).catch(()=>{})
    item=null
    thread.replaceChildren()
    bar.hidden=slot.hidden=true
    drawer.removeAttribute('data-chat')
    drawer.removeAttribute('data-approval')
    $('jump').classList.remove('history-jump')
    state.textContent=''
  }
  function open(data) {
    if (item?.data===data) return
    if (item?.ticket && item.ticket===data.ticket && item.data.conversationKey===data.conversationKey) {
      Object.assign(item,{data,history:data.history,rendered:false})
      drawer.toggleAttribute('data-approval',!!data.choices?.length || !!data.images)
      draw()
      schedule()
      return
    }
    close()
    if (!data.history && !data.ticket && !data.verification) return
    item={data,ticket:api.document && data.ticket,history:data.history,chat:true,readOnly:!!data.readOnly,layoutId:0}
    drawer.toggleAttribute('data-approval',!!data.choices?.length || !!data.images)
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
      if (!enabled) { suspend();draw() }
      else {
        // Reserve the slot in the first synchronous render. This also
        // avoids starting an unnecessary model read for a hidden editor.
        if (item.ticket && !item.reason && !item.paused && eligible() && geometry(true)) {
          item.pending=true
          draw()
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
    suspend()
    draw()
    changed()
  }
  thread.addEventListener('wheel',e=>{if (e.deltaY<0) keepReading()},{passive:true})
  thread.addEventListener('keydown',e=>{
    if (!e.isComposing && ['Home','PageUp','ArrowUp'].includes(e.key)) keepReading()
  })
  toggle.onclick=()=>{
    if (!item) return
    item.reading=false
    item.chat=!item.chat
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
      clearTimeout(timer)
      timer=setTimeout(()=>fail('unavailable'),7000)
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
      clearTimeout(layout)
      clearTimeout(retry)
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
  window.addEventListener('pagehide',()=>{if (item) {item.paused=true;suspend();draw();changed()}})
  window.addEventListener('pageshow',resume)
  document.addEventListener('visibilitychange',resume)
  window.addEventListener('resize',schedule)
  $('reply').addEventListener('blur',schedule)
  $('reply').addEventListener('input',schedule)
  if (window.ResizeObserver) new window.ResizeObserver(schedule).observe(slot)
  if (window.MutationObserver) {
    const observer=new window.MutationObserver(schedule)
    for (const id of ['issues','viewer','railOffer','drawerGrip','sidebarGrip','modelOptions'])
      observer.observe($(id),{attributes:true,attributeFilter:['open','hidden','class']})
  }
  return {open,close,sync,resume:()=>{if (!item?.box) resume()},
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
    native:()=>!!(item?.ready || item?.pending),readOnly:()=>!!item?.readOnly}
}
