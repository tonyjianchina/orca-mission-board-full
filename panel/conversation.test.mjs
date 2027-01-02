import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {setTimeout as delay} from 'node:timers/promises'

const page=readFileSync(new URL('./index.html',import.meta.url),'utf8')
const history={messages:[
  {role:'user',text:'原文 <img src="file:///unused">'},
  {role:'assistant',text:'**一**\n\n[x](javascript:ignored) ![remote](https://example.invalid/image)'},
  {role:'user',text:'第二问\nNext line'},
  {role:'assistant',text:'[safe](https://example.invalid)'},
  {role:'user',text:'第三问'},
  {role:'assistant',text:'第三答 <script>bad()</script>'}
]}

function createFakeClock(t) {
  let now=1000,nextId=1
  const timers=new Map()
  const mSet=t.mock.method(globalThis,'setTimeout',(fn,ms=0,...args)=>{
    const id=nextId++
    const delayMs=Math.max(0,Number(ms)||0)
    timers.set(id,{id,ms:delayMs,due:now+delayMs,fn:()=>fn(...args)})
    return id
  })
  const mClear=t.mock.method(globalThis,'clearTimeout',id=>{ timers.delete(id) })
  const mNow=t.mock.method(performance,'now',()=>now)
  const restore=()=>{
    mNow.mock.restore()
    mClear.mock.restore()
    mSet.mock.restore()
    timers.clear()
  }
  return {
    now:()=>now,
    pendingCount:()=>timers.size,
    countByDelay:ms=>[...timers.values()].filter(e=>e.ms===ms).length,
    restore,
    async advance(ms) {
      const target=now+ms
      while (true) {
        let next=null
        for (const entry of timers.values()) {
          if (entry.due<=target && (!next || entry.due<next.due || (entry.due===next.due && entry.id<next.id))) next=entry
        }
        if (!next) break
        timers.delete(next.id)
        now=next.due
        next.fn()
        await Promise.resolve()
      }
      now=target
      await Promise.resolve()
    }
  }
}

async function fixture(t,{wide=true,width=500,firstHeight=350,left=450}={}) {
  const {window}=new JSDOM(page,{pretendToBeVisual:true})
  const {document}=window
  const $=id=>document.getElementById(id)
  const calls=[],events={},keys=[]
  const frames=new Map()
  let nextFrame=1
  const origRaf=window.requestAnimationFrame?.bind(window)
  const origCaf=window.cancelAnimationFrame?.bind(window)
  window.requestAnimationFrame=fn=>{
    const id=origRaf ? origRaf(ts=>{frames.delete(id);fn(ts)}) : nextFrame++
    frames.set(id,fn)
    return id
  }
  window.cancelAnimationFrame=id=>{
    frames.delete(id)
    if (origCaf) origCaf(id)
  }
  const api={locale:'en-US',plugin:{on:(name,fn)=>events[name]=fn},...wide&&{document:{}}}
  window.orca=api
  // Intentionally do NOT attach requestAnimationFrame/cancelAnimationFrame to globalThis.
  Object.assign(globalThis,{window,document})
  const {conversationPanel}=await import('./conversation.js')
  $('drawer').hidden=false
  Object.defineProperty($('thread'),'scrollHeight',{get:()=>1750})
  $('compose').getBoundingClientRect=()=>({height:110})
  const state={width,firstHeight,left}
  $('conversation').getBoundingClientRect=()=>{
    const height=state.firstHeight+($('compose').hidden?110:0)
    return {left:state.left,top:120,width:state.width,height,right:state.left+state.width,bottom:120+height}
  }
  const request=async(name,input)=>{
    calls.push({name,input})
    return state.handle?state.handle(name,input):true
  }
  const chat=conversationPanel(api,request,()=>{$('compose').hidden=chat.native()},phase=>keys.push(phase))
  function open(options={}) {
    chat.open({history,choices:[],access:'value',...options})
    chat.sync(true)
    $('compose').hidden=chat.native()
  }
  const notify=(phase,input=calls.findLast(c=>c.name==='drawerSignal' && c.input.box)?.input)=>{
    if(input)events['drawer-state']({ticket:input.ticket,cycle:input.cycle,phase})
  }
  const resize=width=>{state.width=width;window.dispatchEvent(new window.Event('resize'))}
  t.after(()=>{
    chat.close()
    for (const id of [...frames.keys()]) window.cancelAnimationFrame(id)
    window.close()
    delete globalThis.window
    delete globalThis.document
  })
  return {window,$,state,calls,keys,chat,open,notify,resize}
}

test('read-only and community history is chronological, inert and scroll-preserving in the same drawer',async t=>{
  const {$,chat,open,calls}=await fixture(t,{wide:false})
  open({ticket:'ignored',history:{...history,limited:true}})
  assert.equal($('chatToggle').textContent,'Task details')
  assert.match($('chatState').textContent,/Partial history/)
  assert.match($('thread').firstElementChild.textContent,/100 events/)
  const nodes=[...$('thread').querySelectorAll('article')]
  assert.equal(nodes.length,6)
  assert.equal(nodes[0].textContent,history.messages[0].text)
  assert.equal(nodes[1].querySelector('strong').textContent,'一')
  assert.equal(nodes[5].getAttribute('aria-label'),'Assistant')
  assert.equal(nodes[3].querySelector('a').rel,'noopener noreferrer')
  assert.equal($('thread').querySelectorAll('img,script,iframe,[onclick],a[href^="javascript:"]').length,0)
  assert.equal($('thread').scrollTop,1750)
  $('thread').scrollTop=31
  chat.sync(true)
  $('chatToggle').click()
  assert($('conversation').hidden)
  $('chatToggle').click()
  assert(!$('conversation').hidden)
  assert.equal($('thread').scrollTop,31)
  assert.equal($('thread').querySelector('article'),nodes[0])
  assert(!chat.native())
  assert.deepEqual(calls,[])
  chat.close()
  assert.equal($('thread').childElementCount,0)
  assert.equal(calls[0].name,'drawerClosed')
})

test('only the current ticket may replace the editor, suspend it or trigger a shortcut',async t=>{
  const {$,open,keys,chat,calls,notify,resize}=await fixture(t,{firstHeight:150})
  open({ticket:'first'})
  assert(chat.native() && $('compose').hidden)
  await delay(120)
  const first=calls[1].input
  assert.equal(calls[0].name,'drawerPrepare')
  assert.equal(calls[1].name,'drawerSignal')
  assert.deepEqual(first.box,[1024,768,450,120,500,260])
  assert.deepEqual(Object.keys(first).sort(),['box','close','cycle','ticket'])
  notify('ready',first)
  assert.equal($('chatState').textContent,'Native chat')
  assert($('thread').hidden && $('compose').hidden)
  notify('next')
  assert.deepEqual(keys,['next'])
  open({ticket:'second',choices:[{question:'when?'}]})
  assert(!$('chatStage').hidden && !$('drawer').hasAttribute('data-approval'))
  assert(calls.some(c=>c.input.close && c.input.ticket==='first'))
  await delay(120)
  notify('ready',first)
  notify('invalid',first)
  notify('close',first)
  assert.deepEqual(keys,['next'])
  assert(!chat.readOnly() && !$('thread').hidden)
  notify('ready')
  assert($('thread').hidden)
  resize(320)
  assert(!chat.native() && !$('compose').hidden && !$('thread').hidden)
  assert.equal(calls.at(-1).input.box,null)
  resize(500)
  await delay(130)
  notify('ambiguous')
  assert(chat.readOnly() && !chat.native())
  assert.match($('chatState').textContent,/Replies disabled/)
  chat.close()
  notify('ready')
  assert(!chat.native() && $('chatBar').hidden && $('conversation').hidden)
})

test('a delayed preparation cannot publish an editor after closing and reopening another card',async t=>{
  const {state,calls,chat,open,notify}=await fixture(t)
  const deferred=Promise.withResolvers()
  state.handle=(name,input)=>name==='drawerPrepare' && input.ticket==='A'?deferred.promise:true
  open({ticket:'A'})
  await delay(115)
  chat.close()
  open({ticket:'B'})
  await delay(115)
  deferred.resolve(true)
  await delay(0)
  assert.deepEqual(calls.filter(c=>c.name==='drawerSignal' && c.input.box).map(c=>c.input.ticket),['B'])
  notify('ready')
  assert(chat.native())
})

test('do not take over a draft or IME editor, a modal, a narrow viewport, or a hidden tab',async t=>{
  const {window,$,open,chat,calls,notify,resize}=await fixture(t)
  $('reply').value='保留草稿'
  $('reply').focus()
  open({ticket:'A'})
  await delay(100)
  assert(!chat.native() && !calls.length)
  $('reply').value=''
  $('reply').dispatchEvent(new window.Event('input'))
  await delay(100)
  assert.equal(calls.length,0)
  $('issues').hidden=false
  $('reply').blur()
  await delay(100)
  assert(!chat.native())
  window.innerWidth=500
  $('issues').hidden=true
  resize(420)
  await delay(100)
  assert(!calls.length)
  window.innerWidth=1024
  resize(420)
  await delay(115)
  notify('ready')
  assert(chat.native())
  $('viewer').setAttribute('open','')
  await delay(0)
  assert(!chat.native())
  $('viewer').removeAttribute('open')
  await delay(120)
  notify('ready')
  notify('suspended')
  const count=calls.length
  resize(430)
  await delay(110)
  assert.equal(calls.length,count)
  await delay(340)
  assert.equal(calls.length,count+2)
  assert.deepEqual(calls.slice(-2).map(c=>c.name),['drawerPrepare','drawerSignal'])
  assert.equal(calls.at(-1).input.box[4],430)
  notify('ready')
  assert(chat.native())
  window.dispatchEvent(new window.Event('pagehide'))
  assert(!chat.native())
})

test('mount timeout, refused handshake, unavailable history and no visible messages are distinct',async t=>{
  const {$,open,chat,state,calls}=await fixture(t)
  const real=globalThis.setTimeout
  const timers=t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>real(fn,ms===8000?20:ms,...args))
  open({ticket:'no-host'})
  await delay(145)
  assert(!chat.native() && !$('compose').hidden)
  assert.match($('chatState').textContent,/Native chat unavailable/)
  assert.equal(calls.at(-1).input.box,null)
  const count=calls.length
  chat.resume()
  await delay(100)
  assert.equal(calls.length,count)
  timers.mock.restore()
  state.handle=()=>false
  open({ticket:'refused'})
  await delay(115)
  assert(!chat.native() && !$('compose').hidden && chat.readOnly())
  assert.match($('chatState').textContent,/Replies disabled/)
  state.handle=()=>{throw Error('unreachable')}
  open({ticket:'unavailable'})
  await delay(115)
  assert(!chat.native() && !$('compose').hidden && !chat.readOnly())
  assert.match($('chatState').textContent,/Native chat unavailable/)
  open({history:{messages:[],error:'unavailable'}})
  assert.match($('chatState').textContent,/History unavailable/)
  assert($('conversation').hidden)
  open({history:{messages:[]}})
  assert.match($('chatState').textContent,/No visible messages/)
  open({history:{messages:[],error:'identity'},readOnly:true})
  assert(chat.readOnly())
  assert.match($('chatState').textContent,/Replies disabled/)
})

test('a pending native mount cannot replace a fallback reader looking at earlier messages',async t=>{
  const {window,$,chat,open,calls,notify}=await fixture(t)
  open({ticket:'slow'})
  await delay(120)
  const first=calls.at(-1).input
  $('thread').scrollTop=70
  $('thread').dispatchEvent(new window.WheelEvent('wheel',{deltaY:-180}))
  notify('ready',first)
  chat.resume()
  await delay(120)
  assert(!chat.native() && !$('thread').hidden)
  assert.equal($('thread').scrollTop,70)
  assert.equal(calls.at(-1).input.box,null)
  $('chatToggle').click()
  $('chatToggle').click()
  await delay(110)
  notify('ready')
  assert(chat.native())
})

test('a ready resize keeps one ticket and cycle. Recovered host menus need no periodic probe',async t=>{
  const {chat,calls,notify,resize,open}=await fixture(t)
  open({ticket:'stable'})
  assert(!chat.readable())
  await delay(130)
  const original=calls.at(-1).input
  notify('ready')
  assert(chat.readable())
  for (const [i,width] of [480,460].entries()){
    resize(width)
    await delay(i?185:25)
    const {ticket,cycle,layoutId,box}=calls.at(-1).input
    assert.deepEqual([ticket,cycle,layoutId,box[4]],['stable',original.cycle,i+1,width])
    assert(chat.native() && chat.readable())
  }
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)
  notify('suspended')
  assert(!chat.native() && !chat.readable())
  await delay(480)
  const next=calls.at(-1).input
  assert(next.cycle>original.cycle && next.ticket===original.ticket && next.box)
  notify('ready',original)
  assert(!chat.readable())
  notify('ready',next)
  assert(chat.readable())
  notify('suspended')
  chat.close()
  const count=calls.length
  await delay(450)
  assert.equal(calls.length,count)
})

test('an empty tool-heavy window preserves the original conversation route',async t=>{
  const {$,chat,open,notify}=await fixture(t)
  open({ticket:'tools',history:{messages:[],limited:true}})
  await delay(115)
  notify('missing')
  assert.match($('chatState').textContent,/100/)
  assert($('jump').classList.contains('history-jump'))
  assert(!chat.native())
  assert(!$('compose').hidden)
  chat.close()
  assert(!$('jump').classList.contains('history-jump'))
})

test('observer events and a bridge heartbeat cannot bypass the suspended retry delay',async t=>{
  const {chat,calls,notify,resize,open}=await fixture(t)
  const attempts=()=>calls.filter(c=>c.name==='drawerPrepare').length
  open({ticket:'covered'})
  await delay(120)
  notify('ready')
  notify('suspended')
  resize(495)
  chat.resume()
  await delay(170)
  assert.equal(attempts(),1)
  await delay(330)
  assert.equal(attempts(),2)
  notify('suspended')
  resize(484)
  chat.resume()
  await delay(530)
  assert.equal(attempts(),2)
  assert(!chat.readable())
  await delay(600)
  assert.equal(attempts(),3)
  notify('ready')
  assert(chat.native() && chat.readable())
  notify('suspended')
  chat.close()
  open({ticket:'new-card'})
  await delay(130)
  assert.equal(calls.at(-1).input.ticket,'new-card')
  notify('ready')
  assert(chat.native() && chat.readable())
})

test('continuous resize coalesces geometry, sends the trailing rectangle and leaves panel capacity for user actions',async t=>{
  const {calls,chat,notify,resize,open}=await fixture(t)
  open({ticket:'draggable'})
  await delay(125)
  notify('ready')
  for(let width=499;width>=464;width--){
    resize(width)
    await delay(12)
  }
  await delay(195)
  const updates=calls.filter(c=>c.input.layoutId)
  assert(updates.length>=2 && updates.length<=6,updates.length+' requests in a short drag')
  assert.equal(updates.at(-1).input.box[4],464)
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)
  assert(chat.native() && chat.readable())
})

test('lost heartbeat removes the editor, preserves fallback history and resists stale readiness',async t=>{
  const {$,open,chat,calls,notify,resize}=await fixture(t)
  const real=globalThis.setTimeout
  let expire
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===7000) expire=fn
    return real(fn,ms,...args)
  })
  open({ticket:'lost'})
  await delay(125)
  const first=calls.at(-1).input
  notify('ready')
  assert(chat.native() && chat.readable())
  expire()
  assert(!chat.native() && !chat.readable())
  assert.equal(calls.at(-1).input.box,null)
  assert.equal($('thread').querySelectorAll('article').length,6)
  assert(!$('thread').hidden && !$('compose').hidden)
  const count=calls.length
  notify('ready',first)
  notify('renew',first)
  chat.resume()
  resize(486)
  await delay(150)
  assert.equal(calls.length,count)
  assert(!chat.native())
  open({ticket:'fresh'})
  await delay(125)
  notify('ready')
  assert(chat.native() && chat.readable())
})

test('persistent suspension is bounded and never confirms a read',async t=>{
  const {chat,open,calls,notify,$}=await fixture(t)
  const real=globalThis.setTimeout
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>real(fn,ms===920||ms===320?5:ms,...args))
  open({ticket:'covered'})
  for(let i=1;i<=4;i++) {
    await delay(140)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,i)
    notify('suspended')
    assert(!chat.readable())
  }
  chat.resume()
  await delay(155)
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,4)
  assert(!$('compose').hidden && !$('thread').hidden && !chat.native())
})

test('persistent sidebar status leaves the native chat connected; closing settings resumes it',async t=>{
  const {$,open,chat,calls,notify}=await fixture(t)
  const {railControls}=await import('./rail.js')
  const display=railControls(()=>assert.fail('unexpected authorization'))
  open({ticket:'sidebar'})
  await delay(130)
  notify('ready')
  const count=calls.length
  for (const active of [false,true]) {
    display({active,state:active?'recorded-installed':'factory',hash:'A',qualified:true})
    assert(!$('railToggle').hidden && $('railOffer').hidden)
    await delay(100)
    assert(chat.native() && $('thread').hidden)
    assert.equal(calls.length,count)
  }
  $('railToggle').click()
  await delay(100)
  assert(!chat.native() && !$('railOffer').hidden)
  assert.equal(calls.at(-1).input.box,null)
  $('railDiag').open=true
  $('railClose').click()
  await delay(150)
  assert($('railOffer').hidden && !$('railDiag').open)
  assert(calls.at(-1).input.box)
  notify('ready')
  assert(chat.native() && $('thread').hidden)
})

test('relayout sends coalesced same-cycle layoutId on discrete Dock toggles and skips identical geometry',async t=>{
  const {state,open,chat,calls,notify}=await fixture(t,{firstHeight:350})
  open({ticket:'dock-relayout'})
  await delay(120)
  const first=calls.findLast(c=>c.name==='drawerSignal' && c.input.box).input
  notify('ready',first)
  const before=calls.length
  chat.relayout()
  await delay(40)
  assert.equal(calls.length,before)
  state.firstHeight=460
  chat.relayout()
  await delay(40)
  const update1=calls.at(-1).input
  assert.equal(update1.ticket,'dock-relayout')
  assert.equal(update1.cycle,first.cycle)
  assert.equal(update1.layoutId,1)
  assert.equal(update1.box[5],570)
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)
  state.firstHeight=300
  chat.relayout()
  await delay(80)
  const update2=calls.at(-1).input
  assert.equal(update2.cycle,first.cycle)
  assert.equal(update2.layoutId,2)
  assert.equal(update2.box[5],410)
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)
  assert(chat.ready())
})

test('P1-1 slow ready with continuous same-box notifications (<80ms and >80ms) triggers only 1 prepare, 1 cycle, 0 null boxes, and cancels old 8s timeout on real change',async t=>{
  const clock=createFakeClock(t)
  t.after(()=>clock.restore())
  const {window,open,chat,calls,notify,resize}=await fixture(t,{width:500,firstHeight:350})
  open({ticket:'slow-ready'})
  // Rapid <80ms identical notifications BEFORE initial probe must coalesce and NOT starve the 80ms probe
  for (let i=0;i<3;i++) {
    await clock.advance(25)
    window.dispatchEvent(new window.Event('resize'))
  }
  await clock.advance(10) // total 85ms -> initial probe fires!
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)
  const firstSig=calls.findLast(c=>c.name==='drawerSignal' && c.input.box)?.input
  assert.ok(firstSig)

  // Now host is slow to emit ready; identical notifications keep firing for >240ms
  for (let i=0;i<6;i++) {
    await clock.advance(45)
    window.dispatchEvent(new window.Event('resize'))
  }
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1,'must NOT restart prepare on same box while pending')
  assert.equal(calls.filter(c=>c.name==='drawerSignal' && c.input.box===null).length,0,'must NOT emit extra null box')
  // Original ready still matches the sole cycle
  notify('ready',firstSig)
  assert.equal(chat.ready(),true)
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)

  // Real geometry change while pending cancels old 8s timeout cleanly (no leaked timeout)
  open({ticket:'pending-replace'})
  await clock.advance(85)
  const sig1=calls.findLast(c=>c.name==='drawerSignal' && c.input.box)?.input
  assert.equal(sig1.ticket,'pending-replace')
  assert.equal(clock.countByDelay(8000),1,'exactly 1 active 8s mount timer for sig1')
  await clock.advance(4000)
  // Real width change while still waiting for ready -> cancels old cycle & its 8s timer, starts replacement cycle
  resize(460)
  await clock.advance(85)
  const sig2=calls.findLast(c=>c.name==='drawerSignal' && c.input.box)?.input
  assert.equal(sig2.ticket,'pending-replace')
  assert(sig2.cycle>sig1.cycle)
  assert.equal(clock.countByDelay(8000),1,'old 8s timer handle was cancelled; still exactly 1 active 8s timer for sig2')
  // Advance past old 8s deadline (4000 + 85 + 4500 = 8585ms > 8000ms) while still within new 8s window (<8000ms since sig2)
  await clock.advance(4500)
  assert.equal(chat.connecting(),true,'old 8s timeout must have been cancelled')
  notify('ready',sig2)
  assert.equal(chat.ready(),true)
  assert.equal(clock.countByDelay(8000),0,'8s mount timer cleared on ready')
  assert.equal(clock.countByDelay(7000),1,'7s heartbeat timer armed on ready')
  chat.close()
  assert.equal(clock.countByDelay(8000),0,'0 active 8s timers after close')
  assert.equal(clock.countByDelay(7000),0,'0 active 7s timers after close')
  assert.equal(clock.pendingCount(),0,'0 pending timers remaining after close')
})

test('P1-A feedback MutationObserver converges without 80ms redraw loop on snapshot failure and details stale, and recovers once',async t=>{
  const clock=createFakeClock(t)
  const {window}=new JSDOM(page,{pretendToBeVisual:true})
  const {document}=window
  const $=id=>document.getElementById(id)
  const calls=[],events={}
  window.orca={locale:'en-US',document:{},plugin:{on:(n,fn)=>{events[n]=fn}}}
  Object.assign(globalThis,{window,document})
  const {conversationPanel}=await import('./conversation.js')
  $('drawer').hidden=false
  $('compose').hidden=false
  let slotLeft=450,snapshotFailed=false,staleInDetails=false,changedCalls=0,feedbackMutations=0
  $('compose').getBoundingClientRect=()=>({height:110})
  $('conversation').getBoundingClientRect=()=>{
    const h=350+($('compose').hidden?110:0)
    return {left:slotLeft,top:120,width:500,height:h,right:slotLeft+500,bottom:120+h}
  }
  const fbObserver=new window.MutationObserver(records=>{ feedbackMutations+=records.length })
  fbObserver.observe($('feedback'),{childList:true,characterData:true,subtree:true})

  const writeFeedback=(text,clearChildren=true)=>{
    const node=$('feedback')
    if (clearChildren && !node.firstElementChild && node.textContent===text && node.childNodes.length===(text?1:0)) return
    node.textContent=text
  }
  const request=async(name,input)=>{calls.push({name,input});return true}
  const chat=conversationPanel(window.orca,request,()=>{
    changedCalls++
    $('compose').hidden=chat.native()
    if (snapshotFailed) {
      // Simulate board.js syncDetail writing error text on every syncDetail call (even raw textContent)
      $('feedback').textContent='数据不完整，请刷新后再答复'
    } else if (staleInDetails) {
      let review=$('feedback').querySelector('.review')
      if (!review) {
        $('feedback').textContent='任务已更新'
        review=document.createElement('button')
        review.className='review'
        $('feedback').append(review)
      }
      // Deliberately write .review textContent even without board.js guard to prove conversation.js itself breaks the loop
      review.textContent='重新读取详情'
    } else {
      writeFeedback('')
    }
  },()=>{})
  const notify=(phase,input=calls.findLast(c=>c.name==='drawerSignal' && c.input.box)?.input)=>{
    if (input) events['drawer-state']({ticket:input.ticket,cycle:input.cycle,phase})
  }

  try {
    chat.open({history,choices:[],ticket:'p1a-ticket'})
    chat.sync(true)
    $('compose').hidden=chat.native()
    await clock.advance(85)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)
    notify('ready')
    assert.equal(chat.ready(),true)

    // Scenario 1: Snapshot failure disables native chat + writes #feedback error
    snapshotFailed=true
    chat.sync(false)
    $('feedback').textContent='数据不完整，请刷新后再答复'
    await Promise.resolve()
    await Promise.resolve()
    const changedBefore1=changedCalls,mutsBefore1=feedbackMutations
    for (let i=0;i<6;i++) {
      await clock.advance(80)
      await Promise.resolve()
    }
    assert.equal(changedCalls,changedBefore1,'snapshot failure must NOT loop changed() every 80ms')
    assert.equal(feedbackMutations,mutsBefore1,'snapshot failure must NOT keep mutating #feedback')
    assert.equal(clock.pendingCount(),0,'no cycling layout timer while disabled')
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)

    // Recover snapshot -> prepares ONCE and becomes ready
    snapshotFailed=false
    writeFeedback('')
    chat.sync(true)
    $('compose').hidden=chat.native()
    await clock.advance(85)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,2,'exactly 1 new prepare after snapshot recovery')
    notify('ready')
    assert.equal(chat.ready(),true)

    // Scenario 2: Switch to Task details (!item.chat) + stale .review button inside #feedback
    staleInDetails=true
    $('chatToggle').click()
    await Promise.resolve()
    await Promise.resolve()
    const changedBefore2=changedCalls,mutsBefore2=feedbackMutations
    for (let i=0;i<6;i++) {
      await clock.advance(80)
      await Promise.resolve()
    }
    assert.equal(changedCalls,changedBefore2,'details stale must NOT loop changed() every 80ms')
    assert.equal(feedbackMutations,mutsBefore2,'details stale must NOT keep mutating .review/#feedback')
    assert.equal(clock.pendingCount(),0,'no cycling layout timer in Task details view')
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,2)

    // Switch back to chat -> prepares ONCE and becomes ready
    staleInDetails=false
    writeFeedback('')
    $('chatToggle').click()
    await clock.advance(85)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,3,'exactly 1 new prepare returning from details')
    notify('ready')
    assert.equal(chat.ready(),true)

    // Scenario 3: Feedback-only real position recovery (no ResizeObserver, no window.resize) converges cleanly
    chat.open({history,choices:[],ticket:'p1a-pos'})
    slotLeft=7.984375
    chat.sync(true)
    await clock.advance(160)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,3,'out-of-bounds left=7.984375 does not prepare')
    slotLeft=8
    $('feedback').textContent='已恢复布局'
    await Promise.resolve()
    await clock.advance(85)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,4,'pure #feedback MutationObserver recovers position crossing')
    notify('ready')
    const changedBefore3=changedCalls
    await clock.advance(480)
    assert.equal(changedCalls,changedBefore3,'converges to complete silence after feedback-triggered recovery')
  } finally {
    fbObserver.disconnect()
    chat.close()
    clock.restore()
    window.close()
    delete globalThis.window
    delete globalThis.document
  }
})

test('P1-4 & P2-E final geometry failure caps initial + 1 retry across compose churn (controlled clock) and recovers via non-resize layout source',async t=>{
  for (const mode of ['null','false']) {
    const clock=createFakeClock(t)
    const {window}=new JSDOM(page,{pretendToBeVisual:true})
    const {document}=window
    const $=id=>document.getElementById(id)
    const calls=[],events={}
    const observerCbs=[]
    window.ResizeObserver=class {
      constructor(cb){ this.cb=cb; this.targets=[]; observerCbs.push(this) }
      observe(el){ this.targets.push(el) }
      disconnect(){}
    }
    window.orca={locale:'en-US',document:{},plugin:{on:(n,fn)=>{events[n]=fn}}}
    Object.assign(globalThis,{window,document})
    const {conversationPanel}=await import('./conversation.js')
    $('drawer').hidden=false
    // Explicitly make fallback #compose visible before opening so initial geometry(true) passes!
    $('compose').hidden=false
    let pendingEntries=0,wasPending=false,slotLeft=450,slotHeight=150,composeHeight=110,blockEligibility=(mode==='false')
    $('compose').getBoundingClientRect=()=>({height:composeHeight})
    $('conversation').getBoundingClientRect=()=>{
      const h=$('compose').hidden ? (mode==='null' ? 190 : 260) : slotHeight
      return {left:slotLeft,top:120,width:500,height:h,right:slotLeft+500,bottom:120+h}
    }
    const fireSlotObservers=()=>{ for (const o of observerCbs) o.cb([]) }
    const request=async(name,input)=>{calls.push({name,input});return true}
    const chat=conversationPanel(window.orca,request,()=>{
      const nowPending=chat.connecting()
      if (nowPending && !wasPending) pendingEntries++
      wasPending=nowPending
      const prevHidden=$('compose').hidden
      $('compose').hidden=chat.native()
      if (mode==='false' && nowPending && blockEligibility) $('issues').hidden=false
      else if (mode==='false' && !nowPending) $('issues').hidden=true
      if (prevHidden!==$('compose').hidden) queueMicrotask(fireSlotObservers)
    },()=>{})

    try {
      chat.open({history,choices:[],ticket:'cap-'+mode})
      chat.sync(true)
      if (chat.connecting() && !wasPending) { pendingEntries++; wasPending=true }
      $('compose').hidden=chat.native()

      // Phase 1: Initial probe enters pending once (pendingEntries === 1), fails final cleanly
      assert.equal(pendingEntries,1,mode+': initial synchronous pending entry')
      await clock.advance(30)
      fireSlotObservers()
      await clock.advance(30)
      fireSlotObservers() // identical <80ms noise must coalesce and NOT starve the 80ms probe
      await clock.advance(55) // t=115ms: initial measure has failed final -> restores compose, schedules 1 retry
      assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,0,mode+': zero prepare after initial failure')
      assert.equal(pendingEntries,1,mode+': retry not yet fired')
      assert.equal(chat.connecting(),false,mode+': restored to fallback after initial failure')
      assert.equal($('compose').hidden,false,mode+': compose visible after initial failure')

      // Phase 2: Noise during 80ms retry wait does not reset or duplicate controlled retry
      await clock.advance(35)
      fireSlotObservers()
      await clock.advance(50) // retry fires -> pendingEntries === 2 -> fails final -> blocked!
      assert.equal(pendingEntries,2,mode+': initial + exactly 1 controlled retry')
      assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,0,mode+': still zero prepare')
      assert.equal(chat.connecting(),false,mode+': not stuck pending')
      assert.equal($('compose').hidden,false,mode+': fallback composer restored')

      // Phase 3: Further identical observer noise produces ZERO extra pending entries
      for (let i=0;i<5;i++) {
        fireSlotObservers()
        await clock.advance(100)
      }
      assert.equal(pendingEntries,2,mode+': blocked stable input ignores noise')

      // Phase 4 (P2-E): Pure position change triggered by REAL non-resize layout source (drawer/feedback mutation + drawer-top ResizeObserver, NO window.resize!)
      if (mode==='null') {
        slotLeft=7.984375
        $('conversation').getBoundingClientRect=()=>({left:slotLeft,top:120,width:500,height:260,right:slotLeft+500,bottom:380})
        // Trigger via drawer style attribute mutation (no window.resize!)
        $('drawer').style.setProperty('--drawer-width','520px')
        await clock.advance(100)
        assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,0,'7.984375 still invalid (<8)')
        // Now cross subpixel boundary 7.984375 -> 8 via real non-resize layout source (#feedback mutation / drawer-top observer)
        slotLeft=8
        $('feedback').textContent=''
        const nonSlotObs=observerCbs.find(o=>o.targets.includes($('drawer')) || o.targets.includes($('chatBar')))
        assert.ok(nonSlotObs,'conversationPanel must observe real non-slot layout containers')
        nonSlotObs.cb([])
      } else {
        blockEligibility=false
        $('issues').hidden=true
        slotHeight=155
        fireSlotObservers()
      }
      await clock.advance(120)
      assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1,mode+': recovers via real layout observer without window.resize')
    } finally {
      chat.close()
      clock.restore()
      window.close()
      delete globalThis.window
      delete globalThis.document
    }
  }
})

test('P1-4 out-of-bounds rejection at narrow viewport, real grip dragging recovery, and 555/556 & 379/380 willUseNative boundaries',async t=>{
  const {window,$,state,open,chat,calls,notify}=await fixture(t,{width:500,firstHeight:350,left:450})
  open({ticket:'grip-drag'})
  await delay(120)
  const first=calls.findLast(c=>c.name==='drawerSignal' && c.input.box).input
  notify('ready',first)
  assert.equal(chat.willUseNative(),true)
  state.width=379
  assert.equal(chat.willUseNative(),false)
  state.width=380
  assert.equal(chat.willUseNative(),true)
  window.innerWidth=555
  assert.equal(chat.willUseNative(),false)
  window.innerWidth=556
  assert.equal(chat.willUseNative(),true)

  // Out-of-bounds rejection: innerWidth=556 with left=450, width=380 -> right=830 > 557 -> must reject (no new mounted box)
  window.dispatchEvent(new window.Event('resize'))
  await delay(110)
  assert.equal(chat.ready(),false,'out-of-bounds right=830 > 557 must suspend and reject')
  assert.equal(calls.at(-1).input.box,null)

  // Restore legal coordinates (innerWidth=1024, left=450, width=500 -> right=950 <= 1024)
  window.innerWidth=1024
  state.width=500
  window.dispatchEvent(new window.Event('resize'))
  await delay(130)
  const restored=calls.findLast(c=>c.name==='drawerSignal' && c.input.box).input
  assert(restored.cycle>first.cycle)
  notify('ready',restored)
  assert.equal(chat.ready(),true)

  // Real grip drag adds .dragging -> suspends native; removing restores in a new cycle
  $('drawerGrip').classList.add('dragging')
  await delay(20)
  assert.equal(chat.ready(),false)
  $('drawerGrip').classList.remove('dragging')
  await delay(130)
  const next=calls.findLast(c=>c.name==='drawerSignal' && c.input.box).input
  assert(next.cycle>restored.cycle)
  notify('ready',next)
  assert.equal(chat.ready(),true)
})
