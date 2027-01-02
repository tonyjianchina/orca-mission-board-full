import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {
  computeDockFit,
  contentFingerprint,
  createApprovalDock,
  deriveApprovalState,
  evaluateOptionKey,
  mergeScopedReceipts,
  normalizeReceiptKey,
  pillSummaryText,
  questionIdentity
} from './approval-dock.js'
import {formatApprovalCount,formatApprovalHeader} from './locale.js'

const page = readFileSync(new URL('./index.html',import.meta.url),'utf8')
const css = readFileSync(new URL('./board.css',import.meta.url),'utf8')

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

test('deriveApprovalState enforces live row.lane, mixed-question multi indexing, manual exit and anomalies',()=>{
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

  // Missing access disables quick submit
  const noAccess = baseCtx()
  noAccess.detail.access = null
  const resNoAcc = deriveApprovalState(noAccess)
  assert.equal(resNoAcc.canQuickSubmit,false)
  assert.equal(resNoAcc.canImmediateSend,false)
})

test('computeDockFit applies exact floor(H) >= ceil(E), fallback/native boundaries and space priority',()=>{
  // Fractional pixel boundary: H = min(0.52*451.54, 451.54-210) = 234.8008, E = 234.2 -> floor(234.8)=234 < ceil(234.2)=235 -> COLLAPSED
  const frac = computeDockFit({
    stageHeight:451.54,
    needNativeReserve:true,
    pillHeight:56,
    expandedMinHeight:234.2,
    userPreference:'expanded',
    readonlyConstraint:false
  })
  assert.equal(frac.mode,'COLLAPSED')
  assert.equal(frac.canExpand,false)
  assert.equal(frac.spaceConstrained,true)

  // Fallback S=240 and S=320 with P=56, E=200 -> H=120 / 166.4 < 200 -> COLLAPSED (never unreachable)
  for (const S of [240,320]) {
    const f = computeDockFit({stageHeight:S,needNativeReserve:false,pillHeight:56,expandedMinHeight:200,userPreference:'expanded',readonlyConstraint:false})
    assert.equal(f.mode,'COLLAPSED')
    assert.equal(f.canExpand,false)
    assert.equal(f.showChatBarJump,false)
  }

  // Native S=450, E=240 -> H=234 < 240 -> COLLAPSED
  const nat450 = computeDockFit({stageHeight:450,needNativeReserve:true,pillHeight:56,expandedMinHeight:240,userPreference:'expanded',readonlyConstraint:false})
  assert.equal(nat450.mode,'COLLAPSED')
  assert.equal(nat450.canExpand,false)

  // Native S=240 -> S-210=30 < P=56 -> HIDDEN + showChatBarJump
  const nat240 = computeDockFit({stageHeight:240,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:'expanded',readonlyConstraint:false})
  assert.equal(nat240.mode,'HIDDEN')
  assert.equal(nat240.showChatBarJump,true)

  // P boundary +-1px (native reserve=210, P=56 -> S=265 HIDDEN+jump, S=266 COLLAPSED)
  assert.equal(computeDockFit({stageHeight:265,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false}).showChatBarJump,true)
  assert.equal(computeDockFit({stageHeight:266,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false}).mode,'COLLAPSED')

  // E boundary +-1px (native reserve=210, E=200 -> S=409 H=199 COLLAPSED, S=410 H=200 EXPANDED)
  assert.equal(computeDockFit({stageHeight:409,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false}).mode,'COLLAPSED')
  const ok410 = computeDockFit({stageHeight:410,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false})
  assert.equal(ok410.mode,'EXPANDED')
  assert.equal(ok410.maxHeight,200)

  // Zero stage height returns zeroSize=true
  assert.equal(computeDockFit({stageHeight:0,needNativeReserve:true,pillHeight:56,expandedMinHeight:200,userPreference:null,readonlyConstraint:false}).zeroSize,true)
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

  // Negative cases: every single guard must return null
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

test('mergeScopedReceipts normalizes keys, preserves accepted, clears revoked pre-reservations only when authorized',()=>{
  assert.equal(normalizeReceiptKey(0),'0')
  // Never downgrade accepted to late unknown or failed
  assert.deepEqual(
    mergeScopedReceipts({'0':'accepted'},{0:'unknown'}),
    {'0':'accepted'}
  )
  assert.deepEqual(
    mergeScopedReceipts({'0':'accepted'},{0:'failed'}),
    {'0':'accepted'}
  )
  // Authoritative empty read clears local failed, preserves persisted unknown unless in allowClearUnknownKeys
  assert.deepEqual(
    mergeScopedReceipts({'0':'failed','1':'unknown'},{},{authoritative:true}),
    {'1':'unknown'}
  )
  // Revocable pre-reservation clears on authoritative empty read when allowed and not uncertain
  assert.deepEqual(
    mergeScopedReceipts({'1':'unknown'},{},{authoritative:true,allowClearUnknownKeys:new Set(['1'])}),
    {}
  )
  // Post-send uncertain unknown NEVER clears even if read is empty
  assert.deepEqual(
    mergeScopedReceipts({'1':'unknown'},{},{authoritative:true,allowClearUnknownKeys:new Set(['1']),uncertainKeys:new Set(['1'])}),
    {'1':'unknown'}
  )
  // Confirmed direct accepted overrides stale empty read
  assert.deepEqual(
    mergeScopedReceipts({},{},{authoritative:true,confirmedKeys:new Set(['0'])}),
    {'0':'accepted'}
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
  assert.equal(formatApprovalHeader(42,'grouped',true),'Item #42 · Select all to submit')
  assert.equal(formatApprovalHeader(42,'light-text',true),'Item #42 · Reply in text')
  assert.equal(formatApprovalCount(2,3,false),'剩余 2/3 项')
  assert.equal(formatApprovalCount(2,3,true),'2 of 3 left')
  assert.equal(formatApprovalCount(1,1,true),'1 decision')

  assert.equal(pillSummaryText({title:'标题'},{choices:[{question:'第一行\n第二行',replies:[]}],receipts:{}},[]),'第一行 第二行')
})

test('DOM dock controller handles mount idempotency, computed visibility, focus safety, aux button rejection and collapse/details fallback',t=>{
  const {window} = new JSDOM(page,{pretendToBeVisual:true})
  const {document} = window
  const styleEl = document.createElement('style')
  styleEl.textContent = css
  document.head.append(styleEl)
  class ResizeObserver { observe() {} }
  Object.assign(globalThis,{window,document,ResizeObserver})
  t.after(()=>{
    window.close()
    for (const k of ['window','document','ResizeObserver']) delete globalThis[k]
  })
  const $ = id=>document.getElementById(id)
  $('drawer').hidden = false
  $('drawer').setAttribute('data-chat','')
  $('chatStage').hidden = false
  $('conversation').hidden = false
  $('chatBar').hidden = false
  $('chatToggle').hidden = false

  let stageHeight = 520, openedDetails = 0, relayouts = 0, activated = []
  $('chatStage').getBoundingClientRect = ()=>({left:0,top:0,width:460,height:stageHeight,right:460,bottom:stageHeight})
  $('approvalBody').getBoundingClientRect = ()=>({left:0,top:260,width:440,height:180,right:440,bottom:440})

  const stateCtx = baseCtx()
  stateCtx.hasCombined = true
  stateCtx.detail.grouped = true
  stateCtx.isReactCard = false
  stateCtx.canActOnDecision = ()=>true

  const chat = {ready:()=>true,connecting:()=>false,willUseNative:()=>true}
  let dock
  dock = createApprovalDock({
    getContext:()=>stateCtx,
    chat,
    onDiscreteRelayout:()=>{ relayouts++ },
    onOpenDetails:()=>{ openedDetails++ },
    onSync:()=>dock.sync(stateCtx),
    onActivateOption:(q,i)=>activated.push([q,i])
  })

  // Expanded mount: #askCard inside #approvalBody and computed display is NOT none (legacy CSS rule removed)
  dock.sync(stateCtx)
  assert.equal($('askCard').parentElement,$('approvalBody'))
  assert.equal($('combined').parentElement,$('approvalCombinedSlot'))
  assert.equal($('combined').hidden,false)
  assert.equal($('compose').classList.contains('separate'),true)
  assert.notEqual(window.getComputedStyle($('askCard')).display,'none')

  // Collapse hides card & combined, moves focus safely when focused in card
  document.hasFocus = ()=>true
  $('approvalCollapse').focus()
  $('approvalCollapse').click()
  assert.equal(dock.mode(),'COLLAPSED')
  assert.equal($('combined').hidden,true)
  assert.equal($('compose').classList.contains('separate'),false)
  assert.equal(relayouts,1)
  assert.equal(document.activeElement,$('approvalPill'))

  // Shrink stage so H < E -> clicking pill opens Task Details instead of expanding
  stageHeight = 300
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'COLLAPSED')
  $('approvalPill').click()
  assert.equal(openedDetails,1)

  // Ultra-short stage S=240 -> Dock hidden, #chatApprovalJump visible
  stageHeight = 240
  dock.sync(stateCtx)
  assert.equal(dock.mode(),'HIDDEN')
  assert.equal($('chatApprovalJump').hidden,false)
  $('chatApprovalJump').click()
  assert.equal(openedDetails,2)

  // Restore stage height and verify auxiliary copy/preview button inside #choices never triggers shortcut
  stageHeight = 520
  stateCtx.detail.grouped = false
  stateCtx.hasCombined = false
  dock.sync(stateCtx)
  $('approvalPill').click()
  assert.equal(dock.mode(),'EXPANDED')
  const sec = document.createElement('section')
  sec.className = 'decision'
  sec.innerHTML = `<div class="options">
    <div class="option-row"><button class="option"><b>1</b></button><span><button class="code-copy">Copy</button></span></div>
    <div class="option-row"><button class="option"><b>2</b></button><span>Two</span></div>
  </div>`
  $('choices').replaceChildren(sec)
  for (const btn of sec.querySelectorAll('button')) {
    btn.getBoundingClientRect = ()=>({left:10,top:280,width:100,height:30,right:110,bottom:310})
  }
  const copyBtn = sec.querySelector('.code-copy')
  copyBtn.focus()
  copyBtn.dispatchEvent(new window.KeyboardEvent('keydown',{key:'1',bubbles:true}))
  assert.deepEqual(activated,[])

  // Untrusted event on real option button must still do nothing (production isTrusted preserved)
  const opt1 = sec.querySelector('.option')
  opt1.focus()
  opt1.dispatchEvent(new window.KeyboardEvent('keydown',{key:'1',bubbles:true}))
  assert.deepEqual(activated,[])
})
