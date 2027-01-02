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

export function mergeScopedReceipts(current, incoming, {
  authoritative=false,
  allowClearUnknownKeys=null,
  allowClearFailedKeys=null,
  confirmedKeys=null,
  uncertainKeys=null
}={}) {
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
      if (status === 'failed') {
        if (allowClearFailedKeys === null || allowClearFailedKeys.has(k)) delete merged[k]
      } else if (status === 'unknown' && allowClearUnknownKeys?.has(k) && !uncertainKeys?.has(k)) {
        delete merged[k]
      }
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

export function createReceiptStore({maxScopes = 128} = {}) {
  // Tier 1: Unresolved safety locks (uncertain delivery & unconsumed pending/revocable locks).
  // Never evicted by LRU capacity so UI can never silently reopen a locked item.
  const safetyLocks = new Map()
  // Tier 2: Confirmed (accepted) receipt cache, LRU-bounded for inactive scopes only;
  // scopes protected by isProtectedScope (e.g. live board rows, selected, in-flight) are never evicted.
  const confirmedCache = new Map()

  function getSafety(scope, create = false) {
    if (!scope) return null
    let lock = safetyLocks.get(scope)
    if (!lock && create) {
      lock = {uncertain:new Set(), pending:new Map()}
      safetyLocks.set(scope, lock)
    }
    return lock || null
  }

  function cleanupSafety(scope) {
    const lock = safetyLocks.get(scope)
    if (lock && !lock.uncertain.size && !lock.pending.size) safetyLocks.delete(scope)
  }

  function touchConfirmed(scope, create = false) {
    if (!scope) return null
    let set = confirmedCache.get(scope)
    if (set) {
      confirmedCache.delete(scope)
      confirmedCache.set(scope, set)
      return set
    }
    if (!create) return null
    set = new Set()
    confirmedCache.set(scope, set)
    return set
  }

  function snapshot(scope, incoming = {}) {
    const out = {}
    const lock = safetyLocks.get(scope)
    const confirmed = confirmedCache.get(scope)
    if (lock) {
      for (const [k,rec] of lock.pending.entries()) out[k] = rec.status
    }
    for (const [k,status] of Object.entries(incoming)) {
      if ((RECEIPT_RANK[status] || 0) >= (RECEIPT_RANK[out[k]] || 0)) out[k] = status
    }
    if (lock) {
      for (const k of lock.uncertain) {
        if ((RECEIPT_RANK[out[k]] || 0) < RECEIPT_RANK.unknown) out[k] = 'unknown'
      }
    }
    if (confirmed) {
      for (const k of confirmed) out[k] = 'accepted'
    }
    return out
  }

  function prune(isProtectedScope) {
    if (confirmedCache.size <= maxScopes) return
    for (const key of [...confirmedCache.keys()]) {
      if (confirmedCache.size <= maxScopes) break
      if (safetyLocks.has(key) || isProtectedScope?.(key)) continue
      confirmedCache.delete(key)
    }
  }

  // Unified three-channel merge for detail reads, reply-state pushes and direct reply success.
  function reconcile(scope, incomingReceipts, {
    authoritative=false,
    detailSeq=null,
    inFlight=false,
    currentReceipts=null,
    isProtectedScope=null
  }={}) {
    const incoming = normalizeReceipts(incomingReceipts)
    if (!scope) {
      return mergeScopedReceipts(currentReceipts, incoming, {authoritative})
    }
    const prev = normalizeReceipts(currentReceipts)

    for (const [k,status] of Object.entries(prev)) {
      if (status === 'accepted') {
        touchConfirmed(scope, true).add(k)
        const lock = getSafety(scope, false)
        if (lock) {
          lock.uncertain.delete(k)
          lock.pending.delete(k)
          cleanupSafety(scope)
        }
      }
    }

    for (const [k,status] of Object.entries(incoming)) {
      if (status === 'accepted') {
        touchConfirmed(scope, true).add(k)
        const lock = getSafety(scope, false)
        if (lock) {
          lock.uncertain.delete(k)
          lock.pending.delete(k)
          cleanupSafety(scope)
        }
      } else if (status === 'unknown') {
        if (confirmedCache.get(scope)?.has(k)) continue
        const lock = getSafety(scope, true)
        const existing = lock.pending.get(k)
        if (inFlight) {
          lock.pending.set(k, {status:'unknown', seq:existing?.seq ?? 0, revocable:false})
        } else if (!existing) {
          lock.pending.set(k, {status:'unknown', seq:0, revocable:false})
        } else if (existing.status !== 'unknown') {
          lock.pending.set(k, {status:'unknown', seq:existing.seq, revocable:existing.revocable})
        }
      } else if (status === 'failed') {
        if (confirmedCache.get(scope)?.has(k)) continue
        const lock = getSafety(scope, true)
        if (lock.uncertain.has(k)) continue
        if (!lock.pending.has(k)) {
          lock.pending.set(k, {status:'failed', seq:0, revocable:true})
        }
      }
    }

    if (authoritative && !inFlight && typeof detailSeq === 'number') {
      const lock = getSafety(scope, false)
      if (lock) {
        for (const [k,rec] of [...lock.pending.entries()]) {
          if (Object.hasOwn(incoming, k)) continue
          if (rec.revocable && !lock.uncertain.has(k) && detailSeq >= rec.seq) {
            lock.pending.delete(k)
          }
        }
        cleanupSafety(scope)
      }
    }

    if (confirmedCache.has(scope)) touchConfirmed(scope, false)
    const out = snapshot(scope, incoming)
    prune(isProtectedScope)
    return out
  }

  function recordConfirmed(scope, keys, isProtectedScope = null) {
    if (!scope || !keys?.length) return {}
    const patch = Object.fromEntries(keys.map(k=>[normalizeReceiptKey(k),'accepted']))
    return reconcile(scope, patch, {inFlight:true, isProtectedScope})
  }

  function recordPreSendRejection(scope, keys, seq, isProtectedScope = null) {
    if (!scope || !keys?.length) return {}
    const confirmed = confirmedCache.get(scope)
    const lock = getSafety(scope, true)
    for (const rawKey of keys) {
      const k = normalizeReceiptKey(rawKey)
      if (confirmed?.has(k) || lock.uncertain.has(k)) continue
      const existing = lock.pending.get(k)
      lock.pending.set(k, {
        status:existing?.status === 'unknown' ? 'unknown' : 'failed',
        seq,
        revocable:true
      })
    }
    cleanupSafety(scope)
    prune(isProtectedScope)
    return snapshot(scope)
  }

  function recordUncertain(scope, keys, isProtectedScope = null) {
    if (!scope || !keys?.length) return {}
    const confirmed = confirmedCache.get(scope)
    const lock = getSafety(scope, true)
    for (const rawKey of keys) {
      const k = normalizeReceiptKey(rawKey)
      if (confirmed?.has(k)) continue
      lock.uncertain.add(k)
      lock.pending.delete(k)
    }
    cleanupSafety(scope)
    prune(isProtectedScope)
    return snapshot(scope)
  }

  return {
    reconcile,
    recordConfirmed,
    recordPreSendRejection,
    recordUncertain,
    size:()=>new Set([...safetyLocks.keys(),...confirmedCache.keys()]).size,
    safetyLockCount:()=>safetyLocks.size,
    confirmedCount:()=>confirmedCache.size
  }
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
    restrictReason:null,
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
  const anyAccepted = Object.values(receipts).includes('accepted')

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

  // Step 3b: viewable content but currently restricted, missing access, read-only, or in-flight.
  const missingReplyGrant = !selected.canReply || !hasAccess
  if (hasViewableContent && (!detail.available || readOnly || missingReplyGrant || unavailable || detail.updating || modelBusy || inFlightCurrent)) {
    let restrictReason = 'busy-or-stale'
    if (inFlightCurrent) restrictReason = 'in-flight'
    else if (readOnly || missingReplyGrant) restrictReason = 'readonly'
    else if (!detail.available) restrictReason = anyAccepted ? 'partially-answered' : 'unavailable-question'
    return {
      ...empty,
      eligible:true,
      kind:inFlightCurrent ? 'in-flight' : 'restricted',
      restrictReason,
      canQuickSubmit:false,
      canImmediateSend:false,
      readonlyConstraint:!inFlightCurrent,
      remainingChoices,
      remainingCount,
      totalCount
    }
  }

  // Step 3c: interactive structured choices (hasAccess is guaranteed true here).
  if (detail.available && selected.canReply && hasAccess && remainingChoices.length > 0) {
    if (detail.grouped === true) {
      return {
        ...empty,
        eligible:true,
        kind:'grouped',
        canQuickSubmit:true,
        canImmediateSend:false,
        readonlyConstraint:false,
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
        canQuickSubmit:true,
        canImmediateSend:!isMulti,
        readonlyConstraint:false,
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
      restrictReason:'recheck',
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
  stageWidth = null,
  needNativeReserve,
  pillHeight,
  expandedMinHeight,
  userPreference,
  readonlyConstraint
}) {
  const unmeasured = !Number.isFinite(stageHeight) ||
    (stageHeight <= 0 && (stageWidth === null || !Number.isFinite(stageWidth) || stageWidth <= 0))
  if (unmeasured) {
    return {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:true, canExpand:false, unmeasured:true}
  }
  if (stageHeight <= 0) {
    // Real space exhaustion (S = 0 on a laid-out stage): keep #chatApprovalJump
    // visible without forcing EXPANDED/COLLAPSED or overwriting userPreference.
    return {mode:'HIDDEN', maxHeight:null, spaceConstrained:true, showChatBarJump:true, canExpand:false, unmeasured:false}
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
    return {mode, maxHeight:H_int, spaceConstrained:false, showChatBarJump:false, canExpand:true, unmeasured:false}
  }
  if (availForPill >= P_int) {
    // Space hard constraint always overrides userPreference without mutating userPreference.
    return {mode:'COLLAPSED', maxHeight:null, spaceConstrained:true, showChatBarJump:false, canExpand:false, unmeasured:false}
  }
  return {mode:'HIDDEN', maxHeight:null, spaceConstrained:true, showChatBarJump:true, canExpand:false, unmeasured:false}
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

function getView(node) {
  return node?.ownerDocument?.defaultView || globalThis.window || null
}

function scheduleFrame(fn) {
  const view = document.defaultView || globalThis.window
  if (typeof view?.requestAnimationFrame === 'function') {
    return {type:'raf', id:view.requestAnimationFrame(fn), view}
  }
  return {type:'timeout', id:setTimeout(fn,16)}
}

function cancelFrame(handle) {
  if (!handle) return
  if (handle.type === 'raf' && typeof handle.view?.cancelAnimationFrame === 'function') {
    handle.view.cancelAnimationFrame(handle.id)
  } else {
    clearTimeout(handle.id)
  }
}

function isNodeVisible(node, stopAt = null) {
  const view = getView(node)
  const root = stopAt || node?.ownerDocument?.documentElement || null
  let cur = node
  while (cur && cur.nodeType === 1) {
    if (cur.hidden) return false
    const style = view?.getComputedStyle?.(cur)
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden') return false
      if (style.opacity !== '' && parseFloat(style.opacity) === 0) return false
    }
    if (cur === root) break
    cur = cur.parentElement
  }
  return true
}

export function effectiveInnerRect(el, view = getView(el)) {
  if (!el) return null
  const rect = el.getBoundingClientRect()
  if (!(rect.width > 0 && rect.height > 0)) return null
  const style = view?.getComputedStyle?.(el)
  const bl = parseFloat(style?.borderLeftWidth) || 0
  const bt = parseFloat(style?.borderTopWidth) || 0
  const br = parseFloat(style?.borderRightWidth) || 0
  const bb = parseFloat(style?.borderBottomWidth) || 0
  const hasBoxMetrics = el.clientWidth > 0 || el.clientHeight > 0 || el.offsetWidth > 0 || el.offsetHeight > 0
  const insetL = hasBoxMetrics && el.clientLeft > 0 ? el.clientLeft : bl
  const insetT = hasBoxMetrics && el.clientTop > 0 ? el.clientTop : bt
  const maxW = Math.max(0, rect.width - bl - br)
  const maxH = Math.max(0, rect.height - bt - bb)
  const innerW = hasBoxMetrics ? Math.min(maxW, el.clientWidth) : maxW
  const innerH = hasBoxMetrics ? Math.min(maxH, el.clientHeight) : maxH
  if (!(innerW > 0 && innerH > 0)) return null
  const left = rect.left + insetL
  const top = rect.top + insetT
  return {left, top, right:left + innerW, bottom:top + innerH, width:innerW, height:innerH}
}

function isRectContained(inner, outer, eps = 0.5) {
  if (!inner || !outer) return false
  if (!(inner.width > 0 && inner.height > 0 && outer.width > 0 && outer.height > 0)) return false
  return inner.left >= outer.left - eps &&
    inner.top >= outer.top - eps &&
    inner.right <= outer.right + eps &&
    inner.bottom <= outer.bottom + eps
}

function isClippingStyle(style) {
  if (!style) return false
  return /hidden|clip|scroll|auto/.test(style.overflow || '') ||
    /hidden|clip|scroll|auto/.test(style.overflowX || '') ||
    /hidden|clip|scroll|auto/.test(style.overflowY || '')
}

export function isOptionFullyVisible(optionButton, scrollBox) {
  if (!optionButton || !scrollBox) return false
  const doc = optionButton.ownerDocument
  const view = getView(optionButton)
  if (!doc || !view) return false
  if (!isNodeVisible(optionButton, doc.documentElement) || !isNodeVisible(scrollBox, doc.documentElement)) return false

  const row = optionButton.closest('.option-row')
  const badge = optionButton.querySelector('b')
  const labelId = optionButton.getAttribute('aria-labelledby')
  const label = (labelId ? doc.getElementById(labelId) : null) ||
    (row ? row.querySelector(':scope > span') : null)
  if (!badge || !label) return false
  if (!isNodeVisible(badge, doc.documentElement) || !isNodeVisible(label, doc.documentElement)) return false
  const labelStyle = view.getComputedStyle?.(label)
  const labelClipsX = /hidden|clip|scroll|auto/.test(labelStyle?.overflowX || labelStyle?.overflow || '') ||
    labelStyle?.textOverflow === 'ellipsis'
  const labelClipsY = /hidden|clip|scroll|auto/.test(labelStyle?.overflowY || labelStyle?.overflow || '')
  if (label.clientWidth > 0 && label.scrollWidth > label.clientWidth + (labelClipsX ? 0 : 1)) return false
  if (label.clientHeight > 0 && label.scrollHeight > label.clientHeight + (labelClipsY ? 0 : 1)) return false

  const targetRects = [optionButton, badge, label].map(node=>node.getBoundingClientRect())
  if (targetRects.some(r=>!(r.width > 0 && r.height > 0))) return false

  const vw = view.innerWidth
  const vh = view.innerHeight
  if (!(vw > 0 && vh > 0)) return false
  const viewportRect = {left:0, top:0, right:vw, bottom:vh, width:vw, height:vh}
  if (targetRects.some(r=>!isRectContained(r, viewportRect))) return false

  const scrollInner = effectiveInnerRect(scrollBox, view)
  if (!scrollInner) return false
  if (targetRects.some(r=>!isRectContained(r, scrollInner))) return false

  let anc = optionButton.parentElement
  while (anc && anc.nodeType === 1 && anc !== doc.documentElement) {
    if (anc !== scrollBox) {
      const style = view.getComputedStyle?.(anc)
      if (isClippingStyle(style)) {
        const ancInner = effectiveInnerRect(anc, view)
        if (!ancInner) return false
        if (targetRects.some(r=>!isRectContained(r, ancInner))) return false
      }
    }
    anc = anc.parentElement
  }
  return true
}

export function evaluateAskCardKeydown(event, ctx, {currentMode, layoutPending}) {
  if (!event || !ctx || !ctx.selected || !ctx.detail) return null
  const isReactCard = Boolean(ctx.isReactCard)
  const section = !isReactCard ? $('choices')?.querySelector(':scope > .decision') : null
  const optionButtons = section ? [...section.querySelectorAll('.options > .option-row > button.option')] : []
  const active = document.activeElement
  const activeIsOptionButton = optionButtons.includes(active)
  const keyNum = typeof event.key === 'string' && /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : -1
  const targetBtn = keyNum >= 0 ? optionButtons[keyNum] : null
  const scrollBox = $('approvalBody')
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
  const pathBlocked = path.some(n=>n?.nodeType === 1 && (
    n.isContentEditable || n.matches?.('input,textarea,select,a,[contenteditable],[role=textbox]')
  ))
  const hasBlockingOverlay = !$('issues').hidden || !$('railOffer').hidden || !$('modelOptions').hidden ||
    Boolean(document.querySelector('dialog[open]')) ||
    Boolean(document.querySelector('#drawerGrip.dragging,#sidebarGrip.dragging')) ||
    Boolean(layoutPending)
  return evaluateOptionKey({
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
    activeVisible:activeIsOptionButton && isOptionFullyVisible(active, scrollBox),
    activeEnabled:activeIsOptionButton && !active.disabled && !active.hidden,
    targetExists:Boolean(targetBtn),
    targetVisible:Boolean(targetBtn) && isOptionFullyVisible(targetBtn, scrollBox),
    targetEnabled:Boolean(targetBtn) && !targetBtn.disabled && !targetBtn.hidden,
    canAct:keyNum >= 0 && Boolean(ctx.canActOnDecision?.(0, keyNum))
  })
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
  let currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, unmeasured:true}
  let layoutPending = false
  let measureFrame = null
  let chatBarFrame = null
  let measuredPillHeight = null
  let measuredPillKey = null
  let measuredHeadFoot = null
  let measuredHeadFootKey = null
  let unmeasuredRetries = 0
  let disposed = false

  function clearFrames() {
    cancelFrame(measureFrame)
    measureFrame = null
    cancelFrame(chatBarFrame)
    chatBarFrame = null
    layoutPending = false
  }

  function resetSelection(preserve = false) {
    clearFrames()
    unmeasuredRetries = 0
    if (!preserve) {
      selectionGen++
      prefQuestionKey = null
      prefContentHash = null
      userPreference = null
      measuredHeadFoot = null
      measuredHeadFootKey = null
    }
    currentMode = 'HIDDEN'
    currentState = deriveApprovalState(null)
    currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, unmeasured:true}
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
    if (prevJumpHidden !== jump.hidden && !disposed) {
      cancelFrame(chatBarFrame)
      const gen = selectionGen
      chatBarFrame = scheduleFrame(()=>{
        chatBarFrame = null
        if (disposed || gen !== selectionGen || !$('approvalDock')?.isConnected) return
        onSync?.()
      })
    }
  }

  function resetToSheet() {
    currentMode = 'HIDDEN'
    currentState = deriveApprovalState(null)
    currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, unmeasured:true}
    $('approvalDock').style.removeProperty('--dock-max-h')
    syncMount('HIDDEN', {inChatView:false, hasCombined:false, showChatBarJump:false})
  }

  function measureMetrics({kind, hasCombined, hasHint, hintText, badgeText, stageWidth, qKey, cHash}) {
    const dock = $('approvalDock')
    const pill = $('approvalPill')
    const card = $('approvalCard')
    const body = $('approvalBody')
    const head = card.querySelector('.approval-head')
    const foot = $('approvalFoot')
    const view = getView(dock)
    const dockStyle = view?.getComputedStyle?.(dock)
    const drawerStyle = view?.getComputedStyle?.($('drawer'))
    const bodyStyle = view?.getComputedStyle?.(body)
    const fontSize = drawerStyle?.fontSize || dockStyle?.fontSize || ''
    const padV = dockStyle
      ? (parseFloat(dockStyle.paddingTop) || 0) + (parseFloat(dockStyle.paddingBottom) || 0)
      : 16
    const bodyPadV = bodyStyle
      ? (parseFloat(bodyStyle.paddingTop) || 0) + (parseFloat(bodyStyle.paddingBottom) || 0)
      : 12
    const widthKey = Math.round(stageWidth || 0)

    const pillKey = JSON.stringify([widthKey, fontSize, badgeText || ''])
    if (measuredPillKey !== pillKey) {
      measuredPillHeight = null
      measuredPillKey = pillKey
    }
    if (!dock.hidden && !pill.hidden) {
      const pr = pill.getBoundingClientRect().height
      if (pr > 0) measuredPillHeight = pr + padV
    }
    const pillHeight = measuredPillHeight || 56

    const headFootKey = JSON.stringify([qKey, cHash, Boolean(hasCombined), hintText || '', widthKey, fontSize])
    if (measuredHeadFootKey !== headFootKey) {
      measuredHeadFoot = null
      measuredHeadFootKey = headFootKey
    }

    const minBody = kind === 'light-text' ? 88 : 124
    if (!dock.hidden && !card.hidden) {
      const hr = head?.getBoundingClientRect().height || 0
      const fr = foot?.getBoundingClientRect().height || 0
      if (hr > 0) measuredHeadFoot = hr + fr + 2 + bodyPadV + padV
    }

    const conservativeBase = kind === 'light-text' ? 160 : 196
    const conservativeEstimate = Math.max(conservativeBase, minBody + 56 + padV) +
      (hasCombined ? 46 : 0) + (hasHint ? 28 : 0)
    const expandedMinHeight = measuredHeadFoot != null
      ? measuredHeadFoot + minBody
      : conservativeEstimate
    return {pillHeight, expandedMinHeight}
  }

  function renderDockChrome(state, ctx) {
    const {selected, detail, hasUnsentPicks} = ctx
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
      if (state.restrictReason === 'readonly') hintText = t('只读核对，请在原会话处理')
      else if (state.restrictReason === 'partially-answered') hintText = t('部分已回复，请在原会话核对')
      else if (state.restrictReason === 'unavailable-question') hintText = t('请在原会话核对并作答')
      else hintText = t('当前状态不可提交，请先核对')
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
    return {hasHint:Boolean(hintText), hintText, badgeText}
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
      currentFit = {mode:'HIDDEN', maxHeight:null, spaceConstrained:false, showChatBarJump:false, canExpand:false, unmeasured:false}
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
      measuredHeadFootKey = null
      unmeasuredRetries = 0
    }

    const {hasHint, hintText, badgeText} = renderDockChrome(state, ctx)
    const stage = $('chatStage')
    const stageRect = stage.getBoundingClientRect()
    const stageWidth = stageRect.width || stage.clientWidth || 0
    const stageHeight = stageRect.height || stage.clientHeight || 0
    const {pillHeight, expandedMinHeight} = measureMetrics({
      kind:state.kind,
      hasCombined,
      hasHint,
      hintText,
      badgeText,
      stageWidth,
      qKey,
      cHash
    })
    const fit = computeDockFit({
      stageHeight,
      stageWidth,
      needNativeReserve:chat.willUseNative(),
      pillHeight,
      expandedMinHeight,
      userPreference,
      readonlyConstraint:state.readonlyConstraint
    })
    currentFit = fit

    const mode = fit.mode
    if (fit.unmeasured) {
      $('approvalDock').style.removeProperty('--dock-max-h')
      if (unmeasuredRetries < 2) {
        unmeasuredRetries++
        scheduleMeasure()
      }
    } else {
      unmeasuredRetries = 0
      if (fit.maxHeight != null && mode === 'EXPANDED') {
        $('approvalDock').style.setProperty('--dock-max-h', fit.maxHeight + 'px')
      } else {
        $('approvalDock').style.removeProperty('--dock-max-h')
      }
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
    if (disposed || measureFrame) return
    layoutPending = true
    const gen = selectionGen
    measureFrame = scheduleFrame(()=>{
      measureFrame = null
      layoutPending = false
      if (disposed || gen !== selectionGen || !$('approvalDock')?.isConnected) return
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
    if (!currentFit.canExpand) {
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
    const optionIndex = evaluateAskCardKeydown(event, getContext?.(), {currentMode, layoutPending})
    if (optionIndex === null) return
    event.preventDefault()
    event.stopPropagation()
    onActivateOption?.(0, optionIndex)
  })

  // Path 1: Independent Dock layout observer (always active, including ticketless/fallback/paused/backoff).
  let observer = null
  const view = getView($('approvalDock'))
  if (view?.ResizeObserver) {
    observer = new view.ResizeObserver(()=>scheduleMeasure())
    for (const id of ['chatStage','conversation','approvalBody']) {
      const node = $(id)
      if (node) observer.observe(node)
    }
  }

  function markVerified() {
    verifiedSelections.add(selectionGen)
    if (verifiedSelections.size > 64) {
      for (const gen of verifiedSelections) {
        if (gen < selectionGen - 32) verifiedSelections.delete(gen)
      }
    }
  }

  function dispose() {
    disposed = true
    clearFrames()
    observer?.disconnect?.()
    observer = null
  }

  return {
    sync,
    resetToSheet,
    resetSelection,
    dispose,
    invalidateMetrics(){ measuredHeadFoot = null; measuredHeadFootKey = null; scheduleMeasure() },
    generation:()=>selectionGen,
    isVerified:()=>verifiedSelections.has(selectionGen),
    markVerified,
    mode:()=>currentMode,
    state:()=>currentState,
    fit:()=>currentFit,
    isLayoutPending:()=>layoutPending
  }
}
