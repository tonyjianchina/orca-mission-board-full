import {bridgeUpgrade} from './bridge-upgrade.js'
import {$} from './dom.js'
import {english} from './locale.js'

const tr=(zh,en)=>english?en:zh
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
  return reason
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

function matchesBinding(s,b) {
  if (!b || !s) return false
  return s.version===b.version &&
    s.appAsarHash===b.appAsarHash &&
    s.hash===b.hash &&
    s.generation===b.generation &&
    s.lastRevokedGeneration===b.lastRevokedGeneration &&
    (s.activeInstallEventId ?? null)===(b.activeInstallEventId ?? null) &&
    (s.activeInstallClosed ?? null)===(b.activeInstallClosed ?? null) &&
    (s.lastTxId ?? null)===(b.lastTxId ?? null)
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

export function railControls(request) {
  const box=$('railOffer'), toggle=$('railToggle'), note=$('railNote'), diag=$('railDiag')
  const autoWrap=$('railAutoWrap'), autoToggle=$('railAutoToggle'), autoLabel=$('railAutoLabel')
  let shown=false,status={},sending=false
  let wantAuto=true,lastActive=null
  let lastControllerId=null,lastSeq=-1
  let activeReq=null // {action, actionId, userClosed, timer}
  let retryOf=null,lastOutcomeNotice=null
  let windowState=null,windowTimer=null
  const terminalBuf=new Map()
  const settledIds=new Set()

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

  function resetControllerState(controllerId) {
    lastControllerId=controllerId
    lastSeq=-1
    clearReqTimer()
    activeReq=null
    terminalBuf.clear()
    settledIds.clear()
    retryOf=null
  }

  function closePanel(returnFocus=false) {
    shown=false
    if (activeReq) activeReq.userClosed=true
    if (diag) diag.open=false
    display()
    if (returnFocus) toggle.focus?.({preventScroll:true})
  }

  function settle(term,action) {
    const id=term.actionId
    if (Number.isSafeInteger(id)) {
      if (settledIds.has(id)) return
      addBounded(settledIds,id)
    }
    const outcome=term.outcome ?? (term.error ? 'error' : term.changed ? 'ok' : 'error')
    const act=action || activeReq?.action
    const userClosed=Boolean(activeReq?.userClosed)
    clearReqTimer()
    activeReq=null
    if (act && act.startsWith('revoke') && outcome==='ok') {
      const resultBanner=$('railResult')
      if (resultBanner) resultBanner.hidden=true
    }
    // Update retryOf strictly from backend-issued binding on revoke-revert failure (B2).
    if (act==='revoke-revert' && outcome==='error' && term.retryOf && matchesBinding(term,term.retryOf)) {
      retryOf=term.retryOf
    } else if (outcome==='ok' || (retryOf && !matchesBinding(term,retryOf))) {
      retryOf=null
    }
    // Outcome-specific honest notices (B3).
    lastOutcomeNotice=null
    if (outcome==='rolled_back') {
      const stateName=labels[term.state]?tr(...labels[term.state]):(term.state||'')
      lastOutcomeNotice=tr('原事务已回滚，当前文件状态：'+stateName+'。','Transaction rolled back. Current file state: '+stateName+'.')
    } else if (outcome==='cancelled' && act==='enable-once') {
      lastOutcomeNotice=tr('已取消检查（先前已保存的单次选择与已清除的暂停标记保持不变）。',
        'Checks cancelled. Your saved single-build choice and cleared stop flags remain in place.')
    } else if (outcome==='error') {
      if (act==='revoke-revert') {
        const rec=term.revocationReceipt
        const curScope=term.currentConsent?.scope ?? term.scope
        const regranted=rec?.status==='confirmed' &&
          (curScope==='auto-heal-mac' || (Number.isSafeInteger(rec.revokedGeneration) &&
           Number.isSafeInteger(term.generation) && term.generation>rec.revokedGeneration))
        if (rec?.status==='confirmed' && rec.ledgerClosed===true && !regranted) {
          lastOutcomeNotice=tr('左侧入口与自动恢复已停用，但还原 Orca.app 失败','Sidebar button and automatic recovery are off, but restoring Orca.app failed')
            +(term.reason?'（'+localizeReason(term.reason)+'）':'')
            +(retryOf?tr('。请点击「重试还原」。','. Click Retry restore.'):tr('。请核对最新状态。','. Review the latest status.'))
        } else if (rec?.status==='unknown') {
          lastOutcomeNotice=rec.ledgerClosed===false
            ? tr('授权可能已变更但账本未完整关闭，无法确认停用结果，请点击「重新检查」。',
                'Authorization may have changed while ledger closure failed. Check again before retrying.')
            : tr('操作中断，无法核实授权是否已停用，请点击「重新检查」。',
                'Operation interrupted and revocation could not be verified. Check again.')
        } else if (rec?.status==='not_done') {
          lastOutcomeNotice=tr('停用与还原未完成','Disable and restore did not complete')
            +(term.reason?'（'+localizeReason(term.reason)+'）':'')
            +tr('，请核对后重试。','. Review status and retry.')
        } else {
          lastOutcomeNotice=tr('关闭并还原失败','Disable and restore failed')
            +(term.reason?'（'+localizeReason(term.reason)+'）':'')
            +tr('，请核对最新状态。','. Review the latest status.')
        }
      } else if (act==='revert' || act==='retry-revert') {
        lastOutcomeNotice=tr('还原 Orca.app 失败','Failed to restore Orca.app')
          +(term.reason?'（'+localizeReason(term.reason)+'）':'')
          +tr('。','.')
      }
    }
    // Auto-collapse whitelist (B3): never auto-collapse grant/disable-auto/retry/cancel/revoke or non-ok.
    if (outcome==='ok' && AUTO_CLOSE_ACTIONS.has(act) && !userClosed) {
      shown=false
      if (diag) diag.open=false
    }
  }

  function applyIncoming(next,fromReply=false) {
    if (!next || typeof next!=='object') return
    if (next.controllerId && next.controllerId!==lastControllerId) {
      if (lastControllerId!==null) resetControllerState(next.controllerId)
      else lastControllerId=next.controllerId
    }
    // Buffer terminal results independently of seq so fast broadcasts are never lost (M2).
    if (next.settled===true && Number.isSafeInteger(next.actionId)) {
      pushBounded(terminalBuf,next.actionId,next)
    }
    // Never roll back view to a lower seq (same seq is immutable).
    const hasSeq=Number.isSafeInteger(next.seq)
    if (!hasSeq || next.seq>lastSeq) {
      if (hasSeq) lastSeq=next.seq
      const prevActive=lastActive
      const prevInstall=status.installEventId ?? null
      const prevGen=status.bridgeGen ?? null
      status=next
      if (prevActive!==null && prevActive!==Boolean(status.active)) wantAuto=true
      lastActive=Boolean(status.active)
      if ((status.installEventId ?? null)!==prevInstall || (status.bridgeGen ?? null)!==prevGen || !status.active) {
        windowState=null
      }
      if (retryOf && !matchesBinding(status,retryOf)) retryOf=null
    }
    // Check if our tracked request has been superseded by another window's higher actionId.
    if (activeReq && Number.isSafeInteger(activeReq.actionId) &&
        Number.isSafeInteger(next.actionId) && next.actionId>activeReq.actionId &&
        !next.busy && !next.metaBusy) {
      clearReqTimer()
      activeReq=null
    }
    // Settle our tracked request if its matching terminal is available.
    if (activeReq) {
      const targetId=activeReq.actionId
      const buffered=Number.isSafeInteger(targetId) ? terminalBuf.get(targetId) : null
      if (buffered) {
        settle(buffered,activeReq.action)
      } else if (fromReply && !next.busy && !next.metaBusy) {
        settle(next,activeReq.action)
      }
    }
    display()
  }

  async function change(action,extra={}) {
    if (sending || !shown) return
    sending=true
    lastOutcomeNotice=null
    activeReq={action,actionId:null,userClosed:false,timer:null}
    display()
    try {
      const input={action,confirm:true,...extra}
      if (action==='cancel') {
        delete input.confirm
        input.targetActionId=status.actionId
        if (lastControllerId) input.controllerId=lastControllerId
      } else if (action==='retry') {
        delete input.confirm
      } else if (action==='disable-auto') {
        input.generation=status.generation
      } else if (action==='enable' || action==='enable-once' || action==='enable-auto') {
        input.hash=status.hash
        input.clearDisabled=true
        if (action==='enable-once' || action==='enable-auto') input.generation=status.generation
      } else if (action==='grant' || action==='upgrade') {
        input.hash=status.hash
        input.generation=status.generation
      } else if (action==='retry-revert') {
        input.hash=retryOf?.hash ?? status.hash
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
      const acceptedId=Number.isSafeInteger(reply.acceptedActionId) ? reply.acceptedActionId
        : (Number.isSafeInteger(reply.actionId) ? reply.actionId : null)
      if (activeReq) activeReq.actionId=acceptedId
      if (action.startsWith('revoke') && !reply.error && !reply.busy && !reply.metaBusy) {
        const resultBanner=$('railResult')
        if (resultBanner) resultBanner.hidden=true
      }
      applyIncoming(reply,true)
      // Bounded single read-only re-audit if terminal rail-progress is dropped (M2).
      if (activeReq && (reply.busy || reply.metaBusy)) {
        const watchedId=activeReq.actionId
        activeReq.timer=setTimeout(()=>{
          if (!activeReq || activeReq.actionId!==watchedId) return
          void request('snapshot',{}).then(res=>res?.rail && applyIncoming(res.rail,false)).catch(()=>{})
        },LOST_TERMINAL_MS)
      }
    } catch (error) {
      clearReqTimer()
      activeReq=null
      lastOutcomeNotice=localizeReason(error?.message || tr('状态已变化，请重新检查','State changed. Check again.'))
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
      restore && s.scope==='revoked' && matchesBinding(s,retryOf))
    const depComboRestore=Boolean(!s.active && restore && !enable && s.dependencyInvalidated &&
      s.activeInstallEventId && s.activeInstallClosed===false)

    const unsupported=s.version==='1.4.324' || s.capabilities?.nativePicker===false
    const upgrade=bridgeUpgrade(s)
    const reads=s.capabilities?.readSync
    const readReason=readReasons[s.capabilities?.readSyncReason]
    const stateKey=conflict?s.transaction:s.state
    const description=labels[stateKey]?tr(...labels[stateKey]):(stateKey||'')

    // Header toggle button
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

    // Pause reason text (strictly scoped to scope === 'auto-heal-mac', M1)
    const pauseDetail=paused
      ? (pauseReasons[s.pausedReason]?tr(...pauseReasons[s.pausedReason]):s.pausedReason)
      : ''

    // Busy / waiting status line (G2)
    let busyLine=''
    if (s.metaBusy) busyLine=tr('正在保存自动恢复设置…','Saving automatic recovery setting…')
    else if (s.busy && s.stage==='commit') busyLine=tr('正在写入 Orca.app，请勿关闭窗口…','Writing Orca.app. Do not close this window…')
    else if (s.busy) {
      const stName=stageLabels[s.stage]?tr(...stageLabels[s.stage]):(s.stage||tr('检查中','checking'))
      busyLine=tr('正在检查（'+stName+'）…','Checking ('+stName+')…')
    } else if (s.retrying) busyLine=tr('正在等待自动重试…','Waiting to retry automatically…')

    // First-line human summary (#railSummary) — overlays prioritized over normal copy (M1)
    const summaryParts=[]
    if (busyLine) summaryParts.push(busyLine)
    if (lastOutcomeNotice) summaryParts.push(lastOutcomeNotice)
    else if (manualOnly) {
      summaryParts.push(ioError
        ? tr('无法读取设置状态文件，请检查权限后重新检查，禁止自动写入。','Cannot read state files. Check file permissions before retrying; writes are blocked.')
        : tr('存在未完成事务且授权记录异常，已锁定保护现场与备份，请按诊断说明人工核对。','Pending transaction with corrupted authorization. Files and backups are locked for manual recovery.'))
    } else if (conflict) {
      summaryParts.push(tr('检测到外部并发修改，已锁定现场保护备份，请按诊断说明人工核对。','External change conflict detected. Files and backups are preserved for manual recovery.'))
    } else if (pending) {
      summaryParts.push(tr('上次修改或还原未完成，点击「恢复原事务」将核对备份证据并安全收尾或回滚。','Previous change was interrupted. Resume transaction to verify backups and finish or roll back safely.'))
    } else if (corrupt) {
      summaryParts.push(s.recoverableByRevoke
        ? tr('授权记录异常，请先撤销异常授权后再重新确认。','Authorization record is inconsistent. Revoke it before confirming again.')
        : tr('状态文件已损坏，无法自动修复，请按诊断说明人工核对。','State files are corrupted and cannot be repaired automatically. Inspect manually.'))
    } else {
      if (s.reason && !s.active && !canRetryRestore) summaryParts.push(localizeReason(s.reason))
      if (s.reason==='native_chat_unavailable' && s.active) summaryParts.push(localizeReason(s.reason))
      if (s.backoff && !s.active) {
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
            upgrade.picker && tr('模型切换','model switching')].filter(Boolean).join(english?', ':'、')
          summaryParts.push(tr('可更新并检测：'+items+'，更新后需重载窗口（不改自动恢复设置）。',
            'Update available to check: '+items+'. Reload window after updating (recovery setting unchanged).'))
        }
        if (!paused && !upgrade && !lastOutcomeNotice && s.reason!=='native_chat_unavailable') {
          summaryParts.push(tr('已生效 · 会修改 Orca.app（严格签名失败），卸载前请点「关闭并还原」。',
            'Active · Modifies Orca.app (strict signature checks fail). Use Disable and restore before uninstalling.'))
        }
      } else if (canRetryRestore) {
        if (!lastOutcomeNotice)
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
      } else if (!s.reason) {
        summaryParts.push(tr('暂不支持开启左侧入口（'+description+'），当前使用左下角基础入口。',
          'Sidebar button unavailable ('+description+'). Using the standard status bar entry.'))
      }
    }
    $('railSummary').textContent=summaryParts.filter(Boolean).join(' · ')

    // Auto-expand #railDiag on severe blocking/diagnostic states when shown
    if (shown && diag && !diag.dataset.userToggled && (manualOnly || conflict || corrupt || (!s.active && !enable))) {
      diag.open=true
    }

    // Gate evaluation (G1–G4) with universal `working` lock (M1)
    const inG1=manualOnly || conflict || pending || corrupt
    const showCancel=Boolean(s.cancellable)
    control('railCancel',tr('取消检查','Cancel checks'),'cancel',showCancel,sending)

    // G1 actions
    const showRecover=!manualOnly && pending && !conflict
    control('railRecover',tr('恢复原事务','Resume transaction'),'recover',showRecover,working)

    const showConflictRevoke=!manualOnly && conflict &&
      (auto || s.active || (hasValidGen && Number.isSafeInteger(s.lastRevokedGeneration) && s.lastRevokedGeneration<s.generation))
    const showCorruptRevoke=!manualOnly && !pending && corrupt && Boolean(s.recoverableByRevoke)
    const revokeLabel=showCorruptRevoke
      ? tr('撤销异常授权','Revoke corrupted authorization')
      : tr('撤销授权（保护现场）','Revoke authorization (keep files)')
    control('railRevoke',revokeLabel,'revoke',showConflictRevoke || showCorruptRevoke,working)

    // G3 & G4 actions (strictly hidden during G1)
    const showConfirm=!inG1 && !canRetryRestore && enable
    control('railConfirm',tr('开启左侧入口','Enable sidebar button'),
      wantAuto?'enable-auto':'enable-once',showConfirm,working)

    // Auto-recovery checkbox (inactive enable) OR instant switch (active)
    const showAutoControl=!inG1 && ((showConfirm) || Boolean(s.active))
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

    // Bridge upgrade button (G4)
    const updateLabel=upgrade?.drawer ? tr('更新并检测原生会话','Update and check native chat')
      : upgrade?.reads && !upgrade.navigation && !upgrade.picker ? tr('更新并检测已读同步','Update and check read sync')
      : upgrade?.navigation && upgrade.picker ? tr('更新跨窗口跳转和模型切换','Update cross-window navigation and model switching')
      : upgrade?.navigation ? tr('更新跨窗口跳转','Update cross-window navigation')
      : tr('更新并检测模型切换','Update and check model switching')
    control('railOnce',updateLabel,'upgrade',!inG1 && Boolean(upgrade),working)

    // Active close-and-restore OR dependency-invalidated object-bound revoke-revert
    const showUndo=!inG1 && ((Boolean(s.active) && restore) || depComboRestore)
    control('railUndo',tr('关闭并还原','Disable and restore'),'revoke-revert',showUndo,working)

    // Retry restore (bound retryOf) OR standalone inactive restore
    const showRestoreBtn=!inG1 && !depComboRestore && (canRetryRestore || (!s.active && restore))
    const restoreBtnLabel=canRetryRestore ? tr('重试还原','Retry restore') : tr('还原 Orca.app','Restore Orca.app')
    const restoreBtnAction=canRetryRestore ? 'retry-revert' : 'revert'
    const restoreBtn=$('railRestore')
    if (restoreBtn) restoreBtn.classList.toggle('primary',canRetryRestore || (!enable && restore))
    control('railRestore',restoreBtnLabel,restoreBtnAction,showRestoreBtn,working)

    // Immediate disable-auto when inactive & !enable & saved auto exists (B1)
    const showTopStopAuto=!inG1 && !s.active && !enable && !depComboRestore && canDisableSavedAuto
    control('railStopAuto',tr('停用自动恢复','Turn off automatic recovery'),'disable-auto',showTopStopAuto,working)

    // Diagnostics actions: Check again + secondary disable-auto (active+paused or inactive+enable+savedAuto)
    control('railRetry',tr('重新检查','Check again'),'retry',!working,working)
    const showDiagStopAuto=!inG1 && canDisableSavedAuto &&
      ((Boolean(s.active) && paused) || (!s.active && enable))
    const diagStopLabel=paused
      ? tr('停止已保存的自动授权','Turn off saved auto-recovery')
      : tr('立即停用自动恢复','Turn off automatic recovery now')
    control('railDiagStopAuto',diagStopLabel,'disable-auto',showDiagStopAuto,working)

    // Diagnostics detail line (#railNote) — honest data sources (S1)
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
      if (diag) delete diag.dataset.userToggled
    } else if (activeReq) {
      activeReq.userClosed=true
    }
    display()
  }

  $('railClose').onclick=()=>closePanel(true)

  if (diag) {
    diag.addEventListener('toggle',()=>{
      if (shown) diag.dataset.userToggled='1'
    })
  }

  // M4: Consume Escape inside #railOffer so it closes settings and returns focus
  // to #railToggle without bubbling to board.js closeDetail().
  box.addEventListener('keydown',event=>{
    if (event.key==='Escape' && !box.hidden) {
      event.preventDefault()
      event.stopPropagation()
      closePanel(true)
    }
  })

  const update=next=>applyIncoming(next,false)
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
