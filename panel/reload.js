import {$} from './dom.js'
import {english} from './locale.js'

const tr=(zh,en)=>english?en:zh
const hints={
  initial:tr('左侧入口尚未连接。请先保存草稿。','Activity bar not connected. Save drafts before reloading.'),
  chat:tr('当前窗口仍在使用旧入口，重新加载后可连接原生会话。请先保存草稿。','This window still uses the previous integration. Save drafts and reload to connect native chat.'),
  draft:tr('请先处理看板里未发送的回复或选项。','Finish pending replies or selections on the board first.'),
  busy:tr('正在检查当前窗口…','Checking this window…'),
  cancelled:tr('窗口或看板状态已变化，请重试。','The window or board changed. Try again.'),
  requested:tr('正在重新加载 Orca 窗口…','Reloading this Orca window…'),
  permission:tr('缺少辅助功能权限，请按 ⌘R 重新加载当前窗口。','Accessibility access unavailable. Press ⌘R to reload this window.'),
  unavailable:tr('请按 ⌘R 或选择「查看 → 重新加载」。','Press ⌘R or choose View → Reload.')
}

export function reloadControls(request,hasDraft) {
  const banner=$('railResult'),button=$('reloadWindow'),hint=$('reloadHint')
  button.textContent=tr('重新加载窗口','Reload window')
  let eventId,waiting=false,timer
  button.onclick=async click=>{
    if (!click.isTrusted || !eventId || banner.hidden || waiting) return
    if (!document.hasFocus() || document.hidden) {
      hint.textContent=hints.cancelled
      return
    }
    if (hasDraft()) {
      hint.textContent=hints.draft
      return
    }
    const event=eventId
    waiting=button.disabled=true
    hint.textContent=hints.busy
    let cancelled=false
    const cancel=()=>{cancelled=true}
    const events=['blur','pagehide','keydown','pointerdown','visibilitychange']
    for (const type of events) window.addEventListener(type,cancel,true)
    let status
    try {
      const prepared=await request('prepareReload',{event})
      status=prepared.status
      if (status==='ready') {
        const confirm=!cancelled && !banner.hidden && event===eventId && !document.hidden &&
          document.hasFocus() && !hasDraft()
        status=await request('reloadWindow',{ticket:prepared.ticket,confirm})
      }
    } catch {
      status='unavailable'
    } finally {
      for (const type of events) window.removeEventListener(type,cancel,true)
      waiting=button.disabled=false
    }
    if (eventId!==event || banner.hidden) return
    hint.textContent=status==='busy'?hints.cancelled:hints[status] || hints.unavailable
    if (status==='requested') {
      waiting=button.disabled=true
      timer=window.setTimeout(()=>{
        waiting=button.disabled=false
        hint.textContent=hints.unavailable
      },5000)
    }
  }
  return (event,navigationReady=false)=>{
    if (eventId===event) return
    eventId=event
    banner.hidden=!event
    window.clearTimeout(timer)
    waiting=button.disabled=false
    hint.textContent=navigationReady?hints.chat:hints.initial
  }
}
