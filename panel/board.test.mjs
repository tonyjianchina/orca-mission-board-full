import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {JSDOM} from 'jsdom'
import {summary,conversationKey} from '../model.mjs'

function setupPanel(t) {
  const {window} = new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'),{pretendToBeVisual:true})
  const {document,Option} = window
  const matchMedia = ()=>({matches:false,addEventListener(){}})
  class ResizeObserver { observe() {} }
  Object.assign(globalThis,{window,document,Option,matchMedia,ResizeObserver})
  t.mock.method(globalThis,'setInterval',fn=>{if(fn.name==='probeBridge') window.probe=fn})
  t.after(()=>{
    window.close()
    for (const key of ['window','document','Option','matchMedia','ResizeObserver']) delete globalThis[key]
  })

  return window
}

test('刷新时保留未变的卡片与焦点，详情过期后仍按最新目标跳转并锁定旧回复',async t=>{
  const window=setupPanel(t)
  const host = {id:'10000000-0000-4000-8000-000000000001',name:'公司'}
  const row = {id:host.id+'/agent/a',host:host.id,lane:'done',at:Date.now(),title:'已完成',
    source:'project',owner:'看板',canReply:true,jump:{kind:'session',session:'a'}}
  const detail = {at:row.at,revision:null,lane:row.lane,target:'session',choices:[],receipts:{},
    original:'原话\n<b>纯文本</b>',detail:'完整回复\n\n'+ '正文\n\n'.repeat(8)+'结尾',
    children:[{title:'子任务',jump:true}]}
  const events = new Map()
  const jumps = []
  let jumpError='无法跳转，请按 ⌘R 重新加载当前 Orca 窗口后再试'
  const copies = []
  const visibility = []
  const problems = []
  let retries = 0
  window.orca = {plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='visibility') visibility.push(input)
      if (name==='snapshot' && input.refresh) retries++
      if (name==='snapshot') return summary({hosts:[host],rows:[row],at:Date.now(),problems},{[row.id]:row.at})
      if (name==='detail') return detail
      if (name==='copySession') { copies.push(input.link); return true }
      if (name==='jump') {
        jumps.push(input)
        if (jumpError) throw Error(jumpError)
        return '已打开原会话'
      }
    }
  }}
  await import('./board.js')
  assert.deepEqual(visibility,[true])
  window.dispatchEvent(new window.Event('pagehide'))
  assert.equal(await events.get('updated')(),false)
  window.dispatchEvent(new window.Event('pageshow'))
  assert.deepEqual(visibility,[true,false,true])
  await delay(0)
  const $ = id=>document.getElementById(id)
  // A visible board polls every four seconds, including when nothing
  // changed. A press or a keyboard action can straddle that completion.
  const title=document.querySelector('.card .title')
  const direct=document.querySelector('.card .go')
  const lane=document.querySelector('.lane.done .lane-title')
  assert.ok(title && direct && lane)
  title.focus()
  const lostFocus=[]
  title.addEventListener('blur',()=>lostFocus.push('blur'))
  await events.get('updated')()
  assert.equal(document.querySelector('.card .title')===title,true,'unchanged refresh replaced the current card')
  assert.equal(document.querySelector('.card .go')===direct,true)
  assert.equal(document.querySelector('.lane.done .lane-title')===lane,true)
  assert.equal(document.activeElement===title,true)
  assert.deepEqual(lostFocus,[])

  const clock=t.mock.method(Date,'now',()=>row.at+65_000)
  await events.get('updated')()
  assert.equal(document.querySelector('.card time').textContent,'1分')
  assert.equal(document.querySelector('.card .title')===title,true)
  clock.mock.restore()
  row.title='更新后的卡片'
  await events.get('updated')()
  assert.equal(document.querySelector('.card .title').textContent,row.title)
  assert.equal(title.isConnected,false)
  // Opening a detail waits on a dynamic module import, not just the next tick.
  async function openCard() {
    document.querySelector('.card .title').click()
    for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
    assert.notEqual($('context').textContent,'正在读取…')
  }
  await openCard()
  assert.equal($('original').textContent,detail.original)
  assert.equal($('original').childElementCount,0)
  assert.equal($('result').hidden,false)
  assert.match($('result').textContent,/结尾/)
  assert.equal($('background').hidden,true)
  assert.equal($('compose').parentElement,$('drawer'))
  delete detail.original
  detail.detail = ''
  row.note = '**仅有摘要**'
  await events.get('updated')()
  await openCard()
  assert.equal($('original').hidden,true)
  assert.equal($('progress').hidden,true)
  assert.match($('result').textContent,/仅有摘要/)
  $('reply').value = '草稿'
  $('reply').oninput()
  assert.equal($('send').disabled,false)

  // Connectivity can change independently of the task list.
  const stillOpen=document.querySelector('.card .title')
  assert.equal($('issueToggle').hidden,true)
  for (const source of ['Bot 目录','Agent','项目工作区','项目']) {
    problems.push({host:'local',source,code:'remote_runtime_unavailable'})
  }
  await events.get('updated')()
  assert.equal($('issueToggle').hidden,false)
  assert.equal($('issueLabel').textContent,'1 台设备数据异常')
  assert.equal($('issues').hidden,true)
  assert.equal($('send').disabled,false)
  $('issueToggle').click()
  assert.equal($('issues').hidden,false)
  assert.match($('issueList').textContent,/Bot 目录、Agent、项目工作区、项目/)
  assert.equal($('issueList').textContent.match(/remote_runtime_unavailable/g).length,1)
  $('retryIssues').click()
  await delay(0)
  assert.equal(retries,1)
  assert.equal($('issues').hidden,false)
  $('retryIssues').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  assert.equal($('issues').hidden,true)
  assert.equal($('drawer').hidden,false)
  problems.push({host:host.id,source:'Agent',code:'timeout',at:row.at})
  await events.get('updated')()
  assert.equal($('issueLabel').textContent,'2 台设备数据异常')
  assert.equal($('send').disabled,true)
  assert.match($('issueList').textContent,/数据过期/)
  problems.length=0
  problems.push({label:'来源',code:'offline'})
  await events.get('updated')()
  assert.equal(document.querySelector('.card .title')===stillOpen,true)
  assert.equal($('reply').readOnly,true)
  assert.equal($('send').disabled,true)
  assert.match($('issues').textContent,/offline/)
  $('issueToggle').click()
  problems.length=0
  await events.get('updated')()
  assert.equal($('issueToggle').hidden,true)
  assert.equal($('issues').hidden,true)
  assert.equal($('reply').value,'草稿')
  assert.equal($('send').disabled,false)

  row.at++
  await events.get('updated')()
  assert.match($('feedback').textContent,/任务已更新/)
  assert.equal($('reply').readOnly,true)
  assert.equal($('send').disabled,true)
  assert.equal($('children').querySelector('button'),null,'an old detail alone cannot supply a worker target')
  assert.equal($('jump').hidden,false)
  assert.equal($('jump').textContent,'配对主机 · 原会话 ↗')
  await $('jump').onclick()
  assert.deepEqual(jumps,[{id:row.id,tickets:true}])
  assert.match($('jumpFeedback').textContent,/⌘R 重新加载/)
  assert($('jumpFeedback').classList.contains('error'))
  assert.match($('feedback').textContent,/任务已更新/)
  await events.get('updated')()
  assert.match($('jumpFeedback').textContent,/⌘R/)
  jumpError=null

  await openCard()
  assert.equal($('jumpFeedback').textContent,'')
  assert.match($('context').textContent,/任务已变化/)
  assert.equal($('jump').hidden,false)
  assert.equal($('jump').textContent,'配对主机 · 原会话 ↗')

  row.jump = {kind:'session',session:'a'}
  await events.get('updated')()
  assert.equal($('jump').textContent,'配对主机 · 原会话 ↗')
  assert.equal($('conversation').hidden,true)
  assert.equal($('thread').childElementCount,0)
  await $('jump').onclick()
  assert.equal(jumps.length,2)
  assert.equal($('jumpFeedback').textContent,'已打开原会话')
  assert(!$('jumpFeedback').classList.contains('error'))
  // Isolated editors can deny clipboard access. Verify the native fallback,
  // its independent title control, and that pasting alone does not navigate.
  assert.equal($('copySession').hidden,true)
  const session = '20000000-0000-4000-8000-000000000002'
  row.jump = {kind:'chat',session}
  await events.get('updated')()
  assert.equal($('copySession').hidden,false)
  assert.equal($('copySession').parentElement,$('title').parentElement)
  await $('copySession').onclick()
  const link = 'orca-board://session/'+session+'?host='+host.id
  assert.deepEqual(copies,[link])
  assert.match($('toast').textContent,/已复制/)
  const search = $('search')
  search.value = link
  search.oninput()
  assert.equal($('openSession').hidden,false)
  search.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',isComposing:true}))
  assert.equal(jumps.length,2)
  search.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter'}))
  await delay(0)
  assert.deepEqual(jumps[2],{link,tickets:true})
  assert.equal($('openSession').hidden,true)
  assert.equal(search.value,'')
  row.jump = null
  await events.get('updated')()
  assert.equal($('jump').hidden,true)
  assert.equal($('copySession').hidden,true)
  assert.equal($('copySession').onclick,null)
})

test('连续阅读按任务保留顺序，更新、重读、加载失败和移出列表都不阻断切换',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const [a,b,c,d]=['A','B','C','D'].map((title,i)=>({
    id:'local/agent/'+title,host:host.id,title,lane:'done',roundId:title,at:now-i,source:'project',owner:'看板',canReply:true
  }))
  let rows=[a,b,c],pending
  const seen={},events=new Map()
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},seen)
      if (name==='mark') for (const {id,at} of input.rows) seen[id]=at
      if (name==='detail') {
        if (pending) return pending.promise
        const row=rows.find(r=>r.id===input.id)
        return {at:row.at,lane:row.lane,roundId:row.roundId,revision:null,choices:[],receipts:{}}
      }
    }
  }}
  await import('./board.js?reading-test')
  const $=id=>document.getElementById(id)
  const refresh=()=>events.get('updated')()
  const arrow=key=>document.body.dispatchEvent(new window.KeyboardEvent('keydown',{key,bubbles:true}))
  function check(title,position) {
    assert.equal($('title').textContent,title)
    assert.equal($('reading').hidden,false)
    assert.equal($('position').textContent,position)
  }
  document.querySelectorAll('.card .title')[1].click()
  for (let i=0;i<200 && !seen[b.id];i++) await delay(5)
  assert.equal(seen[b.id],b.at)
  check('B','2 / 3')
  b.at=now+1
  c.at=now+2
  rows=[d,c,b,a]
  await refresh()
  check('B','2 / 3')
  assert.equal($('reply').readOnly,true)
  assert.notEqual(seen[b.id],b.at)
  const review=$('feedback').querySelector('.review')
  review.focus()
  await refresh()
  assert.ok(document.activeElement===review)
  review.click()
  await delay(0)
  check('B','2 / 3')
  assert.equal(seen[b.id],b.at)
  assert.equal($('reply').readOnly,false)

  pending=Promise.withResolvers()
  $('nextResult').click()
  check('C','3 / 3')
  assert.ok($('nextResult').disabled)
  pending.reject(new Error('离线'))
  pending=null
  await delay(0)
  assert.match($('context').textContent,/离线/)
  assert.equal(seen[c.id],undefined)
  arrow('ArrowLeft')
  await delay(0)
  check('B','2 / 3')
  // A slow response after two rapid steps must not replace the selected result.
  pending=Promise.withResolvers()
  arrow('ArrowRight')
  check('C','3 / 3')
  const slow=pending
  pending=null
  arrow('ArrowLeft')
  slow.resolve({at:c.at,lane:c.lane,roundId:c.roundId,revision:null,choices:[],receipts:{}})
  await delay(0)
  check('B','2 / 3')
  assert.equal(seen[c.id],undefined)
  b.lane='running'
  b.roundId=null
  await refresh()
  check('B','2 / 3')
  assert.ok($('reply').readOnly)
  assert.match($('feedback').textContent,/任务已转为进行中/)
  assert.equal($('feedback').querySelector('.review').textContent,'查看最新进展')
  $('feedback').querySelector('.review').click()
  await delay(0)
  check('B','2 / 3')
  assert.equal($('phase').textContent,'进行中')
  c.roundId='new C'
  await refresh()
  check('B','2 / 2')
  assert.ok($('nextResult').disabled)
  c.roundId='C'
  rows=[d,c,a]
  await refresh()
  check('B','2 / 3')
  arrow('ArrowRight')
  await delay(0)
  check('C','2 / 2')
  assert.equal(seen[c.id],c.at)
  $('prevResult').click()
  await delay(0)
  check('A','1 / 2')
  assert.ok($('prevResult').disabled)
  $('close').click()
  arrow('ArrowRight')
  assert.ok($('drawer').hidden)
})

test('新轮次与旧轮次时间相同，旧回执和迟到详情都不能标读新结果',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const rows=['A','B'].map((title,i)=>({id:title,title,host:'local',at:Date.now()-i,
    source:'project',owner:'看板',lane:'done',roundId:'old',canReply:true}))
  const marks=[],events=new Map(),late=Promise.withResolvers()
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},{})
      if (name==='mark') marks.push(...input.rows)
      if (name==='detail') {
        const row=rows.find(r=>r.id===input.id)
        const data={at:row.at,lane:row.lane,roundId:row.roundId,revision:null,choices:[],receipts:{manual:'accepted'}}
        if (row.id==='B') await late.promise
        return data
      }
    }
  }}
  await import('./board.js?new-round')
  const $=id=>document.getElementById(id)
  document.querySelector('.card .title').click()
  for (let i=0;i<200 && !marks.length;i++) await delay(5)
  assert.deepEqual(marks.map(r=>r.roundId),['old'])
  rows[0].roundId='new'
  await events.get('updated')()
  await delay(0)
  assert.match($('feedback').textContent,/有新的完成结果/)
  assert.ok($('reply').readOnly)
  $('nextResult').click()
  rows[1].roundId='new'
  await events.get('updated')()
  late.resolve()
  await delay(0)
  assert.equal(marks.length,1)
  assert.ok($('prevResult').disabled)
  assert.equal($('reading').hidden,false)
})

test('任务更新后可继续写自由回复，重读前禁止发送，草稿留在原会话',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const session='chat-without-a-copyable-link'
  const row={id:'local/item/a',host:host.id,lane:'needs',at:Date.now(),title:'订阅',
    source:'bot',owner:'助手',canReply:true,session,jump:{kind:'chat',session},question:{revision:'a'}}
  const events=new Map(),sends=[]
  let loading
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows:[row],at:Date.now(),problems:[]},{})
      if (name==='detail') {
        if (loading) await loading.promise
        return {at:row.at,conversationKey:input.conversationKey,revision:row.question.revision,lane:row.lane,available:true,
          choices:[{question:'有效期？',replies:[]}],receipts:{}}
      }
      if (name==='reply') sends.push(input)
    }
  }}
  await import('./board.js?reply-refresh')
  const $=id=>document.getElementById(id)
  const reply=$('reply')
  document.querySelector('.card .title').click()
  for (let i=0;i<200 && $('compose').hidden;i++) await delay(5)
  assert.equal($('compose').hidden,false)
  reply.focus()
  row.at++
  await events.get('updated')()
  assert.equal(reply.readOnly,false)
  assert.ok(document.activeElement===reply)
  reply.value='下个月'
  reply.oninput()
  row.question.revision='b'
  await events.get('updated')()
  assert.equal(reply.readOnly,false)
  reply.value+='到期'
  reply.oninput()
  assert.ok($('send').disabled)
  reply.onkeydown({isTrusted:true,key:'Enter',preventDefault(){}})
  $('send').onclick({isTrusted:true})
  assert.deepEqual(sends,[])
  const review=$('feedback').querySelector('.review')
  assert.equal(review.textContent,'重读并保留草稿')
  loading=Promise.withResolvers()
  review.click()
  loading.reject(new Error('读取失败'))
  await delay(0)
  assert.equal($('compose').hidden,false)
  assert.equal(reply.value,'下个月到期')
  assert.equal($('send').disabled,true)
  loading=Promise.withResolvers()
  $('feedback').querySelector('.review').click()
  reply.value+='。'
  reply.oninput()
  loading.resolve()
  await delay(0)
  assert.equal(reply.value,'下个月到期。')
  assert.equal($('send').disabled,false)
  assert.deepEqual(sends,[])
  row.session=row.jump.session='10000000-0000-4000-8000-000000000002'
  await events.get('updated')()
  assert.ok($('send').disabled && reply.readOnly)
  document.querySelector('.card .title').click()
  await delay(0)
  assert.equal(reply.value,'')
})

test('model writes block every submission path, Escape closes the selector first, stale drafts require review',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'Test'}
  const session='10000000-0000-4000-8000-000000000001'
  const row={id:'local/agent/'+session,host:host.id,lane:'needs',at:Date.now(),title:'Task',
    source:'project',owner:'Board',canReply:true,jump:{kind:'session',session}}
  const choice={question:'Which?',replies:[{label:'First'},{label:'Second'}]}
  const events=new Map(),sends=[]
  const models=[{id:'a',label:'Data A',efforts:[]},{id:'b',label:'Data B',efforts:[]}]
  let value={agent:'codex',model:'a',effort:'',models,modelRevision:'v1'}
  let choices=[choice],writing,stateReads=0
  window.orca={plugin:{
    on:(key,fn)=>events.set(key,fn),
    async request(name,input) {
      if (name==='snapshot') return {...summary({hosts:[host],rows:[row],at:Date.now(),problems:[]},{}),modelBridge:true}
      if (name==='detail') return {at:row.at,revision:null,version:null,lane:row.lane,target:'session',
        choices,available:true,receipts:{}}
      if (name==='modelState') {stateReads++;return value}
      if (name==='pickModel') return writing?{agent:'codex',model:value.model==='a'?'b':'a'}:null
      if (name==='switchModel') {
        await writing.promise
        value={...value,model:input.model,modelRevision:'v2'}
        return value
      }
      if (name==='reply') {sends.push(input);return 'OK'}
    }
  }}
  await import('./board.js?model-test')
  const $=id=>document.getElementById(id)
  const trusted={isTrusted:true}
  async function open() {
    document.querySelector('.card .title').click()
    for (let i=0;i<200 && ($('compose').hidden || $('modelTrigger').disabled);i++) await delay(5)
    assert.equal($('compose').hidden,false)
  }
  await open()
  await $('modelTrigger').onclick(trusted)
  assert.ok($('modelOptions').hidden && !$('drawer').hidden)
  for (const type of ['single','multiple','combined']) {
    if (type!=='single') {
      choices=type==='multiple'?[{...choice,multi:true}]:[choice,choice]
      await open()
      for (const b of document.querySelectorAll('.decision .option-row:first-child .option')) b.onclick(trusted)
    }
    $('reply').value='draft'
    $('reply').oninput()
    writing=Promise.withResolvers()
    const changing=$('modelTrigger').onclick(trusted)
    await delay(0)
    assert.ok($('send').disabled && $('submitAll').disabled)
    assert.equal($('reply').readOnly,false)
    $('send').onclick(trusted)
    $('reply').onkeydown({...trusted,key:'Enter',preventDefault(){}})
    $('submitAll').onclick(trusted)
    for (const b of $('choices').querySelectorAll('button')) {
      assert.ok(b.disabled)
      b.onclick(trusted)
    }
    assert.deepEqual(sends,[])
    writing.resolve()
    await changing
    assert.equal($('reply').value,'draft')
    assert.equal($('send').disabled,false)
  }
  window.dispatchEvent(new window.Event('pagehide'))
  row.at++
  assert.equal(await events.get('updated')(),false)
  window.dispatchEvent(new window.Event('pageshow'))
  for (let i=0;i<100 && !$('feedback').querySelector('.review');i++) await delay(5)
  assert.ok($('send').disabled && !$('reply').readOnly)
  assert.ok($('modelTrigger').disabled)
  assert.equal($('feedback').querySelector('button').textContent,'重读并保留草稿')
  $('feedback').querySelector('button').click()
  await delay(10)
  assert.equal($('reply').value,'draft')
  assert.equal($('send').disabled,false)
  assert.deepEqual(sends,[])
  const before=stateReads
  $('send').onclick(trusted)
  await delay(10)
  assert.equal(sends.length,1)
  assert.equal(stateReads,before,'should not read the old task version immediately after sending')
  row.at++
  await events.get('updated')()
  await delay(10)
  assert.equal(stateReads,before+1,'refresh the new task revision once it arrives')
})

async function completionPanel(t,name,native=false) {
  const window=setupPanel(t)
  const $=id=>document.getElementById(id)
  $('board').scrollTo=()=>{}
  const events=new Map(), marks=[]
  const hosts=[{id:'local',name:'本机'},{id:'peer',name:'测试主机'}]
  const now=Date.now()
  const rows=['D','A','B','C'].map((title,i)=>{
    const host=i===2?'peer':'local'
    return {id:host+'/agent/'+(title==='B'?'A':title),host,title,lane:'done',at:now-i,
      roundId:'same',source:'project',owner:'看板'}
  })
  const seen={[rows[0].id]:now}
  const hooks={}
  window.IntersectionObserver=class {
    constructor(notify) { hooks.intersect=isIntersecting=>notify([{isIntersecting}]) }
    observe() {}
  }
  window.orca={...native&&{document:{get:async()=>{}}},plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      hooks.call?.(name,input)
      if (name==='probeBridge') return hooks.probe?.(input)
      if (name==='drawerPrepare') return hooks.prepare?.() ?? true
      if (name==='drawerSignal') { hooks.signals.push(input);return true }
      if (name==='snapshot') {
        const snapshot=summary({rows,hosts,at:Date.now(),problems:[]},seen)
        await hooks.snapshot?.()
        return snapshot
      }
      if (name==='detail') {
        const row=rows.find(r=>r.id===input.id)
        return {at:row.at,lane:row.lane,roundId:row.roundId,revision:row.question?.revision??null,
          conversationKey:input.conversationKey,choices:[],receipts:{},...await hooks.detail?.(row)}
      }
      if (name==='mark') {
        marks.push(input.rows.map(r=>r.id))
        await hooks.mark?.(input.rows)
        for (const {id,at} of input.rows) seen[id]=at
      }
    }
  }}
  await import('./board.js?'+name)
  await delay(0)
  const titles=()=>[...document.querySelectorAll('.lane.done .card .title')]
  const check=(order,count)=>{
    assert.equal(titles().map(n=>n.textContent).join(''),order)
    assert.equal(document.querySelector('#stats .unread b').textContent,String(count))
    assert.equal(document.querySelectorAll('.card .bell').length,count)
    if (document.querySelector('#stats .unread.active')) {
      assert.equal(document.querySelector('.done .lane-title small').textContent,String(count))
    }
  }
  async function click(title) {
    titles().find(n=>n.textContent===title).click()
    for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
    await delay(0)
  }
  const key=key=>document.body.dispatchEvent(new window.KeyboardEvent('keydown',{key,bubbles:true}))
  return {window,$,rows,seen,marks,hooks,events,check,click,key,update:()=>events.get('updated')()}
}

test('最近完成原位已读，原生同步、刷新、新轮次与状态迁移分别处理',async t=>{
  const {window,$,rows,seen,check,click,update,key}=await completionPanel(t,'stable')
  const [d,a,b,c]=rows
  check('ABCD',3)
  await click('A')
  check('ABCD',2)
  assert.equal(document.querySelector('.card[aria-current=true] .read-label').textContent,'✓ 已读')
  assert.equal($('drawer').hidden,false)
  assert.equal($('title').textContent,'A')
  key('Escape')
  window.dispatchEvent(new window.Event('blur'))
  seen[b.id]=b.at
  delete seen[d.id]
  rows.reverse()
  await update()
  check('ABCD',2)
  await click('C')
  key('ArrowRight')
  await delay(0)
  assert.equal($('title').textContent,'D')
  check('ABCD',0)
  $('close').click()
  rows.push({...c,title:'E',id:'local/agent/E',at:c.at-100})
  await update()
  check('EABCD',1)
  b.roundId='new'
  delete seen[b.id]
  await update()
  check('BEACD',2)
  c.lane='running'
  await update()
  check('BEAD',2)
  assert.equal(document.querySelector('.running .card .title').textContent,'C')
  await $('refresh').onclick()
  check('BEDA',2)
  await click('B')
  $('close').click()
  await update()
  check('BEDA',1)
  window.dispatchEvent(new window.Event('pagehide'))
  window.dispatchEvent(new window.Event('pageshow'))
  await delay(0)
  check('EDAB',1)
})

test('仅未读保留本轮卡位和真实未读数，筛选切换与全部已读重排',async t=>{
  const {$,marks,rows,check,click,key,update}=await completionPanel(t,'only-unread')
  const toggle=()=>document.querySelector('#stats .unread').click()
  toggle()
  check('ABC',3)
  await click('A')
  check('ABC',2)
  key('ArrowRight')
  await delay(0)
  check('ABC',1)
  assert.equal($('title').textContent,'B')
  key('ArrowLeft')
  await delay(0)
  assert.equal($('title').textContent,'A')
  $('close').click()
  $('density').click()
  await update()
  check('ABC',1)
  toggle()
  check('CDAB',1)
  toggle()
  check('C',1)
  await document.querySelector('.mark-all').onclick()
  check('',0)
  assert.deepEqual(marks,rows.slice(1).map(r=>[r.id]))
  toggle()
  check('DABC',0)
})

test('确认详情后即刻更新，写入失败回滚，旧快照不会闪回未读',async t=>{
  const {$,hooks,check,click,update}=await completionPanel(t,'optimistic')
  const save=Promise.withResolvers()
  hooks.mark=()=>save.promise
  await click('A')
  check('ABCD',2)
  await update()
  check('ABCD',2)
  save.reject(new Error('写入失败'))
  await delay(0)
  check('ABCD',3)
  assert.match($('feedback').textContent,/写入失败/)
  delete hooks.mark
  const stale=Promise.withResolvers()
  hooks.snapshot=()=>stale.promise
  const request=update()
  await click('A')
  check('ABCD',2)
  delete hooks.snapshot
  stale.resolve()
  await request
  check('ABCD',2)
  await delay(0)
  check('ABCD',2)
})

test('全部已读与后台快照并发，按确认后的快照重排且不重复标记已读项',async t=>{
  const {hooks,marks,check,click,update,rows,$}=await completionPanel(t,'bulk-reset')
  await click('A')
  $('close').click()
  const stale=Promise.withResolvers()
  hooks.snapshot=()=>stale.promise
  const loading=update()
  await document.querySelector('.mark-all').onclick()
  delete hooks.snapshot
  stale.resolve()
  await loading
  await delay(0)
  check('DABC',0)
  assert.deepEqual(marks,[[rows[1].id],rows.slice(2).map(r=>r.id)])
})

test('仅未读逐个点开与回读后保留位置，主动刷新清空已读卡',async t=>{
  const {$,marks,check,click,key,update}=await completionPanel(t,'read-again')
  document.querySelector('#stats .unread').click()
  await click('A')
  await click('B')
  key('ArrowLeft')
  await delay(0)
  assert.equal($('title').textContent,'A')
  await click('C')
  await update()
  check('ABC',0)
  assert.equal(marks.length,3)
  assert.equal(document.querySelector('.mark-all'),null)
  $('close').click()
  await $('refresh').onclick()
  check('',0)
})

test('原位已读保留已归并工作者和标题，归档状态更新时卡片与详情使用最新计数',async t=>{
  const {rows,check,click,update,marks,$}=await completionPanel(t,'worker-completions')
  const a=rows[1]
  a.children=[{key:'archived',title:'存档工作者',lane:'done',outcomes:['done','done']}]
  await update()
  const current=()=>document.querySelector('.card[aria-current=true]')
  await click('A')
  check('ABCD',2)
  assert.match(current().querySelector('.title').getAttribute('aria-label'),/A · 1 个工作者 · 1 已完成/)
  assert.equal(document.querySelector('.worker-title').textContent,'存档工作者')
  a.children.push({key:'other',title:'第二个工作者',lane:'done'})
  await update()
  check('ABCD',2)
  assert.match(current().querySelector('.worker-progress').textContent,/2 个工作者 · 2 已完成/)
  assert.equal(document.querySelectorAll('.worker-line').length,2)
  assert.equal(marks.length,1)
  $('close').click()
  $('density').click()
  check('ABCD',2)
  assert.equal(document.querySelector('.card .worker-count').textContent,'2')
})

async function historyPanel(t,name,native=false) {
  const panel=await completionPanel(t,name,native)
  const {rows,hooks,update}=panel
  for (const row of rows) {
    row.session='session-'+row.id
    row.canReply=true
    row.conversation={paneKey:'pane-'+row.id,worktreeId:'project',kind:'chat'}
  }
  hooks.detail=row=>({history:{messages:[{role:'user',text:row.title},{role:'assistant',text:'reply'}]}})
  await update()
  return panel
}

test('右栏历史可见后只标读一次，延迟回执不换输入框、不移动已读卡，未读视图手动刷新再重排',async t=>{
  const {$,rows,marks,hooks,check,click,update}=await historyPanel(t,'history-read')
  const row=rows[1],saved=Promise.withResolvers()
  let request
  hooks.mark=async rows=>{request=rows;await saved.promise}
  document.querySelector('#stats .unread').click()
  const board=$('board')
  board.scrollTop=254
  board.scrollLeft=120
  await click('A')
  const first=$('thread').firstChild,editor=$('reply')
  editor.value='草稿 A'
  editor.dispatchEvent(new window.Event('input'))
  $('thread').scrollTop=7
  check('ABC',3)
  await delay(110)
  await update()
  assert.equal(marks.length,0)
  await delay(230)
  check('ABC',2)
  assert.deepEqual(request,[{id:row.id,at:row.at,roundId:row.roundId,conversationKey:conversationKey(row)}])
  await update()
  check('ABC',2)
  saved.resolve()
  await delay(0)
  check('ABC',2)
  assert.equal(document.querySelector('.card[aria-current=true] .read-label').textContent,'✓ 已读')
  assert.equal($('reply'),editor)
  assert.equal(editor.value,'草稿 A')
  assert.equal($('thread').firstChild,first)
  assert.deepEqual([board.scrollTop,board.scrollLeft,$('thread').scrollTop],[254,120,7])
  await $('refresh').onclick()
  check('BC',2)
  assert.equal($('reply'),editor)
  assert.equal(editor.value,'草稿 A')
  assert.equal($('thread').firstChild,first)
  assert.equal(marks.length,1)
  $('close').click()
})

test('右栏历史切页、遮住或切到任务详情时必须取消计时，回到对话重新等可见时间',async t=>{
  const {window,$,hooks,marks,check,click}=await historyPanel(t,'history-hidden')
  await click('A')
  window.dispatchEvent(new window.Event('pagehide'))
  await delay(330)
  assert.equal(marks.length,0,'pagehide')
  window.dispatchEvent(new window.Event('pageshow'))
  await delay(145)
  hooks.intersect(false)
  await delay(40)
  hooks.intersect(true)
  await delay(160)
  assert.equal(marks.length,0,'intersection lost and restored')
  $('chatToggle').click()
  await delay(320)
  assert.equal(marks.length,0,'task summary')
  check('ABCD',3)
  $('chatToggle').click()
  await delay(330)
  check('ABCD',2)
  assert.equal(marks.length,1)
})

test('未读卡同一时间、轮次换题，延迟标读不得确认旧详情未展示的新版本',async t=>{
  const {rows,click,update,marks,check,$}=await historyPanel(t,'history-revision')
  await click('A')
  rows[1].question={revision:'next'}
  await update()
  await delay(330)
  assert.equal(marks.length,0)
  check('ABCD',3)
  $('close').click()
})

test('旧会话标读在途时切换面板，同时间同轮次的新地址不会套用乐观已读或进入原阅读队列',async t=>{
  const {rows,click,update,marks,check,hooks,$}=await historyPanel(t,'history-pending')
  const gate=Promise.withResolvers()
  hooks.mark=()=>gate.promise
  await click('A')
  await delay(340)
  check('ABCD',2)
  rows[1].conversation.paneKey='new-A'
  rows[2].conversation.paneKey='new-B'
  await update()
  check('ABCD',3)
  assert.equal($('thread').childElementCount,0)
  assert.equal($('position').textContent,'1 / 2')
  $('nextResult').click()
  await delay(0)
  assert.equal($('title').textContent,'C')
  gate.reject(Error('旧目标失效'))
  await delay(0)
  assert.equal(marks.length,1)
  $('close').click()
})

test('右栏标读失败回滚且不反复重试，重新打开后才重试',async t=>{
  const {click,marks,check,hooks,$}=await historyPanel(t,'history-failure')
  hooks.mark=()=>{throw Error('保存失败')}
  await click('A')
  await delay(650)
  check('ABCD',3)
  assert.equal(marks.length,1)
  assert.match($('feedback').textContent,/保存失败/)
  delete hooks.mark
  await click('A')
  await delay(330)
  assert.equal(marks.length,2)
  check('ABCD',2)
})

test('原生就绪前不标读，切页后旧通知作废，延迟标读和主动刷新不更换挂载周期',async t=>{
  const {window,$,click,marks,events,hooks,check,update}=await historyPanel(t,'history-native',true)
  const data=hooks.detail
  hooks.detail=row=>({...data(row),ticket:row.id})
  hooks.signals=[]
  $('conversation').getBoundingClientRect=()=>({left:440,top:105,width:480,height:480,right:920,bottom:585})
  const notify=({ticket,cycle})=>events.get('drawer-state')({ticket,cycle,phase:'ready'})
  await click('A')
  await delay(335)
  const [first]=hooks.signals
  assert(first?.box)
  check('ABCD',3)
  notify(first)
  assert.equal($('chatState').textContent,'原生会话')
  window.dispatchEvent(new window.Event('pagehide'))
  notify(first)
  await delay(330)
  assert.equal(marks.length,0)
  window.dispatchEvent(new window.Event('pageshow'))
  await delay(125)
  const last=hooks.signals.at(-1)
  assert(last.box && last.cycle>first.cycle)
  notify(first)
  await delay(325)
  assert.equal(marks.length,0)
  notify(last)
  await delay(112)
  await update()
  check('ABCD',3)
  await delay(224)
  check('ABCD',2)
  assert.equal($('compose').hidden,true)
  await $('refresh').onclick()
  check('BCDA',2)
  assert.equal(hooks.signals.at(-1),last)
  assert.equal($('chatState').textContent,'原生会话')
  assert.equal(marks.length,1)
  $('close').click()
})

test('待处理会话在握手迟到后重新取票一次，保留草稿，不把旧消息当成确认项',async t=>{
  const {window,$,rows,hooks,events,update}=await historyPanel(t,'waiting-question',true)
  const row=rows[1]
  row.lane='needs'
  await update()
  let reads=0
  hooks.signals=[]
  hooks.detail=()=>({history:{limited:true,messages:[{role:'assistant',text:'旧问题\n- 旧选项'}]},
    ticket:++reads===1?null:'fresh'})
  hooks.probe=input=>({ready:true,drawerReady:input.waitingDrawer})
  $('conversation').getBoundingClientRect=()=>({left:440,top:105,width:480,height:480,right:920,bottom:585})
  document.querySelector('.lane.needs .card .title').click()
  await delay(30)
  assert.match($('chatState').textContent,/原会话处理/)
  assert.equal($('thread').querySelectorAll('button').length,0)
  $('reply').value='未发送'
  await window.probe()
  assert.equal(reads,1)
  assert.equal($('reply').value,'未发送')
  $('reply').value=''
  await window.probe()
  await delay(180)
  const signal=hooks.signals.find(s=>s.box)
  assert.equal(signal?.ticket,'fresh')
  events.get('drawer-state')({...signal,phase:'ready'})
  assert.equal($('chatState').textContent,'原生会话')
  assert($('thread').hidden && $('compose').hidden)
  await window.probe()
  assert.equal(reads,2)
  $('close').click()
})

test('连续校验失败后，回复框可聚焦但保持只读且禁止发送',async t=>{
  const {hooks,events,$,click,rows,update}=await historyPanel(t,'stale-tab-readonly',true)
  rows[1].conversation.agent='antigravity'
  await update()
  const history=hooks.detail
  hooks.signals=[]
  let count=0,sends=0
  hooks.detail=row=>({...history(row),ticket:'t'+ ++count,access:'a'+count})
  hooks.call=name=>{if(name==='reply') sends++}
  $('conversation').getBoundingClientRect=()=>({left:440,top:105,width:480,height:480,right:920,bottom:585})
  await click('A')
  for (const ticket of ['t1','t2']) {
    for (let i=0;i<150 && !hooks.signals.find(s=>s.ticket===ticket && s.box);i++) await delay(10)
    const signal=hooks.signals.find(s=>s.ticket===ticket && s.box)
    assert(signal)
    events.get('drawer-state')({...signal,phase:'recheck'})
    assert($('reply').readOnly && $('send').disabled && !$('compose').hidden)
  }
  assert.match($('chatState').textContent,/会话已变更，请重新打开详情/)
  $('reply').focus()
  assert.equal(document.activeElement,$('reply'))
  assert($('reply').matches(':focus') && $('reply').readOnly)
  await delay(400)
  assert.equal(count,2)
  assert.equal(sends,0)
  $('close').click()
})

test('同一会话切换 Agent 并重新授权后可编辑，刷新保留草稿，换窗格不带入',async t=>{
  const {hooks,$,click,rows,update,window}=await historyPanel(t,'switched-draft')
  const row=rows[1],history=hooks.detail
  let sends=0
  const grants=[]
  hooks.call=name=>{if(name==='reply') sends++}
  hooks.detail=r=>{grants.push(r.conversation.agent);return {...history(r),access:'access'+grants.length}}
  row.conversation.agent='codex'
  await update()
  await click('A')
  const original=conversationKey(row)
  row.conversation.agent='antigravity'
  assert.equal(conversationKey(row),original)
  await update()
  await delay(25)
  assert.deepEqual(grants,['codex','antigravity'])
  const editor=$('reply')
  assert(!editor.readOnly && !editor.disabled && !$('compose').hidden)
  editor.focus()
  editor.setRangeText('只在测试内保留的草稿',0,0,'end')
  editor.dispatchEvent(new window.Event('input'))
  assert(!$('send').disabled)
  await update()
  await $('refresh').onclick()
  assert.equal(editor.value,'只在测试内保留的草稿')
  assert(!editor.readOnly && !$('send').disabled)
  $('close').click()
  await click('A')
  assert.equal(editor.value,'只在测试内保留的草稿')
  assert(!editor.readOnly && !$('send').disabled)
  row.conversation.paneKey='new-pane'
  assert.notEqual(conversationKey(row),original)
  await update()
  assert.equal(editor.value,'')
  assert(editor.readOnly && $('send').disabled && $('compose').hidden)
  await click('A')
  assert.equal(editor.value,'')
  assert.equal(sends,0)
  $('close').click()
})

const refusedChat={history:{error:'identity',messages:[]},readOnly:true,verification:'ambiguous'}

test('校验失败只强刷一次，同版授权恢复后不代发，持续失败保留原因',async t=>{
  const {hooks,click,$,update}=await historyPanel(t,'verify-retry')
  let reads=0,refreshes=0,sends=0
  hooks.call=(name,input)=>{
    if (name==='snapshot' && input.refresh) refreshes++
    if (name==='reply') sends++
  }
  hooks.detail=()=>++reads===2 ? {history:{messages:[]},access:'fresh'} : refusedChat
  await click('A')
  assert($('reply').readOnly)
  assert.match($('chatState').textContent,/重新核对/)
  await delay(450)
  assert(!$('reply').readOnly)
  assert.equal(refreshes,1)
  await click('B')
  await delay(750)
  await update()
  assert($('reply').readOnly && $('send').disabled)
  assert.match($('chatState').textContent,/多个会话位置/)
  assert.deepEqual([reads,refreshes,sends],[4,2,0])
  $('close').click()
})

test('重试期间切卡或关闭，迟到的详情不能恢复旧输入或发送',async t=>{
  const {hooks,click,$}=await historyPanel(t,'verify-cancel')
  let sends=0
  hooks.call=name=>{if(name==='reply') sends++}
  for (const close of [false,true]) {
    const gate=Promise.withResolvers(),started=Promise.withResolvers()
    let reads=0
    hooks.detail=row=>{
      if (row.title==='B') return {history:{messages:[]},access:'B'}
      if (++reads===1) return refusedChat
      started.resolve()
      return gate.promise
    }
    await click('A')
    await started.promise
    if (close) $('close').click()
    else await click('B')
    gate.resolve({history:{messages:[]},access:'A'})
    await delay(20)
    if (close) assert($('drawer').hidden)
    else assert.equal($('title').textContent,'B')
  }
  assert.equal(sends,0)
})

test('刷新换题后保持锁定，旧草稿不传给新问题',async t=>{
  const {hooks,rows,click,$,window}=await historyPanel(t,'verify-question')
  let reads=0,sends=0
  hooks.call=name=>{if(name==='reply') sends++}
  hooks.detail=()=>++reads===2 ? refusedChat : {history:{messages:[]},access:'ok'}
  await click('A')
  $('reply').value='旧回复'
  $('reply').dispatchEvent(new window.Event('input'))
  await click('A')
  assert.equal($('reply').value,'旧回复')
  rows[1].question={revision:'different'}
  await delay(450)
  assert.equal(reads,2)
  assert($('reply').readOnly && $('send').disabled)
  assert.match($('chatState').textContent,/问题已变化/)
  await click('A')
  assert.equal($('reply').value,'')
  assert.equal(sends,0)
  $('close').click()
})

test('原生授权持续拒绝只换一次票，不循环，不重发',async t=>{
  const {hooks,click,$,update}=await historyPanel(t,'verify-grant',true)
  let reads=0,prepares=0,sends=0
  hooks.signals=[]
  hooks.call=name=>{if(name==='reply') sends++}
  hooks.prepare=()=>{prepares++;return false}
  hooks.detail=()=>({history:{messages:[]},ticket:'ticket'+ ++reads,access:'access'+reads})
  $('conversation').getBoundingClientRect=()=>({left:440,top:105,width:480,height:480,right:920,bottom:585})
  await click('A')
  await delay(950)
  await update()
  assert.deepEqual([reads,prepares,sends],[2,2,0])
  assert.match($('chatState').textContent,/未获得回复授权/)
  assert($('send').disabled && $('reply').readOnly)
  $('close').click()
})

test('等待后台快照结束再强刷，强刷失败不读取旧快照授权',async t=>{
  const {hooks,click,$,update}=await historyPanel(t,'verify-busy')
  let reads=0,forced=0
  const gate=Promise.withResolvers()
  hooks.detail=()=>{reads++;return refusedChat}
  hooks.call=(name,input)=>{if (name==='snapshot' && input.refresh) forced++}
  await click('A')
  hooks.snapshot=()=>gate.promise
  const pending=update()
  await delay(400)
  assert.deepEqual([reads,forced],[1,0])
  hooks.snapshot=()=>{throw Error('internal details')}
  gate.resolve()
  await pending
  await delay(60)
  assert.deepEqual([reads,forced],[1,1])
  assert.match($('chatState').textContent,/看板刷新失败/)
  assert($('send').disabled && $('reply').readOnly)
  $('close').click()
})

test('中文界面主对话卡片与右栏标题统一带 Bot 前缀，底部元数据不变且不误改非主对话',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[
    {id:'local/agent/opc',host:'local',lane:'done',at:now,source:'bot',botId:'opc',owner:'OPC 经营看板',title:'主对话',home:true},
    {id:'local/agent/yg',host:'local',lane:'done',at:now-1,source:'bot',botId:'yg',owner:'余光',title:'【余光】-主对话',home:true},
    {id:'local/agent/empty',host:'local',lane:'done',at:now-2,source:'bot',botId:'empty',owner:'   ',title:'主对话',home:true},
    {id:'local/agent/normal',host:'local',lane:'done',at:now-3,source:'bot',botId:'opc',owner:'OPC 经营看板',title:'整理周报'},
    {id:'local/agent/proj',host:'local',lane:'done',at:now-4,source:'project',owner:'看板项目',title:'主对话'}
  ]
  const events=new Map()
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows,at:now,problems:[]},{})
      if (name==='detail') {
        const row=rows.find(r=>r.id===input.id)
        return {at:row.at,lane:row.lane,roundId:row.roundId??null,revision:null,choices:[],receipts:{}}
      }
      if (name==='mark') return true
    }
  }}
  await import('./board.js?zh-home-title')
  await delay(0)
  const $=id=>document.getElementById(id)
  const cardById=id=>document.querySelector(`.card[data-row-id="${id}"]`)
  assert.equal(cardById('local/agent/opc').querySelector('.title').textContent,'【OPC 经营看板】-主对话')
  assert.equal(cardById('local/agent/opc').querySelector('.host').textContent,'本机')
  assert.equal(cardById('local/agent/opc').querySelector('.owner').textContent,'OPC 经营看板')
  assert.equal(cardById('local/agent/yg').querySelector('.title').textContent,'【余光】-主对话')
  assert.equal(cardById('local/agent/empty').querySelector('.title').textContent,'主对话')
  assert.equal(cardById('local/agent/normal').querySelector('.title').textContent,'整理周报')
  assert.equal(cardById('local/agent/proj').querySelector('.title').textContent,'主对话')

  cardById('local/agent/opc').querySelector('.title').click()
  for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
  assert.equal($('title').textContent,'【OPC 经营看板】-主对话')
  assert.equal($('meta').textContent,'本机 · OPC 经营看板')
  await events.get('updated')()
  assert.equal($('title').textContent,'【OPC 经营看板】-主对话')
  $('close').click()
})

test('点击设置条与诊断信息标题不会关闭右栏、清空草稿或批复选项，Escape 多焦点回焦且迟到探针不触发重载',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[{
    id:'local/item/r1',host:'local',lane:'needs',at:now,source:'bot',botId:'bot1',owner:'Bot1',
    title:'请审批方案',canReply:true,session:'s1',number:101,
    question:{revision:'rev1',event:'e1',available:true,choices:[{question:'是否同意',multi:true,replies:[{label:'同意'},{label:'暂缓'}]}]}
  }]
  let rail={
    version:'1.4.329',electron:'45.8.2',state:'recorded-installed',hash:'H1',appAsarHash:'ASAR',
    active:true,qualified:true,scope:'auto-heal-mac',generation:3,lastRevokedGeneration:1,
    consentPersisted:true,activeInstallEventId:'e'.repeat(32),activeInstallClosed:false,lastTxId:'t'.repeat(32),
    installEventId:'e'.repeat(32),bridgeGen:'0123456789ab',
    capabilities:{navigationBridge:true,ownerWindow:true,readSync:true,nativePicker:true,nativeChatProbe:1,nativeChatEmbed:true,nativeQuestionCard:true}
  }
  const events=new Map()
  const railCalls=[]
  let probeGate=null,marks=0
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return {...summary({hosts:[host],rows,at:now,problems:[]},{}),rail}
      if (name==='detail') return {
        at:now,lane:'needs',roundId:null,revision:'rev1',event:'e1',available:true,
        choices:rows[0].question.choices,receipts:{},access:'ok'
      }
      if (name==='mark') { marks++; return true }
      if (name==='probeBridge') {
        if (probeGate) return probeGate.promise
        return {ready:true,reloadEvent:null}
      }
      if (name==='railChange') {
        railCalls.push(input)
        rail={...rail,scope:'revoked',generation:4}
        return {...rail,outcome:'ok',changed:true}
      }
      return true
    }
  }}
  await import('./board.js?m4-rail-bubble')
  await delay(0)
  const $=id=>document.getElementById(id)
  document.querySelector('.card[data-row-id="local/item/r1"] .title').click()
  // Item 14: Wait until detail AND choice buttons actually finish rendering!
  for (let i=0;i<200 && $('choices').querySelectorAll('button.option').length===0;i++) await delay(5)
  assert.ok(!$('drawer').hidden)
  const choiceBtn=$('choices').querySelector('button.option')
  assert.ok(choiceBtn)
  choiceBtn.onclick({isTrusted:true})
  assert.equal(choiceBtn.getAttribute('aria-pressed'),'true')
  assert.equal(choiceBtn.querySelector('b').textContent,'✓')
  $('reply').value='保留这份草稿'
  $('reply').dispatchEvent(new window.Event('input'))

  // Open #railOffer, click real <summary>, #railNote, #railSummary, AND toggle #railAutoToggle!
  $('railToggle').click()
  assert.ok(!$('railOffer').hidden)
  $('railDiag').querySelector('summary').click()
  $('railNote').click()
  $('railSummary').click()
  $('railAutoToggle').checked=false
  $('railAutoToggle').onchange()
  await delay(10)
  assert.equal(railCalls.at(-1)?.action,'disable-auto')
  assert.ok(!$('drawer').hidden)
  assert.equal($('reply').value,'保留这份草稿')
  assert.equal(choiceBtn.getAttribute('aria-pressed'),'true')
  assert.equal(marks,0)

  // Close button inside #railOffer closes only #railOffer, keeps #drawer + draft + picked choice!
  $('railClose').click()
  assert.ok($('railOffer').hidden && !$('drawer').hidden)
  assert.equal($('reply').value,'保留这份草稿')
  assert.equal(choiceBtn.getAttribute('aria-pressed'),'true')
  assert.equal(document.activeElement,$('railToggle'))

  // Escape from multiple focus points (<summary>, #railAutoToggle, #railClose) closes only #railOffer!
  for (const target of [$('railDiag').querySelector('summary'),$('railAutoToggle'),$('railClose')]) {
    $('railToggle').click()
    assert.ok(!$('railOffer').hidden)
    target.focus()
    target.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
    assert.ok($('railOffer').hidden)
    assert.ok(!$('drawer').hidden)
    assert.equal($('reply').value,'保留这份草稿')
    assert.equal(choiceBtn.getAttribute('aria-pressed'),'true')
    assert.equal(document.activeElement,$('railToggle'))
  }

  // Item 11: Stale probeBridge response arriving AFTER rail-progress pushed a new installEventId
  // WITHOUT firing updated (board.rail is still old!) MUST be discarded cleanly (no reload banner)!
  probeGate=Promise.withResolvers()
  const probingPushOnly=window.probe()
  events.get('rail-progress')({...rail,installEventId:'d'.repeat(32),activeInstallEventId:'d'.repeat(32),bridgeGen:'fedcba987654',seq:10})
  probeGate.resolve({ready:false,reloadEvent:'e'.repeat(32)})
  probeGate=null
  await probingPushOnly
  assert.ok($('railResult').hidden)

  // Item 11: Stale probeBridge response arriving AFTER updated switched installEventId is also discarded!
  probeGate=Promise.withResolvers()
  const probing=window.probe()
  rail={...rail,installEventId:'f'.repeat(32),activeInstallEventId:'f'.repeat(32),bridgeGen:'abcdef012345',seq:11}
  await events.get('updated')()
  probeGate.resolve({ready:false,reloadEvent:'d'.repeat(32)})
  probeGate=null
  await probing
  assert.ok($('railResult').hidden)

  // Item 14: Uncommitted choice selection protects against reload even after clearing text draft!
  $('reply').value=''
  $('reply').dispatchEvent(new window.Event('input'))
  probeGate=Promise.withResolvers()
  const validProbe=window.probe()
  probeGate.resolve({ready:false,reloadEvent:'f'.repeat(32)})
  probeGate=null
  await validProbe
  assert.ok(!$('railResult').hidden)
  document.hasFocus=()=>true
  await $('reloadWindow').onclick({isTrusted:true})
  assert.match($('reloadHint').textContent,/未发送的回复或选项/)
  $('close').click()
})
