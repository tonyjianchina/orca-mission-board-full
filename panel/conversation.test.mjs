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
async function fixture(t,{wide=true,width=500,firstHeight=350}={}) {
  const {window}=new JSDOM(page,{pretendToBeVisual:true})
  const {document}=window
  const $=id=>document.getElementById(id)
  const calls=[],events={},keys=[]
  const api={locale:'en-US',plugin:{on:(name,fn)=>events[name]=fn},...wide&&{document:{}}}
  window.orca=api
  Object.assign(globalThis,{window,document})
  const {conversationPanel}=await import('./conversation.js')
  $('drawer').hidden=false
  Object.defineProperty($('thread'),'scrollHeight',{get:()=>1750})
  $('compose').getBoundingClientRect=()=>({height:110})
  const state={width,firstHeight}
  $('conversation').getBoundingClientRect=()=>{
    const height=state.firstHeight+($('compose').hidden?110:0)
    return {left:450,top:120,width:state.width,height,right:450+state.width,bottom:120+height}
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
  t.after(()=>{chat.close();window.close();delete globalThis.window;delete globalThis.document})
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
  // Showing the fallback composer resizes the slot and may fire another
  // snapshot. Neither event should immediately hide the composer again.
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
  $('railMore').open=true
  $('railClose').click()
  await delay(150)
  assert($('railOffer').hidden && !$('railMore').open)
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
  // Identical geometry sends nothing
  chat.relayout()
  await delay(40)
  assert.equal(calls.length,before)
  // Discrete collapse grows slot height -> same ticket/cycle, layoutId=1, zero extra prepare
  state.firstHeight=460
  chat.relayout()
  await delay(40)
  const update1=calls.at(-1).input
  assert.equal(update1.ticket,'dock-relayout')
  assert.equal(update1.cycle,first.cycle)
  assert.equal(update1.layoutId,1)
  assert.equal(update1.box[5],570)
  assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1)
  // Discrete expand shrinks slot height -> layoutId=2 after 48ms cooldown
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

test('final geometry failure caps actual pending entries at initial plus one retry across compose observer churn and recovers on subpixel boundary crossing',async t=>{
  for (const mode of ['null','false']) {
    const {window}=new JSDOM(page,{pretendToBeVisual:true})
    const {document}=window
    const $=id=>document.getElementById(id)
    const calls=[],events=[]
    let observerCb=null
    window.ResizeObserver=class { constructor(cb){ observerCb=cb } observe(){} }
    window.orca={locale:'en-US',document:{},plugin:{on:(n,fn)=>{events[n]=fn}}}
    Object.assign(globalThis,{window,document})
    const {conversationPanel}=await import('./conversation.js')
    $('drawer').hidden=false
    let pendingEntries=0,wasPending=false,slotLeft=7.984375,slotHeight=150,composeHeight=110,blockEligibility=false
    $('compose').getBoundingClientRect=()=>({height:composeHeight})
    $('conversation').getBoundingClientRect=()=>{
      // When compose hides during pending, geometry shrinks to 190 (<200) for mode='null'
      // or left stays 7.984375 (<8) when mode='false' via modal/position boundary.
      const h=$('compose').hidden ? (mode==='null' ? 190 : 260) : slotHeight
      return {left:slotLeft,top:120,width:500,height:h,right:slotLeft+500,bottom:120+h}
    }
    const request=async(name,input)=>{calls.push({name,input});return true}
    const chat=conversationPanel(window.orca,request,()=>{
      const nowPending=chat.connecting()
      if (nowPending && !wasPending) pendingEntries++
      wasPending=nowPending
      const prevHidden=$('compose').hidden
      $('compose').hidden=chat.native()
      if (mode==='false' && nowPending && blockEligibility) $('issues').hidden=false
      else if (mode==='false' && !nowPending) $('issues').hidden=true
      // Simulate delayed Observer callback firing after compose visibility toggles
      if (prevHidden!==$('compose').hidden && observerCb) queueMicrotask(()=>observerCb([]))
    },()=>{})
    if (mode==='null') slotLeft=450
    else { slotLeft=450; blockEligibility=true }
    chat.open({history,choices:[],ticket:'cap-'+mode})
    chat.sync(true)
    if (chat.connecting() && !wasPending) { pendingEntries++; wasPending=true }
    $('compose').hidden=chat.native()
    // Fire repeated same-value observer notifications while failing
    for (let i=0;i<5;i++) {
      await delay(55)
      observerCb?.([])
    }
    await delay(120)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,0,mode+': zero prepare')
    assert.equal(pendingEntries,2,mode+': initial + exactly 1 controlled retry')
    assert.equal(chat.connecting(),false,mode+': not stuck pending')
    assert.equal($('compose').hidden,false,mode+': fallback composer restored')
    // Further identical observer notifications produce zero extra pending entries
    observerCb?.([])
    await delay(140)
    assert.equal(pendingEntries,2,mode+': blocked stable input ignores noise')

    // Now simulate external change crossing critical boundary -> reconnects cleanly
    if (mode==='null') {
      slotLeft=7.984375
      $('conversation').getBoundingClientRect=()=>({left:slotLeft,top:120,width:500,height:260,right:slotLeft+500,bottom:380})
      window.dispatchEvent(new window.Event('resize'))
      await delay(120)
      assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,0,'7.984375 still invalid')
      slotLeft=8
      window.dispatchEvent(new window.Event('resize'))
    } else {
      blockEligibility=false
      $('issues').hidden=true
      slotHeight=155
      window.dispatchEvent(new window.Event('resize'))
    }
    await delay(130)
    assert.equal(calls.filter(c=>c.name==='drawerPrepare').length,1,mode+': recovers after real change')
    chat.close()
    window.close()
    delete globalThis.window
    delete globalThis.document
  }
})

test('real grip dragging suspends native and willUseNative checks 555/556 viewport and 379/380 slot boundaries',async t=>{
  const {window,$,state,open,chat,calls,notify}=await fixture(t,{width:500,firstHeight:350})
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
  // Real grip drag adds .dragging -> suspends native; removing restores in a new cycle
  $('drawerGrip').classList.add('dragging')
  await delay(20)
  assert.equal(chat.ready(),false)
  $('drawerGrip').classList.remove('dragging')
  await delay(130)
  const next=calls.findLast(c=>c.name==='drawerSignal' && c.input.box).input
  assert(next.cycle>first.cycle)
  notify('ready',next)
  assert.equal(chat.ready(),true)
})
