import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {reloadControls} from './reload.js'

test('顶部重载仅响应用户点击，保护草稿和切窗，重连后自动收起',async t=>{
  const {window}=new JSDOM(readFileSync(new URL('./index.html',import.meta.url),'utf8'),{pretendToBeVisual:true})
  const {document}=window
  Object.assign(globalThis,{document,window})
  t.after(()=>{
    window.close()
    delete globalThis.document
    delete globalThis.window
  })
  document.hasFocus=()=>true
  const banner=document.querySelector('header #railResult')
  const button=banner.querySelector('button')
  const click=()=>button.onclick({isTrusted:true})
  let draft=false,blur=false,permission=true
  const calls=[]
  const display=reloadControls(async(name,input)=>{
    calls.push([name,input])
    if (name==='reloadWindow') return input.confirm?'requested':'cancelled'
    if (!permission) return {status:'permission'}
    if (blur) window.dispatchEvent(new window.Event('blur'))
    return {status:'ready',ticket:'once'}
  },()=>draft)
  assert.ok(banner.hidden)
  display('install',true)
  assert.match(banner.textContent,/原生会话/)
  assert.ok(!banner.hidden)
  button.click()
  draft=true
  await click()
  assert.match(banner.textContent,/未发送/)
  assert.equal(calls.length,0)
  draft=false
  permission=false
  await click()
  assert.match(banner.textContent,/辅助功能.*⌘R/)
  permission=true
  blur=true
  await click()
  assert.deepEqual(calls.at(-1),['reloadWindow',{ticket:'once',confirm:false}])
  blur=false
  await Promise.all([click(),click()])
  assert.deepEqual(calls.at(-1),['reloadWindow',{ticket:'once',confirm:true}])
  assert.equal(calls.length,5)
  assert.ok(button.disabled)
  display(null)
  assert.ok(banner.hidden)
})
