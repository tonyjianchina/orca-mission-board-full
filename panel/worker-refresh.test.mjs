import test from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {readFileSync} from 'node:fs'
import {setTimeout as tick} from 'node:timers/promises'

test('P1-1 陈旧回复锁与同源实时跳转隔离，删除和换卡不复用旧列表',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'),{pretendToBeVisual:true})
  const {document,Option}=window
  window.HTMLElement.prototype.scrollTo=()=>{}
  const events=new Map(),jumps=[]
  const workers=[{key:'alpha',lane:'running',title:'任务原文 <b>',preview:'保留哪个？',jump:true},
    {key:'beta',lane:'done',title:'任务乙',jump:false}]
  const row={id:'local/agent/owner',host:'local',source:'project',title:'主任务',owner:'项目名',
    revision:null,roundId:null,lane:'running',at:Date.now(),workers,canReply:true,agent:'codex',workspace:'主工作区',note:'旧进展'}
  const rail={active:true,capabilities:{navigationBridge:true}}
  window.orca={locale:'en-US',plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return structuredClone({hosts:[{id:'local',name:'本机'},{id:'peer',name:'peer'}],rows:[row],rail,problems:[],at:Date.now()})
      if (name==='detail') return {...row,choices:[],receipts:{},detail:'主任务说明',children:structuredClone(workers)}
      if (name==='jump') {jumps.push(input);return 'ok'}
      if (name==='reply') assert.fail('unexpected reply')
    }
  }}
  const matchMedia=()=>({matches:true,addEventListener(){}})
  class ResizeObserver {observe(){}}
  Object.assign(globalThis,{window,document,Option,matchMedia,ResizeObserver})
  t.mock.method(globalThis,'setInterval',()=>{})
  t.after(()=>{
    document.getElementById('close')?.click()
    window.close()
    for (const k of ['window','document','Option','matchMedia','ResizeObserver']) delete globalThis[k]
  })
  await import('./board.js')
  const q=selector=>document.querySelector(selector)
  q('.card .title').click()
  // The detail request and the renderer import can finish in either order.
  await t.waitFor(()=>assert.ok(q('#children .worker-list')),{interval:10,timeout:2000})
    .catch(cause=>{
      throw new Error(`Worker list did not render for ${row.id} (context: ${q('#context')?.textContent})`,{cause})
    })
  const refresh=()=>events.get('updated')()
  assert.match(q('#meta').textContent,/主工作区/)
  assert.ok(q('.worker-heading button'),'Expected a verified worker shortcut')
  assert.equal(q('.worker-heading button').disabled,false)
  row.at++
  await refresh()
  assert.ok(q('#send').disabled)
  assert.equal(q('.worker-heading button').disabled,false)
  const old=q('.worker-heading button')
  Object.assign(row,{at:row.at+1,lane:'needs',canReply:false,note:''})
  Object.assign(workers[0],{key:'new',lane:'needs'})
  await refresh()
  assert.ok(q('.worker-list').open)
  assert.ok(q('#progress').hidden)
  assert.ok(q('#compose').hidden)
  assert.equal(q('.worker-heading button').disabled,false)
  old.click()
  assert.deepEqual(jumps,[],'A detached worker shortcut must not navigate')
  q('.worker-heading button').click()
  await tick()
  assert.deepEqual(jumps,[{id:row.id,workerKey:'new',tickets:true}])
  delete row.workers
  await refresh()
  assert.equal(q('.worker-list'),null)
  row.workers=workers
  row.host='peer'
  await refresh()
  assert.equal(q('.worker-list button'),null)
})
