// 1.6.1/2 recorded neither capability. A 1.6.3 bridge may need only the picker.
// The 1.4.324 runtime has no picker. Explicit false records a checked fallback.
export function bridgeUpgrade(status) {
  const caps=status.capabilities
  if (!status.active || !status.hash || !status.qualified || status.disabled ||
      status.state==='pending-recovery' || status.transaction==='conflict-manual-recovery' ||
      !caps?.navigationBridge) return null
  const navigation=!caps.ownerWindow
  const picker=!!status.version && status.version!=='1.4.324' && caps.nativePicker===undefined
  const reads=!!status.version && status.version!=='1.4.324' &&
    !caps.readSync && !caps.readSyncReason
  // Explicit false records a completed capability check. A different build
  // is left alone, even when it has a compatible rail.
  const drawer=status.nativeChatQualified===true && caps.nativeChatEmbed===undefined
  return navigation || picker || reads || drawer ? {navigation,picker,reads,...drawer && {drawer}} : null
}
