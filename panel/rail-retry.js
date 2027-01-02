// Shared by the controller and settings strip. Only Python issues a binding.
const fields=['version','appAsarHash','hash','generation','lastRevokedGeneration',
  'activeInstallEventId','activeInstallClosed','lastTxId']
const residual=['recorded-installed','recorded-legacy','current-candidate','unrecognized-reconstructable']
const nonempty=value=>typeof value==='string' && value.length>0

export function matchesRetry(s,b) {
  return !!b && typeof b==='object' && Object.keys(b).length===fields.length &&
    fields.every(k=>Object.hasOwn(b,k) && b[k]===s[k]) &&
    nonempty(s.version) && nonempty(s.appAsarHash) && nonempty(s.hash) &&
    s.active===false && s.scope==='revoked' && s.consentPersisted===true &&
    Number.isSafeInteger(s.generation) && s.generation>0 && s.generation===s.lastRevokedGeneration &&
    !s.manualOnly && !s.consentCorrupt && !s.consentIoError && residual.includes(s.state) &&
    !['prepared','swapped','conflict-manual-recovery'].includes(s.transaction) &&
    (s.lastTxId===null || nonempty(s.lastTxId)) &&
    (s.activeInstallEventId===null && s.activeInstallClosed===null ||
      nonempty(s.activeInstallEventId) && s.activeInstallClosed===true)
}

export function issuedRetry(s,outcome,receipt) {
  if (!['error','rolled_back'].includes(outcome) || receipt?.status!=='confirmed' ||
      receipt.ledgerClosed!==true || receipt.superseded || receipt.revokedGeneration!==s.generation ||
      !matchesRetry(s,s.retryOf)) return null
  if (outcome==='rolled_back' && (s.fileOutcome!=='rolled_back' || s.transaction!=='rolled-back' ||
      !nonempty(s.commitTxId) || s.commitTxId!==s.lastTxId)) return null
  return Object.freeze({...s.retryOf})
}
