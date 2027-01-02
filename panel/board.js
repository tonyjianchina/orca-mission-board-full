import {progress,workerList} from './workers.js'
import {t,english,locale,translateShell,rowTitle,matchesMessage} from './locale.js'
import {taskDataReady,taskDataIssue} from './health.js'
import {railControls} from './rail.js'
import {reloadControls} from './reload.js'
import {modelSwitcher} from './model-switcher.js'
import {initial,select,completionKey,short,lanes,fullyReplied,unansweredChoices,directoryFor} from './filter.js'
import {$,active,button,el} from './dom.js'
import {navigation} from './navigation.js'
import {observeVisibility} from './visibility.js'
import {setupSidebars} from './sidebar.js'
import {handleLinks,linkedText,webAddress} from './rich-text.js'
import {clearImages,displayImages,previewImages} from './images.js'
import {copy} from './document-tools.mjs'
import {detailDocuments,linkTaskFiles} from './documents.js'
import {conversationPanel,verificationMessage} from './conversation.js'
import {createApprovalDock,createReceiptStore,normalizeReceiptKey,normalizeReceipts,questionIdentity} from './approval-dock.js'

translateShell()
const views = {status:{...initial,mode:'status'},group:{...initial}}
let state = views.group
const api = window.orca
async function request(name,input=null) {
  try {
    const timeoutMs=name==='switchModel'?90000:name==='pickModel'?120000:30000
    const value = await api.plugin.request(name,input,{timeoutMs})
    return ['reply','jump','jumpResult','wide','openTaskFile'].includes(name) && typeof value==='string' ? t(value) : value
  } catch (error) {
    throw new Error(t(String(error.message || error).replace(/^.*? with action_failed: /,'')))
  }
}
const modelControls = modelSwitcher(request,syncDetail)
const displayRail = railControls(request)
const editor = !!api.document
let board, selected, detail, hosts, toastTimer, loading, pendingLoad
// The native bundle is built from the installed Orca release on this machine.
const renderer = import('./native-detail.js').catch(()=>null)
let documents
let nativeCard
const drafts = new Map()
let triggerClass
let reading = []
let completed = new Map()
let readingQueue = []
let scopeKey
// A saved mark stays optimistic until a snapshot requested after its receipt arrives.
const pendingReads = new Map()
let snapshot
const nav = navigation({changeScope,showGroups})
const drawerSize = setupSidebars(request,message)
let readTimer,readOrigin,verificationTimer
let approvalDock
const inFlight = new Map()
const inFlightScopes = new Map()
const tokenScopes = new Map()
const hostLiveScopes = new Map()
const receiptStore = createReceiptStore()
let settleSequence = 0
const isInFlight = key => (inFlight.get(key)?.size || 0) > 0
const isScopeInFlight = scope => Boolean(scope && (inFlightScopes.get(scope) || 0) > 0)
const hasAnyInFlight = () => inFlight.size > 0
function refreshLiveBoardScopes() {
  if (!board || lastError) return
  const byHost = new Map()
  for (const row of board.rows || []) {
    const scope = receiptScopeFor(row, row.revision ?? null)
    if (!scope) continue
    let set = byHost.get(row.host)
    if (!set) { set = new Set(); byHost.set(row.host, set) }
    set.add(scope)
  }
  // A partial snapshot can establish a new live scope but cannot retire an old one.
  for (const host of board.hosts || []) {
    if (taskDataReady(board, host.id)) hostLiveScopes.delete(host.id)
  }
  for (const [host, scopes] of byHost) {
    const live = hostLiveScopes.get(host)
    if (live) {
      for (const scope of scopes) live.add(scope)
    } else hostLiveScopes.set(host, scopes)
  }
}
function isLiveBoardScope(scope) {
  if (!scope) return false
  for (const set of hostLiveScopes.values()) {
    if (set.has(scope)) return true
  }
  return false
}
function addInFlight(key, token, scope = null) {
  let set = inFlight.get(key)
  if (!set) { set = new Set(); inFlight.set(key, set) }
  set.add(token)
  if (scope) {
    tokenScopes.set(token, scope)
    inFlightScopes.set(scope, (inFlightScopes.get(scope) || 0) + 1)
  }
}
function removeInFlight(key, token) {
  const set = inFlight.get(key)
  if (set) {
    set.delete(token)
    if (!set.size) inFlight.delete(key)
  }
  const scope = tokenScopes.get(token)
  if (scope) {
    tokenScopes.delete(token)
    const next = (inFlightScopes.get(scope) || 0) - 1
    if (next > 0) inFlightScopes.set(scope, next)
    else inFlightScopes.delete(scope)
  }
}
function receiptScopeFor(row, revision) {
  if (!row) return null
  return JSON.stringify([row.host ?? null, row.id ?? null, draftSession(row) ?? null,
    row.roundId ?? null, row.at ?? null, revision ?? null])
}
function isProtectedScope(scope) {
  if (!scope) return false
  if (isScopeInFlight(scope)) return true
  if (selected && detail && receiptScopeFor(selected, detail.revision) === scope) return true
  return isLiveBoardScope(scope)
}
function isAuthoritativeDetailReceipts(row, data) {
  if (!row || !data) return false
  if (!row.canReply || data.readOnly || !data.access || data.verification) return false
  if (!data.receipts || typeof data.receipts !== 'object' || Array.isArray(data.receipts)) return false
  if (typeof data._detailSeq !== 'number') return false
  if (lastError || !board || !taskDataReady(board, row.host)) return false
  const latest = board.rows.find(r=>r.id===row.id && r.host===row.host &&
    r.source===row.source && r.botId===row.botId)
  if (latest && !latest.canReply) return false
  return true
}
const SAME_SESSION_BUSY_REJECTIONS = [
  '当前会话正在发送或切换模型，请稍后重试',
  '当前会话正在发送'
]
const PRE_SEND_REJECTIONS = [
  '会话标识已变化，请刷新',
  '会话不唯一，送达待核对，请查看原会话',
  '任务已变化，请刷新',
  '任务已变化，请重新打开详情',
  '数据不完整，请先刷新',
  '请核对回复内容',
  '问题或选项已变化，请在原会话核对',
  '同一问题只能提交一次',
  '请先打开原会话',
  '会话状态已变化，请在原会话中核对',
  '事项或问题已变化，请重新打开详情',
  '请选完所有待答项后一起提交'
]
function isSameSessionBusyRejection(messageText) {
  return SAME_SESSION_BUSY_REJECTIONS.some(code=>matchesMessage(messageText,code))
}
function isConfirmedPreSendRejection(messageText) {
  return PRE_SEND_REJECTIONS.some(code=>matchesMessage(messageText,code))
}
const chat = conversationPanel(api,request,syncDetail,phase=>{
  if (phase==='close') return closeDetail()
  if (phase==='previous' || phase==='next') {
    if (!$('reading').hidden) $(phase==='previous'?'prevResult':'nextResult').click()
    return
  }
  if (phase==='search') return nav.search()
  if (phase==='previousGroup' || phase==='nextGroup') nav.step(phase==='previousGroup'?-1:1)
},retryVerification,()=>approvalDock?.mode() || '')

// One fresh snapshot and one read-only detail request per opening. A
// replaced selection (even the same card reopened) owns a different grant.
function retryVerification() {
  const origin=selected,original=detail
  if (!origin?.conversationKey || origin.checked || approvalDock.isVerified() || isInFlight(draftKey(origin)) || modelControls.busy()) return false
  if (!origin.canReply && original?.verification!=='ambiguous') return false
  origin.checked=true
  approvalDock.markVerified()
  const current=()=>selected===origin && detail===original
  function failed(code) {
    if (!current()) return
    if (original) chat.showIssue(code)
    else $('context').textContent=verificationMessage(code)
  }
  verificationTimer=setTimeout(async()=>{
    if (!current()) return
    await fetchBoard(true,false,true)
    if (!current()) return
    const issue=lastError?'refresh':taskDataIssue(board,origin.host)
    if (issue) return failed(issue)
    const row=board.rows.find(r=>r.id===origin.id && r.host===origin.host)
    if (!row || !draftSession(row) || draftSession(row)!==draftSession(origin)) return failed('location')
    if (!origin.canReply) return failed('ambiguous')
    if (draftKey(row)!==draftKey(origin) || row.lane!==origin.lane || !row.canReply)
      return failed('question')
    try {
      const data=await loadDetail(row)
      if (!current()) return
      const latest=board.rows.find(r=>r.id===row.id)
      if (!latest || draftKey(latest)!==draftKey(row) || latest.lane!==row.lane ||
          latest.conversationAgent!==row.conversationAgent || !latest.canReply ||
          original && data.version!==original.version) return failed('question')
      if (lastError || !taskDataReady(board,row.host)) return failed(lastError?'refresh':taskDataIssue(board,row.host))
      if (data.readOnly || !data.access) return failed(data.verification || (data.history?.error==='identity'?'identity':'grant'))
      await openDetail(row,null,{...data,retriedDrawer:true},true,true)
    } catch (error) {
      failed(detailIssue(error))
    }
  },300)
  return true
}

function detailIssue(error) {
  if (error.message===t('会话标识已变化，请刷新')) return 'location'
  return [t('任务已变化，请刷新'),t('任务已变化，请重新打开'),t('任务已变化，请重新打开详情')].includes(error.message)?'question':'lookup'
}
api.plugin.on('drawer-width',drawerSize.sync)
let lastError = ''
handleLinks($('drawer'),api,message)
const time = at => new Date(at).toLocaleTimeString(locale,{hour12:false})
const fullTime = at => new Date(at).toLocaleString(locale,{hour12:false})

function message(text,origin) {
  if (origin && origin===selected) { feedback(text); return }
  window.clearTimeout(toastTimer)
  $('toast').textContent = text
  $('toast').hidden = !text
  toastTimer = window.setTimeout(()=>$('toast').hidden=true,4000)
}
async function action(name,input,control) {
  const origin = $('drawer').contains(control) ? selected : null
  const selection = selected
  function report(text,error=false) {
    if (name!=='jump' || !origin) return message(text,origin)
    if (origin!==selected) return
    $('jumpFeedback').classList.toggle('error',error)
    $('jumpFeedback').textContent=text
  }
  control.disabled = true
  try {
    if (name!=='jump') return message(await request(name,input),origin)
    report(t('正在定位…'))
    let result = await request(name,{...input,tickets:true})
    while (result?.ticket) {
      await new Promise(resolve=>setTimeout(resolve,250))
      result = await request('jumpResult',{ticket:result.ticket})
    }
    if (selection!==selected) return
    report(result)
  }
  catch(error) { report(error.message,true) }
  finally { control.disabled = false }
}
function relative(at) {
  if (!at) return ''
  const min = Math.floor((Date.now()-at)/60000)
  if (min<1) return t('刚刚')
  if (min<60) return min+t('分')
  if (min<1440) return Math.floor(min/60)+t('时')
  return Math.floor(min/1440)+t('天')
}
function change(patch) {
  closeDetail(false)
  Object.assign(state,patch)
  $('openSession').hidden = true
  if ($('search').value!==state.query) $('search').value = state.query
  render()
  $('board').scrollTo(0,0)
}
function changeScope(patch) {
  change({source:'all',owner:null,query:'',lane:'',quiet:false,...patch})
  if (state.quiet) document.querySelector('.lane.quiet')?.scrollIntoView({block:'start'})
}
function switchMode(mode) {
  if (views[mode]===state) return
  const {row} = state
  state = views[mode]
  change({row})
}
function showGroups() {
  if (matchMedia('(max-width:555px)').matches) closeDetail(false)
  switchMode('group')
}
function locateLane(lane) {
  change({lane:state.lane===lane ? '' : lane})
}
function locateLaneInView(lane) {
  const head = document.querySelector('.grid .lane.'+lane+' .lane-head')
  if (!head) return
  const grid = document.querySelector('.grid')
  $('board').scrollTo(head.getBoundingClientRect().left-grid.getBoundingClientRect().left,0)
  if (!matchMedia('(prefers-reduced-motion:reduce)').matches) {
    head.animate([{background:'var(--selection)'},{background:'var(--canvas)'}],{duration:420})
  }
}
function controls(counts) {
  for (const field of ['source','mode']) {
    for (const b of $(field).children) active(b,state[field]===b.dataset[field])
  }
  // Keep the focused statistic in place when a filter changes or the board refreshes.
  for (const k of [...Object.keys(short),'unread']) {
    let b = $('stats').querySelector('.'+k)
    if (!b) {
      b = button(k,'',()=>locateLane(k))
      if (k==='unread') {
        b.append(el('i','bell'),t('未读'),el('b',''))
      } else {
        const label = ['needs','running'].includes(k) ? lanes[k] : short[k]
        b.append(el('span','dot'),el('span','stat-label',label),el('b',''))
        b.dataset.short = short[k]
      }
      $('stats').append(b)
    }
    b.title = state.lane===k ? t('返回全部状态') : t('只看')+lanes[k]
    b.querySelector('b').textContent = counts[k]
    b.setAttribute('aria-label',lanes[k]+' '+counts[k])
    b.classList.toggle('zero',!counts[k])
    active(b,state.lane===k)
  }
  $('density').querySelector('span').textContent = state.row?t('卡片'):t('单行')
  $('density').title = state.row?t('切换到信息卡片'):t('切换到紧凑单行')
  $('density').setAttribute('aria-label',$('density').title)
}
function startTime(schedule,compact=state.row) {
  const at = schedule?.at
  if (!at) {
    return el('span','start',schedule?.unavailable ? t('排期读取失败') : t('开始时间待定'))
  }
  const start = new Date(at)
  const today = new Date()
  const tomorrow = new Date(today)
  tomorrow.setDate(today.getDate()+1)
  const month = start.getMonth()+1
  let day = english ? start.toLocaleDateString(locale,{month:'short',day:'numeric'}) : month+'月'+start.getDate()+'日'
  if (start.toDateString()===today.toDateString()) day = t('今天')
  else if (start.toDateString()===tomorrow.toDateString()) day = t('明天')
  else if (compact) day = month+'/'+start.getDate()
  else if (start.getFullYear()!==today.getFullYear()) day = english ? day+', '+start.getFullYear() : start.getFullYear()+'年'+day
  const clock = start.toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
  const stamp = el('time','start',schedule.due ? clock : day+' '+clock)
  stamp.dateTime = start.toISOString()
  const label = schedule.due ? t('计划时间已到') : t('下次开始')
  stamp.title = label+' '+fullTime(at)
  if (!compact) stamp.prepend(el('span','start-label',label+' '))
  else if (schedule.due) stamp.append(t(' 已到'))
  return stamp
}
function card(r) {
  const host = hosts.get(r.host)
  const item = el('article','card '+r.lane+(state.row?' row':'')+(r.read?' read':''))
  item.dataset.rowId = r.id
  const unread = r.lane==='done' && !r.read
  item.classList.toggle('unread',unread)
  if (r.read && completed.get(completionKey(r))?.read===false) item.classList.add('just-read')
  if (selected?.id===r.id) item.setAttribute('aria-current','true')
  const title = el('button','title',r.title)
  title.setAttribute('aria-controls','drawer')
  item.onclick = event=>{
    if (event.target.closest('.go')) return
    openDetail(r,event.target.closest('button') || title)
  }
  const workers=r.workers?.length ? progress(r.workers) : ''
  const start = r.lane==='waiting' && !r.replied ? startTime(r.schedule) : null
  title.title = [r.title,start?.title || start?.textContent,r.context,r.note,workers,t(r.hint)].filter(Boolean).join('\n')
  title.setAttribute('aria-label',(unread?t('未读 · '):'')+[r.title,workers].filter(Boolean).join(' · '))
  if (unread && !state.row) title.prepend(el('i','bell'))
  const date = el('time','',relative(r.at))
  if (r.at) {
    date.dataset.relativeAt = r.at
    date.title = (start?t('最近更新 '):'')+fullTime(r.at)
  }
  const parts = []
  const chip = el('span','host',host.short)
  chip.title = host.name
  parts.push(chip)
  if (r.owner && r.owner!==r.title) {
    const owner = el('span','owner',r.owner)
    owner.title = (r.source==='bot'?'Bot · ':t('项目 · '))+r.owner
    parts.push(owner)
  }
  if (r.replied && r.lane==='waiting' && state.row) parts.push(el('span','hint',t('已回复')))
  else if (r.hint==='计划' || r.hint==='Agent 待处理') parts.push(el('span','hint',t(r.hint)))
  if (r.lane==='done') {
    const label = el('span','read-slot')
    if (r.read) {
      label.classList.add('read-label')
      label.textContent = t('✓ 已读')
    } else {
      label.dataset.reserve = t('✓ 已读')
      if (state.row) label.append(el('i','bell'))
    }
    parts.push(label)
  }
  const meta = el('div','meta')
  meta.append(...parts)
  let bottom = item
  if (state.row) {
    item.append(meta,title)
    if (workers) {
      const count=el('span','worker-count',r.workers.length)
      count.title=workers
      item.append(count)
    }
    item.append(start || date)
  } else {
    item.append(title)
    if (start) item.append(start)
    if (r.context) item.append(el('div','context',r.context))
    if (r.note) {
      const note = el('div','note',r.note)
      note.title = r.note
      item.append(note)
    }
    if (workers) {
      const info=el('div','worker-progress',workers)
      const pending=r.workers.find(c=>c.lane==='needs')
      if (pending) {
        info.classList.add('attention')
        info.append(el('div','worker-question',[pending.title,pending.preview].filter(Boolean).join(' · ')))
      }
      item.append(info)
    }
    bottom = el('div','bottom')
    bottom.append(meta,date)
    item.append(bottom)
  }
  if (r.lane==='needs') {
    const handle = el('button','handle',t('处理'))
    handle.setAttribute('aria-controls','drawer')
    handle.setAttribute('aria-label',t('处理 · ')+r.title)
    bottom.append(handle)
  }
  if (r.jump) {
    const go = button('go',t('直达 ↗'),()=>action('jump',{id:r.id},go))
    go.title = t('直达 · ')+host.name
    go.setAttribute('aria-label',go.title+' · '+r.title)
    bottom.append(go)
  }
  return item
}
function group({lane,title,rows},unread=[]) {
  const box = el('section','lane '+lane)
  box.dataset.lane = lane
  const head = el('h2','lane-head')
  if (lane==='quiet') head.append(title,el('small','',rows.length))
  else {
    const focus = button('lane-title','',()=>{
      change({lane:state.lane ? '' : lane})
      document.querySelector('.lane.'+lane+' .lane-title').focus({preventScroll:true})
      locateLaneInView(lane)
    })
    focus.title = state.lane ? t('返回全部状态') : t('只看')+title
    focus.setAttribute('aria-pressed',String(!!state.lane))
    const onlyUnread = state.lane==='unread'
    focus.append(el('span',onlyUnread?'bell':'signal'),title,el('small','',onlyUnread?unread.length:rows.length))
    if (state.lane) focus.append(el('span','back',t('返回四列')))
    head.append(focus)
    if (lane==='done' && unread.length) {
      const all = button('mark-all',t('全部已读'),()=>markRead(unread,all))
      all.title = t('标记当前筛选范围内的 ')+unread.length+t(' 个结果为已读')
      head.append(all)
    }
  }
  const cards = el('div','cards')
  for (const r of rows) cards.append(card(r))
  if (!rows.length) {
    const blank = {needs:t('暂无待处理任务'),running:t('暂无进行中的任务'),waiting:t('暂无等待或计划'),done:t('最近 24 小时暂无完成记录')}
    const filtered = state.host!=='all' || state.source!=='all' || state.owner || state.query.trim()
    cards.append(el('div','empty',state.lane==='unread'?t('暂无未读结果'):filtered?t('暂无匹配任务'):blank[lane]))
  }
  box.append(head,cards)
  return box
}
function showIssues(open) {
  $('issues').hidden = !open
  $('issueToggle').setAttribute('aria-expanded',String(open))
}

function health() {
  const errors = [lastError,board?.railNotice].filter(Boolean)
  if (board && Date.now()-board.at>90000) errors.unshift(t('数据已过期，请刷新'))
  const affected = new Set()
  const groups = new Map()
  for (const problem of board?.problems || []) {
    const status = problem.at ? t('数据过期 ')+time(problem.at) : t('数据缺失')
    if (!problem.host) {
      errors.push(t(problem.label)+' · '+status+' ('+problem.code+')')
      continue
    }
    affected.add(problem.host)
    const key = JSON.stringify([problem.host,problem.code,status])
    if (!groups.has(key)) {
      const name = hosts.get(problem.host)?.name || problem.host
      groups.set(key,{title:name+' · '+status+' ('+problem.code+')',sources:[]})
    }
    groups.get(key).sources.push(problem.botSource ? problem.source : t(problem.source || problem.label))
  }
  nav.updateHostStatus(host=>!lastError && taskDataReady(board,host))
  const toggle = $('issueToggle')
  toggle.hidden = !errors.length && !affected.size
  if (toggle.hidden) {
    showIssues(false)
    $('issueList').textContent = ''
    return
  }
  const count = affected.size
  let label = t('同步异常')
  if (!errors.length) {
    label = english ? (count===1?'1 host affected':count+' hosts affected') : count+' 台设备数据异常'
  }
  toggle.title = label
  toggle.setAttribute('aria-label',label)
  $('issueLabel').textContent = label
  $('issueTitle').textContent = label
  for (const group of groups.values()) errors.push(group.title+'\n'+group.sources.join(english?', ':'、'))
  const text = errors.join('\n\n')
  if ($('issueList').textContent!==text) $('issueList').textContent = text
}
function renderList(reset,unchanged) {
  hosts = new Map(board.hosts.map(h=>[h.id,{...h,short:h.id==='local'?t('本机'):h.name}]))
  if (state.host!=='all' && !hosts.has(state.host)) state.host='all'
  const scope = directoryFor(board,state)
  if (state.owner && !scope.owners.has(state.owner)) state.owner = null
  const {mode,host,owner,source,lane,query,hideRead} = state
  const key = JSON.stringify([mode,host,owner,source,lane,query,hideRead])
  const previous = reset || key!==scopeKey ? undefined : completed
  const {groups,counts,quiet,unread} = select(board,state,scope.owners,previous)
  const done = groups.find(group=>group.lane==='done')?.rows || []
  // A manual refresh can reset the order without changing a single row.
  if (unchanged && done.length===completed.size &&
      done.every((row,i)=>completed.get(completionKey(row))?.index===i)) return
  scopeKey = key
  readingQueue = lane==='unread' ? done : unread
  controls({...counts,unread:unread.length})
  nav.render(state,scope)
  const focused = document.activeElement
  const prior = focused.closest('.card')?.dataset.rowId
  const heading = focused.closest('.lane-title')?.closest('.lane')?.dataset.lane
  const grid = el('div',state.lane ? 'grid single' : 'grid')
  grid.append(...groups.map(column=>group(column,unread)))
  completed = new Map(done.map((row,index)=>[completionKey(row),{index,read:row.read}]))
  const {scrollLeft,scrollTop}=$('board')
  $('board').replaceChildren(grid)
  $('quiet').hidden = !quiet.length || !!state.lane
  const expanded = state.quiet
  $('quiet').textContent = (expanded?t('收起'):t('展开'))+t('静默工作区 ')+quiet.length
  $('quiet').setAttribute('aria-expanded',String(expanded))
  if (expanded && !$('quiet').hidden) $('board').append(group({lane:'quiet',title:lanes.quiet,rows:quiet}))
  $('board').scrollLeft=scrollLeft
  $('board').scrollTop=scrollTop
  if (prior) cardFor(prior)?.querySelector('.'+focused.className)?.focus({preventScroll:true})
  if (heading) grid.querySelector('.'+heading+' .lane-title')?.focus({preventScroll:true})
}

// A refresh may finish between pointer down and click. Preserve the controls
// when the feed and filters match, even as the clock and diagnostics advance.
let renderedList
function render(reset=false) {
  if (!snapshot) return
  board = pendingReads.size ? {...snapshot,rows:snapshot.rows.map(row=>
    row.lane==='done' && pendingReads.has(readKey(row)) ? {...row,read:true} : row)} : snapshot
  const key = JSON.stringify([board.hosts,board.rows,state,new Date().toDateString()])
  const unchanged = key===renderedList
  if (!unchanged || reset) {
    renderList(reset,unchanged)
    renderedList = key
  }
  if (unchanged) {
    for (const stamp of $('board').querySelectorAll('time[data-relative-at]')) {
      const label = relative(Number(stamp.dataset.relativeAt))
      if (label!==stamp.textContent) stamp.textContent = label
    }
  }
  $('updated').textContent = english ? 'Updated '+time(board.at) : time(board.at)+' 更新'
  refreshLiveBoardScopes()
  health()
  syncDetail()
}

async function fetchBoard(refresh=false,reset=refresh,wait=false) {
  if (loading) {
    pendingLoad ??= {}
    pendingLoad.refresh ||= refresh
    pendingLoad.reset ||= reset
    if (wait) return (pendingLoad.done ??= Promise.withResolvers()).promise
    return
  }
  loading = true
  $('refresh').disabled = $('retryIssues').disabled = true
  try {
    const saved = [...pendingReads].filter(([,confirmed])=>confirmed)
    snapshot = await request('snapshot',{refresh,mode:state.mode,locale})
    for (const [key] of saved) pendingReads.delete(key)
    if (english) for (const host of snapshot.hosts) {
      if (host.id==='local') host.name = host.name.replace(/^本机(?= |$)/,'Local')
    }
    snapshot = {...snapshot,rows:snapshot.rows.map(row=>{
      const title = rowTitle(row)
      return title===row.title ? row : {...row,title}
    })}
    if(snapshot.rail && !snapshot.rail.active) displayReload(null)
    displayRail(snapshot.rail)
    lastError = ''
    render(reset)
  } catch(error) {
    lastError = (board?t('数据过期'):t('数据缺失'))+' · '+error.message
    if (!board) $('board').textContent=t('点击刷新重试')
    health()
    syncDetail()
  } finally {
    loading = false
    $('refresh').disabled = $('retryIssues').disabled = false
    if (pendingLoad) {
      const next = pendingLoad
      pendingLoad = null
      const queued=fetchBoard(next.refresh,next.reset)
      if (next.done) void queued.then(next.done.resolve,next.done.reject)
    }
  }
}

function feedback(text,error=false,sync=false) {
  const node = $('feedback')
  node.classList.toggle('error',error)
  node.classList.toggle('sync',sync)
  const value = text == null ? '' : String(text)
  if (!node.firstElementChild && node.textContent === value &&
      node.childNodes.length === (value ? 1 : 0)) return
  node.textContent = value
}

function updatePreview(row) {
  $('drawer').className = row.lane
  $('stamp').textContent = relative(row.at)
  $('stamp').title = row.at ? fullTime(row.at) : ''
  $('schedule').replaceChildren()
  if (row.lane==='waiting' && !row.replied) $('schedule').append(startTime(row.schedule,false))
  const notes = {needs:t('待你确认'),running:t('最新进展'),waiting:t('等待原因与计划'),done:t('完成结果')}
  const content = [detail.original,detail.detail,$('description').textContent,detail.context,...detail.choices.map(d=>d.question)]
  $('progress').hidden = !row.note || row.lane==='done' ||
    content.some(text=>text?.includes(row.note))
  $('noteLabel').textContent = notes[row.lane] || ''
  documents.show($('note'),$('progress').hidden ? '' : row.note)
}

function pendingAnswers() {
  return unansweredChoices(detail.choices,detail.receipts).map(index=>({
    index,picks:[...detail.picks[index]]
  }))
}

function prepareCombinedControls(locked,hidden,inFlightCurrent) {
  const answers = detail.grouped && !hidden ? pendingAnswers() : []
  if (!answers.length) return false
  const count = answers.filter(answer=>answer.picks.length).length
  $('answerCount').textContent = t('已选 ')+count+'/'+answers.length+t(' 项')+(count && !inFlightCurrent ? t(' · 未发送') : '')
  $('submitAll').disabled = locked || count!==answers.length
  $('submitAll').textContent = answers.length>1 ? t('一起提交') : t('提交所选')
  return true
}

function liveDetailState() {
  if (!selected || !detail || !board) return null
  const row = board.rows.find(r=>r.id===selected.id && r.host===selected.host &&
    r.source===selected.source && r.botId===selected.botId)
  const sameRound = Boolean(row && row.roundId===selected.roundId && draftSession(row)===draftSession(selected))
  const sameVersion = Boolean(sameRound && row.at===selected.at && row.revision===detail.revision)
  const accepted = fullyReplied(detail.choices,detail.receipts)
  const waiting = Boolean(row?.lane==='waiting' && row.replied)
  const stale = !sameVersion || row.canReply!==selected.canReply || (row.lane!==selected.lane && !waiting)
  const unavailable = !!lastError || !taskDataReady(board,selected.host)
  const inFlightCurrent = isInFlight(draftKey(selected))
  const missingAccess = Boolean(selected.canReply && !detail.access)
  const blocked = stale || unavailable || chat.readOnly() || !!detail.updating || missingAccess
  return {row,sameRound,sameVersion,accepted,waiting,stale,unavailable,inFlightCurrent,missingAccess,blocked}
}

function canSubmitCurrent() {
  const live = liveDetailState()
  if (!live || !live.row || !selected.canReply) return false
  if (live.blocked || live.inFlightCurrent || modelControls.busy()) return false
  return Boolean(detail.access)
}

function canActOnDecision(index, optionIndex) {
  if (!canSubmitCurrent() || !detail.available) return false
  const receipts = normalizeReceipts(detail.receipts)
  if (receipts.manual || receipts[normalizeReceiptKey(index)]) return false
  const d = detail.choices[index]
  if (!d || !Array.isArray(d.replies) || optionIndex<0 || optionIndex>=d.replies.length) return false
  // Defensive invariant: non-grouped yet multiple unanswered choice questions cannot submit immediately.
  if (!detail.grouped && unansweredChoices(detail.choices,receipts).length>1) return false
  return true
}

function openDetailsAndScroll() {
  chat.showDetails()
  $('askCard').scrollIntoView?.({block:'nearest'})
}

function buildDockContext(live, hasCombined) {
  const inChatView = $('drawer').hasAttribute('data-chat') && !$('chatStage').hidden
  const hasUnsentPicks = Boolean(detail?.picks?.some((picks,i)=>picks.size && !detail.receipts?.[normalizeReceiptKey(i)]))
  return {
    inChatView,
    selected,
    detail,
    row:live?.row || null,
    sameVersion:Boolean(live?.sameVersion),
    waiting:Boolean(live?.waiting),
    stale:Boolean(live?.stale),
    unavailable:Boolean(live?.unavailable),
    readOnly:chat.readOnly(),
    modelBusy:modelControls.busy(),
    inFlightCurrent:Boolean(live?.inFlightCurrent),
    sessionKey:selected ? draftSession(selected) : null,
    hasCombined:Boolean(hasCombined),
    hasUnsentPicks,
    isReactCard:Boolean(nativeCard),
    canActOnDecision
  }
}

approvalDock = createApprovalDock({
  getContext:()=>{
    const live = liveDetailState()
    if (!live) return null
    const answered = live.waiting || (live.sameVersion && live.row?.awaitingAnswer && live.accepted)
    const hasCombined = detail.grouped && !(live.stale || answered || !!detail.receipts.manual) && pendingAnswers().length>0
    return buildDockContext(live, hasCombined)
  },
  chat,
  onDiscreteRelayout:()=>chat.relayout(),
  onOpenDetails:openDetailsAndScroll,
  onSync:()=>syncDetail(),
  onActivateOption:(index,i)=>activateOption(index,i)
})

function syncJump(row) {
  // A just-read archived result can disappear on refresh while still displayed.
  const link = (row || selected)?.sessionLink
  const button = $('copySession')
  button.hidden = !link
  button.onclick = link ? async ()=>{
    const origin = selected
    const copied = await copy(link) || await request('copySession',{link}).catch(()=>false)
    if (origin===selected) message(copied ? t('原对话链接已复制，粘贴到看板搜索框后按回车打开') : t('复制失败，请重试'))
  } : null
  const jump = $('jump')
  jump.hidden = !row?.jump
  if (jump.hidden) return
  const kind = row.target ?? detail?.target
  const target = {chat:t('原会话 ↗'),session:t('原会话 ↗'),bot:'Bot ↗'}[kind] || t('工作区 ↗')
  jump.textContent = (row.host==='local'?'':t('配对主机 · '))+target
}

function syncDetail() {
  if (!selected) return
  const row = board.rows.find(r=>r.id===selected.id && r.host===selected.host &&
    r.source===selected.source && r.botId===selected.botId)
  // Navigation uses the current task ID. Replies belong to the loaded revision. Worker links use stable keys.
  syncJump(row)
  updateReading()
  if (!detail) {
    approvalDock.resetToSheet()
    return
  }
  const sameRound = row && row.roundId===selected.roundId && draftSession(row)===draftSession(selected)
  const sameVersion = sameRound && row.at===selected.at && row.revision===detail.revision
  const accepted = fullyReplied(detail.choices,detail.receipts)
  const waiting = row?.lane==='waiting' && row.replied
  const stale = !sameVersion || row.canReply!==selected.canReply || (row.lane!==selected.lane && !waiting)
  const inFlightCurrent = isInFlight(draftKey(selected))
  // Status changes and decisions need a new board action grant. Reuse
  // the native view while the verified address and agent stay the same.
  const sameChat = row && draftSession(row)===draftSession(selected) &&
    row.canReply && row.conversationAgent===selected.conversationAgent
  const unavailable = !!lastError || !taskDataReady(board,selected.host)
  if (!chat.failed() && row && row.conversationKey && row.conversationKey===selected.conversationKey &&
      row.canReply && (!sameChat || !selected.canReply) && !unavailable &&
      !inFlightCurrent && !$('reply').value && !modelControls.busy()) {
    void openDetail(row)
    return
  }
  if (!chat.failed() && stale && sameRound && row.lane!=='done' && (waiting || accepted) && !inFlightCurrent && !$('reply').value &&
      !(sameChat && detail.ticket)) {
    void openDetail(row)
    return
  }
  const answered = waiting || (sameVersion && row.awaitingAnswer && accepted)
  if (stale) {
    // An older close note must not turn into the current decision prompt.
    $('progress').hidden=true
    $('note').replaceChildren()
    $('schedule').replaceChildren()
    detail.preview=null
  }
  if (sameVersion && !stale && detail.preview!==row) {
    updatePreview(row)
    detail.preview = row
  }
  if (row) {
    if (!row.number && $('title').textContent!==row.title) $('title').textContent = row.title
    $('phase').className = answered ? 'waiting' : row.lane
    $('phase').textContent = answered ? t('已回复') : lanes[row.lane]
  }
  if (selected.conversationKey && selected.conversationKey!==row?.conversationKey &&
      !(selected.archived && !row)) {
    chat.close()
    approvalDock.resetToSheet()
    clearCard()
    $('choices').replaceChildren()
    $('context').textContent=t('会话标识已变化，请刷新')
    $('original').textContent=$('description').textContent=''
    $('reply').value=''
    $('children').replaceChildren()
    $('links').replaceChildren()
    $('compose').hidden=true
    $('send').disabled=$('reply').readOnly=true
    $('criteria').textContent=''
    modelControls.reset()
    detail=null
    feedback(t(row?'任务已更新，请重新打开详情':'当前列表中已找不到此任务'),true,true)
    return
  }
  chat.sync(!!sameChat && !unavailable && !Object.values(detail.receipts).includes('unknown'))
  // An early detail can predate the window handshake. Revalidate once per
  // opening, never interrupt a draft, a reader in task details or a Bot form.
  if (detail.drawerReady && sameChat && !stale && !unavailable && !inFlightCurrent && !modelControls.busy() &&
      row.lane==='needs' && !row.number && !detail.ticket && !detail.retriedDrawer &&
      !chat.readOnly() && !$('conversation').hidden && !$('reply').value &&
      document.activeElement!==$('reply') && !document.hidden) {
    void openDetail(row,null,loadDetail(row).then(data=>({...data,retriedDrawer:true})),selected.checked,true)
    return
  }
  if (sameChat && detail.ticket && !unavailable && !inFlightCurrent && !chat.readOnly() &&
      chat.native() && !detail.updating && !detail.updateFailed &&
      (row.revision!==detail.revision || row.roundId!==selected.roundId ||
       row.lane!==selected.lane && !waiting)) void refreshConversation(row)
  queueRead()
  const missingAccess = Boolean(selected.canReply && !detail.access)
  const blocked = stale || unavailable || chat.readOnly() || !!detail.updating
  if (!blocked && $('feedback').classList.contains('sync')) feedback('')
  const pending = inFlightCurrent || !!detail.receipts.manual
  // Only an explicit review can transfer text to a newer version of this chat.
  const canKeepDraft = stale && !chat.failed() && sameRound && draftSession(row) && row.canReply && !waiting && !accepted &&
    (draftKey(row)===draftKey(selected) || !drafts.has(draftKey(row)))
  const workers=row?.workers || []
  const ready=!board.rail || !!(board.rail.active && board.rail.capabilities?.navigationBridge)
  const key=JSON.stringify([workers,ready])
  if (detail.workerKey!==key) {
    const origin=selected
    workerList($('children'),workers,ready,(child,b)=>{
      if (selected!==origin || !b.isConnected || b.disabled || lastError || !taskDataReady(board,origin.host)) return
      const current=board.rows.find(r=>r.id===origin.id && r.host===origin.host &&
        r.source===origin.source && r.botId===origin.botId)
      if (!child.key || !current?.workers?.some(w=>w.jump && w.key===child.key)) return
      return action('jump',{id:current.id,workerKey:child.key},b)
    })
    detail.workerKey=key
  }
  for (const b of $('children').querySelectorAll('button')) b.disabled = !row || unavailable
  $('compose').hidden = chat.native() || !selected.canReply || (row && !row.canReply && !$('reply').value) || ((accepted || waiting) && !$('reply').value)
  modelControls.update(selected,detail,blocked || pending || missingAccess,board.modelBridge && !chat.readOnly() && !$('compose').hidden,board.at)
  const locked = blocked || pending || missingAccess || modelControls.busy()
  $('send').disabled = locked || !$('reply').value.trim()
  $('reply').readOnly = pending || unavailable || chat.readOnly() || (stale && !canKeepDraft)
  $('notice').hidden = stale
  const status = $('feedback')
  const nearReply = canKeepDraft && !$('compose').hidden
  if (nearReply && status.parentElement!==$('compose')) $('compose').prepend(status)
  else if (!nearReply && status.parentElement===$('compose')) $('jumpFeedback').after(status)
  const hasCombined = prepareCombinedControls(locked,stale || answered || !!detail.receipts.manual,inFlightCurrent)
  const multiUnansweredNonGrouped = !detail.grouped && unansweredChoices(detail.choices,detail.receipts).length>1
  const decisions = detail.choices.map((decision,index)=>{
    const available = selected.canReply && detail.available && decision.replies.length>0 && !multiUnansweredNonGrouped
    let guide = decision.multi ? t('可多选，选好后一次提交') : t('点击选项，直接答复原会话')
    if (detail.grouped) guide = decision.multi ? t('可多选') : t('单选')
    if (!available) guide = decision.replies.length ? t('请在原会话核对并作答') : t('请用文字回复')
    const receipt = detail.receipts[normalizeReceiptKey(index)]
    const disabled = locked || !detail.available || !selected.canReply || !!receipt || multiUnansweredNonGrouped
    const replied = receipt==='accepted' || detail.receipts.manual==='accepted' || (sameVersion && row.replied)
    if (replied) guide = answered && detail.choices.length===1 ? t('原会话已接收，等待处理') : t('已回复')
    else if (stale) guide = nearReply ? '' : t('任务已更新，请重新打开详情')
    else if (receipt==='unknown') guide = t('送达待核对，请查看原会话')
    else if (receipt==='failed') guide = t('提交失败，请重新打开详情核对')
    return {...decision,guide,disabled,hidden:replied || stale,picks:detail.picks[index],
      submit:decision.multi && available && !detail.grouped}
  })
  if (nativeCard) nativeCard.update({decisions,onPick:activateOption,onSubmit:submitPicks})
  else for (const [index,section] of [...$('choices').children].entries()) {
    const {guide,disabled,hidden,picks,multi} = decisions[index]
    const immediate = !multi && !detail.grouped
    section.querySelector('.guide').textContent = guide
    const optionButtons = section.querySelectorAll('.options > .option-row > button.option')
    for (const [j,optionButton] of optionButtons.entries()) {
      optionButton.hidden = hidden
      optionButton.disabled = disabled
      if (!immediate) {
        active(optionButton,picks.has(j))
        const badge = optionButton.querySelector('b')
        if (badge) badge.textContent = picks.has(j) ? '✓' : j+1
      }
    }
    const submitBtn = section.querySelector('.submit-picks')
    if (submitBtn) {
      submitBtn.hidden = hidden
      submitBtn.disabled = disabled || !picks.size
    }
  }
  const live = {row,sameRound,sameVersion,accepted,waiting,stale,unavailable,inFlightCurrent,missingAccess,blocked}
  approvalDock.sync(buildDockContext(live, hasCombined))
  if (blocked && !inFlightCurrent && (stale || selected.canReply)) {
    if (!stale && chat.readOnly() && !unavailable) return
    if (stale && chat.native() && !detail.updateFailed &&
        (!detail.choices.length || accepted || waiting || detail.updating) &&
        !(row?.number && row.lane==='needs' && !accepted && !waiting && !detail.updating) && !unavailable) {
      if (status.classList.contains('sync')) feedback('')
      return
    }
    const received = Object.values(detail.receipts).includes('accepted')
    if (stale && !canKeepDraft && sameRound && row.lane===selected.lane && (received || waiting) && row.lane!=='done') {
      feedback(row?.lane==='needs' ? t('任务有新的待处理内容，请重新打开详情') : t('原会话已接收，任务已更新'),false,true)
      return
    }
    if (!stale) return feedback(t('数据不完整，请刷新后再答复'),true,true)
    if (!row) return feedback(t('当前列表中已找不到此任务'),false,true)
    const draft=$('reply').value
    if (modelControls.busy() || (draft && !canKeepDraft)) return feedback(t('任务已更新，请重新打开详情'),true,true)
    const moved = row.lane!==selected.lane
    const notice = moved ? t('任务已转为')+lanes[row.lane] :
      !sameRound && row.lane==='done' ? t('有新的完成结果') : t('任务已更新')
    let review=status.querySelector('.review')
    if (!review || status.firstChild.textContent!==notice) {
      feedback(notice,false,true)
      review=el('button','review')
      status.append(review)
    }
    if (!review.disabled) {
      const label = t(draft?'重读并保留草稿':moved?'查看最新进展':'重新读取详情')
      if (review.textContent!==label) review.textContent=label
    }
    review.onclick=()=>{
      if (!board.rows.includes(row) || selected?.id!==row.id || isInFlight(draftKey(selected)) || modelControls.busy()) return
      if (canKeepDraft) void reviewDetail(row,review)
      else {
        const sameCandidate = Boolean(
          selected && detail &&
          row.id===selected.id && row.host===selected.host &&
          draftSession(row)===draftSession(selected) &&
          (row.roundId ?? null)===(selected.roundId ?? null) &&
          row.revision===detail.revision &&
          row.canReply===selected.canReply
        )
        void openDetail(row,null,undefined,sameCandidate && Boolean(selected.checked),sameCandidate)
      }
    }
  }
}

function submitPicks(index) {
  if (!canSubmitCurrent() || !detail?.available) return
  const receipts = normalizeReceipts(detail.receipts)
  if (receipts.manual || receipts[normalizeReceiptKey(index)]) return
  const picks = detail.picks[index]
  if (picks?.size) void submit({choice:{index,picks:[...picks]}})
}

function pick(index,i) {
  if (!canActOnDecision(index,i)) return
  const d = detail.choices[index]
  const picks = detail.picks[index]
  if (!d.multi && !detail.grouped) return submit({choice:{index,picks:[i]}})
  if (picks.has(i)) picks.delete(i)
  else {
    if (!d.multi) picks.clear()
    picks.add(i)
  }
  syncDetail()
}

function activateOption(index,i) {
  if (!canActOnDecision(index,i)) return
  pick(index,i)
}

function decision(d,index) {
  const section = el('section','decision')
  const available = selected.canReply && detail.available && d.replies.length>0
  const immediate = !d.multi && !detail.grouped
  section.append(linkedText(el('h3','question'),d.question),el('p','guide'))
  const options = el('div','options')
  section.append(options)
  const picks = detail.picks[index]
  for (const [i,option] of d.replies.entries()) {
    const b = button('option','',event=>{
      if (!event.isTrusted || b.disabled) return
      activateOption(index,i)
    })
    const label = linkedText(el('span',''),option.label)
    if (option.recommended) label.append(el('em','',t('推荐')))
    if (option.detail) label.append(linkedText(el('small',''),option.detail))
    const checked = !immediate && picks.has(i)
    const icon = el('b','',checked ? '✓' : i+1)
    icon.setAttribute('aria-hidden','true')
    if (!immediate) {
      active(b,checked)
      b.classList.toggle('single',!d.multi)
    }
    // An option can submit immediately. Keep its links outside the button.
    const line = el('div','option-row')
    label.id = 'answer-'+index+'-'+i
    b.setAttribute('aria-labelledby',label.id)
    b.append(icon)
    line.append(b,label)
    options.append(line)
  }
  if (d.multi && available && !detail.grouped) {
    section.append(button('submit-picks primary',t('提交所选'),event=>{
      if (event.isTrusted) submitPicks(index)
    }))
  }
  return section
}

function clearCard() {
  documents?.clear()
  documents = null
  clearImages()
  nativeCard?.destroy()
  nativeCard = null
}

function displayDetail(r,data,native,prevContext=null,{rerender=false}={}) {
  documents = detailDocuments(native?.renderDocument)
  const mountCard = native?.mount
  const scope = receiptScopeFor(r,data.revision)
  const sameScopePrev = prevContext?.scope===scope ? prevContext.detail : null
  const authoritative = !rerender && isAuthoritativeDetailReceipts(r,data)
  data.receipts = receiptStore.reconcile(scope,data.receipts,{
    authoritative,
    detailSeq:data._detailSeq,
    inFlight:isInFlight(draftKey(r)) || isScopeInFlight(scope),
    currentReceipts:sameScopePrev?.receipts || null,
    isProtectedScope
  })
  // Initialize grouped once on first binding of fresh detail data. Same-object
  // re-renders and React onError fallbacks keep the original grouped & picks.
  if (data.grouped === undefined) {
    data.grouped = r.canReply && data.available && unansweredChoices(data.choices,data.receipts).length>1
  }
  if (!data.picks) {
    data.picks = data.choices.map((choice,index)=>{
      const set = new Set()
      if (prevContext?.preservePicks && !data.readOnly && Boolean(data.access) &&
          prevContext.qKey === questionIdentity(r,data,draftSession(r)) &&
          prevContext.detail?.revision === data.revision &&
          !data.receipts[normalizeReceiptKey(index)] &&
          prevContext.detail.picks?.[index]) {
        for (const p of prevContext.detail.picks[index]) {
          if (Number.isInteger(p) && p>=0 && p<(choice.replies?.length || 0)) set.add(p)
        }
      }
      return set
    })
  }
  detail = data
  $('original').textContent = data.original || ''
  $('original').hidden = !data.original
  const context = $('context')
  const useCard = mountCard && (data.context || data.choices.length || data.images)
  context.classList.remove('markdown')
  delete data._contextDetails
  if (useCard) context.replaceChildren()
  else if (data.context?.length>120 && data.choices.length) {
    const more = el('details','')
    more.open = true
    const summaryEl = el('summary','',t('查看问题背景'))
    summaryEl.addEventListener('click',()=>{ more.dataset.userToggled='1' })
    const body = el('div','')
    more.append(summaryEl,body)
    documents.show(body,data.context)
    context.replaceChildren(more)
    data._contextDetails = more
  } else documents.show(context,data.context)
  const ask = !!data.choices.length || !!data.images || !!useCard
  $('askCard').classList.toggle('ask',ask)
  $('askAuthor').hidden = !ask || !!useCard
  if (ask) {
    $('meta').textContent = [hosts.get(r.host).name,r.owner,r.number && '#'+r.number].filter(Boolean).join(' · ')
    if (!useCard) {
      const stamp = el('time','',time(data.askedAt || r.at).slice(0,5))
      stamp.title = fullTime(data.askedAt || r.at)
      $('askAuthor').replaceChildren(el('strong','',r.owner),stamp)
    }
  }
  function mount(source) {
    if (!mountCard || detail!==data) return
    const history = data.hasHistory && source
    nativeCard = mountCard($('nativeCard'),{
      eventId:source?.event || data.event,actor:source?.actor || data.actor,
      owner:r.owner,at:source?.at || data.askedAt || r.at,waiting:data.available && !r.replied,
      source:r.host==='local' ? source : null,context:history ? source.caption : data.context,
      choices:data.choices,preview:previewImages,onError:error=>{
        console.warn('原生卡片渲染失败',error)
        queueMicrotask(()=>{
          if (detail!==data || !nativeCard) return
          approvalDock.resetToSheet()
          clearCard()
          $('children').replaceChildren()
          $('links').replaceChildren()
          displayDetail(r,data,null,null,{rerender:true})
        })
      }
    })
    if (history) {
      $('meta').textContent = [hosts.get(r.host).name,r.owner,r.number && '#'+r.number,t('最近图文')].filter(Boolean).join(' · ')
      syncDetail()
    }
    return nativeCard
  }
  if (useCard) mount(data.images)
  else $('choices').replaceChildren(...data.choices.map(decision))
  if (data.images || data.hasHistory) {
    void displayImages(r,data,api,source=>nativeCard || mount(source)).finally(()=>{
      if (detail===data) approvalDock.invalidateMetrics()
    })
  }
  const replyCount = data.choices.length===1 && !data.choices[0].multi ? data.choices[0].replies.length : 0
  $('compose').classList.toggle('other',replyCount>0)
  $('replyBox').dataset.number = replyCount ? replyCount+1 : ''
  $('reply').placeholder = replyCount ? t('其他…') : t('写下你的回复…')
  const completed = r.lane==='done'
  const description = data.detail || (completed && r.note) ||
    (!data.original && r.context!==data.context ? r.context : '')
  const section = completed ? $('result') : $('background')
  section.append($('description'))
  documents.show($('description'),description,node=>linkTaskFiles(node,data.files,(file,button)=>{
    if (detail===data) return action('openTaskFile',{id:r.id,at:data.at,conversationKey:r.conversationKey??null,file},button)
  }))
  $('result').hidden = !completed || !description
  $('background').hidden = completed || !description
  $('background').open = !data.choices.length
  documents.show($('criteria'),data.criteria)
  $('completion').hidden = !data.criteria || data.criteria===description
  $('completion').open = !data.choices.length && !description
  data.workerKey=null
  chat.open(data)
  if (data.receipts.manual) feedback(data.receipts.manual==='accepted'?t('已提交到原会话'):t('请在原会话核对送达情况'))
  syncDetail()
  const visibleLinks = new Set([...$('askCard').querySelectorAll('a')].map(a=>a.href))
  for (const url of new Set((data.urls || []).map(webAddress))) {
    if (url && !visibleLinks.has(url)) $('links').append(linkedText(el('div',''),url))
  }
}

function cardFor(id) {
  return [...$('board').querySelectorAll('.card')].find(node=>node.dataset.rowId===id)
}

function draftSession(row) {
  return row.conversationKey || row.sessionLink || row.replySession
}

function draftKey(row) {
  return JSON.stringify([row.id,draftSession(row),row.roundId,row.revision,row.at])
}

function closeDetail(restoreFocus=true) {
  if (!selected) return
  chat.close()
  approvalDock.resetSelection(false)
  approvalDock.resetToSheet()
  cancelRead()
  clearTimeout(verificationTimer)
  clearCard()
  const card = $('board').querySelector('.card[aria-current=true]')
  card?.removeAttribute('aria-current')
  drawerSize.cancel()
  $('drawer').hidden = true
  $('reading').hidden = true
  modelControls.reset()
  selected = null
  detail = null
  $('reply').value = ''
  reading = []
  if (restoreFocus) {
    const current = card && cardFor(card.dataset.rowId)
    const trigger = current?.querySelector('.'+triggerClass) || current?.querySelector('.title') || $('board')
    trigger.focus({preventScroll:true})
  }
}

function showDetail(r,trigger) {
  const drawer = $('drawer')
  const card = cardFor(r.id)
  $('board').querySelector('.card[aria-current=true]')?.removeAttribute('aria-current')
  card?.setAttribute('aria-current','true')
  if (trigger) triggerClass = trigger.className
  drawer.className = r.lane
  drawer.hidden = false
  drawerSize.refresh()
  drawer.querySelector('.sheet').scrollTop = 0
  if (trigger?.matches(':focus-visible')) $('close').focus({preventScroll:true})
}

async function loadDetail(row,retain) {
  const requestedAtSeq = settleSequence
  const data = await request('detail',{id:row.id,conversationKey:row.conversationKey??null,
    ...retain && {resume:retain.ticket,access:retain.access}})
  if ((data.conversationKey??null)!==(row.conversationKey??null) || data.at!==row.at || data.revision!==row.revision || (data.roundId ?? null)!==(row.roundId ?? null) ||
      data.lane!==row.lane) throw new Error(t('任务已变化，请重新打开'))
  return {...data,_detailSeq:requestedAtSeq}
}

async function refreshConversation(row) {
  const original=detail,origin=selected
  const prevContext={
    scope:receiptScopeFor(origin,original.revision),
    qKey:questionIdentity(origin,original,draftSession(origin)),
    detail:original,
    preservePicks:true
  }
  original.updating=true
  try {
    const [data,native]=await Promise.all([loadDetail(row,original),renderer])
    if (detail!==original || origin!==selected) return
    const latest=board.rows.find(r=>r.id===row.id)
    if (!latest || draftSession(latest)!==draftSession(row) ||
        latest.conversationAgent!==row.conversationAgent || !latest.canReply) return
    // Status may change yet again during the read. The new access token
    // supersedes the old one even if we need another refresh immediately.
    if (latest.revision!==row.revision || latest.lane!==row.lane || latest.roundId!==row.roundId) {
      original.access=data.access
      return
    }
    selected={...row,checked:origin.checked}
    modelControls.reset()
    approvalDock.resetToSheet()
    clearCard()
    $('choices').replaceChildren()
    $('links').replaceChildren()
    $('askCard').classList.remove('ask')
    $('askAuthor').hidden=true
    feedback('')
    displayDetail(row,data,native,prevContext)
  } catch {
    if (detail===original) original.updateFailed=true
  } finally {
    original.updating=false
    if (detail===original && selected===origin) syncDetail()
  }
}

// The sort order follows a completion. Pending reads also belong to the
// exact chat and question that were displayed, never a replacement pane.
function readKey(row) {
  return JSON.stringify([completionKey(row),draftSession(row),row.revision])
}

function cancelRead() {
  clearTimeout(readTimer)
  readOrigin=null
}

function queueRead() {
  const origin=selected
  if (origin.readRequested) return
  const readable=()=>origin===selected && detail && origin.lane==='done' && !origin.read &&
    visible() && chat.readable() && !lastError && !document.hidden && !$('drawer').hidden &&
    $('issues').hidden && !$('viewer').open && $('railOffer').hidden &&
    board.rows.some(r=>r.id===origin.id && !r.read && r.lane==='done' &&
      r.at===origin.at && readKey(r)===readKey(origin))
  if (!readable()) return cancelRead()
  if (readOrigin===origin) return
  cancelRead()
  readOrigin=origin
  function confirm() {
    if (readOrigin!==origin) return
    readOrigin=null
    if (!readable()) return
    // selected is a copy for this opening only. An optimistic render and
    // its rollback both call syncDetail. Retry only on an explicit reopen.
    origin.readRequested=true
    void markRead([origin],null,origin)
  }
  if (!detail.history && !detail.ticket) confirm()
  else readTimer=setTimeout(confirm,280)
}

async function reviewDetail(row,review) {
  // Keep the current editor mounted until the replacement is ready, including during retries.
  const origin = selected
  const original = detail
  review.disabled = true
  review.textContent = t('正在读取…')
  try {
    const data = await loadDetail(row)
    if (selected!==origin || !review.isConnected) return
    const latest = board.rows.find(r=>r.id===row.id)
    if (!latest || draftKey(latest)!==draftKey(row) || latest.lane!==row.lane || !latest.canReply) {
      throw new Error(t('任务已变化，请刷新'))
    }
    const draft = $('reply').value
    if (draft) {
      drafts.delete(draftKey(origin))
      drafts.set(draftKey(latest),draft)
    }
    const sameQuestionSameRev = Boolean(
      origin && original &&
      questionIdentity(origin,original,draftSession(origin))===questionIdentity(latest,data,draftSession(latest)) &&
      original.revision===data.revision &&
      !data.readOnly && Boolean(data.access)
    )
    void openDetail(latest,null,data,sameQuestionSameRev ? Boolean(origin.checked) : false,sameQuestionSameRev)
  } catch (error) {
    review.disabled = false
    review.textContent = t('重试')
    review.title = error.message
  }
}

async function openDetail(r,trigger,loaded,checked=false,preserveSelection=false) {
  const prevContext = selected && detail ? {
    scope:receiptScopeFor(selected,detail.revision),
    qKey:questionIdentity(selected,detail,draftSession(selected)),
    detail,
    preservePicks:preserveSelection
  } : null
  chat.close()
  approvalDock.resetSelection(preserveSelection)
  approvalDock.resetToSheet()
  cancelRead()
  clearTimeout(verificationTimer)
  // Only a card click starts a batch. Stepping and reloading keep the anchor.
  if (trigger) {
    reading = r.lane==='done' && (!r.read || state.lane==='unread')
      ? readingQueue.map(row=>({id:row.id,roundId:row.roundId,session:draftSession(row)})) : []
  }
  // The same card may be opened twice while its first request is still in flight.
  const selection = {...r,checked:checked || (preserveSelection && Boolean(prevContext && selected?.checked))}
  modelControls.reset()
  selected = selection
  $('jumpFeedback').textContent=''
  detail = null
  clearCard()
  $('links').replaceChildren()
  $('askCard').classList.remove('ask')
  $('askAuthor').hidden = true
  $('phase').className = r.lane
  $('phase').textContent = r.replied && r.lane==='waiting' ? t('已回复') : lanes[r.lane]
  $('stamp').textContent = relative(r.at)
  $('stamp').title = r.at ? fullTime(r.at) : ''
  const meta = [hosts.get(r.host).name,r.owner,r.number && '#'+r.number]
  if (r.agent) {
    if (r.workspace && r.workspace!==r.owner) meta.push(r.workspace)
    if (r.agent!==r.owner && !r.title.startsWith(r.agent+' ')) meta.push(r.agent)
  }
  $('meta').textContent = meta.filter(Boolean).join(' · ')
  $('schedule').replaceChildren()
  if (r.number) linkedText($('title'),r.title)
  else $('title').textContent = r.title
  feedback('')
  $('context').textContent = t('正在读取…')
  $('children').replaceChildren()
  $('choices').replaceChildren()
  $('original').textContent = ''
  for (const id of ['original','result','compose','background','completion','progress']) $(id).hidden = true
  syncJump(r)
  updateReading()
  $('reply').value = drafts.get(draftKey(r)) || ''
  showDetail(r,trigger)
  try {
    const [data,native] = await Promise.all([loaded ?? loadDetail(r),renderer])
    if (selected!==selection) return
    const fresh=board.rows.find(row=>row.id===r.id)
    if (!fresh || draftSession(fresh)!==draftSession(r)) throw new Error(t('会话标识已变化，请刷新'))
    if (preserveSelection && prevContext && (
      questionIdentity(r,data,draftSession(r))!==prevContext.qKey ||
      data.revision!==prevContext.detail.revision ||
      data.readOnly || !data.access
    )) {
      approvalDock.resetSelection(false)
      prevContext.preservePicks = false
      selection.checked = false
    }
    displayDetail(r,data,native,prevContext)
  } catch(error) {
    if (selected!==selection) return
    approvalDock.resetToSheet()
    if (!detail && error.message!==t('任务详情过长，请打开原会话查看') && retryVerification()) $('context').textContent=t('正在重新核对会话，已暂停回复')
    else $('context').textContent=error.message
  }
}

async function submit(answer) {
  if (!canSubmitCurrent() || (answer.text && chat.native())) return
  const current = detail
  const row = selected
  const rowDraftKey = draftKey(row)
  const scope = receiptScopeFor(row,current.revision)
  const keys = (answer.answers?.map(a=>a.index) ?? [answer.choice?.index ?? 'manual']).map(normalizeReceiptKey)
  const normalizedReceipts = normalizeReceipts(current.receipts)
  if (normalizedReceipts.manual || keys.some(key=>normalizedReceipts[key])) return
  const manual = keys[0]==='manual'
  const token = Symbol('reply')
  addInFlight(rowDraftKey,token,scope)
  syncDetail()
  feedback(t('正在提交…'))
  try {
    const result = await request('reply',{id:row.id,conversationKey:row.conversationKey??null,access:current.access,
      at:row.at,roundId:row.roundId,version:current.version,
      revision:current.revision,...answer,confirm:true,locale,modelRevision:modelControls.revision()})
    // Direct success confirmation before releasing the in-flight token.
    const merged = receiptStore.recordConfirmed(scope,keys,isProtectedScope)
    current.receipts = merged
    if (manual) drafts.delete(rowDraftKey)
    if (selected && draftKey(selected)===rowDraftKey) {
      if (detail && detail!==current && receiptScopeFor(selected,detail.revision)===scope) {
        detail.receipts = merged
      }
      if (manual) $('reply').value = ''
      feedback(result)
    } else message(row.title+' · '+result)
  } catch(error) {
    const settledSeq = ++settleSequence
    if (isSameSessionBusyRejection(error.message)) {
      // Same-session busy runs before reservation: feedback only, never synthesize local failed or lock another card.
      if (detail===current && modelControls.blocked(error.message)) modelControls.changed(row.id)
    } else if (modelControls.blocked(error.message)) {
      // A model guard runs before admission. No delivery receipt was reserved.
      if (detail===current) modelControls.changed(row.id)
    } else if (isConfirmedPreSendRejection(error.message)) {
      const merged = receiptStore.recordPreSendRejection(scope,keys,settledSeq,isProtectedScope)
      current.receipts = merged
      if (detail && detail!==current && selected && receiptScopeFor(selected,detail.revision)===scope) {
        detail.receipts = merged
      }
    } else {
      // Fail closed: any delivery-unconfirmed, timeout, or unknown error stays locked for manual check.
      const merged = receiptStore.recordUncertain(scope,keys,isProtectedScope)
      current.receipts = merged
      if (detail && detail!==current && selected && receiptScopeFor(selected,detail.revision)===scope) {
        detail.receipts = merged
      }
    }
    if (detail===current) feedback(error.message,true)
    else message(row.title+' · '+error.message)
  } finally {
    removeInFlight(rowDraftKey,token)
    syncDetail()
    void fetchBoard()
  }
}

$('submitAll').onclick = event=>{
  const inChat = $('drawer').hasAttribute('data-chat') && !$('chatStage').hidden
  if (!event.isTrusted || !detail?.grouped || $('combined').hidden || $('submitAll').disabled) return
  if (inChat && ($('approvalDock').hidden || $('approvalCard').hidden)) return
  if (!canSubmitCurrent()) return
  void submit({answers:pendingAnswers()})
}

function sendReply(event) {
  if (!event.isTrusted || $('send').disabled) return
  const text = $('reply').value.trim()
  if (text) void submit({text})
}
$('send').onclick = sendReply
$('reply').onkeydown = event=>{
  if (event.key!=='Enter' || event.shiftKey || event.isComposing || event.keyCode===229) return
  event.preventDefault()
  if (!event.repeat) sendReply(event)
}
async function markRead(rows,control,origin) {
  if (control) {
    control.disabled = true
    closeDetail(false)
  }
  const key = origin && readKey(origin)
  if (key) {
    pendingReads.set(key,false)
    render()
  }
  try {
    await request('mark',{rows:rows.map(({id,at,roundId,conversationKey})=>({id,at,roundId,conversationKey:conversationKey??null}))})
    if (key) pendingReads.set(key,true)
    await fetchBoard(false,!!control)
  } catch(error) {
    if (key) {
      pendingReads.delete(key)
      render()
    }
    message(t('已读状态保存失败 · ')+error.message,origin)
  } finally {
    if (control) control.disabled = false
  }
}

function updateReading() {
  if (reading.length<2) {
    $('reading').hidden = true
    return
  }
  // Keep the original order. Even an archived result that disappeared after
  // marking it read still anchors the drawer until the reader moves on.
  const current = new Map(board.rows.filter(r=>r.lane==='done').map(r=>[r.id,r]))
  const available = reading.filter(r=>r.id===selected.id ||
    (current.has(r.id) && current.get(r.id).roundId===r.roundId && draftSession(current.get(r.id))===r.session))
  const index = available.findIndex(r=>r.id===selected.id)
  $('reading').hidden = index<0
  if (index<0) return
  const position = (index+1)+' / '+available.length
  if ($('position').textContent!==position) $('position').textContent = position
  for (const [id,offset] of [['prevResult',-1],['nextResult',1]]) {
    const row = current.get(available[index+offset]?.id)
    $(id).disabled = !row
    $(id).onclick = row ? ()=>openDetail(row) : null
  }
}
$('reply').oninput = ()=>{
  const key = draftKey(selected)
  if ($('reply').value) drafts.set(key,$('reply').value)
  else drafts.delete(key)
  syncDetail()
}
$('jump').onclick = ()=>action('jump',{id:selected.id},$('jump'))
$('close').onclick = ()=>closeDetail()
document.addEventListener('keydown',event=>{
  if (event.isComposing || event.keyCode===229 || event.defaultPrevented) return
  if (event.key==='Escape' && !$('issues').hidden) {
    event.preventDefault()
    showIssues(false)
    $('issueToggle').focus()
    return
  }
  if (event.key==='Escape' && modelControls.close(true)) {event.preventDefault();return}
  if (event.target.matches('input,select')) return
  if (event.key==='Escape' && (selected || state.lane)) {
    event.preventDefault()
    if (selected) closeDetail()
    else change({lane:''})
  } else if (event.target!==$('reply') && !$('reading').hidden && !event.altKey && !event.metaKey && !event.ctrlKey &&
             ['ArrowLeft','ArrowRight'].includes(event.key)) {
    event.preventDefault()
    $(event.key==='ArrowLeft'?'prevResult':'nextResult').click()
  }
})
document.addEventListener('click',event=>{
  if (event.composedPath().includes($('issues')) || event.composedPath().includes($('issueToggle'))) return
  if (!$('issues').hidden) showIssues(false)
  // React may already have replaced the clicked SVG when the event bubbles.
  if (event.composedPath().some(node=>node.matches?.('#drawer,#railOffer,.card,#sidebar,button,input,select,label,dialog'))) return
  closeDetail()
})
$('wide').hidden = editor
$('wide').onclick = ()=>action('wide',null,$('wide'))
$('issueToggle').onclick = ()=>showIssues($('issues').hidden)
$('refresh').onclick = $('retryIssues').onclick = ()=>fetchBoard(true)
const search = $('search')
const openSession = $('openSession')
search.oninput = ()=>{
  if (/^orca-board:\/\//i.test(search.value.trim())) {
    openSession.hidden = false
    return
  }
  change({query:search.value,quiet:!!search.value.trim()})
}
openSession.onclick = async ()=>{
  if (openSession.hidden || openSession.disabled) return
  const value = search.value
  await action('jump',{link:value.trim()},openSession)
  if (search.value===value) {
    search.value = state.query
    openSession.hidden = true
  }
}
search.onkeydown = event=>{
  if (event.key!=='Enter' || event.isComposing || event.repeat || openSession.hidden) return
  event.preventDefault()
  openSession.click()
}
$('density').onclick = ()=>change({row:!state.row})
$('quiet').onclick = ()=>{
  if (selected?.lane==='quiet') closeDetail(false)
  state.quiet = !state.quiet
  render()
  if (state.quiet) document.querySelector('.lane.quiet')?.scrollIntoView()
}
for (const b of $('mode').children) b.onclick = ()=>switchMode(b.dataset.mode)
if (editor) api.document.get().catch(e=>message(e.message))
const displayReload=reloadControls(request,()=>hasAnyInFlight() || modelControls.busy() || drafts.size>0 ||
  detail?.picks?.some((picks,index)=>picks.size && !detail.receipts?.[normalizeReceiptKey(index)]))
let lastReady=false
let probing=false,freshDocument=true
function acceptedRailInstall() {
  const accepted=displayRail.acceptedInstall?.()
  if (accepted?.received) return accepted
  return {
    controllerId:board?.rail?.controllerId ?? null,
    installEventId:board?.rail?.installEventId ?? null,
    bridgeGen:board?.rail?.bridgeGen ?? null
  }
}

async function probeBridge() {
  if(probing) return
  probing=true
  const {controllerId,installEventId:reqInstall,bridgeGen:reqGen}=acceptedRailInstall()
  const stillCurrent=()=>{
    const current=acceptedRailInstall()
    return current.controllerId===controllerId && current.installEventId===reqInstall && current.bridgeGen===reqGen
  }
  try {
    const waiting=editor && detail && !detail.ticket && !detail.retriedDrawer && selected?.lane==='needs' &&
      !selected.number && selected.canReply && !chat.readOnly() ? detail : null
    const result=await request('probeBridge',{fresh:freshDocument,waitingDrawer:!!waiting})
    if (!stillCurrent()) return
    freshDocument=false
    displayReload(result?.reloadEvent,result?.ready)
    const drawerReady=waiting ? !!result?.drawerReady
      : chat.ready?.() ? true
      : !$('railOffer').hidden ? 'paused'
      : 'unprobed'
    displayRail.setWindowState?.({probed:true,ready:!!result?.ready,drawerReady,
      reloadEvent:result?.reloadEvent ?? null,installEventId:reqInstall,bridgeGen:reqGen,at:Date.now()})
    if (result?.ready) chat.resume()
    if (waiting && detail===waiting && result?.drawerReady) {
      waiting.drawerReady=true
      syncDetail()
    }
    if(result?.ready!==lastReady) {
      lastReady=!!result?.ready
      if(board) void fetchBoard()
    }
  } catch {
    if (stillCurrent()) displayRail.setWindowState?.(null)
  } finally {probing=false}
}
void probeBridge()
setInterval(probeBridge,5000)
api.plugin.on('rail-progress',displayRail)
const visible = observeVisibility(request,()=>fetchBoard(false,true),cancelRead)
api.plugin.on('updated',()=>visible() && fetchBoard())
api.plugin.on('model-changed',data=>modelControls.changed(data.id))
api.plugin.on('reply-state',data=>{
  const incoming = data.receipts
    ? normalizeReceipts(data.receipts)
    : (data.key != null && data.status ? {[normalizeReceiptKey(data.key)]:data.status} : null)
  if (!incoming) return
  const matchesSelected = Boolean(
    detail && selected && selected.id===data.id && selected.at===data.at &&
    (selected.roundId ?? null)===(data.roundId ?? null) &&
    (selected.conversationKey ?? null)===(data.conversationKey ?? null) &&
    (detail.revision ?? null)===(data.revision ?? null)
  )
  const targetRow = matchesSelected
    ? selected
    : board?.rows?.find(r=>
        r.id===data.id && r.at===data.at &&
        (r.roundId ?? null)===(data.roundId ?? null) &&
        (r.conversationKey ?? null)===(data.conversationKey ?? null) &&
        (r.revision ?? null)===(data.revision ?? null)
      )
  if (!targetRow) return
  const scope = receiptScopeFor(targetRow,data.revision ?? null)
  const merged = receiptStore.reconcile(scope,incoming,{
    inFlight:isInFlight(draftKey(targetRow)) || isScopeInFlight(scope),
    currentReceipts:matchesSelected ? detail.receipts : null,
    isProtectedScope
  })
  if (matchesSelected) {
    detail.receipts = merged
    syncDetail()
  }
})
setInterval(()=>{
  if (!visible()) return
  health()
  syncDetail()
  if (!board || Date.now()-board.at>60000) void fetchBoard()
},30000)
void fetchBoard()
