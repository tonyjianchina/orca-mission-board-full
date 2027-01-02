import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,cpSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {JSDOM} from 'jsdom'
import {summary,conversationKey} from '../model.mjs'

function setupPanel(t) {
  const {window} = new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'),{pretendToBeVisual:true})
  const {document,Option} = window
  const frames = new Set()
  const origRaf = window.requestAnimationFrame?.bind(window)
  const origCaf = window.cancelAnimationFrame?.bind(window)
  if (origRaf && origCaf) {
    window.requestAnimationFrame = fn=>{
      const id = origRaf(ts=>{ frames.delete(id); fn(ts) })
      frames.add(id)
      return id
    }
    window.cancelAnimationFrame = id=>{
      frames.delete(id)
      origCaf(id)
    }
  }
  const matchMedia = ()=>({matches:false,addEventListener(){}})
  class ResizeObserver { observe() {} disconnect() {} }
  window.ResizeObserver = ResizeObserver
  // Intentionally do NOT attach requestAnimationFrame/cancelAnimationFrame to globalThis.
  Object.assign(globalThis,{window,document,Option,matchMedia,ResizeObserver})
  t.mock.method(globalThis,'setInterval',fn=>{if(fn.name==='probeBridge') window.probe=fn})
  t.after(()=>{
    for (const id of [...frames]) window.cancelAnimationFrame(id)
    frames.clear()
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
  const detail = {at:row.at,revision:null,lane:row.lane,target:'session',access:'mock-access',choices:[],receipts:{},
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
  const mutations=[]
  const observer=new window.MutationObserver(records=>mutations.push(...records))
  observer.observe($('feedback'),{childList:true,characterData:true,subtree:true})
  await refresh()
  observer.disconnect()
  assert.equal(mutations.length,0,'same stale notice and review label must not rewrite feedback')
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
          access:'mock-access',choices:[{question:'有效期？',replies:[]}],receipts:{}}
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
        access:'mock-access',choices,available:true,receipts:{}}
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
        at:now,conversationKey:input.conversationKey,lane:'needs',roundId:null,revision:'rev1',event:'e1',available:true,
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

test('缺少授权 access 时所有提交入口均禁用且零发送',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const session='10000000-0000-4000-8000-000000000010'
  const row={id:'local/item/no-access',host:host.id,lane:'needs',at:Date.now(),title:'缺授权事项',number:10,
    source:'bot',botId:'bot-a',owner:'看板 Bot',canReply:true,session,jump:{kind:'chat',bot:'bot-a',session},
    question:{revision:'rev-1',event:'evt-1'}}
  const events=new Map(),sends=[]
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows:[row],at:Date.now(),problems:[]},{})
      if (name==='detail') return {at:row.at,conversationKey:input.conversationKey,lane:row.lane,revision:'rev-1',event:'evt-1',available:true,
        access:null,history:{messages:[{role:'assistant',text:'请确认'}]},
        choices:[{question:'继续？',multi:false,replies:[{label:'继续'},{label:'取消'}]}],receipts:{}}
      if (name==='reply') { sends.push(input); return '原会话已接收' }
    }
  }}
  await import('./board.js?no-access-guard')
  await delay(0)
  const $=id=>document.getElementById(id)
  $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:540,right:460,bottom:540})
  document.querySelector('.card .title').click()
  for (let i=0;i<200 && !$('choices').querySelector('.option');i++) await delay(5)
  const opt=$('choices').querySelector('.option')
  assert.equal(opt.disabled,true)
  assert.equal($('approvalTitle').textContent,'事项 #10 · 仅查看核对')
  assert.equal($('approvalHint').textContent,'只读核对，请在原会话处理')
  opt.onclick({isTrusted:true})
  $('reply').value='尝试发送'
  $('reply').oninput()
  assert.equal($('send').disabled,true)
  $('send').onclick({isTrusted:true})
  $('reply').onkeydown({isTrusted:true,key:'Enter',preventDefault(){}})
  assert.deepEqual(sends,[])
  $('close').click()
})

test('会话底部停靠批复卡：展开、收起胶囊、切卡重置、保留 owner、详情归位与混合题多选语义',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[
    {id:'local/item/a',host:host.id,lane:'needs',at:now,title:'事项 A',number:42,source:'bot',botId:'b1',owner:'大管家',
      canReply:true,session:'s-a',jump:{kind:'chat',bot:'b1',session:'s-a'},question:{revision:'ra',event:'ea'}},
    {id:'local/item/b',host:host.id,lane:'needs',at:now-1,title:'事项 B',number:43,source:'bot',botId:'b1',owner:'大管家',
      canReply:true,session:'s-b',jump:{kind:'chat',bot:'b1',session:'s-b'},question:{revision:'rb',event:'eb'}}
  ]
  const details={
    'local/item/a':{
      at:now,lane:'needs',revision:'ra',event:'ea',available:true,access:'acc-a',
      history:{messages:[{role:'assistant',text:'背景说明'}]},
      choices:[
        {question:'补充文字原因',multi:false,replies:[]},
        {question:'选择处理项',multi:true,replies:[{label:'关模拟器'},{label:'留网关'}]}
      ],
      receipts:{}
    },
    'local/item/b':{
      at:now-1,lane:'needs',revision:'rb',event:'eb',available:true,access:'acc-b',
      history:{messages:[{role:'assistant',text:'另一事项'}]},
      choices:[{question:'是否发布？',multi:false,replies:[{label:'发布'},{label:'暂缓'}]}],
      receipts:{}
    }
  }
  const events=new Map(),sends=[]
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},{})
      if (name==='detail') return {...details[input.id],conversationKey:input.conversationKey,receipts:{...details[input.id].receipts}}
      if (name==='reply') { sends.push(input); return '原会话已接收' }
    }
  }}
  await import('./board.js?dock-lifecycle-d')
  await delay(0)
  const $=id=>document.getElementById(id)
  $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})
  const openById=async id=>{
    document.querySelector(`.card[data-row-id="${id}"] .title`).click()
    for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
    await delay(10)
  }

  // Open A: mixed [text-only Q0 + multi Q1] -> header must say 勾选后提交 (NOT 选项直接发送!)
  await openById('local/item/a')
  assert.equal($('askCard').parentElement,$('approvalBody'))
  assert.equal($('approvalCard').hidden,false)
  assert.equal($('approvalTitle').textContent,'事项 #42 · 勾选后提交')
  assert.equal($('meta').textContent,'本机 · 大管家 · #42')
  // Clicking Q1 option toggles check mark without sending
  const q1Opt=$('choices').querySelectorAll('.decision')[1].querySelector('.option')
  q1Opt.onclick({isTrusted:true})
  assert.equal(sends.length,0)
  assert.equal(q1Opt.getAttribute('aria-pressed'),'true')
  assert.equal(q1Opt.querySelector('b').textContent,'✓')

  // Collapse A -> switch to Task Details -> Back to chat: stays collapsed
  $('approvalCollapse').click()
  assert.equal($('approvalCard').hidden,true)
  assert.equal($('approvalPill').hidden,false)
  $('chatToggle').click()
  assert.equal($('askCard').parentElement,$('askSlot'))
  assert.equal($('approvalDock').hidden,true)
  $('chatToggle').click()
  assert.equal($('approvalCard').hidden,true)
  assert.equal($('approvalPill').hidden,false)

  // Switch A -> B -> A: resets collapse preference so A opens expanded again
  await openById('local/item/b')
  assert.equal($('approvalCard').hidden,false)
  assert.equal($('approvalTitle').textContent,'事项 #43 · 选项直接发送')
  await openById('local/item/a')
  assert.equal($('approvalCard').hidden,false)

  // Submit Q1 explicitly -> 1 reply with choice.index===1, then Q0 text-only remains -> light-text header
  const q1Opt2=$('choices').querySelectorAll('.decision')[1].querySelector('.option')
  q1Opt2.onclick({isTrusted:true})
  const q1Submit=$('choices').querySelectorAll('.decision')[1].querySelector('.submit-picks')
  q1Submit.onclick({isTrusted:true})
  await delay(20)
  assert.equal(sends.length,1)
  assert.deepEqual(sends[0].choice,{index:1,picks:[0]})
  assert.equal($('approvalTitle').textContent,'事项 #42 · 请文字回复')
  $('close').click()
})

test('P1-2 真实双并发两种完成顺序、A→B→A 先读后结算再回包、关闭重开、仅详情 accepted、占位空对象与延迟推送交叉',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[
    {id:'local/item/f1',host:host.id,lane:'needs',at:now,title:'并发一',number:51,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'sf1',jump:{kind:'chat',bot:'b1',session:'sf1'},question:{revision:'rf1',event:'ef1'}},
    {id:'local/item/f2',host:host.id,lane:'needs',at:now-1,title:'并发二',number:52,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'sf2',jump:{kind:'chat',bot:'b1',session:'sf2'},question:{revision:'rf2',event:'ef2'}},
    {id:'local/item/f3',host:host.id,lane:'needs',at:now-2,title:'撤回测试',number:53,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'sf3',jump:{kind:'chat',bot:'b1',session:'sf3'},question:{revision:'rf3',event:'ef3'}},
    {id:'local/item/f4',host:host.id,lane:'needs',at:now-3,title:'详情确认',number:54,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'sf4',jump:{kind:'chat',bot:'b1',session:'sf4'},question:{revision:'rf4',event:'ef4'}},
    {id:'local/item/f5',host:host.id,lane:'needs',at:now-4,title:'分组推送',number:55,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'sf5',jump:{kind:'chat',bot:'b1',session:'sf5'},question:{revision:'rf5',event:'ef5'}}
  ]
  const gates={
    f1:Promise.withResolvers(),
    f2:Promise.withResolvers(),
    f3:Promise.withResolvers(),
    f5:Promise.withResolvers()
  }
  let detailOverrides={}
  let detailGate=null
  const serverReceipts={f1:{},f2:{},f3:{},f4:{'0':'accepted'},f5:{}}
  const events=new Map(),sends=[]
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},{})
      if (name==='detail') {
        const k=input.id.split('/').pop()
        const r=rows.find(row=>row.id===input.id)
        if (detailGate && k==='f3') {
          const g=detailGate
          detailGate=null
          await g.promise
        }
        const choices = k==='f5'
          ? [{question:'题一',multi:false,replies:[{label:'甲'},{label:'乙'}]},{question:'题二',multi:false,replies:[{label:'丙'},{label:'丁'}]}]
          : [{question:'选哪个？',multi:false,replies:[{label:'一'},{label:'二'}]}]
        const base={at:r.at,conversationKey:input.conversationKey,lane:'needs',revision:'r'+k,event:'e'+k,available:true,access:'acc-'+k,
          history:{messages:[{role:'assistant',text:'msg '+k}]},choices,receipts:{...serverReceipts[k]}}
        return {...base,...(detailOverrides[k] || {})}
      }
      if (name==='reply') {
        const k=input.id.split('/').pop()
        sends.push({k,input})
        return gates[k].promise
      }
    }
  }}
  await import('./board.js?concurrent-receipts-f-v2')
  await delay(0)
  const $=id=>document.getElementById(id)
  $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})
  const openById=async id=>{
    document.querySelector(`.card[data-row-id="${id}"] .title`).click()
    for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
    await delay(10)
  }

  // 1. True two-in-flight concurrency: start F1, then start F2 BEFORE F1 finishes!
  // Order A: F2 finishes FIRST while F1 is still in flight -> F1 stays locked & F2 confirmed; then complete F1.
  await openById('local/item/f1')
  $('choices').querySelector('.option').onclick({isTrusted:true})
  assert.equal($('choices').querySelector('.option').disabled,true)

  await openById('local/item/f2')
  assert.equal($('choices').querySelector('.option').disabled,false,'F2 is not blocked by F1')
  $('choices').querySelector('.option').onclick({isTrusted:true})
  assert.equal($('choices').querySelector('.option').disabled,true)
  assert.equal(sends.length,2,'both F1 and F2 are simultaneously in flight')

  gates.f2.resolve('原会话已接收')
  await delay(20)
  assert.equal($('approvalDock').hidden,true,'F2 confirmed hides F2 dock')
  await openById('local/item/f1')
  assert.equal($('choices').querySelector('.option').disabled,true,'F1 MUST stay disabled while still in flight')
  gates.f1.resolve('原会话已接收')
  await delay(20)
  assert.equal($('approvalDock').hidden,true,'F1 confirmed after F2 hides F1 dock')

  // Order B: Re-verify stale empty reload & late unknown push cannot downgrade F1 or F2,
  // and verify opposite completion order (F1b finishes FIRST while F2b is still in flight) with draft isolation!
  await openById('local/item/f1')
  assert.equal($('approvalDock').hidden,true)
  events.get('reply-state')({id:'local/item/f1',at:now,roundId:null,conversationKey:conversationKey(rows[0]),revision:'rf1',key:'0',status:'unknown'})
  assert.equal($('approvalDock').hidden,true)

  // Start Order B pair on fresh revisions of f1 & f2: F1 finishes BEFORE F2 while F2 stays in flight
  rows[0].at = now + 10
  rows[0].question = {revision:'rf1b',event:'ef1b'}
  rows[1].at = now + 11
  rows[1].question = {revision:'rf2b',event:'ef2b'}
  detailOverrides.f1 = {revision:'rf1b',event:'ef1b'}
  detailOverrides.f2 = {revision:'rf2b',event:'ef2b'}
  gates.f1 = Promise.withResolvers()
  gates.f2 = Promise.withResolvers()
  await events.get('updated')()
  await openById('local/item/f1')
  $('choices').querySelector('.option').onclick({isTrusted:true})
  await openById('local/item/f2')
  $('choices').querySelector('.option').onclick({isTrusted:true})
  $('reply').value='F2b 草稿'
  $('reply').oninput()
  gates.f1.resolve('原会话已接收')
  await delay(20)
  assert.equal($('reply').value,'F2b 草稿','F1b completing first must not touch F2b draft')
  assert.equal($('choices').querySelector('.option').disabled,true,'F2b stays locked while still in flight')
  gates.f2.resolve('原会话已接收')
  await delay(20)
  assert.equal($('approvalDock').hidden,true,'F2b confirmed after F1b')
  delete detailOverrides.f1
  delete detailOverrides.f2

  // 2. A -> B -> A + read-before-settle-returns-after-settle + close/reopen + non-authoritative placeholder reads
  await openById('local/item/f3')
  $('choices').querySelector('.option').onclick({isTrusted:true})
  // Mid-flight unknown arrives for F3
  events.get('reply-state')({id:'local/item/f3',at:now-2,roundId:null,conversationKey:conversationKey(rows[2]),revision:'rf3',key:'0',status:'unknown'})
  // Switch A(f3) -> B(f2) -> A(f3), starting detail reload BEFORE f3 settles!
  await openById('local/item/f2')
  const staleReadGate=Promise.withResolvers()
  detailGate=staleReadGate
  document.querySelector('.card[data-row-id="local/item/f3"] .title').click()
  await delay(10)
  // Now f3 rejects with pre-send authorize revocation while staleReadGate is still pending
  gates.f3.reject(new Error('会话标识已变化，请刷新'))
  await delay(20)
  // Resolve stale empty read initiated BEFORE settlement -> MUST NOT clear unknown lock!
  staleReadGate.resolve()
  for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
  await delay(10)
  assert.equal($('choices').querySelector('.option').disabled,true,'pre-settlement empty read must NOT unlock after A->B->A')

  // Close & reopen with non-authoritative placeholder empty reads (readOnly, missing access, missing receipts, canReply=false)
  $('close').click()
  for (const bad of [
    {readOnly:true,access:'acc-f3',receipts:{}},
    {readOnly:false,access:null,receipts:{}},
    {readOnly:false,access:'acc-f3',receipts:undefined}
  ]) {
    detailOverrides.f3=bad
    await openById('local/item/f3')
    assert.equal($('choices').querySelector('.option').disabled,true,'non-authoritative read must NOT clear revocation')
    $('close').click()
  }
  // Worker placeholder empty object when row.canReply=false must NOT consume the revocation
  detailOverrides.f3={}
  rows[2].canReply=false
  await events.get('updated')()
  await openById('local/item/f3')
  assert.equal($('choices').querySelector('.option').disabled,true,'canReply=false placeholder {} must NOT clear revocation')
  assert.match($('approvalTitle').textContent,/送达待核对/,'unknown lock remains intact after canReply=false placeholder read')
  $('close').click()

  // Fresh authoritative read after settlement with canReply=true -> consumes revocation and unlocks!
  rows[2].canReply=true
  await events.get('updated')()
  await openById('local/item/f3')
  assert.equal($('choices').querySelector('.option').disabled,false,'fresh authoritative empty read unlocks revoked pre-reservation')

  // 3. Detail-only accepted survives A -> B -> A even when subsequent detail returns stale empty receipts
  await openById('local/item/f4')
  assert.equal($('approvalDock').hidden,true,'detail-only accepted hides dock')
  serverReceipts.f4={}
  await openById('local/item/f3')
  await openById('local/item/f4')
  assert.equal($('approvalDock').hidden,true,'detail-only accepted must survive switch and stale empty reload')

  // 4. Grouped + manual & delayed reply-state push arriving while viewing another card
  await openById('local/item/f5')
  const f5Decisions=$('choices').querySelectorAll('.decision')
  f5Decisions[0].querySelector('.option').onclick({isTrusted:true})
  f5Decisions[1].querySelector('.option').onclick({isTrusted:true})
  $('submitAll').onclick({isTrusted:true})
  // Switch away to F3 while F5 is in flight; delayed reply-state push for F5 arrives while viewing F3!
  await openById('local/item/f3')
  events.get('reply-state')({id:'local/item/f5',at:now-4,roundId:null,conversationKey:conversationKey(rows[4]),revision:'rf5',receipts:{'0':'accepted','1':'accepted'}})
  gates.f5.resolve('原会话已接收 2 项答复')
  await delay(20)
  await openById('local/item/f5')
  assert.equal($('approvalDock').hidden,true,'grouped confirmation persisted across switch')
  // Delayed manual unknown push on F5 cannot reopen or override accepted
  events.get('reply-state')({id:'local/item/f5',at:now-4,roundId:null,conversationKey:conversationKey(rows[4]),revision:'rf5',key:'manual',status:'accepted'})
  assert.equal($('approvalDock').hidden,true)
  $('close').click()
})

test('P1-3 中英文发送前目的地校验拒绝恢复、同会话忙碌不锁他卡、超时仍保守锁定',async t=>{
  for (const lang of ['zh-CN','en-US']) {
    const dir=mkdtempSync(join(tmpdir(),'mb-p13-'+lang+'-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    cpSync(new URL('.',import.meta.url),dir,{recursive:true,filter:src=>!src.endsWith('.test.mjs')})
    writeFileSync(join(dir,'package.json'),'{"type":"module"}\n')
    const window=setupPanel(t)
    const host={id:'local',name:lang==='en-US'?'Local':'本机'}
    const now=Date.now()
    const rows=[
      {id:'local/item/c1',host:host.id,lane:'needs',at:now,title:'Card 1',number:81,source:'bot',botId:'b1',owner:'Bot',
        canReply:true,session:'shared-sess',jump:{kind:'chat',bot:'b1',session:'shared-sess'},question:{revision:'rc1',event:'ec1'}},
      {id:'local/item/c2',host:host.id,lane:'needs',at:now-1,title:'Card 2',number:82,source:'bot',botId:'b1',owner:'Bot',
        canReply:true,session:'shared-sess',jump:{kind:'chat',bot:'b1',session:'shared-sess'},question:{revision:'rc2',event:'ec2'}}
    ]
    let nextReplyErr=null
    const events=new Map()
    window.orca={locale:lang,plugin:{
      on:(name,fn)=>events.set(name,fn),
      async request(name,input) {
        if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},{})
        if (name==='detail') {
          const r=rows.find(x=>x.id===input.id)
          return {at:r.at,conversationKey:input.conversationKey,lane:'needs',revision:r.question.revision,event:r.question.event,
            available:true,access:'acc-'+r.number,history:{messages:[{role:'assistant',text:'hello'}]},
            choices:[{question:'Proceed?',multi:false,replies:[{label:'Yes'},{label:'No'}]}],receipts:{}}
        }
        if (name==='reply') {
          if (nextReplyErr) throw new Error(nextReplyErr)
          return '原会话已接收'
        }
      }
    }}
    await import(pathToFileURL(join(dir,'board.js')).href)
    await delay(0)
    const $=id=>document.getElementById(id)
    $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})
    const openById=async id=>{
      document.querySelector(`.card[data-row-id="${id}"] .title`).click()
      for (let i=0;i<200 && (['正在读取…','Loading…'].includes($('context').textContent) || !$('choices').querySelector('.option'));i++) await delay(5)
      await delay(10)
    }

    // 1. checkDestination ambiguous pre-send rejection -> recovers on fresh authoritative reload!
    await openById('local/item/c1')
    nextReplyErr = lang==='en-US'
      ? 'More than one matching chat. Check the original conversation.'
      : '会话不唯一，送达待核对，请查看原会话'
    $('choices').querySelector('.option').onclick({isTrusted:true})
    await delay(20)
    assert.equal($('choices').querySelector('.option').disabled,true,lang+': temporarily disabled after pre-send rejection')
    // Destination recovers -> fresh authoritative reload unlocks manual action!
    nextReplyErr=null
    await openById('local/item/c1')
    assert.equal($('choices').querySelector('.option').disabled,false,lang+': unlocked after destination recovery & authoritative reload')

    // 2. Same-session busy rejection -> feedback only, NO synthetic failed receipt, does NOT lock C2 or sibling C1!
    await openById('local/item/c2')
    nextReplyErr = lang==='en-US'
      ? 'A reply or model change is in progress. Try again shortly.'
      : '当前会话正在发送或切换模型，请稍后重试'
    $('choices').querySelector('.option').onclick({isTrusted:true})
    await delay(20)
    assert.equal($('choices').querySelector('.option').disabled,false,lang+': same-session busy must NOT lock unsent card with local failed')
    assert.match($('feedback').textContent,lang==='en-US'?/in progress/i:/正在发送或切换模型/)
    await openById('local/item/c1')
    assert.equal($('choices').querySelector('.option').disabled,false,lang+': sibling unsent card on same session remains unlocked')
    await openById('local/item/c2')

    // 3. Timeout / delivery-unconfirmed -> stays conservatively locked even after authoritative empty reload
    nextReplyErr='Request timed out'
    $('choices').querySelector('.option').onclick({isTrusted:true})
    await delay(20)
    nextReplyErr=null
    await openById('local/item/c2')
    assert.equal($('choices').querySelector('.option').disabled,true,lang+': timeout MUST stay locked even after authoritative reload')
    assert.match($('approvalTitle').textContent,lang==='en-US'?/Check delivery/:/送达待核对/)
    $('close').click()
  }
})

test('P2-H 同题同版显式重读保留折叠偏好与有效勾选，换题重读清理',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const row={id:'local/item/h1',host:host.id,lane:'needs',at:now,title:'重读测试',number:91,source:'bot',botId:'b1',owner:'Bot',
    canReply:true,session:'sh1',jump:{kind:'chat',bot:'b1',session:'sh1'},question:{revision:'rh1',event:'eh1'}}
  let curEvent='eh1',curRev='rh1'
  const events=new Map()
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows:[row],at:Date.now(),problems:[]},{})
      if (name==='detail') return {at:row.at,conversationKey:input.conversationKey,lane:'needs',revision:curRev,event:curEvent,
        available:true,access:'acc-'+row.at,history:{messages:[{role:'assistant',text:'选一下'}]},
        choices:[{question:'多选题',multi:true,replies:[{label:'甲'},{label:'乙'}]}],receipts:{}}
    }
  }}
  await import('./board.js?p2-h-reload-preserve')
  await delay(0)
  const $=id=>document.getElementById(id)
  $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})
  document.querySelector('.card .title').click()
  for (let i=0;i<200 && !$('choices').querySelector('.option');i++) await delay(5)

  // Check option 0 and collapse Dock
  $('choices').querySelector('.option').onclick({isTrusted:true})
  assert.equal($('choices').querySelector('.option').getAttribute('aria-pressed'),'true')
  $('approvalCollapse').click()
  assert.equal($('approvalPill').hidden,false)

  // Same question, same revision, only row.at bumps -> explicit .review reload preserves collapse AND picks!
  row.at++
  await events.get('updated')()
  const reviewBtn=$('feedback').querySelector('.review')
  assert.ok(reviewBtn)
  reviewBtn.click()
  for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
  await delay(15)
  assert.equal($('approvalPill').hidden,false,'same-question same-revision explicit reload preserves collapse preference')
  assert.equal($('choices').querySelector('.option').getAttribute('aria-pressed'),'true','same-question same-revision explicit reload preserves valid picks')

  // Question / revision changes -> explicit .review reload clears collapse preference AND picks!
  row.at++
  curRev='rh2'
  curEvent='eh2'
  row.question={revision:curRev,event:curEvent}
  await events.get('updated')()
  const reviewBtn2=$('feedback').querySelector('.review')
  assert.ok(reviewBtn2)
  reviewBtn2.click()
  for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
  await delay(15)
  assert.equal($('approvalCard').hidden,false,'changed question clears collapse preference')
  assert.equal($('choices').querySelector('.option').getAttribute('aria-pressed'),'false','changed question clears previous picks')
  $('close').click()
})

test('分组题首题已答后遇到同对象重绘不退化为单击直发，仅 at 变化的无选项待处理展示手动重读',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[
    {id:'local/item/g1',host:host.id,lane:'needs',at:now,title:'分组题',number:61,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'sg1',jump:{kind:'chat',bot:'b1',session:'sg1'},question:{revision:'rg1',event:'eg1'}},
    {id:'local/item/at1',host:host.id,lane:'needs',at:now-1,title:'纯文字题',number:62,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'sat1',jump:{kind:'chat',bot:'b1',session:'sat1'},question:{revision:'rat1',event:'eat1'}}
  ]
  const events=new Map(),sends=[]
  window.orca={document:{get:async()=>{}},plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},{})
      if (name==='drawerPrepare' || name==='drawerSignal') return true
      if (name==='detail') {
        if (input.id==='local/item/g1') {
          return {at:rows[0].at,conversationKey:input.conversationKey,lane:'needs',revision:'rg1',event:'eg1',available:true,access:'acc-g1',
            history:{messages:[{role:'assistant',text:'两题'}]},
            choices:[
              {question:'第一题',multi:false,replies:[{label:'A1'},{label:'A2'}]},
              {question:'第二题',multi:false,replies:[{label:'B1'},{label:'B2'}]}
            ],receipts:{}}
        }
        return {at:rows[1].at,conversationKey:input.conversationKey,lane:'needs',revision:'rat1',event:'eat1',available:true,access:'acc-at1',
          ticket:'ticket-at1',history:{messages:[{role:'assistant',text:'仅背景'}]},
          context:'需要你文字回复',choices:[],receipts:{}}
      }
      if (name==='reply') { sends.push(input); return '原会话已接收' }
    }
  }}
  await import('./board.js?grouped-and-at-stale')
  await delay(0)
  const $=id=>document.getElementById(id)
  $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})
  $('conversation').getBoundingClientRect=()=>({left:440,top:105,width:480,height:400,right:920,bottom:505})

  // Open grouped 2-question task
  document.querySelector('.card[data-row-id="local/item/g1"] .title').click()
  for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
  assert.equal($('combined').hidden,false)
  // Q0 receives external accepted -> Q1 remains single-choice, MUST still require #submitAll
  events.get('reply-state')({id:'local/item/g1',at:rows[0].at,roundId:null,conversationKey:conversationKey(rows[0]),revision:'rg1',key:'0',status:'accepted'})
  assert.equal($('combined').hidden,false)
  assert.equal($('submitAll').textContent,'提交所选')
  const q1Opt=$('choices').querySelectorAll('.decision')[1].querySelector('.option')
  q1Opt.onclick({isTrusted:true})
  assert.equal(sends.length,0)
  assert.equal($('submitAll').disabled,false)
  $('submitAll').onclick({isTrusted:true})
  await delay(20)
  assert.equal(sends.length,1)
  assert.deepEqual(sends[0].answers,[{index:1,picks:[0]}])

  // Open no-option Bot needs item with native chat -> bump only row.at -> must show manual .review button
  document.querySelector('.card[data-row-id="local/item/at1"] .title').click()
  for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
  await delay(120)
  assert.equal($('approvalTitle').textContent,'事项 #62 · 请文字回复')
  rows[1].at++
  await events.get('updated')()
  assert.equal($('approvalDock').hidden,true)
  assert.ok($('feedback').querySelector('.review'))
  $('close').click()
})

test('React Card onError 回退保留分组不退化为单击直发，且混合题多选在 React 路径正确显示勾选后提交',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mb-react-fallback-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  cpSync(new URL('.',import.meta.url),dir,{recursive:true,filter:src=>!src.endsWith('.test.mjs')})
  writeFileSync(join(dir,'package.json'),'{"type":"module"}\n')
  writeFileSync(join(dir,'native-detail.js'),`
export function mount(node, props) {
  globalThis.__lastReactCard = { node, props, updates: [] }
  node.innerHTML = '<div data-item-activity-card><div class="bot-options"><button type="button" class="code-copy">Copy</button></div></div>'
  return {
    update(u) { globalThis.__lastReactCard.updates.push(u) },
    image() {},
    destroy() { node.replaceChildren() }
  }
}
`)
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[
    {id:'local/item/rg',host:host.id,lane:'needs',at:now,title:'React 分组',number:71,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'srg',jump:{kind:'chat',bot:'b1',session:'srg'},question:{revision:'rrg',event:'erg'}},
    {id:'local/item/rm',host:host.id,lane:'needs',at:now-1,title:'React 混合多选',number:72,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'srm',jump:{kind:'chat',bot:'b1',session:'srm'},question:{revision:'rrm',event:'erm'}}
  ]
  const events=new Map(),sends=[]
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},{})
      if (name==='detail') {
        if (input.id==='local/item/rg') {
          return {at:rows[0].at,conversationKey:input.conversationKey,lane:'needs',revision:'rrg',event:'erg',available:true,access:'acc-rg',
            history:{messages:[{role:'assistant',text:'分组问题'}]},
            choices:[
              {question:'题一',multi:false,replies:[{label:'甲'},{label:'乙'}]},
              {question:'题二',multi:false,replies:[{label:'丙'},{label:'丁'}]}
            ],receipts:{}}
        }
        return {at:rows[1].at,conversationKey:input.conversationKey,lane:'needs',revision:'rrm',event:'erm',available:true,access:'acc-rm',
          history:{messages:[{role:'assistant',text:'混合问题'}]},
          choices:[
            {question:'文字说明',multi:false,replies:[]},
            {question:'多选题',multi:true,replies:[{label:'一'},{label:'二'}]}
          ],receipts:{}}
      }
      if (name==='reply') { sends.push(input); return '原会话已接收' }
    }
  }}
  t.after(()=>{ delete globalThis.__lastReactCard })
  await import(pathToFileURL(join(dir,'board.js')).href)
  await delay(0)
  const $=id=>document.getElementById(id)
  $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})

  // B: 2-question grouped -> Q0 external accepted -> React onError fallback -> click remaining single choice -> reply===0 -> explicit submit sends only Q1
  document.querySelector('.card[data-row-id="local/item/rg"] .title').click()
  for (let i=0;i<200 && !globalThis.__lastReactCard;i++) await delay(5)
  assert.ok(globalThis.__lastReactCard)
  events.get('reply-state')({id:'local/item/rg',at:rows[0].at,roundId:null,conversationKey:conversationKey(rows[0]),revision:'rrg',key:'0',status:'accepted'})
  globalThis.__lastReactCard.props.onError(new Error('render crash'))
  await delay(20)
  assert.equal($('combined').hidden,false)
  const q1Opt=$('choices').querySelectorAll('.decision')[1].querySelector('.option')
  q1Opt.onclick({isTrusted:true})
  assert.equal(sends.length,0,'grouped must NOT degrade to click-to-send after React onError')
  assert.equal($('submitAll').disabled,false)
  $('submitAll').onclick({isTrusted:true})
  await delay(20)
  assert.equal(sends.length,1)
  assert.deepEqual(sends[0].answers,[{index:1,picks:[0]}])

  // D (React path): mixed [text Q0 + multi Q1] -> header 勾选后提交, onPick toggles with 0 sends, onSubmit sends choice.index===1
  globalThis.__lastReactCard=null
  document.querySelector('.card[data-row-id="local/item/rm"] .title').click()
  for (let i=0;i<200 && !globalThis.__lastReactCard;i++) await delay(5)
  assert.equal($('approvalTitle').textContent,'事项 #72 · 勾选后提交')
  const latestUpdate=globalThis.__lastReactCard.updates.at(-1)
  latestUpdate.onPick(1,0)
  assert.equal(sends.length,1,'React multi option click must not send immediately')
  latestUpdate.onSubmit(1)
  await delay(20)
  assert.equal(sends.length,2)
  assert.deepEqual(sends[1].choice,{index:1,picks:[0]})
  assert.equal($('approvalTitle').textContent,'事项 #72 · 请文字回复')
  $('close').click()
})

test('P2-D 双渲染器集成：首题已答剩多选、混合单选及混合题数字键零发送',async t=>{
  for (const useReact of [false,true]) {
    const dir=mkdtempSync(join(tmpdir(),'mb-p2d-'+(useReact?'react':'dom')+'-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    cpSync(new URL('.',import.meta.url),dir,{recursive:true,filter:src=>!src.endsWith('.test.mjs')})
    writeFileSync(join(dir,'package.json'),'{"type":"module"}\n')
    if (useReact) {
      writeFileSync(join(dir,'native-detail.js'),`
export function mount(node, props) {
  globalThis.__p2dReact = { node, props, updates: [] }
  node.innerHTML = '<div data-item-activity-card><div class="bot-options"></div></div>'
  return { update(u) { globalThis.__p2dReact.updates.push(u) }, image() {}, destroy() { node.replaceChildren() } }
}
`)
    }
    const window=setupPanel(t)
    const host={id:'local',name:'本机'}
    const now=Date.now()
    const rows=[
      {id:'local/item/d1',host:host.id,lane:'needs',at:now,title:'首题已答剩多选',number:95,source:'bot',botId:'b1',owner:'Bot',
        canReply:true,session:'sd1',jump:{kind:'chat',bot:'b1',session:'sd1'},question:{revision:'rd1',event:'ed1'}},
      {id:'local/item/d2',host:host.id,lane:'needs',at:now-1,title:'混合单选',number:96,source:'bot',botId:'b1',owner:'Bot',
        canReply:true,session:'sd2',jump:{kind:'chat',bot:'b1',session:'sd2'},question:{revision:'rd2',event:'ed2'}}
    ]
    const events=new Map(),sends=[]
    window.orca={plugin:{
      on:(name,fn)=>events.set(name,fn),
      async request(name,input) {
        if (name==='snapshot') return summary({hosts:[host],rows,at:Date.now(),problems:[]},{})
        if (name==='detail') {
          if (input.id==='local/item/d1') {
            return {at:rows[0].at,conversationKey:input.conversationKey,lane:'needs',revision:'rd1',event:'ed1',available:true,access:'acc-d1',
              history:{messages:[{role:'assistant',text:'部分已答'}]},
              choices:[
                {question:'第一题',multi:false,replies:[{label:'好'}]},
                {question:'第二题多选',multi:true,replies:[{label:'A'},{label:'B'}]}
              ],receipts:{'0':'accepted'}}
          }
          return {at:rows[1].at,conversationKey:input.conversationKey,lane:'needs',revision:'rd2',event:'ed2',available:true,access:'acc-d2',
            history:{messages:[{role:'assistant',text:'混合单选'}]},
            choices:[
              {question:'文字说明',multi:false,replies:[]},
              {question:'是否继续',multi:false,replies:[{label:'继续'},{label:'暂缓'}]}
            ],receipts:{}}
        }
        if (name==='reply') { sends.push(input); return '原会话已接收' }
      }
    }}
    t.after(()=>{ delete globalThis.__p2dReact })
    await import(pathToFileURL(join(dir,'board.js')).href)
    await delay(0)
    const $=id=>document.getElementById(id)
    $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})
    const openById=async id=>{
      globalThis.__p2dReact=null
      document.querySelector(`.card[data-row-id="${id}"] .title`).click()
      for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
      await delay(10)
    }

    // 1. Q0 already accepted + Q1 multi-select -> header 勾选后提交, picking does not send, submit sends choice.index===1
    await openById('local/item/d1')
    assert.equal($('approvalTitle').textContent,'事项 #95 · 勾选后提交')
    if (useReact) {
      const u=globalThis.__p2dReact.updates.at(-1)
      u.onPick(1,0)
      assert.equal(sends.length,0)
      u.onSubmit(1)
    } else {
      const q1=$('choices').querySelectorAll('.decision')[1]
      q1.querySelector('.option').onclick({isTrusted:true})
      assert.equal(sends.length,0)
      q1.querySelector('.submit-picks').onclick({isTrusted:true})
    }
    await delay(20)
    assert.equal(sends.length,1)
    assert.deepEqual(sends[0].choice,{index:1,picks:[0]})

    // 2. Mixed [text Q0 + single-choice Q1] -> header 选项直接发送, direct evaluateAskCardKeydown rejects mixed & React with valid geometry, click sends choice.index===1
    await openById('local/item/d2')
    assert.equal($('approvalTitle').textContent,'事项 #96 · 选项直接发送')
    const {evaluateAskCardKeydown} = await import(pathToFileURL(join(dir,'approval-dock.js')).href)
    if (!useReact) {
      const q1Opt=$('choices').querySelectorAll('.decision')[1].querySelector('.option')
      q1Opt.focus()
      q1Opt.dispatchEvent(new window.KeyboardEvent('keydown',{key:'1',bubbles:true}))
      assert.equal(sends.length,1,'untrusted keydown must not send')
      // Direct trusted evaluator check with valid geometry: 1-choice plain DOM allows key '1';
      // flipping ONLY choiceCount to 2 (mixed) or ONLY isReactCard to true MUST return null!
      const rect=(l,t,w,h)=>({left:l,top:t,width:w,height:h,right:l+w,bottom:t+h})
      const setBox=(el,r)=>{
        el.getBoundingClientRect=()=>r
        Object.defineProperty(el,'clientWidth',{configurable:true,get:()=>r.width})
        Object.defineProperty(el,'clientHeight',{configurable:true,get:()=>r.height})
      }
      setBox(document.body,rect(0,0,1024,768))
      setBox($('drawer'),rect(564,0,460,768))
      setBox($('approvalCard'),rect(576,200,412,260))
      setBox($('approvalBody'),rect(580,240,400,180))
      const firstDecision=$('choices').querySelector(':scope > .decision')
      const tempRow=document.createElement('div')
      tempRow.className='options'
      tempRow.innerHTML='<div class="option-row"><button class="option" aria-labelledby="mix-l0"><b>1</b></button><span id="mix-l0">继续</span></div>'
      firstDecision.append(tempRow)
      const btn=tempRow.querySelector('.option'),badge=tempRow.querySelector('b'),lbl=tempRow.querySelector('span')
      setBox(btn,rect(588,260,360,35))
      setBox(badge,rect(596,268,18,18))
      setBox(lbl,rect(624,267,120,20))
      document.hasFocus=()=>true
      btn.focus()
      const trustedEv={isTrusted:true,defaultPrevented:false,repeat:false,isComposing:false,keyCode:49,
        shiftKey:false,ctrlKey:false,metaKey:false,altKey:false,key:'1',target:btn,composedPath:()=>[btn,$('askCard')]}
      const baseEvalCtx={
        inChatView:true,
        selected:{id:'local/item/d2',number:96,canReply:true},
        detail:{grouped:false,choices:[{question:'单题',multi:false,replies:[{label:'继续'}]}]},
        isReactCard:false,
        canActOnDecision:()=>true
      }
      assert.equal(evaluateAskCardKeydown(trustedEv,baseEvalCtx,{currentMode:'EXPANDED',layoutPending:false}),0,'baseline valid 1-choice plain DOM allows trusted key')
      assert.equal(evaluateAskCardKeydown(trustedEv,{...baseEvalCtx,detail:{grouped:false,choices:[{question:'文字',replies:[]},{question:'单选',replies:[{label:'继续'}]}]}},{currentMode:'EXPANDED',layoutPending:false}),null,'mixed choices.length===2 MUST return null even with valid geometry and trusted key')
      assert.equal(evaluateAskCardKeydown(trustedEv,{...baseEvalCtx,isReactCard:true},{currentMode:'EXPANDED',layoutPending:false}),null,'React flag MUST return null even with valid geometry and trusted key')
      tempRow.remove()

      q1Opt.onclick({isTrusted:true})
    } else {
      globalThis.__p2dReact.updates.at(-1).onPick(1,0)
    }
    await delay(20)
    assert.equal(sends.length,2)
    assert.deepEqual(sends[1].choice,{index:1,picks:[0]})
    assert.equal($('approvalTitle').textContent,'事项 #96 · 请文字回复')
    $('close').click()
  }
})

test('P1-B 容量压满不解除同题送达不明/撤销预占/存活详情确认锁，及独立 manual 成功与延迟 unknown+空读保护',async t=>{
  const window=setupPanel(t)
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[
    {id:'local/item/cap-unc',host:host.id,lane:'needs',at:now,title:'超时卡',number:101,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'s101',jump:{kind:'chat',bot:'b1',session:'s101'},question:{revision:'r101',event:'e101'}},
    {id:'local/item/cap-rev',host:host.id,lane:'needs',at:now-1,title:'撤回卡',number:102,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'s102',jump:{kind:'chat',bot:'b1',session:'s102'},question:{revision:'r102',event:'e102'}},
    {id:'local/item/cap-acc',host:host.id,lane:'needs',at:now-2,title:'详情确认卡',number:103,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'s103',jump:{kind:'chat',bot:'b1',session:'s103'},question:{revision:'r103',event:'e103'}},
    {id:'local/item/cap-fill',host:host.id,lane:'needs',at:now-3,title:'压容卡',number:104,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'s104',jump:{kind:'chat',bot:'b1',session:'s104'},question:{revision:'r104',event:'e104'}},
    {id:'local/item/man-solo',host:host.id,lane:'needs',at:now-4,title:'手动回复卡',number:105,source:'bot',botId:'b1',owner:'Bot',
      canReply:true,session:'s105',jump:{kind:'chat',bot:'b1',session:'s105'},question:{revision:'r105',event:'e105'}}
  ]
  const serverReceipts={'local/item/cap-acc':{'0':'accepted'}}
  let detailOverride={}
  let nextErrById={}
  let snapFail=false,partial=false
  const events=new Map(),sends=[]
  window.orca={plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') {
        if (snapFail) throw new Error('offline')
        return summary({hosts:[host],rows:partial ? rows.filter(r=>r.number!==103) : rows,
          at:Date.now(),problems:partial ? [{host:host.id,message:'partial'}] : []},{})
      }
      if (name==='detail') {
        const r=rows.find(x=>x.id===input.id)
        const base={at:r.at,conversationKey:input.conversationKey,lane:'needs',revision:r.question.revision,event:r.question.event,
          available:true,access:'acc-'+r.number,history:{messages:[{role:'assistant',text:'msg'}]},
          choices:[{question:'确认吗？',multi:false,replies:[{label:'好'},{label:'否'}]}],
          receipts:{...(serverReceipts[r.id] || {})}}
        return {...base,...(detailOverride[r.id] || {})}
      }
      if (name==='reply') {
        sends.push(input)
        if (nextErrById[input.id]) throw new Error(nextErrById[input.id])
        return '原会话已接收'
      }
    }
  }}
  // Exercise the production handlers with a test-only two-scope cache.
  const dir=mkdtempSync(join(tmpdir(),'mb-capacity-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  cpSync(new URL('.',import.meta.url),dir,{recursive:true,filter:src=>!src.endsWith('.test.mjs')})
  writeFileSync(join(dir,'package.json'),'{"type":"module"}\n')
  const file=join(dir,'board.js')
  const source=readFileSync(file,'utf8')
  assert.match(source,/const receiptStore = createReceiptStore\(\)/)
  writeFileSync(file,source.replace('const receiptStore = createReceiptStore()',
    'export const receiptStore = createReceiptStore({maxScopes:2})'))
  const {receiptStore}=await import(pathToFileURL(file).href)
  await delay(0)
  const $=id=>document.getElementById(id)
  $('chatStage').getBoundingClientRect=()=>({left:0,top:0,width:460,height:560,right:460,bottom:560})
  const openById=async id=>{
    document.querySelector(`.card[data-row-id="${id}"] .title`).click()
    for (let i=0;i<200 && $('context').textContent==='正在读取…';i++) await delay(5)
    await delay(10)
  }

  // 1. Put cap-unc into uncertain (timeout), cap-rev into revocable pre-send rejection, cap-acc into detail-only accepted
  await openById('local/item/cap-unc')
  nextErrById['local/item/cap-unc']='Request timed out'
  $('choices').querySelector('.option').onclick({isTrusted:true})
  await delay(20)
  assert.equal(sends.length,1)

  await openById('local/item/cap-rev')
  nextErrById['local/item/cap-rev']='会话不唯一，送达待核对，请查看原会话'
  $('choices').querySelector('.option').onclick({isTrusted:true})
  await delay(20)

  await openById('local/item/cap-acc')
  assert.equal($('approvalDock').hidden,true,'detail-only accepted hides dock')
  serverReceipts['local/item/cap-acc']={}

  // While the snapshot omits 103, protect both 103 and a newly observed accepted 106.
  // The ineligible host must not retire either scope during capacity pressure.
  await openById('local/item/cap-fill')
  snapFail=true
  await events.get('updated')()
  assert.match($('feedback').textContent,/数据不完整/)
  const mutations=[]
  const observer=new window.MutationObserver(records=>mutations.push(...records))
  observer.observe($('feedback'),{childList:true,characterData:true,subtree:true})
  await events.get('updated')()
  observer.disconnect()
  assert.equal(mutations.length,0,'same failure feedback must not rewrite the DOM')
  snapFail=false
  await events.get('updated')()
  const extra={...rows[2],id:'local/item/partial',number:106,title:'部分数据卡',at:now-6,
    question:{revision:'r106',event:'e106'}}
  rows.push(extra)
  partial=true
  await events.get('updated')()
  events.get('reply-state')({id:extra.id,at:extra.at,roundId:null,
    conversationKey:conversationKey(extra),revision:'r106',key:'0',status:'accepted'})
  for (let i=1;i<=3;i++) {
    rows[3].at=now+100+i
    rows[3].question={revision:'rf-'+i,event:'ef-'+i}
    await events.get('updated')()
    events.get('reply-state')({
      id:rows[3].id,at:rows[3].at,roundId:null,
      conversationKey:conversationKey(rows[3]),revision:'rf-'+i,key:'0',status:'accepted'
    })
  }
  assert.equal(receiptStore.confirmedCount(),5,'all five confirmed scopes protected under partial snapshot')
  partial=false
  await events.get('updated')()
  assert.ok(document.querySelector('.card[data-row-id="local/item/cap-acc"]'),'complete snapshot restores 103')
  await openById(extra.id)
  assert.equal($('choices').querySelector('.guide').textContent,'已回复','106 remains accepted after recovery')
  assert.equal($('choices').querySelector('.option').disabled,true,'new partial-snapshot confirmation persists')
  assert.equal(receiptStore.confirmedCount(),3,'complete snapshot allows obsolete history to be pruned')

  // Verify cap-unc STILL locked as unknown and zero new sends on click
  await openById('local/item/cap-unc')
  assert.equal($('choices').querySelector('.option').disabled,true,'uncertain survives capacity pressure')
  assert.match($('approvalTitle').textContent,/送达待核对/)
  const sendsBeforeClick=sends.length
  $('choices').querySelector('.option').onclick({isTrusted:true})
  assert.equal(sends.length,sendsBeforeClick,'must NOT resend locked uncertain item')
  assert.equal(sendsBeforeClick,2)

  // Verify cap-rev STILL locked on non-authoritative placeholder after overflow, then unlocks ONLY on fresh authoritative empty read
  detailOverride['local/item/cap-rev']={readOnly:true,receipts:{}}
  await openById('local/item/cap-rev')
  assert.equal($('choices').querySelector('.option').disabled,true,'revocable lock survives capacity pressure + readOnly placeholder')
  assert.match($('approvalTitle').textContent,/提交失败/,'revocable failed lock remains active after readOnly placeholder')
  detailOverride['local/item/cap-rev']={}
  await openById('local/item/cap-rev')
  assert.equal($('choices').querySelector('.option').disabled,false,'fresh authoritative empty read unlocks revocable lock')

  // Verify cap-acc (detail-only accepted on live board) STILL accepted on stale empty read after capacity pressure
  await openById('local/item/cap-acc')
  assert.equal($('approvalDock').hidden,true,'detail-only accepted on live board survives capacity pressure + stale empty read')

  // 2. P2: Independent manual reply success -> delayed manual unknown push -> subsequent empty reload
  await openById('local/item/man-solo')
  assert.equal($('approvalCard').hidden,false,'manual card starts with visible expanded dock')
  const sendsBeforeManual=sends.length
  $('reply').value='手动文字答复'
  $('reply').oninput()
  $('send').onclick({isTrusted:true})
  await delay(20)
  assert.equal(sends.length,sendsBeforeManual+1,'manual reply sent once')
  assert.equal($('approvalDock').hidden,true,'manual accepted hides dock')
  assert.equal($('choices').querySelector('.option').disabled,true,'options disabled after manual accepted')

  // Delayed manual unknown push cannot downgrade accepted
  events.get('reply-state')({
    id:'local/item/man-solo',at:rows[4].at,roundId:null,
    conversationKey:conversationKey(rows[4]),revision:'r105',key:'manual',status:'unknown'
  })
  assert.equal($('approvalDock').hidden,true,'delayed manual unknown cannot reopen dock')
  assert.equal($('choices').querySelector('.option').disabled,true)

  // Subsequent empty detail reload still preserves manual accepted, options disabled, zero extra sends
  await openById('local/item/man-solo')
  assert.equal($('approvalDock').hidden,true,'subsequent empty read preserves manual accepted')
  assert.equal($('choices').querySelector('.option').disabled,true)
  $('choices').querySelector('.option').onclick({isTrusted:true})
  assert.equal(sends.length,sendsBeforeManual+1,'zero extra sends after manual accepted + empty read')
  $('close').click()
})
