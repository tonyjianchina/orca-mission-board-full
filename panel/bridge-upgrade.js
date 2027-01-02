// 1.6.1/2 recorded neither capability. A 1.6.3 bridge may need only the picker.
// The 1.4.324 runtime has no picker. Explicit false records a checked fallback.
export function bridgeUpgrade(status) {
  const caps=status.capabilities
  if (!status.active || !status.hash || !status.qualified || status.disabled || status.backoff ||
      status.state==='pending-recovery' || status.transaction==='conflict-manual-recovery' ||
      !caps?.navigationBridge) return null
  const navigation=!caps.ownerWindow
  const picker=!!status.version && status.version!=='1.4.324' && caps.nativePicker===undefined
  const reads=!!status.version && status.version!=='1.4.324' &&
    !caps.readSync && !caps.readSyncReason
  // Old bridges wrote false for unlisted builds. Only the capability probe
  // is conclusive, including when it selected recent messages.
  const drawer=status.nativeChatQualified===true && (!Object.hasOwn(caps,'nativeChatProbe') ||
    caps.nativeChatProbe===1 && caps.nativeChatEmbed===true &&
      (!Object.hasOwn(caps,'nativeQuestionCard') || !Object.hasOwn(caps,'nativeLiveAgent')))
  return navigation || picker || reads || drawer ? {navigation,picker,reads,...drawer && {drawer}} : null
}
