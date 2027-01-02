import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {JSDOM} from 'jsdom'

test('English board formats Bot Home chat titles with Bot name across cards and drawer',async t=>{
  const {window} = new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'),{pretendToBeVisual:true})
  const {document,Option} = window
  const matchMedia = ()=>({matches:false,addEventListener(){}})
  class ResizeObserver { observe() {} }
  Object.assign(globalThis,{window,document,Option,matchMedia,ResizeObserver})
  t.mock.method(globalThis,'setInterval',()=>{})
  t.after(()=>{
    window.close()
    for (const key of ['window','document','Option','matchMedia','ResizeObserver']) delete globalThis[key]
  })
  const host={id:'local',name:'本机'}
  const now=Date.now()
  const rows=[
    {id:'local/agent/opc',host:'local',lane:'done',at:now,source:'bot',botId:'opc',owner:'OPC 经营看板',title:'【OPC 经营看板】-主对话',home:true},
    {id:'local/agent/yg',host:'local',lane:'done',at:now-1,source:'bot',botId:'yg',owner:'余光',title:'余光 · Home chat',home:true},
    {id:'local/agent/empty',host:'local',lane:'done',at:now-2,source:'bot',botId:'empty',owner:'  ',title:'主对话',home:true},
    {id:'local/agent/normal',host:'local',lane:'done',at:now-3,source:'bot',botId:'opc',owner:'OPC 经营看板',title:'Release checklist'},
    {id:'local/agent/proj',host:'local',lane:'done',at:now-4,source:'project',owner:'Board',title:'主对话'}
  ]
  const events=new Map()
  window.orca={locale:'en-US',plugin:{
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
  const {summary} = await import('../model.mjs')
  await import('./board.js?en-home-title')
  await delay(0)
  const $=id=>document.getElementById(id)
  const cardById=id=>document.querySelector(`.card[data-row-id="${id}"]`)
  assert.equal(cardById('local/agent/opc').querySelector('.title').textContent,'OPC 经营看板 · Home chat')
  assert.equal(cardById('local/agent/opc').querySelector('.host').textContent,'Local')
  assert.equal(cardById('local/agent/opc').querySelector('.owner').textContent,'OPC 经营看板')
  assert.equal(cardById('local/agent/yg').querySelector('.title').textContent,'余光 · Home chat')
  assert.equal(cardById('local/agent/empty').querySelector('.title').textContent,'Home chat')
  assert.equal(cardById('local/agent/normal').querySelector('.title').textContent,'Release checklist')
  assert.equal(cardById('local/agent/proj').querySelector('.title').textContent,'主对话')

  cardById('local/agent/opc').querySelector('.title').click()
  for (let i=0;i<200 && $('context').textContent==='Loading…';i++) await delay(5)
  assert.equal($('title').textContent,'OPC 经营看板 · Home chat')
  assert.equal($('meta').textContent,'Local · OPC 经营看板')
  await events.get('updated')()
  assert.equal($('title').textContent,'OPC 经营看板 · Home chat')
  $('close').click()
})
