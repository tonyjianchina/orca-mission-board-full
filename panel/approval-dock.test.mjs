import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {
  computeDockFit,
  contentFingerprint,
  createApprovalDock,
  createReceiptStore,
  deriveApprovalState,
  evaluateAskCardKeydown,
  evaluateOptionKey,
  isOptionFullyVisible,
  mergeScopedReceipts,
  normalizeReceiptKey,
  pillSummaryText,
  questionIdentity
} from './approval-dock.js'
import {formatApprovalCount,formatApprovalHeader} from './locale.js'

const page = readFileSync(new URL('./index.html',import.meta.url),'utf8')
const css = readFileSync(new URL('./board.css',import.meta.url),'utf8')

function rect(left, top, width, height) {
  return {left, top, width, height, right:left + width, bottom:top + height, x:left, y:top}
}

function setBoxMetrics(el, r, {clientWidth = r.width, clientHeight = r.height, offsetWidth = r.width, offsetHeight = r.height} = {}) {
  el.getBoundingClientRect = ()=>r
  Object.defineProperty(el,'clientWidth',{configurable:true,get:()=>clientWidth})
  Object.defineProperty(el,'clientHeight',{configurable:true,get:()=>clientHeight})
  Object.defineProperty(el,'offsetWidth',{configurable:true,get:()=>offsetWidth})
  Object.defineProperty(el,'offsetHeight',{configurable:true,get:()=>offsetHeight})
}

function createDockDom(t, {stageWidth = 460, stageHeight = 520} = {}) {
  const {window} = new JSDOM(page,{pretendToBeVisual:true})
  const {document} = window
  const styleEl = document.createElement('style')
  styleEl.textContent = css
  document.head.append(styleEl)
  const frames = new Map()
  let nextFrame = 1
  window.requestAnimationFrame = fn=>{
    const id = nextFrame++
    frames.set(id, fn)
    return id
  }
  window.cancelAnimationFrame = id=>{ frames.delete(id) }
  const flushFrames = ()=>{
    const pending = [...frames.entries()]
    frames.clear()
    for (const [,fn] of pending) fn(performance.now())
  }
  // Intentionally do NOT attach requestAnimationFrame/cancelAnimationFrame to globalThis
  // to verify production code uses document.defaultView instead of bare globals.
  class ResizeObserver { observe() {} disconnect() {} }
  window.ResizeObserver = ResizeObserver
  Object.assign(globalThis,{window,document})
  const $ = id=>document.getElementById(id)
  $('drawer').hidden = false
  $('drawer').setAttribute('data-chat','')
  $('chatStage').hidden = false
  $('conversation').hidden = false
  $('chatBar').hidden = false
  $('chatToggle').hidden = false

  setBoxMetrics(document.body, rect(0, 0, 1024, 768))
  setBoxMetrics($('drawer'), rect(564, 0, 460, 768))
  setBoxMetrics($('chatStage'), rect(564, 80, stageWidth, stageHeight))
  setBoxMetrics($('approvalDock'), rect(564, 240, stageWidth, 260))
  setBoxMetrics($('approvalCard'), rect(576, 246, stageWidth - 24, 244))
  setBoxMetrics($('approvalBody'), rect(576, 280, stageWidth - 24, 180))

  const cleanup = []
  t.after(()=>{
    for (const fn of cleanup) fn()
    frames.clear()
    window.close()
    for (const k of ['window','document']) delete globalThis[k]
  })
  return {window, document, $, flushFrames, frames, onCleanup:fn=>cleanup.push(fn)}
}

function baseCtx(overrides={}) {
  const row = {id:'local/item/1',host:'local',lane:'needs',number:42,canReply:true,replied:false,at:100,roundId:null}
  const selected = {...row}
  const detail = {
    event:'evt-1',
    available:true,
    access:'acc-1',
    revision:'rev-1',
    grouped:false,
    context:'',
    images:null,
    receipts:{},
    choices:[{question:'继续吗？',multi:false,replies:[{label:'继续'},{label:'暂缓'}]}]
  }
  return {
    inChatView:true,
    selected,
    detail,
    row,
    sameVersion:true,
    waiting:false,
    stale:false,
    unavailable:false,
    readOnly:false,
    modelBusy:false,
    inFlightCurrent:false,
    ...overrides
  }
}

test('Step 0 null short-circuit handles missing ctx/selected/detail/row/inChatView safely',()=>{
  for (const ctx of [
    null,
    undefined,
    {},
    {inChatView:false,selected:{number:1},detail:{},row:{lane:'needs'}},
    {inChatView:true,selected:null,detail:{},row:{lane:'needs'}},
    {inChatView:true,selected:{number:1},detail:null,row:{lane:'needs'}},
    {inChatView:true,selected:{number:1},detail:{},row:null}
  ]) {
    const res = deriveApprovalState(ctx)
    assert.equal(res.eligible,false)
    assert.equal(res.kind,'none')
    assert.equal(res.canQuickSubmit,false)
    assert.equal(res.canImmediateSend,false)
  }
})

test('deriveApprovalState enforces live row.lane, mixed-question multi indexing, manual exit, !access and !available distinctions',()=>{
  // Live row moved out of needs even if selected.lane is stale
  const moved = baseCtx()
  moved.row.lane = 'running'
  assert.equal(deriveApprovalState(moved).eligible,false)

  // Non-Bot real-time approval (no item number) stays hidden
  const nonBot = baseCtx()
  nonBot.selected.number = null
  nonBot.detail.choices = []
  assert.equal(deriveApprovalState(nonBot).eligible,false)

  // Mixed question: Q0 text-only + Q1 multi-select -> remainingChoices=[1] -> single-multi (not single-immediate!)
  const mixedMulti = baseCtx()
  mixedMulti.detail.choices = [
    {question:'补充说明',multi:false,replies:[]},
    {question:'选择方案',multi:true,replies:[{label:'A'},{label:'B'}]}
  ]
  const resMixed = deriveApprovalState(mixedMulti)
  assert.equal(resMixed.eligible,true)
  assert.equal(resMixed.kind,'single-multi')
  assert.equal(resMixed.activeChoiceIndex,1)
  assert.equal(resMixed.canQuickSubmit,true)
  assert.equal(resMixed.canImmediateSend,false)

  // Mixed question: Q1 accepted, Q0 text-only still unanswered -> light-text
  mixedMulti.detail.receipts = {'1':'accepted'}
  const resTextLeft = deriveApprovalState(mixedMulti)
  assert.equal(resTextLeft.eligible,true)
  assert.equal(resTextLeft.kind,'light-text')
  assert.equal(resTextLeft.canQuickSubmit,false)

  // Manual accepted exits light-text even if assigned to user in needs lane
  mixedMulti.detail.receipts = {'1':'accepted',manual:'accepted'}
  assert.equal(deriveApprovalState(mixedMulti).eligible,false)

  // Q0 already accepted + Q1 multi -> single-multi
  const partialMulti = baseCtx()
  partialMulti.detail.choices = [
    {question:'第一题',multi:false,replies:[{label:'好'}]},
    {question:'第二题',multi:true,replies:[{label:'甲'},{label:'乙'}]}
  ]
  partialMulti.detail.receipts = {'0':'accepted'}
  const resPartial = deriveApprovalState(partialMulti)
  assert.equal(resPartial.kind,'single-multi')
  assert.equal(resPartial.activeChoiceIndex,1)
  assert.equal(resPartial.canImmediateSend,false)

  // Defensive invariant: non-grouped with >1 unanswered choice questions -> restricted
  const badNonGrouped = baseCtx()
  badNonGrouped.detail.grouped = false
  badNonGrouped.detail.choices = [
    {question:'Q1',multi:false,replies:[{label:'A'}]},
    {question:'Q2',multi:false,replies:[{label:'B'}]}
  ]
  const resBad = deriveApprovalState(badNonGrouped)
  assert.equal(resBad.kind,'restricted')
  assert.equal(resBad.needsRecheck,true)
  assert.equal(resBad.canQuickSubmit,false)
  assert.equal(resBad.canImmediateSend,false)

  // Completed with issue receipt -> audit-completed (no re-opening actions)
  const auditDone = baseCtx()
  auditDone.detail.choices = [
    {question:'Q1',multi:false,replies:[{label:'A'}]},
    {question:'Q2',multi:false,replies:[{label:'B'}]}
  ]
  auditDone.detail.receipts = {'0':'unknown',manual:'accepted'}
  const resAudit = deriveApprovalState(auditDone)
  assert.equal(resAudit.eligible,true)
  assert.equal(resAudit.kind,'audit-completed')
  assert.equal(resAudit.canQuickSubmit,false)

  // Missing access -> kind MUST be restricted (never single-immediate / Click to send!)
  const noAccess = baseCtx()
  noAccess.detail.access = null
  const resNoAcc = deriveApprovalState(noAccess)
  assert.equal(resNoAcc.kind,'restricted')
  assert.equal(resNoAcc.restrictReason,'readonly')
  assert.equal(resNoAcc.canQuickSubmit,false)
  assert.equal(resNoAcc.canImmediateSend,false)

  // !available without any accepted receipt -> unavailable-question (NOT partially-answered)
  const missingEvent = baseCtx()
  missingEvent.detail.available = false
  missingEvent.detail.event = null
  const resMissingEvt = deriveApprovalState(missingEvent)
  assert.equal(resMissingEvt.kind,'restricted')
  assert.equal(resMissingEvt.restrictReason,'unavailable-question')

  // !available WITH an accepted receipt -> partially-answered
  const partialUnavail = baseCtx()
  partialUnavail.detail.available = false
  partialUnavail.detail.choices = [
    {question:'Q1',multi:false,replies:[{label:'A'}]},
    {question:'Q2',multi:false,replies:[{label:'B'}]}
  ]
  partialUnavail.detail.receipts = {'0':'accepted'}
  const resPartialUnavail = deriveApprovalState(partialUnavail)
  assert.equal(resPartialUnavail.kind,'restricted')
  assert.equal(resPartialUnavail.restrictReason,'partially-answered')
})

test('computeDockFit applies exact floor(H) >= ceil(E), distinguishes unmeasured vs real S=0, and keeps space priority',()=>{
  // Fractional pixel boundary: H = min(0.52*451.54, 451.54-210) = 234.8008, E = 234.2 -> floor(234.8)=234 < ceil(234.2)=235 -> COLLAPSED
  const frac = computeDockFit({
    stageHeight:451.54,
    stageWidth:460,
    needNativeReserve:true,
    pillHeight:56,
    expandedMinHeight:234.2,
    userPreference:'expanded',
    readonlyConstraint:false
  })
  assert.equal(frac.mode,'COLLAPSED')
  assert.equal(frac.canExpand,false)
  assert.equal(frac.spaceConstrained,true)

  // Fallback S=240 and S=320 with P=56, E=200 -> H=120 / 166.4 < 200 -> COLLAPSED
  for (const S of [240,320]) {
    const f = computeDockFit({stageHeight:S,stageWidth:460,needNativeReserve:false,pillHeight:56,expandedMinHeight:200,userPreference:'expanded',readonlyConstraint:false})
    assert.equal(f.mode,'COLLAPSED')
    assert.equal(f.canExpand,false)
    assert.equal(f.showChatBarJump,false)
  }

  // Native S=450, E=240 -> H=234 < 240 -> COLLAPSED
  const nat450 = computeDockFit({stageHeight:450,stageWidth:460,needNativeReserve:true,pillHeight:56,expandedMinHeight:240,userPreference:'expanded',readonlyConstraint:false})
  assert.equal(nat450.mode,'COLLAPSED')
  assert.equal(nat450.canExpand,false)

  // Native S=240 -> S-210=30 < P=56 -> HIDDEN + showChatBarJump
  const nat240 = computeDockFit({stageHeight:240,stageWidth:460,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:'expanded',readonlyConstraint:false})
  assert.equal(nat240.mode,'HIDDEN')
  assert.equal(nat240.showChatBarJump,true)

  // P boundary +-1px (native reserve=210, P=56 -> S=265 HIDDEN+jump, S=266 COLLAPSED)
  assert.equal(computeDockFit({stageHeight:265,stageWidth:460,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false}).showChatBarJump,true)
  assert.equal(computeDockFit({stageHeight:266,stageWidth:460,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false}).mode,'COLLAPSED')

  // E boundary +-1px (native reserve=210, E=200 -> S=409 H=199 COLLAPSED, S=410 H=200 EXPANDED)
  assert.equal(computeDockFit({stageHeight:409,stageWidth:460,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false}).mode,'COLLAPSED')
  const ok410 = computeDockFit({stageHeight:410,stageWidth:460,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false})
  assert.equal(ok410.mode,'EXPANDED')
  assert.equal(ok410.maxHeight,200)

  // Real S=0 (laid-out stageWidth > 0, stageHeight = 0): HIDDEN + showChatBarJump, NOT unmeasured
  const realZero = computeDockFit({stageHeight:0,stageWidth:460,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:'expanded',readonlyConstraint:false})
  assert.equal(realZero.mode,'HIDDEN')
  assert.equal(realZero.spaceConstrained,true)
  assert.equal(realZero.showChatBarJump,true)
  assert.equal(realZero.unmeasured,false)

  // Unlaid-out stage (width = 0, height = 0): HIDDEN + unmeasured + reachable jump
  const unlaid = computeDockFit({stageHeight:0,stageWidth:0,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false})
  assert.equal(unlaid.mode,'HIDDEN')
  assert.equal(unlaid.unmeasured,true)
  assert.equal(unlaid.showChatBarJump,true)
})

test('evaluateOptionKey enforces strict expanded plain-DOM single-question focus guards',()=>{
  const valid = {
    isTrusted:true,
    defaultPrevented:false,
    repeat:false,
    isComposing:false,
    keyCode:49,
    shiftKey:false,
    ctrlKey:false,
    metaKey:false,
    altKey:false,
    key:'1',
    hasFocus:true,
    docHidden:false,
    hasBlockingOverlay:false,
    pathBlocked:false,
    inChatView:true,
    dockMode:'EXPANDED',
    isReactCard:false,
    grouped:false,
    choiceCount:1,
    activeIsOptionButton:true,
    activeVisible:true,
    activeEnabled:true,
    targetExists:true,
    targetVisible:true,
    targetEnabled:true,
    canAct:true
  }
  assert.equal(evaluateOptionKey(valid),0)
  assert.equal(evaluateOptionKey({...valid,key:'3'}),2)

  for (const patch of [
    {isTrusted:false},
    {defaultPrevented:true},
    {repeat:true},
    {isComposing:true},
    {keyCode:229},
    {shiftKey:true},
    {ctrlKey:true},
    {metaKey:true},
    {altKey:true},
    {key:'0'},
    {key:'a'},
    {hasFocus:false},
    {docHidden:true},
    {hasBlockingOverlay:true},
    {pathBlocked:true},
    {inChatView:false},
    {dockMode:'COLLAPSED'},
    {dockMode:'HIDDEN'},
    {isReactCard:true},
    {grouped:true},
    {choiceCount:2},
    {activeIsOptionButton:false},
    {activeVisible:false},
    {activeEnabled:false},
    {targetExists:false},
    {targetVisible:false},
    {targetEnabled:false},
    {canAct:false}
  ]) {
    assert.equal(evaluateOptionKey({...valid,...patch}),null,JSON.stringify(patch))
  }
})

test('P0-1 real DOM geometry rejects 1px top/bottom edges, clipped labels, scrollbar overlap, clipped focus, oversized rows, and clipping ancestors; allows only fully visible options',t=>{
  const {window, document, $, onCleanup} = createDockDom(t)
  document.hasFocus = ()=>true

  const stateCtx = baseCtx()
  stateCtx.hasCombined = false
  stateCtx.isReactCard = false
  stateCtx.canActOnDecision = ()=>true
  let replies = 0
  const dock = createApprovalDock({
    getContext:()=>stateCtx,
    chat:{ready:()=>true,connecting:()=>false,willUseNative:()=>true},
    onDiscreteRelayout:()=>{},
    onOpenDetails:()=>{},
    onSync:()=>dock.sync(stateCtx),
    onActivateOption:()=>{ replies++ }
  })
  onCleanup(()=>dock.dispose())
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'EXPANDED')

  // Build real DOM structure identical to board.js decision()
  const sec = document.createElement('section')
  sec.className = 'decision'
  sec.innerHTML = `<div class="options">
    <div class="option-row"><button class="option" aria-labelledby="answer-0-0"><b>1</b></button><span id="answer-0-0">继续执行</span></div>
    <div class="option-row"><button class="option" aria-labelledby="answer-0-1"><b>2</b></button><span id="answer-0-1">暂缓处理</span></div>
  </div>`
  $('choices').replaceChildren(sec)
  const [opt1, opt2] = sec.querySelectorAll('.option')
  const [badge1, badge2] = sec.querySelectorAll('.option b')
  const [label1, label2] = sec.querySelectorAll('.option-row > span')

  // Scroll container inner box: left=580, top=100, width=400 (clientWidth=386 -> 14px scrollbar -> innerRight=966), height=180 (bottom=280)
  setBoxMetrics($('approvalCard'), rect(576, 60, 412, 240))
  setBoxMetrics($('approvalBody'), rect(580, 100, 400, 180), {clientWidth:386, clientHeight:180})

  function placeOption(btn, badge, label, top, height = 35, labelRight = 920) {
    setBoxMetrics(btn, rect(588, top, 370, height))
    setBoxMetrics(badge, rect(596, top + 8, 18, 18))
    setBoxMetrics(label, rect(624, top + 7, Math.max(10, labelRight - 624), Math.max(10, height - 14)))
  }

  const trustedKey = (key, target) => ({
    isTrusted:true,
    defaultPrevented:false,
    repeat:false,
    isComposing:false,
    keyCode:48 + Number(key),
    shiftKey:false,
    ctrlKey:false,
    metaKey:false,
    altKey:false,
    key,
    target,
    composedPath:()=>[target, sec, $('askCard')]
  })

  // 1. Positive case: BOTH focused opt1 and target opt2 fully inside effective inner box, ancestors and viewport
  placeOption(opt1, badge1, label1, 110, 35)
  placeOption(opt2, badge2, label2, 155, 35)
  opt1.focus()
  assert.equal(isOptionFullyVisible(opt1, $('approvalBody')), true)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), true)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), 1)

  // Production DOM dispatchEvent is untrusted -> MUST NOT fire even when fully visible
  opt1.dispatchEvent(new window.KeyboardEvent('keydown',{key:'2',bubbles:true}))
  assert.equal(replies, 0)

  // 2a. Only 1px exposed at bottom: scrollBox [100,280], opt2 [279,314] -> MUST reject (reply===0)
  placeOption(opt1, badge1, label1, 110, 35)
  placeOption(opt2, badge2, label2, 279, 35)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 2b. Only 1px clipped at bottom: scrollBox [100,280], opt2 [246,281] -> MUST reject
  placeOption(opt2, badge2, label2, 246, 35)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 3a. Only 1px exposed at top: scrollBox [100,280], opt2 [66,101] -> MUST reject
  placeOption(opt2, badge2, label2, 66, 35)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 3b. Only 1px clipped at top: scrollBox [100,280], opt2 [99,134] -> MUST reject
  placeOption(opt2, badge2, label2, 99, 35)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 4. Text label clipped by vertical scrollbar (innerRight=966, labelRight=975) -> MUST reject
  placeOption(opt2, badge2, label2, 155, 35, 975)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 5a. Only button out by 1px (badge & label inside) -> MUST reject
  setBoxMetrics(opt2, rect(588, 246, 370, 35)) // bottom=281 > 280
  setBoxMetrics(badge2, rect(596, 250, 18, 18)) // bottom=268 <= 280
  setBoxMetrics(label2, rect(624, 250, 200, 20)) // bottom=270 <= 280
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)

  // 5b. Only badge out by 1px (button & label inside) -> MUST reject
  setBoxMetrics(opt2, rect(588, 240, 370, 35)) // bottom=275 <= 280
  setBoxMetrics(badge2, rect(596, 263, 18, 18)) // bottom=281 > 280
  setBoxMetrics(label2, rect(624, 248, 200, 20)) // bottom=268 <= 280
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)

  // 5c. Only label out by 1px (button & badge inside) -> MUST reject
  setBoxMetrics(opt2, rect(588, 240, 370, 35)) // bottom=275 <= 280
  setBoxMetrics(badge2, rect(596, 248, 18, 18)) // bottom=266 <= 280
  setBoxMetrics(label2, rect(624, 261, 200, 20)) // bottom=281 > 280
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 5d. Internal label overflow by 1px on a clipped label (overflow:hidden, scrollWidth=101 > clientWidth=100) -> MUST reject
  placeOption(opt2, badge2, label2, 155, 35)
  label2.style.overflow = 'hidden'
  Object.defineProperty(label2,'clientWidth',{configurable:true,get:()=>100})
  Object.defineProperty(label2,'scrollWidth',{configurable:true,get:()=>101})
  Object.defineProperty(label2,'clientHeight',{configurable:true,get:()=>20})
  Object.defineProperty(label2,'scrollHeight',{configurable:true,get:()=>20})
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false,'1px horizontal internal clip on label must reject')
  Object.defineProperty(label2,'scrollWidth',{configurable:true,get:()=>100})
  Object.defineProperty(label2,'scrollHeight',{configurable:true,get:()=>21})
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false,'1px vertical internal clip on label must reject')
  label2.style.overflow = ''
  Object.defineProperty(label2,'scrollHeight',{configurable:true,get:()=>20})

  // 5e. Viewport boundary 1px breach (contained in scrollBox/card, but right=1025 > innerWidth=1024) -> MUST reject
  setBoxMetrics($('approvalCard'), rect(576, 60, 460, 240))
  setBoxMetrics($('approvalBody'), rect(580, 100, 456, 180), {clientWidth:456, clientHeight:180})
  setBoxMetrics(opt2, rect(655, 155, 370, 35)) // right=1025 > 1024
  setBoxMetrics(badge2, rect(663, 163, 18, 18))
  setBoxMetrics(label2, rect(691, 162, 300, 21))
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false,'1px viewport right breach must reject')
  // Restore scrollBox/card for remaining checks
  setBoxMetrics($('approvalCard'), rect(576, 60, 412, 240))
  setBoxMetrics($('approvalBody'), rect(580, 100, 400, 180), {clientWidth:386, clientHeight:180})

  // 6. Focused button partially clipped at top (opt1 [95,130]), while target opt2 is fully visible -> MUST reject
  placeOption(opt1, badge1, label1, 95, 35)
  placeOption(opt2, badge2, label2, 155, 35)
  assert.equal(isOptionFullyVisible(opt1, $('approvalBody')), false)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), true)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 7. Oversized option taller than scroll container (height 210 > 180) -> MUST reject numeric quick-send
  placeOption(opt1, badge1, label1, 105, 35)
  placeOption(opt2, badge2, label2, 100, 210)
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)

  // 8. Clipping ancestor (#approvalCard) clips opt2 (card bottom=200 < opt2 bottom=230) -> MUST reject
  setBoxMetrics($('approvalCard'), rect(576, 60, 412, 140)) // bottom=200
  placeOption(opt1, badge1, label1, 110, 35)
  placeOption(opt2, badge2, label2, 195, 35) // inside approvalBody [100,280] but clipped by approvalCard [60,200]
  assert.equal(isOptionFullyVisible(opt2, $('approvalBody')), false)
  assert.equal(evaluateAskCardKeydown(trustedKey('2', opt1), stateCtx, {currentMode:'EXPANDED', layoutPending:false}), null)
  assert.equal(replies, 0)
})

test('mergeScopedReceipts and createReceiptStore preserve accepted, enforce detailSeq on revocable unknown/failed, and bound cache size',()=>{
  assert.equal(normalizeReceiptKey(0),'0')
  assert.deepEqual(mergeScopedReceipts({'0':'accepted'},{0:'unknown'}),{'0':'accepted'})
  assert.deepEqual(mergeScopedReceipts({'0':'accepted'},{0:'failed'}),{'0':'accepted'})
  assert.deepEqual(mergeScopedReceipts({'0':'failed','1':'unknown'},{},{authoritative:true}),{'1':'unknown'})
  // Sequence-gated failed clearing via allowClearFailedKeys
  assert.deepEqual(
    mergeScopedReceipts({'0':'failed'},{},{authoritative:true,allowClearFailedKeys:new Set()}),
    {'0':'failed'}
  )
  assert.deepEqual(
    mergeScopedReceipts({'1':'unknown'},{},{authoritative:true,allowClearUnknownKeys:new Set(['1'])}),
    {}
  )
  assert.deepEqual(
    mergeScopedReceipts({'1':'unknown'},{},{authoritative:true,allowClearUnknownKeys:new Set(['1']),uncertainKeys:new Set(['1'])}),
    {'1':'unknown'}
  )
  assert.deepEqual(
    mergeScopedReceipts({},{},{authoritative:true,confirmedKeys:new Set(['0'])}),
    {'0':'accepted'}
  )

  // P1-B: Small-capacity stress test (maxScopes = 2)
  // 1. Unresolved uncertain lock on A MUST survive LRU pressure from B & C WITHOUT any isProtectedScope callback!
  const capStore = createReceiptStore({maxScopes:2})
  capStore.recordUncertain('scope-A-timeout', ['0'])
  capStore.recordConfirmed('scope-B', ['0'])
  capStore.recordConfirmed('scope-C', ['0'])
  capStore.recordConfirmed('scope-D', ['0'])
  assert.equal(capStore.confirmedCount(), 2, 'ordinary confirmed LRU stays bounded at maxScopes')
  assert.deepEqual(
    capStore.reconcile('scope-A-timeout', {}, {authoritative:true, detailSeq:99, inFlight:false}),
    {'0':'unknown'},
    'unresolved uncertain lock MUST NOT be evicted by LRU capacity'
  )

  // 2. Unconsumed revocable pre-reservation on R MUST survive LRU pressure until fresh authoritative empty read >= seq
  capStore.reconcile('scope-R-revoke', {'0':'unknown'}, {inFlight:true})
  capStore.recordPreSendRejection('scope-R-revoke', ['0'], 5)
  capStore.recordConfirmed('scope-E', ['0'])
  capStore.recordConfirmed('scope-F', ['0'])
  // Stale empty read (detailSeq 4 < 5) and non-authoritative read must still keep lock
  assert.deepEqual(capStore.reconcile('scope-R-revoke', {}, {authoritative:true, detailSeq:4, inFlight:false}), {'0':'unknown'})
  assert.deepEqual(capStore.reconcile('scope-R-revoke', {}, {authoritative:false, detailSeq:5, inFlight:false}), {'0':'unknown'})
  // Only fresh authoritative empty read >= 5 consumes the revocation lock
  assert.deepEqual(capStore.reconcile('scope-R-revoke', {}, {authoritative:true, detailSeq:5, inFlight:false}), {})

  // 3. Detail-only accepted on a live scope survives LRU pressure when protected as a live board scope
  const liveScopes = new Set(['scope-live-detail'])
  const isLive = s => liveScopes.has(s)
  assert.deepEqual(
    capStore.reconcile('scope-live-detail', {'0':'accepted'}, {authoritative:true, detailSeq:1, isProtectedScope:isLive}),
    {'0':'accepted'}
  )
  capStore.recordConfirmed('scope-G', ['0'], isLive)
  capStore.recordConfirmed('scope-H', ['0'], isLive)
  capStore.recordConfirmed('scope-I', ['0'], isLive)
  assert.deepEqual(
    capStore.reconcile('scope-live-detail', {}, {authoritative:true, detailSeq:2, isProtectedScope:isLive}),
    {'0':'accepted'},
    'detail-only accepted on live board scope must not downgrade under LRU pressure'
  )
})

test('contentFingerprint includes ordered image names and bilingual formatters cover all modes',()=>{
  const d1 = {choices:[],context:'ctx',images:{event:'e1',names:['a.png','b.png']}}
  const d2 = {choices:[],context:'ctx',images:{event:'e1',names:['b.png','a.png']}}
  assert.notEqual(contentFingerprint(d1),contentFingerprint(d2))
  assert.equal(questionIdentity({host:'local',id:'1',roundId:'r1'},{event:'e1'},'sess'),
    JSON.stringify(['local','1','sess','r1','e1']))

  assert.equal(formatApprovalHeader(42,'single-immediate',false),'事项 #42 · 选项直接发送')
  assert.equal(formatApprovalHeader(42,'single-multi',false),'事项 #42 · 勾选后提交')
  assert.equal(formatApprovalHeader(42,'restricted',false),'事项 #42 · 仅查看核对')
  assert.equal(formatApprovalHeader(42,'restricted',true),'Item #42 · Review only')
  assert.equal(formatApprovalHeader(42,'grouped',true),'Item #42 · Select all to submit')
  assert.equal(formatApprovalHeader(42,'light-text',true),'Item #42 · Reply in text')
  assert.equal(formatApprovalCount(2,3,false),'剩余 2/3 项')
  assert.equal(formatApprovalCount(2,3,true),'2 of 3 left')
  assert.equal(formatApprovalCount(1,1,true),'1 decision')

  assert.equal(pillSummaryText({title:'标题'},{choices:[{question:'第一行\n第二行',replies:[]}],receipts:{}},[]),'第一行 第二行')
})

test('P1-5 real DOM dock controller handles S=0 top-bar jump, recovery from 0, conservative hidden E>=196, width/hint cache invalidation, and focus safety',t=>{
  const {window, document, $, flushFrames, onCleanup} = createDockDom(t, {stageWidth:460, stageHeight:520})

  let stageWidth = 460, stageHeight = 520, openedDetails = 0, relayouts = 0, activated = []
  let headHeight = 36, footHeight = 0
  const updateStage = ()=>{
    setBoxMetrics($('chatStage'), rect(564, 80, stageWidth, stageHeight))
  }
  updateStage()
  $('approvalCard').querySelector('.approval-head').getBoundingClientRect = ()=>rect(576, 246, stageWidth - 24, headHeight)
  $('approvalFoot').getBoundingClientRect = ()=>rect(576, 440, stageWidth - 24, footHeight)

  const stateCtx = baseCtx()
  stateCtx.hasCombined = true
  stateCtx.detail.grouped = true
  stateCtx.isReactCard = false
  stateCtx.canActOnDecision = ()=>true

  let chatReady = true
  const chat = {ready:()=>chatReady,connecting:()=>false,willUseNative:()=>true}
  let dock
  dock = createApprovalDock({
    getContext:()=>stateCtx,
    chat,
    onDiscreteRelayout:()=>{ relayouts++ },
    onOpenDetails:()=>{ openedDetails++ },
    onSync:()=>dock.sync(stateCtx),
    onActivateOption:(q,i)=>activated.push([q,i])
  })
  onCleanup(()=>dock.dispose())

  // Expanded mount: #askCard inside #approvalBody and computed display is NOT none
  dock.sync(stateCtx)
  assert.equal($('askCard').parentElement,$('approvalBody'))
  assert.equal($('combined').parentElement,$('approvalCombinedSlot'))
  assert.equal($('combined').hidden,false)
  assert.equal($('compose').classList.contains('separate'),true)
  assert.notEqual(window.getComputedStyle($('askCard')).display,'none')
  assert.equal($('chatApprovalJump').getAttribute('aria-controls'),'askCard')

  // Real S=0 (laid-out stageWidth=460, stageHeight=0): MUST NOT force EXPANDED/COLLAPSED; shows #chatApprovalJump; preserves preference
  stageHeight = 0
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'HIDDEN')
  assert.equal($('approvalDock').hidden,true)
  assert.equal($('chatApprovalJump').hidden,false)
  $('chatApprovalJump').click()
  assert.equal(openedDetails,1)

  // Recover from S=0 to S=520: restores EXPANDED (preference was not clobbered by S=0)
  stageHeight = 520
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'EXPANDED')
  assert.equal($('chatApprovalJump').hidden,true)

  // Collapse card -> focus moves to pill -> shrink to S=0 -> recover to S=520 -> STILL stays COLLAPSED (userPreference preserved!)
  document.hasFocus = ()=>true
  $('approvalCollapse').focus()
  $('approvalCollapse').click()
  assert.equal(dock.mode(),'COLLAPSED')
  assert.equal($('combined').hidden,true)
  assert.equal($('compose').classList.contains('separate'),false)
  assert.equal(relayouts,1)
  assert.equal(document.activeElement,$('approvalPill'))

  stageHeight = 0
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'HIDDEN')
  assert.equal($('chatApprovalJump').hidden,false)

  stageHeight = 520
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'COLLAPSED')

  // Collapsed state changes width AND hint (invalidates measuredHeadFoot -> falls back to conservative E >= 196 + 46 + 28 = 270)
  // At stageHeight=450 with native reserve=210 -> H = min(234, 240) = 234 < 270 -> cannot expand, clicking pill opens Task Details!
  stageWidth = 340
  stageHeight = 450
  chatReady = true
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'COLLAPSED')
  assert.equal(dock.fit().canExpand,false)
  $('approvalPill').click()
  assert.equal(openedDetails,2)

  // Verify hidden-state conservative estimate for plain structured question (no combined, no hint):
  // At stageHeight=405, native reserve=210 -> H = min(210.6, 195) = 195 < 196 -> MUST stay COLLAPSED (cannot expand at E<196!)
  // At stageHeight=406, native reserve=210 -> H = min(211.12, 196) = 196 >= 196 -> CAN expand!
  dock.resetSelection(false)
  stateCtx.detail.grouped = false
  stateCtx.hasCombined = false
  chatReady = false
  stageWidth = 460
  stageHeight = 405
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'COLLAPSED','S=405 -> H=195 < v4 conservative E=196 must collapse')
  stageHeight = 406
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'EXPANDED','S=406 -> H=196 >= v4 conservative E=196 can expand')

  // Unlaid-out stage (width=0, height=0) schedules bounded re-measure instead of forcing EXPANDED
  dock.resetSelection(false)
  stageWidth = 0
  stageHeight = 0
  updateStage()
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'HIDDEN')
  assert.equal(dock.fit().unmeasured,true)
  assert.equal($('chatApprovalJump').hidden,false)
  stageWidth = 460
  stageHeight = 520
  updateStage()
  flushFrames()
  assert.equal(dock.mode(),'EXPANDED')

  // P2-D: !access shows restricted header & read-only hint, never "选项直接发送"
  stateCtx.detail.access = null
  dock.sync(stateCtx)
  assert.equal($('approvalTitle').textContent,'事项 #42 · 仅查看核对')
  assert.equal($('approvalHint').textContent,'只读核对，请在原会话处理')

  // P2-D: !available without accepted receipts shows neutral hint, not "部分已回复"
  stateCtx.detail.access = 'acc-1'
  stateCtx.detail.available = false
  stateCtx.detail.event = null
  dock.sync(stateCtx)
  assert.equal($('approvalHint').textContent,'请在原会话核对并作答')

  // Auxiliary copy button inside #choices never triggers shortcut
  stateCtx.detail.available = true
  stateCtx.detail.event = 'evt-1'
  dock.sync(stateCtx)
  $('approvalPill').click()
  const sec = document.createElement('section')
  sec.className = 'decision'
  sec.innerHTML = `<div class="options">
    <div class="option-row"><button class="option" aria-labelledby="a0"><b>1</b></button><span id="a0"><button class="code-copy">Copy</button></span></div>
    <div class="option-row"><button class="option" aria-labelledby="a1"><b>2</b></button><span id="a1">Two</span></div>
  </div>`
  $('choices').replaceChildren(sec)
  const copyBtn = sec.querySelector('.code-copy')
  copyBtn.focus()
  copyBtn.dispatchEvent(new window.KeyboardEvent('keydown',{key:'1',bubbles:true}))
  assert.deepEqual(activated,[])
})
