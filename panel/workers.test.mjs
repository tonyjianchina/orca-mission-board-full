import test from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {readFileSync} from 'node:fs'

test('英文看板保留任务原文，按工作者身份跳转，详情随刷新更新，窄栏和紧凑模式可读',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'),{pretendToBeVisual:true})
  const {document,Option}=window
  window.HTMLElement.prototype.scrollTo=()=>{}
  const events=new Map(),jumps=[]
  const workers=[{key:'alpha',lane:'needs',title:'任务原文 <b>',preview:'保留哪个？',jump:true},
    {key:'beta',lane:'done',title:'任务乙',jump:false}]
  const row={id:'local/agent/owner',host:'local',source:'project',title:'主任务',owner:'项目名',
    revision:null,roundId:null,lane:'needs',at:Date.now(),workers,canReply:false}
  const rail={active:true,capabilities:{navigationBridge:true}}
  window.orca={locale:'en-US',plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name,input) {
      if (name==='snapshot') return structuredClone({hosts:[{id:'local',name:'本机'}],rows:[row],rail,problems:[],at:Date.now()})
      if (name==='detail') return {...row,choices:[],receipts:{},detail:'主任务说明'}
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
  assert.match(q('.worker-progress').textContent,/2 workers · 1 needs review · 1 completed/)
  q('.card .handle').click()
  // The detail request and the renderer import can finish in either order.
  await t.waitFor(()=>assert.ok(q('#children .worker-list')),{interval:10,timeout:2000})
    .catch(cause=>{
      throw new Error(`Worker list did not render for ${row.id} (context: ${q('#context')?.textContent})`,{cause})
    })
  assert.ok(q('.worker-list').open)
  assert.equal(q('.worker-title').textContent,'任务原文 <b>')
  assert.equal(q('.worker-title b'),null)
  assert.match(q('.worker-preview').textContent,/保留哪个？/)
  assert.match(q('.worker-list').textContent,/could not be verified/)
  assert.ok(q('#compose').hidden)
  assert.ok(q('.worker-heading button'),'Expected a verified worker shortcut')
  await q('.worker-heading button').onclick()
  assert.deepEqual(jumps,[{id:row.id,workerKey:'alpha',tickets:true}])
  workers.reverse()
  workers[1].lane='running'
  workers[1].preview=''
  await events.get('updated')()
  assert.ok(q('.worker-list').open)
  assert.equal(q('.worker-preview'),null)
  assert.equal(q('.worker-title').textContent,'任务乙')
  assert.match(q('.worker-list summary').textContent,/1 running · 1 completed/)
  rail.active=false
  await events.get('updated')()
  assert.equal(q('.worker-list button'),null)
  assert.match(q('.worker-list').textContent,/Exact navigation is unavailable/)
  q('#close').click()
  q('#density').click()
  assert.equal(q('.row .worker-count').textContent,'2')
  assert.match(q('.row .title').getAttribute('aria-label'),/主任务 · 2 workers/)
})
