import {$} from './dom.js'
import {fullyReplied,unansweredChoices} from './filter.js'
import {t,formatApprovalHeader,formatApprovalCount} from './locale.js'

const RECEIPT_RANK = {failed:1,unknown:2,accepted:3}

export function normalizeReceiptKey(key) {
  return String(key)
}

export function normalizeReceipts(receipts) {
  const out = {}
  if (!receipts || typeof receipts !== 'object') return out
  for (const [k,v] of Object.entries(receipts)) {
    if (v) out[normalizeReceiptKey(k)] = v
  }
  return out
}

export function mergeScopedReceipts(current, incoming, {authoritative=false, allowClearUnknownKeys=null, confirmedKeys=null, uncertainKeys=null}={}) {
  const prev = normalizeReceipts(current)
  const next = normalizeReceipts(incoming)
  const merged = {...prev}
  for (const [k,status] of Object.entries(next)) {
    const prevRank = RECEIPT_RANK[merged[k]] || 0
    const nextRank = RECEIPT_RANK[status] || 0
    if (nextRank >= prevRank) merged[k] = status
  }
  if (authoritative) {
    for (const [k,status] of Object.entries(prev)) {
      if (Object.hasOwn(next,k)) continue
      if (status === 'failed') delete merged[k]
      else if (status === 'unknown' && allowClearUnknownKeys?.has(k) && !uncertainKeys?.has(k)) delete merged[k]
    }
  }
  if (uncertainKeys) {
    for (const k of uncertainKeys) {
      const nk = normalizeReceiptKey(k)
      if ((RECEIPT_RANK[merged[nk]] || 0) < RECEIPT_RANK.unknown) merged[nk] = 'unknown'
    }
  }
  if (confirmedKeys) {
    for (const k of confirmedKeys) merged[normalizeReceiptKey(k)] = 'accepted'
  }
  return merged
}

export function questionIdentity(selected, detail, sessionKey) {
  if (!selected || !detail) return null
  return JSON.stringify([
    selected.host ?? null,
    selected.id ?? null,
    sessionKey ?? null,
    selected.roundId ?? null,
    detail.event ?? null
  ])
}

export function contentFingerprint(detail) {
  if (!detail) return null
  return JSON.stringify([
    detail.choices || [],
    detail.context || '',
    detail.images?.event ?? null,
    Array.isArray(detail.images?.names) ? detail.images.names : []
  ])
}

export function deriveApprovalState(ctx) {
  const empty = {
    eligible:false,
    kind:'none',
    canQuickSubmit:false,
    canImmediateSend:false,
    readonlyConstraint:false,
    needsRecheck:false,
    issueStatus:null,
    remainingChoices:[],
    remainingCount:0,
    totalCount:0,
    activeChoiceIndex:null
  }
  // Step 0: short-circuit before accessing any selected/detail/row properties.
  if (!ctx || !ctx.inChatView || !ctx.selected || !ctx.detail || !ctx.row) return empty
  const {selected, detail, row} = ctx
  const sameVersion = Boolean(ctx.sameVersion)
  const waiting = Boolean(ctx.waiting)
  const stale = Boolean(ctx.stale)
  const unavailable = Boolean(ctx.unavailable)
  const readOnly = Boolean(ctx.readOnly)
  const modelBusy = Boolean(ctx.modelBusy)
  const inFlightCurrent = Boolean(ctx.inFlightCurrent)
  const hasAccess = Boolean(detail.access)
  const choices = Array.isArray(detail.choices) ? detail.choices : []
  const receipts = normalizeReceipts(detail.receipts)

  // Step 1: hard blocks (live row.lane, Bot item identity, staleness).
  if (!selected.number || row.lane !== 'needs' || stale) return empty

  const manualStatus = receipts.manual || null
  const manualAccepted = manualStatus === 'accepted'
  const remainingChoices = unansweredChoices(choices, receipts)
  const unansweredTextChoices = choices.flatMap((c,i)=>(!c.replies?.length && receipts[String(i)] !== 'accepted') ? [i] : [])
  const hasUnansweredTextChoice = unansweredTextChoices.length > 0
  const hasUnknown = manualStatus === 'unknown' || choices.some((_,i)=>receipts[String(i)] === 'unknown')
  const hasFailed = manualStatus === 'failed' || choices.some((_,i)=>receipts[String(i)] === 'failed')
  const hasIssueReceipt = hasUnknown || hasFailed
  const issueStatus = hasUnknown ? 'unknown' : hasFailed ? 'failed' : null
  const isAnswered = manualAccepted || (sameVersion && Boolean(row.replied)) || waiting ||
    (choices.length > 0 && fullyReplied(choices, receipts) && !hasUnansweredTextChoice)
  const hasViewableContent = choices.length > 0 || Boolean(detail.context) || Boolean(detail.images)
  const totalCount = choices.length
  const remainingCount = remainingChoices.length + unansweredTextChoices.length

  // Step 2: completed / answered exit.
  if (isAnswered) {
    if (!hasIssueReceipt) return empty
    return {
      ...empty,
      eligible:true,
      kind:issueStatus === 'failed' ? 'audit-completed-failed' : 'audit-completed',
      readonlyConstraint:true,
      issueStatus,
      remainingChoices:[],
      remainingCount:0,
      totalCount
    }
  }

  // Step 3a: current-question receipt anomaly.
  if (hasIssueReceipt) {
    const canActOther = Boolean(
      detail.available && selected.canReply && hasAccess && !manualStatus &&
      !readOnly && !unavailable && !detail.updating && !modelBusy && !inFlightCurrent &&
      remainingChoices.length > 0
    )
    return {
      ...empty,
      eligible:true,
      kind:issueStatus === 'unknown' ? 'issue-unknown' : 'issue-failed',
      canQuickSubmit:canActOther,
      canImmediateSend:canActOther && !detail.grouped && remainingChoices.length === 1 && !choices[remainingChoices[0]]?.multi,
      readonlyConstraint:false,
      issueStatus,
      remainingChoices,
      remainingCount,
      totalCount,
      activeChoiceIndex:remainingChoices.length === 1 ? remainingChoices[0] : null
    }
  }

  // Step 3b: viewable content but currently restricted or in-flight.
  if (hasViewableContent && (!detail.available || readOnly || unavailable || detail.updating || modelBusy || inFlightCurrent)) {
    return {
      ...empty,
      eligible:true,
      kind:inFlightCurrent ? 'in-flight' : 'restricted',
      canQuickSubmit:false,
      canImmediateSend:false,
      readonlyConstraint:!inFlightCurrent,
      remainingChoices,
      remainingCount,
      totalCount
    }
  }

  // Step 3c: interactive structured choices.
  if (detail.available && selected.canReply && remainingChoices.length > 0) {
    if (detail.grouped === true) {
      return {
        ...empty,
        eligible:true,
        kind:'grouped',
        canQuickSubmit:hasAccess,
        canImmediateSend:false,
        readonlyConstraint:!hasAccess,
        remainingChoices,
        remainingCount,
        totalCount
      }
    }
    if (remainingChoices.length === 1) {
      const i = remainingChoices[0]
      const isMulti = Boolean(choices[i]?.multi)
      return {
        ...empty,
        eligible:true,
        kind:isMulti ? 'single-multi' : 'single-immediate',
        canQuickSubmit:hasAccess,
        canImmediateSend:hasAccess && !isMulti,
        readonlyConstraint:!hasAccess,
        remainingChoices,
        remainingCount,
        totalCount,
        activeChoiceIndex:i
      }
    }
    // Defensive invariant: non-grouped yet multiple unanswered choice questions.
    return {
      ...empty,
      eligible:true,
      kind:'restricted',
      canQuickSubmit:false,
      canImmediateSend:false,
      readonlyConstraint:true,
      needsRecheck:true,
      remainingChoices,
      remainingCount,
      totalCount
    }
  }

  // Step 3d: valid Bot light card (current-turn image / context / text-only / remaining text in mixed item).
  if (detail.available && Boolean(detail.event) && (hasUnansweredTextChoice || Boolean(detail.context) || Boolean(detail.images))) {
    return {
      ...empty,
      eligible:true,
      kind:'light-text',
      canQuickSubmit:false,
      canImmediateSend:false,
      readonlyConstraint:false,
      remainingChoices:[],
      remainingCount,
      totalCount
    }
  }

  // Step 4: fallback default.
  return empty
}

export function computeDockFit({
  stageHeight,
  needNativeReserve,
  pillHeight,
  expandedMinHeight,
  userPreference,
  readonlyConstraint
}) {
  if (!Number.isFinite(stageHeight) || stageHeight <= 0) {
    return {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, zeroSize:true}
  }
  const reserve = needNativeReserve ? 210 : 120
  const H = Math.min(0.52 * stageHeight, stageHeight - reserve)
  const H_int = Math.floor(H)
  const E_int = Math.ceil(expandedMinHeight)
  const P_int = Math.ceil(pillHeight)
  const availForPill = Math.floor(stageHeight - reserve)

  if (H_int >= E_int) {
    const mode = (userPreference === 'collapsed' || (readonlyConstraint && userPreference !== 'expanded'))
      ? 'COLLAPSED'
      : 'EXPANDED'
    return {mode, maxHeight:H_int, spaceConstrained:false, showChatBarJump:false, canExpand:true, zeroSize:false}
  }
  if (availForPill >= P_int) {
    // Space hard constraint always overrides userPreference without mutating userPreference.
    return {mode:'COLLAPSED', maxHeight:null, spaceConstrained:true, showChatBarJump:false, canExpand:false, zeroSize:false}
  }
  return {mode:'HIDDEN', maxHeight:null, spaceConstrained:true, showChatBarJump:true, canExpand:false, zeroSize:false}
}

export function pillSummaryText(selected, detail, remainingChoices = []) {
  const choices = Array.isArray(detail?.choices) ? detail.choices : []
  const receipts = normalizeReceipts(detail?.receipts)
  let raw = ''
  if (remainingChoices.length > 0 && choices[remainingChoices[0]]?.question) {
    raw = choices[remainingChoices[0]].question
  } else {
    const textChoice = choices.find((c,i)=>!c.replies?.length && receipts[String(i)] !== 'accepted' && c.question)
    if (textChoice?.question) raw = textChoice.question
    else if (choices[0]?.question) raw = choices[0].question
    else if (typeof detail?.context === 'string' && detail.context.trim()) {
      raw = detail.context.trim().split(/\r?\n/).find(line=>line.trim()) || ''
    } else if (typeof selected?.title === 'string') {
      raw = selected.title
    }
  }
  return raw.replace(/\s+/g,' ').trim()
}

export function evaluateOptionKey(env) {
  if (!env) return null
  if (env.isTrusted !== true || env.defaultPrevented || env.repeat || env.isComposing || env.keyCode === 229) return null
  if (env.shiftKey || env.ctrlKey || env.metaKey || env.altKey) return null
  if (typeof env.key !== 'string' || !/^[1-9]$/.test(env.key)) return null
  if (!env.hasFocus || env.docHidden) return null
  if (env.hasBlockingOverlay) return null
  if (env.pathBlocked) return null
  if (!env.inChatView || env.dockMode !== 'EXPANDED' || env.isReactCard) return null
  if (env.grouped || env.choiceCount !== 1) return null
  if (!env.activeIsOptionButton || !env.activeVisible || !env.activeEnabled) return null
  const optionIndex = Number(env.key) - 1
  if (!env.targetExists || !env.targetVisible || !env.targetEnabled) return null
  if (env.canAct !== true) return null
  return optionIndex
}

function isNodeVisible(node, stopAt = document.body) {
  let cur = node
  while (cur && cur.nodeType === 1) {
    if (cur.hidden) return false
    const style = window.getComputedStyle?.(cur)
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return true
}

function isVisibleInScrollBox(el, box) {
  if (!el || !box || !isNodeVisible(el, box)) return false
  const r = el.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  if (!(r.width > 0 && r.height > 0 && b.width > 0 && b.height > 0)) return false
  return r.bottom > b.top && r.top < b.bottom && r.right > b.left && r.left < b.right
}

function moveIfNeeded(node, targetParent) {
  if (node && targetParent && node.parentElement !== targetParent) targetParent.append(node)
}

export function createApprovalDock({
  getContext,
  chat,
  onDiscreteRelayout,
  onOpenDetails,
  onSync,
  onActivateOption
}) {
  let selectionGen = 0
  const verifiedSelections = new Set()
  let prefQuestionKey = null
  let prefContentHash = null
  let userPreference = null
  let currentMode = 'HIDDEN'
  let currentState = deriveApprovalState(null)
  let currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, zeroSize:true}
  let layoutPending = false
  let measureFrame = null
  let chatBarFrame = null
  let measuredPillHeight = null
  let measuredHeadFoot = null

  function resetSelection(preserve = false) {
    if (measureFrame) { cancelAnimationFrame(measureFrame); measureFrame = null }
    if (chatBarFrame) { cancelAnimationFrame(chatBarFrame); chatBarFrame = null }
    layoutPending = false
    if (!preserve) {
      selectionGen++
      prefQuestionKey = null
      prefContentHash = null
      userPreference = null
    }
    currentMode = 'HIDDEN'
    currentState = deriveApprovalState(null)
    currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, zeroSize:true}
  }

  function safeFocus(target) {
    if (!target) return
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return
    if (!isNodeVisible(target, document.body)) return
    target.focus({preventScroll:true})
  }

  function syncMount(mode, {inChatView, hasCombined, showChatBarJump}) {
    const dock = $('approvalDock')
    const card = $('approvalCard')
    const pill = $('approvalPill')
    const body = $('approvalBody')
    const combinedSlot = $('approvalCombinedSlot')
    const askCard = $('askCard')
    const askSlot = $('askSlot')
    const combined = $('combined')
    const compose = $('compose')
    const chatStage = $('chatStage')
    const drawer = $('drawer')
    const jump = $('chatApprovalJump')

    const dockActive = inChatView && (mode === 'EXPANDED' || mode === 'COLLAPSED')
    const active = document.activeElement
    const losingCardFocus = (!dockActive || mode !== 'EXPANDED') && card.contains(active)
    const losingPillFocus = (!dockActive || mode !== 'COLLAPSED') && (active === pill || pill.contains(active))
    const losingJumpFocus = (!inChatView || !showChatBarJump) && active === jump

    if (dockActive) {
      moveIfNeeded(askCard, body)
      moveIfNeeded(combined, combinedSlot)
      dock.hidden = false
      card.hidden = mode !== 'EXPANDED'
      pill.hidden = mode !== 'COLLAPSED'
    } else {
      moveIfNeeded(askCard, askSlot)
      if (combined.parentElement !== drawer || combined.previousElementSibling !== chatStage) {
        chatStage.after(combined)
      }
      dock.hidden = true
      card.hidden = true
      pill.hidden = true
    }

    const prevJumpHidden = jump.hidden
    jump.hidden = !(inChatView && showChatBarJump)
    jump.setAttribute('aria-expanded', 'false')

    // Single visibility authority for #combined, #compose.separate and #recipient.
    const combinedVisible = Boolean(hasCombined) && (!inChatView || mode === 'EXPANDED')
    combined.hidden = !combinedVisible
    compose.classList.toggle('separate', combinedVisible)
    $('recipient').textContent = combinedVisible ? t('自由回复（单独发送）') : t('自由回复')

    $('approvalCollapse').setAttribute('aria-expanded', String(mode === 'EXPANDED'))
    pill.setAttribute('aria-expanded', String(mode === 'EXPANDED'))

    if (losingCardFocus) {
      safeFocus(mode === 'COLLAPSED' ? pill : (!jump.hidden ? jump : (!$('chatToggle').hidden ? $('chatToggle') : $('close'))))
    } else if (losingPillFocus) {
      safeFocus(mode === 'EXPANDED' ? $('approvalCollapse') : (!jump.hidden ? jump : (!$('chatToggle').hidden ? $('chatToggle') : $('close'))))
    } else if (losingJumpFocus) {
      safeFocus(mode === 'COLLAPSED' ? pill : (mode === 'EXPANDED' ? $('approvalCollapse') : (!$('chatToggle').hidden ? $('chatToggle') : $('close'))))
    }

    // Re-measure stage height after #chatBar jump visibility toggles to prevent wrap-induced compression.
    if (prevJumpHidden !== jump.hidden) {
      if (chatBarFrame) cancelAnimationFrame(chatBarFrame)
      const gen = selectionGen
      chatBarFrame = requestAnimationFrame(()=>{
        chatBarFrame = null
        if (gen === selectionGen) onSync?.()
      })
    }
  }

  function resetToSheet() {
    currentMode = 'HIDDEN'
    currentState = deriveApprovalState(null)
    currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, zeroSize:true}
    $('approvalDock').style.removeProperty('--dock-max-h')
    syncMount('HIDDEN', {inChatView:false, hasCombined:false, showChatBarJump:false})
  }

  function measureMetrics({kind, hasCombined, hasHint}) {
    const dock = $('approvalDock')
    const pill = $('approvalPill')
    const card = $('approvalCard')
    const head = card.querySelector('.approval-head')
    const foot = $('approvalFoot')
    const dockStyle = window.getComputedStyle?.(dock)
    const padV = dockStyle
      ? (parseFloat(dockStyle.paddingTop) || 0) + (parseFloat(dockStyle.paddingBottom) || 0)
      : 16
    if (!dock.hidden && !pill.hidden) {
      const pr = pill.getBoundingClientRect().height
      if (pr > 0) measuredPillHeight = pr + padV
    }
    const pillHeight = measuredPillHeight || 56
    const minBody = kind === 'light-text' ? 88 : 124
    if (!dock.hidden && !card.hidden) {
      const hr = head?.getBoundingClientRect().height || 0
      const fr = foot?.getBoundingClientRect().height || 0
      if (hr > 0) measuredHeadFoot = hr + fr + 2
    }
    const estimatedChrome = (measuredHeadFoot || (36 + (hasCombined ? 46 : 0) + (hasHint ? 28 : 0))) + padV
    return {pillHeight, expandedMinHeight:estimatedChrome + minBody}
  }

  function renderDockChrome(state, ctx) {
    const {selected, detail, hasCombined, hasUnsentPicks} = ctx
    $('approvalTitle').textContent = formatApprovalHeader(selected.number, state.kind)
    const countText = formatApprovalCount(state.remainingCount, state.totalCount)
    $('approvalMeta').textContent = countText
    $('approvalMeta').hidden = !countText

    const summary = pillSummaryText(selected, detail, state.remainingChoices)
    $('approvalPillText').textContent = t('待你批复：') + summary

    const badge = $('approvalPillBadge')
    let badgeText = ''
    let badgeTone = ''
    if (state.issueStatus === 'unknown') { badgeText = t('送达待核对'); badgeTone = 'warn' }
    else if (state.issueStatus === 'failed') { badgeText = t('提交失败'); badgeTone = 'error' }
    else if (hasUnsentPicks) { badgeText = t('已选待提交'); badgeTone = 'info' }
    badge.textContent = badgeText
    badge.dataset.tone = badgeTone
    badge.hidden = !badgeText

    const hint = $('approvalHint')
    let hintText = ''
    if (state.kind === 'restricted') {
      hintText = !detail.available ? t('部分已回复，请在原会话核对') : t('当前状态不可提交，请先核对')
    } else if (state.kind === 'issue-unknown' || state.kind === 'audit-completed') {
      hintText = t('送达待核对，请查看原会话')
    } else if (state.kind === 'issue-failed' || state.kind === 'audit-completed-failed') {
      hintText = t('提交失败，请重新打开详情核对')
    } else if (state.kind === 'in-flight') {
      hintText = t('正在提交…')
    } else if (chat.ready()) {
      hintText = t('自由回复请在原会话发送，勿重复提交')
    } else if (chat.connecting()) {
      if (state.canImmediateSend) hintText = t('正在连接原会话… · 选项可直接提交')
      else if (state.canQuickSubmit && (state.kind === 'single-multi' || state.kind === 'grouped')) {
        hintText = t('正在连接原会话… · 可勾选后提交')
      } else {
        hintText = t('正在连接原会话…')
      }
    }
    hint.textContent = hintText
    hint.hidden = !hintText
    return {hasHint:Boolean(hintText)}
  }

  function sync(ctx) {
    const inChatView = Boolean(ctx?.inChatView)
    const hasCombined = Boolean(ctx?.hasCombined)
    const state = deriveApprovalState(ctx)
    currentState = state

    if (!state.eligible) {
      if (!inChatView && !ctx?.isReactCard && ctx?.detail?._contextDetails && !ctx.detail._contextDetails.dataset.userToggled) {
        ctx.detail._contextDetails.open = true
      }
      currentMode = 'HIDDEN'
      currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, zeroSize:false}
      $('approvalDock').style.removeProperty('--dock-max-h')
      syncMount('HIDDEN', {inChatView, hasCombined, showChatBarJump:false})
      return {state, mode:'HIDDEN', fit:currentFit}
    }

    const qKey = questionIdentity(ctx.selected, ctx.detail, ctx.sessionKey)
    const cHash = contentFingerprint(ctx.detail)
    if (prefQuestionKey !== qKey || prefContentHash !== cHash) {
      prefQuestionKey = qKey
      prefContentHash = cHash
      userPreference = null
      measuredHeadFoot = null
    }

    const {hasHint} = renderDockChrome(state, ctx)
    const stage = $('chatStage')
    const stageRect = stage.getBoundingClientRect()
    const stageHeight = stageRect.height || stage.clientHeight || 0
    const {pillHeight, expandedMinHeight} = measureMetrics({kind:state.kind, hasCombined, hasHint})
    const fit = computeDockFit({
      stageHeight,
      needNativeReserve:chat.willUseNative(),
      pillHeight,
      expandedMinHeight,
      userPreference,
      readonlyConstraint:state.readonlyConstraint
    })
    currentFit = fit

    // Zero-size / unlaid-out stage (e.g., JSDOM without mocked stage rect):
    // do not write userPreference; keep logical state without hiding test DOM if stage is explicitly visible with fallback size.
    let mode = fit.mode
    if (fit.zeroSize) {
      mode = (userPreference === 'collapsed' || (state.readonlyConstraint && userPreference !== 'expanded'))
        ? 'COLLAPSED'
        : 'EXPANDED'
      $('approvalDock').style.removeProperty('--dock-max-h')
    } else if (fit.maxHeight != null && mode === 'EXPANDED') {
      $('approvalDock').style.setProperty('--dock-max-h', fit.maxHeight + 'px')
    } else {
      $('approvalDock').style.removeProperty('--dock-max-h')
    }

    // Apply compact details collapse in Dock for ordinary DOM long context (without touching React Card or detail view).
    if (!ctx.isReactCard && ctx.detail?._contextDetails) {
      const det = ctx.detail._contextDetails
      if (mode === 'EXPANDED' && !det.dataset.userToggled) det.open = false
    }

    currentMode = mode
    syncMount(mode, {inChatView, hasCombined, showChatBarJump:fit.showChatBarJump})
    return {state, mode, fit}
  }

  function scheduleMeasure() {
    if (measureFrame) return
    layoutPending = true
    const gen = selectionGen
    measureFrame = requestAnimationFrame(()=>{
      measureFrame = null
      layoutPending = false
      if (gen !== selectionGen) return
      const ctx = getContext?.()
      if (ctx?.inChatView && ctx.selected && ctx.detail) onSync?.()
    })
  }

  $('approvalCollapse').onclick = ()=>{
    if (!currentState.eligible) return
    userPreference = 'collapsed'
    onSync?.()
    onDiscreteRelayout?.()
  }

  $('approvalPill').onclick = ()=>{
    if (!currentState.eligible) return
    if (!currentFit.zeroSize && !currentFit.canExpand) {
      onOpenDetails?.()
      return
    }
    userPreference = 'expanded'
    onSync?.()
    onDiscreteRelayout?.()
  }

  $('chatApprovalJump').onclick = ()=>{
    onOpenDetails?.()
  }

  // Strictly scoped numeric shortcut listener on #askCard (ordinary DOM expanded Dock only).
  $('askCard').addEventListener('keydown', event=>{
    const ctx = getContext?.()
    if (!ctx || !ctx.selected || !ctx.detail) return
    const isReactCard = Boolean(ctx.isReactCard)
    const section = !isReactCard ? $('choices').querySelector(':scope > .decision') : null
    const optionButtons = section ? [...section.querySelectorAll('.options > .option-row > button.option')] : []
    const active = document.activeElement
    const activeIsOptionButton = optionButtons.includes(active)
    const keyNum = /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : -1
    const targetBtn = keyNum >= 0 ? optionButtons[keyNum] : null
    const scrollBox = $('approvalBody')
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
    const pathBlocked = path.some(n=>n?.nodeType === 1 && (
      n.isContentEditable || n.matches?.('input,textarea,select,a,[contenteditable],[role=textbox]')
    ))
    const hasBlockingOverlay = !$('issues').hidden || !$('railOffer').hidden || !$('modelOptions').hidden ||
      Boolean(document.querySelector('dialog[open]')) ||
      Boolean(document.querySelector('#drawerGrip.dragging,#sidebarGrip.dragging')) ||
      layoutPending
    const optionIndex = evaluateOptionKey({
      isTrusted:event.isTrusted,
      defaultPrevented:event.defaultPrevented,
      repeat:event.repeat,
      isComposing:event.isComposing,
      keyCode:event.keyCode,
      shiftKey:event.shiftKey,
      ctrlKey:event.ctrlKey,
      metaKey:event.metaKey,
      altKey:event.altKey,
      key:event.key,
      hasFocus:typeof document.hasFocus === 'function' ? document.hasFocus() : true,
      docHidden:Boolean(document.hidden),
      hasBlockingOverlay,
      pathBlocked,
      inChatView:Boolean(ctx.inChatView),
      dockMode:currentMode,
      isReactCard,
      grouped:Boolean(ctx.detail.grouped),
      choiceCount:ctx.detail.choices?.length || 0,
      activeIsOptionButton,
      activeVisible:activeIsOptionButton && isVisibleInScrollBox(active, scrollBox),
      activeEnabled:activeIsOptionButton && !active.disabled && !active.hidden,
      targetExists:Boolean(targetBtn),
      targetVisible:Boolean(targetBtn) && isVisibleInScrollBox(targetBtn, scrollBox),
      targetEnabled:Boolean(targetBtn) && !targetBtn.disabled && !targetBtn.hidden,
      canAct:keyNum >= 0 && Boolean(ctx.canActOnDecision?.(0, keyNum))
    })
    if (optionIndex === null) return
    event.preventDefault()
    event.stopPropagation()
    onActivateOption?.(0, optionIndex)
  })

  // Path 1: Independent Dock layout observer (always active, including ticketless/fallback/paused/backoff).
  if (window.ResizeObserver) {
    const observer = new window.ResizeObserver(()=>scheduleMeasure())
    for (const id of ['chatStage','conversation','approvalBody']) {
      const node = $(id)
      if (node) observer.observe(node)
    }
  }

  return {
    sync,
    resetToSheet,
    resetSelection,
    invalidateMetrics(){ measuredHeadFoot = null; scheduleMeasure() },
    generation:()=>selectionGen,
    isVerified:()=>verifiedSelections.has(selectionGen),
    markVerified:()=>verifiedSelections.add(selectionGen),
    mode:()=>currentMode,
    state:()=>currentState,
    fit:()=>currentFit,
    isLayoutPending:()=>layoutPending
  }
}
