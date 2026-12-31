import {$,el} from './dom.js'
import {t} from './locale.js'

// The panel is isolated from Orca's React tree. Only the trigger and notices
// live here. The desktop owns the picker and returns a single chat selection.
export function modelSwitcher(request,sync) {
  const trigger=$('modelTrigger'),box=$('modelOptions'),status=$('modelStatus')
  const confirm=$('modelApply'),cancel=$('modelCancel'),refresh=$('modelRefresh')
  let context,blocked=false

  function reset() {
    context=null
    trigger.hidden=box.hidden=true
    trigger.setAttribute('aria-expanded','false')
  }
  function close(focus=false) {
    if (!context?.pending) return false
    context.pending=null
    render()
    sync()
    if (focus) trigger.focus({preventScroll:true})
    return true
  }
  function render() {
    const {state,loading,choosing,writing,pending}=context
    const error=context.actionError || context.readError
    const current=state?.staged || state
    const fast=current?.serviceTier==='priority' || current?.fastMode==='true'
    const name=current?.label || current?.model || t('默认')
    const label=writing?t('切换中…'):current?[state.staged && t('待切换'),state.staged && current.agent,name,
      current.effort,fast && 'Fast'].filter(Boolean).join(' · '):loading?t('正在读取模型…'):t('切换模型')
    trigger.replaceChildren(el('span','',label))
    trigger.title=error || [t('切换模型'),!state?.staged && current?.agent,label].filter(Boolean).join(' · ')
    trigger.classList.toggle('staged',!!state?.staged)
    trigger.setAttribute('aria-expanded',String(!!choosing))
    const locked=blocked || writing || choosing || loading
    trigger.disabled=locked || !!pending || !!state?.unconfirmed
    box.hidden=!(error || pending || state?.unconfirmed || state?.staged)
    confirm.hidden=!pending
    cancel.hidden=!(pending || state?.staged)
    cancel.textContent=t(pending?'取消':'取消待切换')
    refresh.hidden=!(error || state?.unconfirmed)
    confirm.disabled=cancel.disabled=locked || !!state?.unconfirmed
    refresh.disabled=locked
    if (box.hidden) return
    status.classList.toggle('warning',!!(error || pending || state?.unconfirmed))
    status.textContent=error || (state?.unconfirmed?t('切换结果待核对，请刷新模型或查看原会话'):
      pending?pending.agent+' · '+pending.model+' — '+t('切换主会话会更改 Bot 默认 Agent，影响新会话、自动化和群组。'):
      t('发送后由 Orca 执行切换，以原会话为准。'))
  }
  async function load(c,automatic=false) {
    if (!c || c.loading || c.choosing || c.writing) return
    c.loading=true
    // Background reads must not dismiss a failed change before it can be
    // read. Clear it on a new selection or an explicit refresh.
    if (!automatic) c.actionError=''
    c.readError=''
    c.pending=null
    render()
    try {
      const state=await request('modelState',c.input)
      if (context!==c) return
      c.state=state
      if (state && !state.unconfirmed && c.actionError===t('切换结果待核对，请刷新模型或查看原会话')) c.actionError=''
      if (state) c.expected=c.applied || state.staged?state.modelRevision:null
      trigger.hidden=!state
    } catch (error) {
      c.readError=error.message
      c.state=null
    } finally {
      c.loading=false
      if (context===c) {render();sync()}
    }
  }
  refresh.onclick=()=>load(context)

  async function commit(c,change) {
    c.pending=null
    c.writing=true
    c.actionError=''
    render()
    sync()
    try {
      const state=await request('switchModel',{...c.input,...change,confirm:true,modelRevision:c.state.modelRevision})
      if (context!==c) return
      c.state=state
      c.applied=true
      c.expected=state.modelRevision
      $('reply').focus({preventScroll:true})
      $('reply').scrollIntoView?.({block:'nearest'})
    } catch (error) {
      if (context!==c) return
      c.writing=false
      c.reconciling=true
      await load(c)
      c.actionError=error.message
    } finally {
      c.writing=c.reconciling=false
      if (context===c) {render();sync()}
    }
  }
  trigger.onclick=async event=>{
    const c=context
    if (!event.isTrusted || !c || trigger.disabled || trigger.hidden) return
    if (!c.state) return load(c)
    // Pass only the bounds in this panel. The desktop locates its own
    // matching guest, including when activation came from the keyboard.
    const {right,top,bottom}=trigger.getBoundingClientRect()
    const anchor={right,top,bottom,width:window.innerWidth}
    c.choosing=true
    c.actionError=''
    render()
    sync()
    try {
      const pick=await request('pickModel',{...c.input,anchor,modelRevision:c.state.modelRevision})
      if (context!==c || blocked || !pick) return
      if (pick.home) {
        c.pending=pick
        render()
        box.scrollIntoView?.({block:'nearest'})
      } else {
        c.choosing=false
        await commit(c,pick)
      }
    } catch (error) {
      if (context!==c) return
      c.choosing=false
      await load(c)
      c.actionError=error.message
    } finally {
      c.choosing=false
      if (context===c) {
        render()
        sync()
        if (c.pending) confirm.focus({preventScroll:true})
        else if (!c.applied) trigger.focus({preventScroll:true})
      }
    }
  }
  confirm.onclick=event=>{
    if (event.isTrusted && context?.pending && !confirm.disabled)
      return commit(context,{...context.pending,confirmHome:true})
  }
  cancel.onclick=event=>{
    if (!event.isTrusted || !context || cancel.disabled || close(true)) return
    if (context.state?.staged) return commit(context,{cancel:true})
  }

  function update(row,data,locked,enabled,at) {
    if (!enabled && !context?.writing) return reset()
    blocked=locked
    if (context?.data!==data) {
      reset()
      if ($('compose').classList.contains('other')) {
        $('send').before(trigger)
        $('compose').append(box)
      } else {
        $('composeHead').append(trigger)
        $('composeHead').after(box)
      }
      trigger.hidden=false
      context={data,at,input:{id:row.id,at:row.at,version:data.version,revision:data.revision,
        ...data.access && {access:data.access,conversationKey:data.conversationKey},
        ...(row.roundId ? {roundId:row.roundId} : {})}}
      void load(context)
    } else if (context?.state && context.at!==at && !context.pending && !context.choosing && !context.writing && !context.reconciling && !blocked) {
      context.at=at
      void load(context,true)
    } else if (context) render()
  }
  return {update,reset,close,
    busy:()=>!!(context?.choosing || context?.pending || context?.writing || context?.reconciling || context?.state?.unconfirmed),
    revision:()=>context?.expected || null,
    blocked:message=>['当前会话正在发送或切换模型，请稍后重试','会话或模型已变化，请刷新后重试','会话状态已变化，请在原会话中核对',
      '切换结果待核对，请刷新模型或查看原会话','暂时无法读取模型，请检查会话连接后重试'].some(s=>t(s)===message),
    changed:id=>{if (context?.input.id===id) void load(context,true)}}
}
