import {bridgeUpgrade} from './bridge-upgrade.js'
import {$} from './dom.js'
import {english} from './locale.js'

const tr=(zh,en)=>english?en:zh
const labels={
  factory:['原厂','Factory'], 'grouped-base':['保留分组','Grouped'],
  'current-candidate':['当前候选','Current candidate'],'recorded-installed':['已登记','Recorded'],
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
export function railControls(request) {
  const box=$('railOffer'), toggle=$('railToggle'), note=$('railNote')
  let shown=false,status={},sending=false
  async function change(action) {
    if(sending || !shown) return
    sending=true
    try {
      const input={action,confirm:true,hash:status.hash}
      if(action==='enable' || action==='enable-auto') input.clearDisabled=true
      if(action==='enable-auto' || action==='grant' || action==='upgrade') input.generation=status.generation
      status=await request('railChange',input)
      if(action.startsWith('revoke')) $('railResult').hidden=true
      if(status.changed && !status.error) shown=false
    } catch {
      status={...status,reason:tr('状态已变化，请重新检查','State changed. Check again.')}
    } finally {sending=false;display()}
  }
  function control(id,label,action,show) {
    const button=$(id)
    button.hidden=!show
    button.textContent=label
    button.disabled=sending || !!status.busy && !['cancel','revoke','revoke-revert'].includes(action)
    button.onclick=()=>button.hidden||button.disabled?undefined:change(action)
  }
  function display() {
    toggle.hidden=false
    const warn=status.error || status.state==='needs-diagnostic' || status.state==='pending-recovery' || status.transaction==='conflict-manual-recovery'
    const progress=status.retrying ? tr(' · 正在重试',' · Retrying') : status.busy ? tr(' · 正在检查',' · Checking') : ''
    toggle.textContent=tr('左侧入口与精准跳转','Activity bar & navigation')+(progress || (warn?tr(' · 需处理',' · Check setup'):''))
    toggle.toggleAttribute('data-problem',!!warn)
    box.hidden=!shown
    if (!shown) $('railMore').open=false
    toggle.setAttribute('aria-expanded',String(shown))
    const s=status
    const conflict=s.transaction==='conflict-manual-recovery'
    const pending=s.state==='pending-recovery'||conflict
    const restore=!!s.hash && !pending && (s.active || ['recorded-installed','recorded-legacy','current-candidate','unrecognized-reconstructable'].includes(s.state))
    const enable=s.hash && !s.active && !pending && s.qualified &&
      ['factory','grouped-base','recorded-installed','recorded-legacy','current-candidate'].includes(s.state)
    const unsupported=s.version==='1.4.324' || s.capabilities?.nativePicker===false
    const upgrade=bridgeUpgrade(s)
    const reads=s.capabilities?.readSync
    const reason=readReasons[s.capabilities?.readSyncReason]
    const auto=s.scope==='auto-heal-mac'
    const recovering=auto && !s.pausedReason && !s.disabled
    const grant=s.active && !recovering && s.qualified && s.hash && !pending && !s.disabled
    const state=conflict?s.transaction:s.state
    const description=labels[state]?tr(...labels[state]):state
    const recovery=recovering ? tr('升级后自动恢复已开启','Automatic recovery is on')
      : auto || s.disabled ? tr('升级后自动恢复已暂停','Automatic recovery is paused')
      : tr('升级后自动恢复未开启','Automatic recovery is off')
    const warning=tr('安装或恢复时会备份并修改 Orca.app，严格签名校验将失败。卸载前请还原。','Installation and recovery back up and modify Orca.app. Strict signature verification will fail. Restore before uninstalling.')
    const pause=s.pausedReason==='policy changed'
      ? tr('插件来源或权限已变更。核对后可重新授权自动恢复。','Plugin source or permissions changed. Review them before authorizing recovery again.')
      : s.pausedReason
    const summary=s.active ? tr('左侧入口与精准跳转已开启','Activity bar and exact navigation are on')
      : enable ? tr('开启后可从左侧打开看板，直接跳转到原会话。','Open the board from the activity bar and jump directly to the original chat.')
      : description
    $('railSummary').textContent=[
      s.busy ? tr('正在检查，请稍候…','Checking…') : summary,
      !s.busy && (s.active || recovering) && recovery,
      pause,s.reason==='native_chat_unavailable'
        ? tr('未检测到兼容的原生会话，已保留原入口和最近消息。','Native chat is unavailable. Your existing integration and recent messages are unchanged.')
        : s.reason==='dependency changed'
          ? tr('宿主文件已变化，请重新检查。','Host files changed. Check again.')
          : s.reason,
      enable && s.disabled && tr('开启将解除暂停','Enabling resumes recovery'),
      (enable || grant) && tr('自动恢复只适用于本机通过检测的 Orca 升级。','Recovery applies to compatible Orca upgrades on this Mac.'),
      !s.busy && (enable || grant) && warning
    ].filter(Boolean).join(' · ')
    note.textContent=[s.version,s.electron && 'Electron '+s.electron,description,
      s.active && s.capabilities?.nativeChatProbe===1 && s.capabilities.nativeChatEmbed && tr('宽屏原生会话需当前窗口握手成功','Wide-view native chat requires a live window handshake'),
      s.active && (s.capabilities?.nativeChatProbe!==1 || s.capabilities?.nativeChatEmbed===false) && tr('右栏使用最近消息','The drawer shows recent messages'),
      upgrade?.drawer && tr('更新时将验证宽屏原生会话','The update will check wide-view native chat'),
      s.active && reads && tr('已安装本机会话已读同步','Local read sync installed'),
      s.active && reason && [tr('仅看板已读','Board-local reads'),tr(...reason)].join(' · '),
      enable && tr('在「自定义」下方加入看板按钮，同时启用精准跳转。','Add the board below Customize and enable exact navigation.'),
      upgrade?.reads && tr('更新时将验证本机会话已读同步','The update will check local read sync'),
      enable && !unsupported && tr('兼容版本启用后可在回复时切换模型。','Compatible builds also support model switching when replying.'),
      s.qualified===false && tr('当前环境未通过兼容性检查','Compatibility checks did not pass'),
      s.disabled && tr('恢复已暂停，显式启用会清除暂停标记','Recovery disabled. Enabling clears both stop flags.'),
      upgrade && tr('更新后请重新加载看板窗口，自动恢复设置保持不变。','Reload the board window after updating. Your recovery setting stays the same.'),
      unsupported && tr('当前构建不支持切换模型','This build does not support model switching.'),
      s.stage,!enable && !grant && warning
    ].filter(Boolean).join(' · ')
    const primary=recovering ? tr('安装左侧入口','Install button')
      : tr('安装左侧入口并在升级后自动恢复','Install button and restore after upgrades')
    control('railConfirm',primary,recovering?'enable':'enable-auto',enable && !s.busy)
    control('railUndo',tr('撤销并还原','Revoke and restore'),'revoke-revert',s.active && restore)
    const updateLabel=upgrade?.drawer ? tr('更新并检测原生会话','Update and check native chat')
      : upgrade?.reads && !upgrade.navigation && !upgrade.picker
      ? tr('更新并检测已读同步','Update and check read sync')
      : upgrade?.navigation && upgrade.picker
      ? tr('更新跨窗口跳转和模型切换','Update cross-window navigation and model switching')
      : upgrade?.navigation ? tr('更新跨窗口跳转','Update cross-window navigation')
      : tr('更新以启用模型切换','Update to enable model switching')
    control('railOnce',upgrade?updateLabel:tr('仅启用本构建','Enable for this build only'),
      upgrade?'upgrade':'enable',upgrade || (enable && !auto))
    control('railRestore',tr('确认还原','Restore original'),'revert',restore&&!s.active)
    control('railAuto',tr('开启自动恢复','Turn on automatic recovery'),'grant',grant && !s.busy)
    control('railRevoke',tr('仅撤销授权','Revoke only'),'revoke',auto||s.active||pending||s.busy)
    control('railRecover',tr('恢复原事务','Resume transaction'),'recover',pending&&!conflict)
    control('railRetry',tr('重新检查','Check again'),'retry',!s.busy)
    control('railCancel',tr('取消检查','Cancel checks'),'cancel',s.retrying || (s.busy && s.stage!=='commit'))
  }
  toggle.onclick=()=>{shown=!shown;display()}
  $('railClose').onclick=()=>{
    shown=false
    display()
  }
  return next=>{
    if(sending || !next) return
    status=next
    display()
  }
}
