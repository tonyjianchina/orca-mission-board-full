import {issuedRetry,matchesRetry} from './rail-retry.js'
import {bridgeUpgrade} from './bridge-upgrade.js'
import {$} from './dom.js'
import {english as defaultEnglish} from './locale.js'

const AUTO_CLOSE_ACTIONS=new Set([
  'enable','enable-once','enable-auto','upgrade',
  'revert','retry-revert','revoke-revert','recover'
])
const MAX_BUF=32
const WINDOW_TTL_MS=15000
const LOST_TERMINAL_MS=15000
const BACKUP_DIR='~/Library/Application Support/orca/mission-board/rail-state/backups/'

const labels={
  factory:['原厂','Factory'],
  'grouped-base':['保留分组','Grouped'],
  'current-candidate':['当前候选','Current candidate'],
  'recorded-installed':['已登记','Recorded'],
  'recorded-legacy':['已登记旧版','Recorded legacy'],
  'corrupted-or-third-party':['资源不匹配，禁止写入','Resource mismatch. Writes blocked.'],
  'unrecognized-reconstructable':['未知修改，仅可显式还原','Unknown changes. Explicit restore only.'],
  'needs-diagnostic':['无法核实，保留基础模式','Could not verify. Basic mode.'],
  'pending-recovery':['事务待恢复','Pending recovery'],
  'conflict-manual-recovery':['存在冲突，保留现场，需人工恢复','Conflict. Preserve files for manual recovery.']
}

const readReasons={
  unqualified_runtime:['当前运行环境尚未验证','Runtime pending verification'],
  contract_mismatch:['原生已读接口有变化','Native read interface changed'],
  replay_failed:['双向同步验证失败','Read sync replay failed'],
  budget_exceeded:['入口脚本空间不足','Insufficient space in the entry script']
}

const stageLabels={
  checking:['检查环境','checking environment'],
  signature:['核验签名','verifying signature'],
  bindings:['分析组件','analyzing components'],
  reads:['检测已读同步','checking read sync'],
  graph:['校验依赖图','verifying dependency graph'],
  asar:['校验打包读取','verifying archive read'],
  navigation:['校验跳转能力','verifying navigation'],
  commit:['写入 Orca.app','writing Orca.app'],
  saving:['保存设置','saving settings']
}

const pauseReasons={
  'policy changed':['插件来源或权限已变更','Plugin source or permissions changed'],
  'profile conflict':['存在未启用该插件的配置档案','Another Orca profile has not enabled this plugin'],
  'plugin reinstalled or downgraded':['插件被同版重装或降级','Plugin was reinstalled or downgraded'],
  'continuity unknown':['无法确认插件安装连续性','Could not verify plugin continuity'],
  'baseline missing':['缺少版本基线记录','Baseline build record is missing'],
  'invalid high water':['版本高水位记录异常','Version high-water record is invalid'],
  'disabled-v2':['存在停用标记','Stop flag is present']
}

function buildTargetExpect(s) {
  if (!s.version || !s.appAsarHash || !s.hash ||
      !Number.isSafeInteger(s.generation) || !Number.isSafeInteger(s.lastRevokedGeneration)) return null
  return {
    version:s.version,
    appAsarHash:s.appAsarHash,
    hash:s.hash,
    generation:s.generation,
    lastRevokedGeneration:s.lastRevokedGeneration,
    activeInstallEventId:s.activeInstallEventId ?? null,
    activeInstallClosed:s.activeInstallClosed ?? null,
    lastTxId:s.lastTxId ?? null
  }
}

function pushBounded(map,key,value) {
  if (map.has(key)) map.delete(key)
  map.set(key,value)
  if (map.size>MAX_BUF) map.delete(map.keys().next().value)
}

function addBounded(set,value) {
  if (set.has(value)) set.delete(value)
  set.add(value)
  if (set.size>MAX_BUF) set.delete(set.values().next().value)
}

export function railControls(request,opts={}) {
  const isEnglish=typeof opts.english==='boolean' ? opts.english : defaultEnglish
  const tr=(zh,en)=>isEnglish?en:zh

  function localizeReason(reason) {
    if (!reason) return ''
    if (reason==='native_chat_unavailable')
      return tr('未检测到兼容的原生会话，已保留原入口和最近消息。','Native chat is unavailable. Your existing integration and recent messages are unchanged.')
    if (reason==='dependency changed')
      return tr('宿主文件已变化，当前入口已停用；请先还原或重新检查。','Host files changed and the integration was disabled. Restore or check again.')
    if (reason==='authorization changed')
      return tr('授权状态已变化，请重新核对后再操作。','Authorization changed. Review the current status and try again.')
    if (reason==='target changed' || reason==='retry target changed' || reason==='target became active')
      return tr('目标文件或安装状态已变化，请核对最新状态后再操作。','Target file or installation changed. Review the latest status before acting.')
    if (reason==='lock-timeout')
      return tr('另一进程正在占用设置锁，请稍后重试。','Another operation holds the settings lock. Try again shortly.')
    if (reason==='timeout' || reason==='preflight-timeout')
      return tr('后台操作超时，请等待其结束后重新检查。','Background operation timed out. Wait for it to finish and check again.')
    if (reason==='consent integrity error' || reason==='consent integrity error: revoke required')
      return tr('授权记录异常，需先完整撤销授权后重新确认。','Authorization record is inconsistent. Revoke authorization and confirm again.')
    if (reason==='manual recovery required')
      return tr('状态存在冲突或损坏，请保留备份并按诊断说明人工核对。','State conflict or corruption detected. Preserve backups and inspect manually.')
    if (reason==='conflict-manual-recovery')
      return tr('检测到外部并发修改，已锁定现场保护备份，请人工核对后再恢复。','External change conflict detected. Files and backups are preserved for manual recovery.')
    if (reason==='different_host')
      return tr('当前运行的不是 /Applications/Orca.app，已保持基础模式。','Not running from /Applications/Orca.app. Staying in basic mode.')
    if (reason==='Python 3.9+ unavailable')
      return tr('未找到可用的 Python 3.9+ 运行环境。','Python 3.9+ is unavailable.')
    if (reason==='活动栏状态已变化，请刷新')
      return tr('活动栏状态已变化，请刷新','Activity bar state changed. Check again.')
    if (reason==='控制器已重启')
      return tr('控制器已重启，请重新核对状态。','Controller restarted. Check again.')
    if (reason==='取消请求缺少目标动作标识')
      return tr('取消请求缺少目标动作标识。','Cancel request is missing the target action ID.')
    if (reason==='当前阶段不可取消')
      return tr('当前阶段不可取消。','This stage cannot be cancelled.')
    if (reason==='目标任务已结束或已变更')
      return tr('目标任务已结束或已变更。','The target task already finished or changed.')
    if (reason==='操作正在进行中，请稍候')
      return tr('操作正在进行中，请稍候。','Another operation is already in progress. Please wait.')
    if (reason==='已有撤销操作正在进行')
      return tr('已有撤销操作正在进行。','A revoke operation is already in progress.')
    if (reason==='state io error')
      return tr('无法读取状态文件，请检查目录权限。','Cannot read state files. Check directory permissions.')
    return reason
  }

  const box=$('railOffer'), toggle=$('railToggle'), note=$('railNote'), diag=$('railDiag')
  const autoWrap=$('railAutoWrap'), autoToggle=$('railAutoToggle'), autoLabel=$('railAutoLabel')
  let shown=false,status={},hasStatus=false,sending=false,cancelling=false
  let wantAuto=true,lastActive=null
  let lastControllerId=null,lastSeq=-1,maxSeenActionId=-1
  // Item 07: Remember retired controllerIds so late pushes/replies can never re-takeover the view.
  const retiredControllers=new Set()
  let activeReq=null // {action, controllerId, actionId, userClosed, superseded, beforeScope, beforeGeneration, beforeRevokedGeneration, beforePersisted, beforeDisabled, timer}
  let retryOf=null
  // Item 08: Bind notice to controller/state facts so newer authoritative facts auto-invalidate it.
  let outcomeNotice=null // {text, controllerId, generation, lastRevokedGeneration, active, scope, state}
  let windowState=null,windowTimer=null
  const terminalBuf=new Map() // key = `${controllerId}:${actionId}`
  const settledKeys=new Set()

  function termKey(controllerId,actionId) {
    return (controllerId||'')+':'+actionId
  }

  function clearWindowTimer() {
    if (windowTimer) {
      clearTimeout(windowTimer)
      windowTimer=null
    }
  }

  function clearReqTimer() {
    if (activeReq?.timer) {
      clearTimeout(activeReq.timer)
      activeReq.timer=null
    }
  }

  function noticeStillValid(notice,s) {
    if (!notice || !s) return false
    if (notice.controllerId && s.controllerId && notice.controllerId!==s.controllerId) return false
    if (s.manualOnly || s.consentIoError || s.consentCorrupt ||
        s.state==='pending-recovery' || s.transaction==='conflict-manual-recovery') return false
    if (notice.retryOf && !matchesRetry(s,notice.retryOf)) return false
    if (notice.active!==Boolean(s.active)) return false
    if (notice.scope!==(s.scope ?? null)) return false
    if (notice.generation!==(s.generation ?? null)) return false
    if (notice.lastRevokedGeneration!==(s.lastRevokedGeneration ?? null)) return false
    if (notice.state!==(s.state ?? null)) return false
    if (notice.hash!==(s.hash ?? null)) return false
    if (notice.activeInstallEventId!==(s.activeInstallEventId ?? null)) return false
    return true
  }

  function setNotice(text,s,action=null) {
    outcomeNotice=text ? {
      text,
      action,retryOf,
      controllerId:s.controllerId ?? lastControllerId,
      generation:s.generation ?? null,
      lastRevokedGeneration:s.lastRevokedGeneration ?? null,
      active:Boolean(s.active),
      scope:s.scope ?? null,
      state:s.state ?? null,
      hash:s.hash ?? null,
      activeInstallEventId:s.activeInstallEventId ?? null
    } : null
  }

  function switchController(newId) {
    if (lastControllerId!==null && lastControllerId!==newId) {
      addBounded(retiredControllers,lastControllerId)
    }
    lastControllerId=newId
    lastSeq=-1
    maxSeenActionId=-1
    clearReqTimer()
    activeReq=null
    terminalBuf.clear()
    settledKeys.clear()
    retryOf=null
    outcomeNotice=null
  }

  function closePanel(returnFocus=false) {
    shown=false
    if (activeReq) activeReq.userClosed=true
    outcomeNotice=null
    if (diag) diag.open=false
    display()
    if (returnFocus) toggle.focus?.({preventScroll:true})
  }

  function settle(term,req) {
    const cid=term.controllerId ?? req?.controllerId ?? lastControllerId
    const id=term.actionId
    if (Number.isSafeInteger(id)) {
      const k=termKey(cid,id)
      if (settledKeys.has(k)) return
      addBounded(settledKeys,k)
    }
    // Item 04: ONLY explicit outcome === 'ok' counts as success (never infer from changed).
    const outcome=term.outcome || 'error'
    const act=req?.action
    const userClosed=Boolean(req?.userClosed)
    const superseded=Boolean(req?.superseded)
    if (activeReq===req) {
      clearReqTimer()
      activeReq=null
    }
    // Item 07: A superseded request ONLY ends its own tracking — never hides reload banner,
    // mutates retryOf, overwrites notices, or collapses the panel!
    if (superseded) return
    if (act && act.startsWith('revoke') && outcome==='ok') {
      const resultBanner=$('railResult')
      if (resultBanner) resultBanner.hidden=true
    }
    // Update retryOf strictly from backend-issued binding on revoke-revert failure (B2).
    if (act==='revoke-revert') {
      const binding=issuedRetry(term,outcome,term.revocationReceipt)
      retryOf=matchesRetry(status,binding) ? binding : null
    } else if (retryOf && !matchesRetry(term,retryOf)) {
      retryOf=null
    }
    // Outcome-specific honest notices (B3 & Item 08).
    let noticeText=null
    if (outcome==='rolled_back' && act==='revoke-revert' && retryOf) {
      noticeText=tr('左侧入口与自动恢复已停用。还原事务已回滚，Orca.app 仍待还原，请点击「重试还原」。',
        'The sidebar button and automatic recovery are off. The restore was rolled back. Click Retry restore to restore Orca.app.')
    } else if (outcome==='rolled_back') {
      const stateName=labels[term.state]?tr(...labels[term.state]):(term.state||'')
      noticeText=tr('原事务已回滚，当前文件状态：'+stateName+'。','Transaction rolled back. Current file state: '+stateName+'.')
    } else if (outcome==='cancelled') {
      if (act==='enable-once') {
        const known=!term.consentIoError && !term.consentCorrupt && !term.manualOnly &&
          term.state!=='needs-diagnostic' && typeof term.disabled==='boolean' &&
          typeof req.beforeDisabled==='boolean' && typeof req.beforePersisted==='boolean' &&
          Number.isSafeInteger(req.beforeGeneration) && Number.isSafeInteger(req.beforeRevokedGeneration) &&
          req.beforeRevokedGeneration>=0 && req.beforeRevokedGeneration<=req.beforeGeneration &&
          ['revoked','auto-heal-mac'].includes(req.beforeScope)
        const unchanged=known && term.scope===req.beforeScope && term.consentPersisted===req.beforePersisted &&
          term.generation===req.beforeGeneration && term.lastRevokedGeneration===req.beforeRevokedGeneration
        const saved=known && (!req.beforePersisted || req.beforeScope==='auto-heal-mac') &&
          term.scope==='revoked' && term.consentPersisted===true &&
          Number.isSafeInteger(term.generation) && term.generation===req.beforeGeneration+1 &&
          term.lastRevokedGeneration===(req.beforePersisted?req.beforeRevokedGeneration:term.generation)
        if (unchanged && req.beforePersisted && req.beforeScope==='revoked') {
          noticeText=tr('已取消检查，当前单次授权偏好保持不变。','Checks cancelled. Your existing single-build preference is unchanged.')
        } else if (unchanged && term.disabled===req.beforeDisabled) {
          noticeText=tr('已取消检查，尚未写入设置或修改 Orca.app。','Checks cancelled before saving settings or modifying Orca.app.')
        } else if (saved) {
          noticeText=term.disabled
            ? tr('已取消检查（已保存本次单次选择，但暂停标记仍存在）。',
                'Checks cancelled. Your single-build choice was saved and stop flags remain.')
            : req.beforeDisabled
              ? tr('已取消检查（已保存本次单次选择并已清除暂停标记）。',
                  'Checks cancelled. Your single-build choice was saved and stop flags were cleared.')
              : tr('已取消检查（已保存本次单次选择）。','Checks cancelled. Your single-build choice was saved.')
        } else {
          noticeText=tr('已取消检查，设置结果待核对。','Checks cancelled. Check your settings to verify the result.')
        }
      } else {
        noticeText=tr('已取消检查。','Checks cancelled.')
      }
    } else if (outcome==='error') {
      if (act==='revoke-revert') {
        const rec=term.revocationReceipt
        const curScope=term.currentConsent?.scope ?? term.scope
        const regranted=rec?.superseded || (rec?.status==='confirmed' &&
          (curScope==='auto-heal-mac' || (Number.isSafeInteger(rec.revokedGeneration) &&
           Number.isSafeInteger(term.generation) && term.generation>rec.revokedGeneration)))
        if (rec?.status==='confirmed' && rec.ledgerClosed===true && !regranted) {
          noticeText=tr('左侧入口与自动恢复已停用，但还原 Orca.app 失败','Sidebar button and automatic recovery are off, but restoring Orca.app failed')
            +(term.reason?'（'+localizeReason(term.reason)+'）':'')
            +(retryOf?tr('。请点击「重试还原」。','. Click Retry restore.'):tr('。请核对最新状态。','. Review the latest status.'))
        } else if (rec?.status==='unknown') {
          noticeText=rec.superseded
            ? tr('状态已被新的授权变更覆盖，请核对当前最新状态。','Status was superseded by a newer authorization change. Review the latest status.')
            : rec.ledgerClosed===false
              ? tr('授权可能已变更但账本未完整关闭，无法确认停用结果，请点击「重新检查」。',
                  'Authorization may have changed while ledger closure failed. Check again before retrying.')
              : tr('操作中断，无法核实授权是否已停用，请点击「重新检查」。',
                  'Operation interrupted and revocation could not be verified. Check again.')
        } else if (rec?.status==='not_done') {
          noticeText=tr('停用与还原未完成','Disable and restore did not complete')
            +(term.reason?'（'+localizeReason(term.reason)+'）':'')
            +tr('，请核对后重试。','. Review status and retry.')
        } else {
          noticeText=tr('关闭并还原失败','Disable and restore failed')
            +(term.reason?'（'+localizeReason(term.reason)+'）':'')
            +tr('，请核对最新状态。','. Review the latest status.')
        }
      } else if (act==='revert' || act==='retry-revert') {
        noticeText=tr('还原 Orca.app 失败','Failed to restore Orca.app')
          +(term.reason?'（'+localizeReason(term.reason)+'）':'')
          +tr('。','.')
      } else if (act==='grant' || act==='disable-auto') {
        noticeText=tr('自动恢复设置未生效','Automatic recovery change failed')
          +(term.reason?'（'+localizeReason(term.reason)+'）':'')
          +tr('。','.')
      } else if (term.reason) {
        noticeText=localizeReason(term.reason)
      }
    }
    if (!superseded) setNotice(noticeText,term,act)
    // Auto-collapse whitelist (B3 & Item 07): only non-superseded, explicit ok on whitelisted actions.
    if (outcome==='ok' && AUTO_CLOSE_ACTIONS.has(act) && !userClosed && !superseded) {
      shown=false
      outcomeNotice=null
      if (diag) diag.open=false
    }
  }

  function applyIncoming(next,fromReply=false,replyReq=null) {
    if (!next || typeof next!=='object') return
    // Item 07: Drop any late push or reply from a retired controllerId.
    if (next.controllerId) {
      if (retiredControllers.has(next.controllerId)) return
      if (lastControllerId===null) lastControllerId=next.controllerId
      else if (next.controllerId!==lastControllerId) {
        if (fromReply) return
        switchController(next.controllerId)
      }
    }
    const cid=next.controllerId ?? lastControllerId
    if (Number.isSafeInteger(next.actionId) && next.actionId>maxSeenActionId) {
      maxSeenActionId=next.actionId
    }
    // Buffer terminal results keyed by (controllerId, actionId) independently of seq (M2 & Item 07).
    if (next.settled===true && Number.isSafeInteger(next.actionId)) {
      pushBounded(terminalBuf,termKey(cid,next.actionId),next)
    }
    // Never roll back view to a lower seq (same seq is immutable).
    const hasSeq=Number.isSafeInteger(next.seq)
    if (!hasSeq || next.seq>lastSeq) {
      if (hasSeq) lastSeq=next.seq
      const prevActive=lastActive
      const prevInstall=status.installEventId ?? null
      const prevGen=status.bridgeGen ?? null
      status=next
      hasStatus=true
      if (prevActive!==null && prevActive!==Boolean(status.active)) wantAuto=true
      lastActive=Boolean(status.active)
      if ((status.installEventId ?? null)!==prevInstall || (status.bridgeGen ?? null)!==prevGen || !status.active) {
        clearWindowTimer()
        windowState=null
      }
      if (retryOf && !matchesRetry(status,retryOf)) retryOf=null
      if (outcomeNotice && !noticeStillValid(outcomeNotice,status)) outcomeNotice=null
    }
    // Item 07: Mark request as superseded whenever a newer actionId has been observed on this controller.
    if (activeReq && Number.isSafeInteger(activeReq.actionId) && activeReq.actionId<maxSeenActionId) {
      activeReq.superseded=true
      clearReqTimer()
      activeReq=null
    }
    if (replyReq && Number.isSafeInteger(replyReq.actionId) && replyReq.actionId<maxSeenActionId) {
      replyReq.superseded=true
    }
    const req=replyReq || activeReq
    if (req && (!req.controllerId || !cid || req.controllerId===cid)) {
      const targetId=req.actionId
      const buffered=Number.isSafeInteger(targetId) ? terminalBuf.get(termKey(cid,targetId)) : null
      if (buffered) {
        settle(buffered,req)
      } else if (fromReply && !next.busy && !next.metaBusy && (next.settled===true || next.outcome)) {
        settle(next,req)
      }
    }
    display()
  }

  // Item 08: Cancel is a control message for the in-flight activeReq — NEVER overwrites activeReq.action!
  async function sendCancel() {
    if (cancelling || !shown) return
    cancelling=true
    display()
    try {
      const input={action:'cancel',targetActionId:status.actionId}
      if (lastControllerId) input.controllerId=lastControllerId
      const reply=await request('railChange',input)
      if (reply && typeof reply==='object') applyIncoming(reply,false,null)
    } catch (error) {
      setNotice(localizeReason(error?.message || tr('取消失败，请核对当前状态。','Could not cancel. Review current status.')),status)
    } finally {
      cancelling=false
      display()
    }
  }

  async function change(action,extra={}) {
    if (action==='cancel') return sendCancel()
    if (sending || !shown) return
    if (action==='retry-revert' && (!retryOf || !matchesRetry(status,retryOf))) return
    sending=true
    outcomeNotice=null
    const req={
      action,
      controllerId:lastControllerId,
      actionId:null,
      userClosed:false,
      superseded:false,
      beforeScope:status.scope ?? null,
      beforeGeneration:Number.isSafeInteger(status.generation) ? status.generation : null,
      beforeRevokedGeneration:Number.isSafeInteger(status.lastRevokedGeneration) ? status.lastRevokedGeneration : null,
      beforePersisted:status.consentPersisted,
      beforeDisabled:typeof status.disabled==='boolean' ? status.disabled : null,
      timer:null
    }
    activeReq=req
    display()
    try {
      const input={action,confirm:true,...extra}
      if (action==='retry') {
        delete input.confirm
      } else if (action==='disable-auto') {
        input.generation=status.generation
      } else if (action==='enable' || action==='enable-once' || action==='enable-auto') {
        input.hash=status.hash
        input.clearDisabled=true
        if (action==='enable-once' || action==='enable-auto') {
          input.generation=status.generation
          const expect=buildTargetExpect(status)
          if (expect) input.targetExpect=expect
        }
      } else if (action==='grant' || action==='upgrade') {
        input.hash=status.hash
        input.generation=status.generation
      } else if (action==='retry-revert') {
        input.hash=retryOf.hash
        input.retryOf=retryOf
      } else if (action==='revert' || action==='revoke-revert') {
        input.hash=status.hash
        const expect=buildTargetExpect(status)
        if (expect) input.targetExpect=expect
      } else if (action==='revoke') {
        input.hash=status.hash
      }
      const reply=await request('railChange',input)
      if (!reply || typeof reply!=='object') return
      // Item 07: Drop reply from retired controller immediately.
      if (activeReq!==req || (reply.controllerId && retiredControllers.has(reply.controllerId))) return
      if (reply.controllerId && !req.controllerId) req.controllerId=reply.controllerId
      const acceptedId=Number.isSafeInteger(reply.acceptedActionId) ? reply.acceptedActionId
        : (Number.isSafeInteger(reply.actionId) ? reply.actionId : null)
      req.actionId=acceptedId
      if (Number.isSafeInteger(acceptedId) && acceptedId<maxSeenActionId) {
        req.superseded=true
        clearReqTimer()
        activeReq=null
        return
      }
      applyIncoming(reply,true,req)
      if (activeReq===req && (reply.busy || reply.metaBusy)) {
        const watchedId=req.actionId
        req.timer=setTimeout(()=>{
          if (activeReq!==req || req.actionId!==watchedId) return
          void request('snapshot',{}).then(res=>res?.rail && applyIncoming(res.rail,false)).catch(()=>{})
        },LOST_TERMINAL_MS)
      }
    } catch (error) {
      if (activeReq!==req || req.superseded) return
      clearReqTimer()
      activeReq=null
      setNotice(localizeReason(error?.message || tr('状态已变化，请重新检查','State changed. Check again.')),status)
    } finally {
      sending=false
      display()
    }
  }

  function control(id,label,action,show,disabledOverride=false,extra={}) {
    const button=$(id)
    if (!button) return
    button.hidden=!show
    button.textContent=label
    button.disabled=disabledOverride
    button.onclick=()=>button.hidden||button.disabled?undefined:change(action,extra)
  }

  function formatWindowDiag(s) {
    if (!s.active) return null
    if (!windowState || !windowState.probed || Date.now()-windowState.at>=WINDOW_TTL_MS ||
        (windowState.installEventId ?? null)!==(s.installEventId ?? null) ||
        (windowState.bridgeGen ?? null)!==(s.bridgeGen ?? null)) {
      return tr('当前窗口握手：检测中','This window handshake: checking')
    }
    const navPart=windowState.ready
      ? tr('当前窗口导航已连接','This window navigation connected')
      : windowState.reloadEvent
        ? tr('当前窗口未握手（请按 ⌘R 或点顶部重载）','This window not connected (press ⌘R or reload)')
        : tr('当前窗口正在等待握手','Waiting for this window handshake')
    const drawerPart=windowState.drawerReady===true
      ? tr('宽屏原生会话就绪','Wide-view native chat ready')
      : windowState.drawerReady===false
        ? tr('宽屏原生会话未就绪','Wide-view native chat unavailable')
        : windowState.drawerReady==='paused'
          ? tr('宽屏原生会话已随设置展开暂停','Wide-view native chat paused while settings are open')
          : tr('宽屏原生会话未探测','Wide-view native chat not probed')
    return navPart+' · '+drawerPart
  }

  function display() {
    toggle.hidden=false
    const s=status
    const conflict=s.transaction==='conflict-manual-recovery'
    const pending=s.state==='pending-recovery' || conflict
    const corrupt=Boolean(s.consentCorrupt)
    const ioError=Boolean(s.consentIoError)
    const manualOnly=Boolean(s.manualOnly || (pending && (corrupt || ioError)) || ioError)
    const working=Boolean(sending || s.busy || s.metaBusy || s.retrying)
    const warn=Boolean(s.error || corrupt || ioError || s.state==='needs-diagnostic' || pending || s.dependencyInvalidated)

    const hasValidGen=!corrupt && !ioError && Number.isSafeInteger(s.generation) && s.generation>=0 && s.state!=='checking'
    const auto=s.scope==='auto-heal-mac'
    const persisted=s.consentPersisted===true || (s.consentPersisted===undefined && auto)
    const canDisableSavedAuto=hasValidGen && persisted && auto && !pending
    const paused=auto && !corrupt && !ioError && Boolean(s.pausedReason)
    const recovering=auto && !paused && !s.disabled && !corrupt && !ioError

    const restore=Boolean(s.hash) && !pending && !ioError && !manualOnly &&
      (s.active || ['recorded-installed','recorded-legacy','current-candidate','unrecognized-reconstructable'].includes(s.state))
    const enable=Boolean(s.hash) && !s.active && !pending && !corrupt && !ioError && Boolean(s.qualified) &&
      ['factory','grouped-base','recorded-installed','recorded-legacy','current-candidate'].includes(s.state)
    const canGrant=Boolean(s.active) && !recovering && Boolean(s.qualified) && Boolean(s.hash) &&
      !pending && !s.disabled && !corrupt && !ioError && hasValidGen
    const canRetryRestore=Boolean(retryOf && !s.active && !pending && !corrupt && !ioError &&
      restore && s.scope==='revoked' && matchesRetry(s,retryOf))
    const depComboRestore=Boolean(!s.active && restore && !enable && s.dependencyInvalidated &&
      s.activeInstallEventId && s.activeInstallClosed===false)

    const unsupported=s.version==='1.4.324' || s.capabilities?.nativePicker===false
    const upgrade=bridgeUpgrade(s)
    const reads=s.capabilities?.readSync
    const readReason=readReasons[s.capabilities?.readSyncReason]
    const stateKey=conflict?s.transaction:s.state
    const description=labels[stateKey]?tr(...labels[stateKey]):(stateKey||'')

    const progress=s.metaBusy ? tr(' · 正在保存',' · Saving')
      : s.retrying && !s.busy ? tr(' · 等待重试',' · Retrying')
      : s.busy ? tr(' · 正在检查',' · Checking') : ''
    const topLabel=s.active ? tr('左侧入口已开启','Sidebar button enabled')
      : enable ? tr('开启左侧入口','Enable sidebar button') : tr('左侧入口','Sidebar button')
    toggle.textContent=topLabel+(progress || (warn?tr(' · 需处理',' · Check setup'):''))
    toggle.toggleAttribute('data-enable',enable && !working)
    toggle.toggleAttribute('data-problem',warn)
    toggle.setAttribute('aria-expanded',String(shown))
    box.hidden=!shown
    if (!shown && diag) diag.open=false

    const pauseDetail=paused
      ? (pauseReasons[s.pausedReason]?tr(...pauseReasons[s.pausedReason]):s.pausedReason)
      : ''

    let busyLine=''
    if (s.metaBusy) busyLine=tr('正在保存自动恢复设置…','Saving automatic recovery setting…')
    else if (s.busy && s.stage==='commit') busyLine=tr('正在写入 Orca.app，请勿关闭窗口…','Writing Orca.app. Do not close this window…')
    else if (s.busy) {
      const stName=stageLabels[s.stage]?tr(...stageLabels[s.stage]):(s.stage||tr('检查中','checking'))
      busyLine=tr('正在检查（'+stName+'）…','Checking ('+stName+')…')
    } else if (s.retrying) busyLine=tr('正在等待自动重试…','Waiting to retry automatically…')

    // Item 08 & 12: NEVER let historical notice hide G1, active setting errors, or current risk copy!
    const validNotice=outcomeNotice && noticeStillValid(outcomeNotice,s) ? outcomeNotice.text : null
    const summaryParts=[]
    if (busyLine) summaryParts.push(busyLine)
    if (ioError && s.outcome==='cancelled' && outcomeNotice?.action==='enable-once')
      summaryParts.push(outcomeNotice.text)
    if (manualOnly) {
      summaryParts.push(ioError
        ? tr('无法读取设置状态文件，请检查权限后重新检查，禁止自动写入。','Cannot read state files. Check file permissions before retrying; writes are blocked.')
        : pending
          ? tr('存在未完成事务且状态文件异常，已锁定保护现场与备份，请按诊断说明人工核对。','Pending transaction with corrupted state. Files and backups are locked for manual recovery.')
          : tr('状态账本文件已损坏，已锁定保护现场与备份，请按诊断说明人工核对。','State ledger is corrupted. Files and backups are locked for manual recovery.'))
    } else if (conflict) {
      summaryParts.push(tr('检测到外部并发修改，已锁定现场保护备份，请按诊断说明人工核对。','External change conflict detected. Files and backups are preserved for manual recovery.'))
    } else if (pending) {
      summaryParts.push(tr('上次修改或还原未完成，点击「恢复原事务」将核对备份证据并安全收尾或回滚。','Previous change was interrupted. Resume transaction to verify backups and finish or roll back safely.'))
    } else if (corrupt) {
      summaryParts.push(s.recoverableByRevoke
        ? tr('授权记录异常，请先撤销异常授权后再重新确认。','Authorization record is inconsistent. Revoke it before confirming again.')
        : tr('状态文件已损坏，无法自动修复，请按诊断说明人工核对。','State files are corrupted and cannot be repaired automatically. Inspect manually.'))
    } else {
      if (validNotice) summaryParts.push(validNotice)
      // Surface active setting error or non-active failure reason clearly (Item 08).
      if (s.reason && !canRetryRestore) {
        const localized=localizeReason(s.reason)
        if (!validNotice || !validNotice.includes(localized)) {
          if (!s.active || s.error || s.reason==='native_chat_unavailable') summaryParts.push(localized)
        }
      }
      // Surface memory or disk backoff on BOTH active and inactive states (Item 09).
      if (s.backoff) {
        summaryParts.push(s.permanent
          ? tr('当前版本预检未通过，可在诊断信息中点击「重新检查」。','Checks failed for this build. Use Diagnostics → Check again to recheck.')
          : tr('操作处于冷却退避中，可在诊断信息中点击「重新检查」立即清除。','Retry backoff active. Use Diagnostics → Check again to clear it now.'))
      }
      if (s.active) {
        if (paused) summaryParts.push(tr('自动恢复已暂停：'+pauseDetail+'。开启开关可重新授权，或在诊断信息中停止已保存的自动授权。',
          'Automatic recovery paused: '+pauseDetail+'. Turn the switch on to re-authorize, or stop saved recovery in Diagnostics.'))
        if (upgrade) {
          const items=[upgrade.drawer && tr('宽屏原生会话','wide-view native chat'),
            upgrade.reads && tr('本机已读同步','local read sync'),
            upgrade.navigation && tr('跨窗口跳转','cross-window navigation'),
            upgrade.picker && tr('模型切换','model switching')].filter(Boolean).join(isEnglish?', ':'、')
          summaryParts.push(tr('可更新并检测：'+items+'，更新后需重载窗口（不改自动恢复设置）。',
            'Update available to check: '+items+'. Reload window after updating (recovery setting unchanged).'))
        }
        if (!paused && !upgrade && !validNotice && !s.error && s.reason!=='native_chat_unavailable') {
          summaryParts.push(tr('已生效 · 会修改 Orca.app（严格签名失败），卸载前请点「关闭并还原」。',
            'Active · Modifies Orca.app (strict signature checks fail). Use Disable and restore before uninstalling.'))
        }
      } else if (canRetryRestore) {
        if (!validNotice)
          summaryParts.push(tr('左侧入口与自动恢复已停用，但 Orca.app 尚未还原，请点击「重试还原」。',
            'Sidebar button and automatic recovery are off, but Orca.app is not yet restored. Click Retry restore.'))
      } else if (enable) {
        if (restore) {
          summaryParts.push(tr('左侧入口未开启，但 Orca.app 仍有已登记补丁（严格签名失败）。',
            'Sidebar button is off, but Orca.app still has a recorded patch (strict signature fails).'))
        } else {
          summaryParts.push(tr('会备份并修改 Orca.app（严格签名将失败），卸载前请还原。',
            'Backs up and modifies Orca.app (strict signature checks will fail). Restore before uninstalling.'))
        }
        if (s.disabled) {
          summaryParts.push(tr('开启会先清除两处暂停标记（即使预检失败，标记也会被清除）。',
            'Enabling clears both stop flags first (even if checks fail).'))
        }
        if (wantAuto && (paused || (s.scope==='revoked' && persisted))) {
          summaryParts.push(tr('勾选并点击将重新授权升级自动恢复。','Enabling with auto-recovery checked will re-authorize upgrade recovery.'))
        }
        if (paused) summaryParts.push(tr('已保存的自动恢复已暂停：'+pauseDetail+'。','Saved automatic recovery is paused: '+pauseDetail+'.'))
      } else if (restore) {
        summaryParts.push(s.dependencyInvalidated
          ? tr('宿主依赖已变化，当前入口已停用；请点「关闭并还原」恢复 Orca.app。',
              'Host dependencies changed and the integration is disabled. Use Disable and restore.')
          : s.state==='unrecognized-reconstructable'
            ? tr('检测到未知修改，请先还原 Orca.app。','Unknown changes detected. Restore Orca.app first.')
            : tr('当前环境无法启用左侧入口，但可还原 Orca.app 中的已有修改。','Cannot enable sidebar button here, but existing Orca.app changes can be restored.'))
      } else if (!s.reason && !validNotice) {
        summaryParts.push(tr('暂不支持开启左侧入口（'+description+'），当前使用左下角基础入口。',
          'Sidebar button unavailable ('+description+'). Using the standard status bar entry.'))
      }
    }
    $('railSummary').textContent=summaryParts.filter(Boolean).join(' · ')

    if (shown && diag && !diag.dataset.userToggled && (manualOnly || conflict || corrupt || (!s.active && !enable))) {
      diag.open=true
    }

    const inG1=manualOnly || conflict || pending || corrupt
    const showCancel=Boolean(s.cancellable)
    control('railCancel',tr('取消检查','Cancel checks'),'cancel',showCancel,cancelling)

    const showRecover=!manualOnly && pending && !conflict
    control('railRecover',tr('恢复原事务','Resume transaction'),'recover',showRecover,working)

    const showConflictRevoke=!manualOnly && conflict &&
      (auto || s.active || (hasValidGen && Number.isSafeInteger(s.lastRevokedGeneration) && s.lastRevokedGeneration<s.generation))
    const showCorruptRevoke=!manualOnly && !pending && corrupt && Boolean(s.recoverableByRevoke)
    const revokeLabel=showCorruptRevoke
      ? tr('撤销异常授权','Revoke corrupted authorization')
      : tr('撤销授权（保护现场）','Revoke authorization (keep files)')
    control('railRevoke',revokeLabel,'revoke',showConflictRevoke || showCorruptRevoke,working)

    const showConfirm=!inG1 && !canRetryRestore && enable
    control('railConfirm',tr('开启左侧入口','Enable sidebar button'),
      wantAuto?'enable-auto':'enable-once',showConfirm,working)

    const showAutoControl=!inG1 && (showConfirm || Boolean(s.active))
    autoWrap.hidden=!showAutoControl
    if (showAutoControl) {
      if (s.active) {
        autoToggle.setAttribute('role','switch')
        autoToggle.checked=recovering
        autoToggle.setAttribute('aria-checked',String(recovering))
        const canToggle=recovering ? canDisableSavedAuto : canGrant
        autoToggle.disabled=working || !canToggle
        autoLabel.textContent=paused
          ? tr('Orca 升级时自动恢复（已暂停）','Auto-recover after Orca upgrades (paused)')
          : tr('Orca 升级时自动恢复','Auto-recover after Orca upgrades')
        autoToggle.onchange=()=>{
          if (autoToggle.disabled) return
          const targetOn=autoToggle.checked
          autoToggle.checked=recovering
          void change(targetOn?'grant':'disable-auto')
        }
      } else {
        autoToggle.removeAttribute('role')
        autoToggle.removeAttribute('aria-checked')
        autoToggle.checked=wantAuto
        autoToggle.disabled=working
        autoLabel.textContent=tr('Orca 升级时自动恢复','Auto-recover after Orca upgrades')
        autoToggle.onchange=()=>{
          wantAuto=autoToggle.checked
          display()
        }
      }
    }

    const updateLabel=upgrade?.drawer ? tr('更新并检测原生会话','Update and check native chat')
      : upgrade?.reads && !upgrade.navigation && !upgrade.picker ? tr('更新并检测已读同步','Update and check read sync')
      : upgrade?.navigation && upgrade.picker ? tr('更新跨窗口跳转和模型切换','Update cross-window navigation and model switching')
      : upgrade?.navigation ? tr('更新跨窗口跳转','Update cross-window navigation')
      : tr('更新并检测模型切换','Update and check model switching')
    control('railOnce',updateLabel,'upgrade',!inG1 && Boolean(upgrade),working)

    const showUndo=!inG1 && ((Boolean(s.active) && restore) || depComboRestore)
    control('railUndo',tr('关闭并还原','Disable and restore'),'revoke-revert',showUndo,working)

    const showRestoreBtn=!inG1 && !depComboRestore && (canRetryRestore || (!s.active && restore))
    const restoreBtnLabel=canRetryRestore ? tr('重试还原','Retry restore') : tr('还原 Orca.app','Restore Orca.app')
    const restoreBtnAction=canRetryRestore ? 'retry-revert' : 'revert'
    const restoreBtn=$('railRestore')
    if (restoreBtn) restoreBtn.classList.toggle('primary',canRetryRestore || (!enable && restore))
    control('railRestore',restoreBtnLabel,restoreBtnAction,showRestoreBtn,working)

    const showTopStopAuto=!inG1 && !s.active && !enable && !depComboRestore && canDisableSavedAuto
    control('railStopAuto',tr('停用自动恢复','Turn off automatic recovery'),'disable-auto',showTopStopAuto,working)

    control('railRetry',tr('重新检查','Check again'),'retry',!working,working)
    const showDiagStopAuto=!inG1 && canDisableSavedAuto &&
      ((Boolean(s.active) && paused) || (!s.active && enable))
    const diagStopLabel=paused
      ? tr('停止已保存的自动授权','Turn off saved auto-recovery')
      : tr('立即停用自动恢复','Turn off automatic recovery now')
    control('railDiagStopAuto',diagStopLabel,'disable-auto',showDiagStopAuto,working)

    const winDiag=formatWindowDiag(s)
    const diagParts=[
      s.version,
      s.electron && ('Electron '+s.electron),
      description,
      winDiag,
      s.active && s.capabilities?.nativeChatProbe===1 && s.capabilities.nativeChatEmbed &&
        tr('宽屏原生会话需当前窗口握手成功','Wide-view native chat requires a live window handshake'),
      s.active && (s.capabilities?.nativeChatProbe!==1 || s.capabilities?.nativeChatEmbed===false) &&
        tr('右栏使用最近消息','The drawer shows recent messages'),
      upgrade?.drawer && tr('更新时将验证宽屏原生会话','The update will check wide-view native chat'),
      s.active && reads && tr('已安装本机会话已读同步','Local read sync installed'),
      s.active && readReason && [tr('仅看板已读','Board-local reads'),tr(...readReason)].join(' · '),
      upgrade?.reads && tr('更新时将验证本机会话已读同步','The update will check local read sync'),
      unsupported && tr('当前构建不支持切换模型','This build does not support model switching.'),
      s.qualified===false && tr('当前环境未通过兼容性检查','Compatibility checks did not pass'),
      s.disabled && tr('存在停用标记 disabled-v2','Stop flag disabled-v2 present'),
      paused && tr('暂停原因：'+s.pausedReason,'Paused reason: '+s.pausedReason),
      s.backoff && s.reason && tr('退避原因：'+s.reason,'Backoff reason: '+s.reason),
      s.stage && (stageLabels[s.stage]?tr('阶段：'+stageLabels[s.stage][0],'Stage: '+stageLabels[s.stage][1]):s.stage),
      (s.active || restore || pending || conflict) && tr('备份目录：'+BACKUP_DIR,'Backups: '+BACKUP_DIR),
      (conflict || manualOnly) && tr('离线只读核对：python3 -IB rail/restore.py audit（保留现场与备份，勿盲目覆写）',
        'Offline read-only check: python3 -IB rail/restore.py audit (preserve files and backups)'),
      (!conflict && !manualOnly && ((corrupt && !s.recoverableByRevoke) || (auto && !canDisableSavedAuto))) &&
        tr('离线撤权命令：python3 -IB rail/restore.py revoke','Offline revoke: python3 -IB rail/restore.py revoke')
    ].filter(Boolean)
    note.textContent=diagParts.join(' · ')
  }

  toggle.onclick=()=>{
    shown=!shown
    if (shown) {
      wantAuto=true
      if (outcomeNotice && !noticeStillValid(outcomeNotice,status)) outcomeNotice=null
      if (diag) delete diag.dataset.userToggled
    } else {
      if (activeReq) activeReq.userClosed=true
      outcomeNotice=null
    }
    display()
  }

  $('railClose').onclick=()=>closePanel(true)

  if (diag) {
    diag.addEventListener('toggle',()=>{
      if (shown) diag.dataset.userToggled='1'
    })
  }

  box.addEventListener('keydown',event=>{
    if (event.key==='Escape' && !box.hidden) {
      event.preventDefault()
      event.stopPropagation()
      closePanel(true)
    }
  })

  const update=next=>applyIncoming(next,false)
  update.acceptedInstall=()=>({
    received:hasStatus,controllerId:lastControllerId,
    installEventId:status.installEventId ?? null,
    bridgeGen:status.bridgeGen ?? null
  })
  update.setWindowState=next=>{
    clearWindowTimer()
    windowState=next
    if (next?.probed) {
      windowTimer=setTimeout(()=>{
        windowTimer=null
        windowState=null
        if (shown) display()
      },WINDOW_TTL_MS)
    }
    if (shown) display()
  }
  return update
}
