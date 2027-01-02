import {issuedRetry,matchesRetry} from '../panel/rail-retry.js'
import {bridgeUpgrade} from '../panel/bridge-upgrade.js'
import {createInterface} from 'node:readline'
import {createHash,randomUUID} from 'node:crypto'
import {performance} from 'node:perf_hooks'
import {execFile} from 'node:child_process'
import {constants,existsSync,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs'
import {access} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename,delimiter,dirname,isAbsolute,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const plugins = join(homedir(),'Library/Application Support/orca/plugins')
const META_MODES = new Set(['grant','disable-auto'])
const NON_CANCELLABLE_MODES = new Set(['revoke','revoke-revert','recover','grant','disable-auto'])
const BUILD_FAIL_MODES = new Set(['enable','enable-once','enable-auto','upgrade','auto','install-default'])
export function installationKey(root, directory = plugins) {
  const parent = dirname(root)
  const key = basename(parent)
  const hash = basename(root)
  if (dirname(parent)!==directory || !/^[\w-]+\.mission-board$/.test(key) ||
      !/^[0-9a-f]{64}$/.test(hash)) return null
  try {
    const script = join(root,'rail/restore.py')
    const manifest = JSON.parse(readFileSync(join(root,'orca-plugin.json'),'utf8'))
    if (manifest.id==='mission-board' && manifest.main==='worker.mjs' &&
        realpathSync(script)===script && readFileSync(join(parent,'current'),'utf8').trim()===hash) return key
  } catch { /* Uninstalled or replaced while starting. */ }
  return null
}

const root = import.meta.url.startsWith('file:') ? dirname(dirname(fileURLToPath(import.meta.url))) : null
export let pluginKey = root ? installationKey(root) : null

const run = promisify(execFile)

async function probePython(path) {
  await access(path,constants.X_OK)
  await run(path,['-IB','-c','import sys; sys.exit(sys.version_info < (3, 9))'],{timeout:3000})
}

export async function findPython(probe = probePython, path = process.env.PATH || '') {
  // Finder-launched workers can have a minimal PATH. Prefer standalone
  // installations before Apple's developer-tools shim.
  const directories = new Set(['/usr/local/bin','/opt/homebrew/bin','/usr/bin',...path.split(delimiter)])
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue
    const python = join(directory,'python3')
    try {
      await probe(python)
      return python
    } catch { /* Missing, broken or too old. Only retry the probe, never startup. */ }
  }
  return null
}

export function parseRail(stdout) {
  const info=JSON.parse(stdout.trim())
  if (!info || typeof info!=='object') throw Error('Invalid diagnostics')
  return info
}

export function attachRailWatchdog(child,mode,job,onTimeout) {
  // Separate user-initiated cancel from process watchdog timeout (M3 & Item 06).
  job.userCancel=()=>{
    if(job.committing || NON_CANCELLABLE_MODES.has(mode)) return false
    job.cancelled=true
    job.userCancelled=true
    child.kill()
    return true
  }
  job.cancel=job.userCancel
  // Item 06: Keep watchdog active even during commit (never kills commit, only reports timeout
  // while exitPromise keeps exclusive slot occupied until child actually exits).
  return setTimeout(()=>{
    job.timedOut=true
    if(!job.committing && !NON_CANCELLABLE_MODES.has(mode)) {
      job.cancelled=true
      child.kill()
    } else {
      onTimeout(Error('timeout'))
    }
  },90000)
}

function checkInstallation(mode) {
  if (!pluginKey && root && mode==='audit') pluginKey=installationKey(root)
  if (!pluginKey || installationKey(root)!==pluginKey) throw Error('inactive')
}

function interpreter(job) {
  return findPython(async file=>{
    if (job.cancelled) throw Error('cancelled')
    if (file==='/usr/bin/python3') await run('/usr/bin/xcode-select',['-p'])
    await probePython(file)
  },'')
}

export async function runRail(mode,expected,options={},job={},{
  check=checkInstallation,resolveHost=realpathSync,find=interpreter,launch=execFile
}={}) {
  // Expose one operation-local exit promise before the first await. Once
  // launch returns a child, only its completion callback may release it.
  const exited=Promise.withResolvers()
  job.exitPromise=exited.promise
  let child
  try {
    if (job.cancelled) throw Error('cancelled')
    check(mode)
    if (!resolveHost(process.execPath).startsWith('/Applications/Orca.app/Contents/')) throw Error('different_host')
    const python=await find(job)
    if (job.cancelled) throw Error('cancelled')
    if (!python) throw Error('Python 3.9+ unavailable')
    const args=['-IB',join(root,'rail/restore.py'),mode,'--options',JSON.stringify({...options,interactive:true})]
    if(expected) args.push('--expected',expected)
    return await new Promise((resolve,reject)=>{
      let settled=false
      const finish=(fn,val)=>{ if (!settled) {settled=true; fn(val)} }
      let timer
      child=launch(python,args,{maxBuffer:65536,
        env:{HOME:homedir(),PATH:'/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin'}},(err,out)=>{
        clearTimeout(timer)
        exited.resolve()
        try {
          const parsed=parseRail(out)
          // Item 04: Non-zero exit without explicit error flag MUST never be treated as success.
          if (err && !parsed.error) {
            finish(resolve,{...parsed,error:true,reason:parsed.reason || err.message || 'non-zero exit'})
          } else {
            finish(resolve,parsed)
          }
        } catch {
          const msg=job.userCancelled?'cancelled':job.timedOut?(NON_CANCELLABLE_MODES.has(mode)||job.committing?'timeout':'preflight-timeout'):err?.message||'Invalid diagnostics'
          finish(reject,Error(msg))
        }
      })
      timer=attachRailWatchdog(child,mode,job,err=>finish(reject,err))
      child.stdin.on('error',()=>{})
      createInterface({input:child.stderr}).on('line',line=>{
        let stage
        try { stage=JSON.parse(line).stage } catch {return}
        if(stage==='commit') {
          if(job.cancelled) return
          job.committing=true
          child.stdin.end(JSON.stringify({panels:job.panels?.()||[]})+'\n')
        }
        job.progress?.(stage)
      })
    })
  } finally {
    if (!child) exited.resolve()
  }
}

export function bridgeStatus(counts,status,probe=0) {
  const gen=status.active && /^[0-9a-f]{12}$/.test(status.bridgeGen) ? status.bridgeGen : '-'
  const number=value=>Number.isSafeInteger(value) && value>0 ? Math.min(value,9999999) : 0
  return {id:'board-bridge',visible:false,text:['MB1',gen,number(counts.needs),number(counts.unread),number(probe)].join(' '),
    tooltip:'Mission Board v1'}
}

export function bridgeWindows(status,persist,now=Date.now,onPersist=null) {
  const windows=new Map()
  let queue=Promise.resolve()
  function mount(id) {
    const at=now()
    if(!windows.has(id) || at-windows.get(id).seen>=15000) windows.set(id,{since:at})
    const win=windows.get(id)
    win.seen=at
    return win
  }
  function usable(id,generation,navigationOnly=false) {
    const w=windows.get(id),s=status()
    if (!s.active || !s.capabilities?.navigationBridge || !w?.gen || !s.bridgeGen ||
        w.event!==s.installEventId || (generation && generation!==w.gen) || now()-w.pulse>=15000) return false
    return w.gen===s.bridgeGen || !!(navigationOnly && s.navigationPredecessors?.includes(w.gen))
  }
  const canNavigate=(id,generation)=>usable(id,generation,true)
  // Confirmation belongs to the installation. A different window can still
  // be running the factory UI, even after the one-time notice was consumed.
  function reloadEvent(id) {
    const w=windows.get(id),s=status()
    if (w?.mounted==null || !s.active || s.busy || s.disabled || !s.capabilities?.navigationBridge ||
        !s.installEventId || !s.bridgeGen ||
        (s.capabilities.nativeChatEmbed ? usable(id) : canNavigate(id)) || now()-w.mounted>=15000 ||
        now()-w.since<6000) return null
    return s.installEventId
  }
  function drawer(id,generation) {
    const s=status(true),w=windows.get(id)
    return s.capabilities?.nativeChatProbe===1 && s.capabilities.nativeChatEmbed===true &&
      usable(id,generation) ? w.chat : null
  }
  function applyPersisted(event,confirm) {
    if (onPersist) {
      onPersist(event,confirm)
      return
    }
    const latest=status()
    if (!latest || latest.installEventId!==event || Object.isFrozen(latest)) return
    if (confirm) latest.firstLaunchConfirmed=true
    latest.noticeConsumed=true
  }
  function update(id,gen,chat,fresh=false) {
    if(!id) return Promise.resolve({})
    if(fresh) windows.delete(id)
    const w=mount(id)
    if(!gen) w.mounted=now()
    // A normal panel poll never renews a renderer lease. A missing capability
    // in a real hello invalidates its previous value immediately.
    if(gen) {
      w.chat=null
      if(typeof gen==='string' && /^[a-f\d]{12}$/.test(gen)) {
        Object.assign(w,{gen,pulse:now(),event:status().installEventId})
        if(typeof chat==='string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(chat)) w.chat=chat
      } else delete w.gen
    }
    for(const [key,old] of windows) if(now()-old.seen>=15000) windows.delete(key)
    const promise=queue.then(async()=>{
      const s=status(),event=s.installEventId
      const ready=usable(id)
      if(!s.active || !event || !s.capabilities?.navigationBridge) return {ready:false,inactive:true}
      let notice=false
      if(!s.firstLaunchConfirmed) {
        if(ready) {
          if(await persist('confirm',event)) applyPersisted(event,true)
        } else if(!gen && !canNavigate(id) && !s.noticeConsumed && now()-w.since>=6000 &&
          (s.installedAtStartup || s.staleAtCommit?.includes(id) ||
           (w.gen && w.gen!==s.bridgeGen && now()-w.pulse<15000))) {
          if(await persist('consume',event)) {applyPersisted(event,false);notice=true}
        }
      }
      const latest=status()
      return {ready:canNavigate(id),confirmed:!!latest.firstLaunchConfirmed,
        notice:notice && latest.active && latest.installEventId===event && !latest.firstLaunchConfirmed}
    })
    queue=promise.catch(()=>{})
    return promise
  }
  return {usable,canNavigate,drawer,update,reloadEvent,panels:()=>[...windows].filter(([,w])=>now()-w.mounted<15000).map(([id])=>id)}
}

// Cache only the expensive renderer digest. Authorization and transaction
// evidence are still read on every call, including during a cache hit.
export function targetDigestCache(stat=statSync,read=readFileSync,now=()=>performance.now()) {
  let last
  return path=>{
    const {dev,ino,mtimeNs,ctimeNs,size}=stat(path,{bigint:true})
    const at=now()
    if(last && last.path===path && last.dev===dev && last.ino===ino &&
       last.mtimeNs===mtimeNs && last.ctimeNs===ctimeNs && last.size===size && at-last.at<5000) return last.digest
    const digest=createHash('sha256').update(read(path)).digest('hex')
    last={path,dev,ino,mtimeNs,ctimeNs,size,at,digest}
    return digest
  }
}

// The installer replaces these files. Editing the rail itself must not wake
// recovery. Only the locked Python coordinator decides whether a build is newer.
export function buildStamp(contents='/Applications/Orca.app/Contents',runtime=process) {
  try {
    // Electron's virtual fs reports app.asar as a synthetic directory. Use
    // the same physical files as Build.runtime_stamp(), without changing
    // process.noAsar for this worker or any other consumer.
    const physicalStat=runtime.versions.electron
      ? runtime.getBuiltinModule('original-fs').statSync : statSync
    return ['Info.plist','Resources/app.asar','MacOS/Orca','Frameworks/Electron Framework.framework/Resources/Info.plist',
      'Frameworks/Electron Framework.framework/Electron Framework','_CodeSignature/CodeResources'].map(file=>{
      const stat=physicalStat(join(contents,file),{bigint:true})
      if(!stat.isFile() || stat.nlink!==1n) throw Error('invalid host file')
      const {ino,size,mtimeNs,ctimeNs}=stat
      return [ino,size,mtimeNs,ctimeNs].join(':')
    }).join('/')
  } catch {
    // The bundle can briefly disappear while the updater moves it into place.
    return null
  }
}

// Same canonical representation as Build.dependency_stamp. Stat only the
// verified closure on native admission/renewal, never reparse on a snapshot.
export function dependencyStamp(root,files) {
  if(!Array.isArray(files) || !files.length || files.length>8192) return null
  const hash=createHash('sha256')
  for(const name of files) {
    if(typeof name!=='string' || !/^[$\w./-]+\.js$/.test(name) || isAbsolute(name) || name.split('/').includes('..')) return null
    const st=lstatSync(join(root,name),{bigint:true})
    if(!st.isFile() || st.nlink!==1n) return null
    hash.update([name,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':')+'\n')
  }
  return hash.digest('hex')
}

function consentFacts(info) {
  return Object.freeze({
    scope:info?.scope ?? null,
    generation:info?.generation ?? null,
    lastRevokedGeneration:info?.lastRevokedGeneration ?? null,
    pausedReason:info?.pausedReason ?? null,
    consentCorrupt:!!info?.consentCorrupt,
    consentIoError:!!info?.consentIoError,
    consentPersisted:!!info?.consentPersisted
  })
}

function targetMatchesExpect(status,exp) {
  if (!exp || typeof exp!=='object') return false
  return status.version===exp.version &&
    status.appAsarHash===exp.appAsarHash &&
    status.hash===exp.hash &&
    status.generation===exp.generation &&
    status.lastRevokedGeneration===exp.lastRevokedGeneration &&
    (status.activeInstallEventId ?? null)===(exp.activeInstallEventId ?? null) &&
    (status.activeInstallClosed ?? null)===(exp.activeInstallClosed ?? null) &&
    (status.lastTxId ?? null)===(exp.lastTxId ?? null)
}

export function railController(execute=runRail,notify=()=>{},stamp=buildStamp) {
  const controllerId=randomUUID()
  const targetDigest=targetDigestCache()
  let seq=0,nextActionId=0
  let current=Object.freeze({active:false,state:'checking',controllerId,seq:++seq,busy:false,metaBusy:false,cancellable:false})
  let activeOp=null,childExit=null,preempting=false,revision=0
  let pendingRetry=null
  let disposed=false,timer
  let observed,installedStamp,retries=0
  let startupTimer,startupAttempts=0
  const failures=new Map() // key -> {until, permanent, reason}

  function fingerprint(s) {return [s.version,s.electron,s.hash,s.appAsarHash].join('/')}

  // Item 09: overlay memory backoff consistently on BOTH inactive and active builds.
  function withMemoryBackoff(info) {
    if (info.backoff) return info
    const rec=failures.get(fingerprint(info))
    if (!rec || rec.until<=Date.now()) return info
    return {...info,backoff:true,backoffSource:'memory',permanent:!!rec.permanent,reason:info.reason||rec.reason}
  }

  function publish(next) {
    const active=next.active ?? next.state==='present'
    const snap=Object.freeze({...next,active,controllerId,seq:++seq})
    current=snap
    return snap
  }

  function set(info,extra={}) {
    const merged=withMemoryBackoff({...info,...extra,busy:false,metaBusy:false,
      cancellable:Boolean(extra.retrying)})
    if (pendingRetry && !matchesRetry(merged,pendingRetry)) pendingRetry=null
    const snap=publish(merged)
    installedStamp=snap.active ? snap.runtimeStamp || stamp() : null
    const watch=snap.scope==='auto-heal-mac' && !snap.pausedReason && !snap.disabled &&
      !snap.consentCorrupt && !snap.consentIoError && snap.state!=='pending-recovery'
    if(watch && !timer && !disposed) {
      observed=stamp()
      retries=0
      timer=setInterval(checkUpgrade,60000)
      timer.unref?.()
    } else if(!watch && timer) {
      clearInterval(timer)
      timer=undefined
    }
    return snap
  }

  function status(checkDependencies=false) {
    if(current.active && current.targetPath) {
      try {
        const consent=JSON.parse(readFileSync(current.consentPath))
        const stateDir=dirname(current.consentPath)
        const tx=JSON.parse(readFileSync(join(stateDir,'transaction.json')))
        const {activeInstall}=JSON.parse(readFileSync(join(stateDir,'ledger.json')))
        if(current.dependencyStamp && (!installedStamp || stamp()!==installedStamp ||
           activeInstall?.dependencyStamp!==current.dependencyStamp ||
           checkDependencies && dependencyStamp(current.rendererRoot,activeInstall.dependencyFiles)!==current.dependencyStamp))
          publish({...current,active:false,qualified:false,reason:'dependency changed',dependencyInvalidated:true})
        else if(!activeInstall?.verified || activeInstall.closed || activeInstall.installEventId!==current.installEventId ||
           !['rolled-back','verified'].includes(tx.state) || current.disabledPaths?.some(p=>existsSync(p)) ||
           consent.lastRevokedGeneration!==current.lastRevokedGeneration ||
           targetDigest(current.targetPath)!==current.hash)
          publish({...current,active:false})
      } catch {
        publish({...current,active:false})
      }
    }
    return current
  }

  const windows=bridgeWindows(status,async(mode,event)=>(await execute(mode,null,{event})).consumed,Date.now,(event,confirm)=>{
    if (disposed || current.installEventId!==event) return
    const patch=confirm ? {firstLaunchConfirmed:true,noticeConsumed:true} : {noticeConsumed:true}
    publish({...current,...patch})
  })

  function closedOrAbsent(info) {
    return info.activeInstallEventId===null && info.activeInstallClosed===null ||
      typeof info.activeInstallEventId==='string' && info.activeInstallEventId.length>0 && info.activeInstallClosed===true
  }

  function verifiedRestore(info,ctx) {
    if (info.active!==false || !closedOrAbsent(info) || !['factory','grouped-base'].includes(info.state)) return false
    if (info.fileOutcome==='unchanged') {
      return info.commitTxId===null && info.state===ctx.beforeState &&
        typeof info.hash==='string' && info.hash===ctx.beforeHash && info.lastTxId===ctx.beforeTx
    }
    return info.fileOutcome==='reverted' && info.transaction==='verified' &&
      typeof info.commitTxId==='string' && /^[0-9a-f]{32}$/.test(info.commitTxId) &&
      info.commitTxId!==ctx.beforeTx && info.lastTxId===info.commitTxId &&
      info.activeInstallEventId===null
  }

  // Item 04: NEVER fabricate 'confirmed' without explicit receipt + complete post-state verification.
  function computeRevocation(mode,raw,info,ctx) {
    if (mode!=='revoke' && mode!=='revoke-revert') {
      return Object.freeze({status:'n/a',revokedGeneration:null,ledgerClosed:null})
    }
    if (raw?.revocationReceipt && ['confirmed','not_done','unknown'].includes(raw.revocationReceipt.status)) {
      const rec=raw.revocationReceipt
      if (rec.status==='confirmed') {
        const validGen=Number.isSafeInteger(rec.revokedGeneration) && rec.revokedGeneration>=1
        const verified=Boolean(info) && validGen && rec.ledgerClosed===true &&
          !info.consentCorrupt && !info.consentIoError && info.consentPersisted===true &&
          info.scope==='revoked' && info.active===false &&
          info.generation===rec.revokedGeneration && info.lastRevokedGeneration===rec.revokedGeneration &&
          closedOrAbsent(info) && !rec.superseded &&
          (!Number.isSafeInteger(ctx.beforeGeneration) || rec.revokedGeneration>ctx.beforeGeneration)
        if (!verified) {
          const superseded=Boolean(info && validGen && info.lastRevokedGeneration===rec.revokedGeneration &&
            Number.isSafeInteger(info.generation) && info.generation>rec.revokedGeneration)
          return Object.freeze({...rec,status:'unknown',...(superseded?{superseded:true}:{})})
        }
      }
      return Object.freeze({...rec})
    }
    if (info && !info.consentIoError && !info.consentCorrupt && info.state!=='needs-diagnostic' &&
        (info.scope==='auto-heal-mac' || info.active===true) &&
        ctx.beforeRevokedGeneration!=null && info.lastRevokedGeneration===ctx.beforeRevokedGeneration) {
      return Object.freeze({status:'not_done',revokedGeneration:null,ledgerClosed:false})
    }
    return Object.freeze({status:'unknown',revokedGeneration:null,ledgerClosed:null})
  }

  // Item 04: Strict per-action business success whitelist (rejects partial & contradictory replies).
  function computeOutcome(mode,raw,err,info,revocation,ctx) {
    if (ctx.cancelled) return 'cancelled'
    if (info.transaction==='conflict-manual-recovery' || info.recovery==='conflict-manual-recovery' || raw?.fileOutcome==='conflict')
      return 'conflict'
    if (info.state==='pending-recovery' || raw?.fileOutcome==='pending') return 'pending'
    if (info.recovery==='rolled-back' || raw?.fileOutcome==='rolled_back') return 'rolled_back'
    if (raw?.fileOutcome==='unverified') return 'error'
    if (info.error || err || info.consentIoError) return 'error'
    if (info.consentCorrupt && mode!=='revoke') return 'error'
    if (BUILD_FAIL_MODES.has(mode)) {
      if (info.active!==true || info.fileOutcome!=='installed') return 'error'
      if (info.qualified!==true) return 'error'
      if (info.dependencyInvalidated===true) return 'error'
      if (['corrupted-or-third-party','needs-diagnostic'].includes(info.state)) return 'error'
      if (typeof raw?.commitTxId!=='string' || !raw.commitTxId) return 'error'
      if (typeof info.installEventId!=='string' || info.installEventId!==raw.commitTxId) return 'error'
      if ((mode==='enable-auto' || mode==='install-default') && (info.scope!=='auto-heal-mac' || info.pausedReason || info.consentPersisted!==true)) return 'error'
      if (mode==='enable-once' && (info.scope!=='revoked' || info.consentPersisted!==true)) return 'error'
      return 'ok'
    }
    if (['grant','disable-auto','retry'].includes(mode) && info.fileOutcome!==undefined && info.fileOutcome!=='unchanged') return 'error'
    if (mode==='grant') {
      if (info.scope!=='auto-heal-mac' || info.pausedReason || info.consentCorrupt || info.consentIoError) return 'error'
      if (info.consentPersisted!==true) return 'error'
      if (!Number.isSafeInteger(info.generation) || (ctx.beforeGeneration!=null && info.generation<=ctx.beforeGeneration)) return 'error'
      return 'ok'
    }
    if (mode==='disable-auto') {
      if (info.scope!=='revoked' || info.consentCorrupt || info.consentIoError) return 'error'
      if (!Number.isSafeInteger(info.generation)) return 'error'
      if (ctx.beforeScope==='auto-heal-mac' && (info.consentPersisted!==true || info.generation!==ctx.beforeGeneration+1)) return 'error'
      return 'ok'
    }
    if (mode==='revoke' || mode==='revoke-revert') {
      if (revocation.status!=='confirmed') return 'error'
      if (mode==='revoke') return info.fileOutcome===undefined || info.fileOutcome==='unchanged' ? 'ok' : 'error'
    }
    if (['revert','retry-revert','revoke-revert'].includes(mode)) {
      return verifiedRestore(info,ctx) ? 'ok' : 'error'
    }
    if (mode==='recover') {
      if (info.recovery!=='verified' || info.fileOutcome!=='verified' || info.transaction!=='verified') return 'error'
      return 'ok'
    }
    if (mode==='retry') {
      return info.consentIoError ? 'error' : 'ok'
    }
    return 'error'
  }

  function computeFileOutcome(raw,info,outcome) {
    if (raw?.fileOutcome) return raw.fileOutcome
    if (outcome==='conflict') return 'conflict'
    if (outcome==='pending') return 'pending'
    if (outcome==='rolled_back') return 'rolled_back'
    if (!raw || info.state==='needs-diagnostic' || info.consentIoError) return 'unverified'
    return outcome==='error' ? 'unverified' : 'unchanged'
  }

  // Item 05: Re-verify op ownership & revision after EVERY await before mutating state/failures/timers.
  async function settleAction(mode,raw,err,ctx,opRev,op) {
    const stale=()=>disposed || opRev!==revision || activeOp!==op || preempting
    if (stale()) return current
    let info=raw
    if (!info || typeof info!=='object') {
      info=await execute('audit').catch(()=>({active:false,scope:current.scope,state:'needs-diagnostic',reason:err?.message||'audit failed'}))
      if (stale()) return current
    }
    if (err && !info.reason) info={...info,reason:err.message}
    const revocation=computeRevocation(mode,raw,info,ctx)
    const outcome=computeOutcome(mode,raw,err,info,revocation,ctx)
    const fileOutcome=computeFileOutcome(raw,info,outcome)
    const isError=['error','conflict','pending'].includes(outcome)
    const reason=info.reason || (isError ? (err?.message || outcome) : undefined)
    if (stale()) return current
    // Item 09: Strict failures Map boundary — ONLY explicit confirmed preflight buildFailure===true enters cache.
    if (BUILD_FAIL_MODES.has(mode)) {
      if (outcome==='ok') {
        failures.delete(ctx.key)
      } else if (outcome==='error' && !ctx.cancelled &&
                 raw?.failurePhase==='preflight' && raw?.buildFailure===true) {
        const permanent=info.permanent===true
        failures.set(ctx.key,{until:permanent?Infinity:Date.now()+60000,permanent,reason})
      }
    } else if (mode==='retry' && outcome==='ok' && !info.manualOnly && !info.consentIoError) {
      failures.delete(ctx.key)
    }
    if (mode==='revoke-revert') {
      const binding=issuedRetry(info,outcome,revocation)
      pendingRetry=binding && binding.hash===ctx.beforeHash && binding.version===ctx.beforeVersion &&
        binding.appAsarHash===ctx.beforeAsar && binding.activeInstallEventId===ctx.beforeEvent &&
        (outcome==='rolled_back' ? binding.lastTxId!==ctx.beforeTx : binding.lastTxId===ctx.beforeTx) ? binding : null
    }
    const extra={
      actionId:ctx.actionId,
      settled:true,
      outcome,
      changed:outcome==='ok',
      error:isError || undefined,
      reason,
      revocationReceipt:revocation,
      currentConsent:consentFacts(info),
      fileOutcome,
      commitTxId:raw?.commitTxId ?? null,
      retryOf:mode==='revoke-revert' ? pendingRetry : null,
      installedAtStartup:mode==='install-default' && outcome==='ok' ? true : info.installedAtStartup
    }
    return set(info,extra)
  }

  function runOp(mode,input={},actionId=++nextActionId,kind='work') {
    const id=++revision
    const key=fingerprint(current)
    const isMeta=META_MODES.has(mode)
    const cancellable=!NON_CANCELLABLE_MODES.has(mode) && kind!=='retry'
    const ctx={
      actionId,key,
      beforeVersion:current.version,beforeAsar:current.appAsarHash,beforeEvent:current.activeInstallEventId,
      beforeState:current.state,beforeHash:current.hash,beforeTx:current.lastTxId,
      beforeGeneration:current.generation,
      beforeRevokedGeneration:current.lastRevokedGeneration,
      beforeScope:current.scope,
      beforeInstallEventId:current.installEventId,
      cancelled:false
    }
    const task={
      panels:windows.panels,
      progress:stage=>{
        if(id!==revision || !activeOp || activeOp.id!==actionId) return
        if(stage==='commit') activeOp.committing=true
        const nextCancellable=!NON_CANCELLABLE_MODES.has(mode) && stage!=='commit'
        activeOp.cancellable=nextCancellable
        publish({...current,stage,cancellable:nextCancellable})
        notify(current)
      }
    }
    const op={
      id:actionId,mode,kind,cancellable,committing:false,cancelledByUser:false,
      job:task,
      userCancel:()=>{
        if(!op.cancellable || op.committing) return false
        op.cancelledByUser=true
        task.cancelled=true
        task.userCancelled=true
        return task.userCancel?.() ?? true
      },
      exitPromise:null,
      promise:null
    }
    activeOp=op
    publish({
      ...current,
      actionId,
      settled:false,
      outcome:null,
      busy:!isMeta,
      metaBusy:isMeta,
      stage:isMeta?'saving':'checking',
      cancellable
    })
    notify(current)

    const execMode=mode==='retry-revert'?'revert':mode
    const execOptions=mode==='retry-revert'
      ? {...input,retryRevert:true,version:input.retryOf?.version ?? current.version,appAsarHash:input.retryOf?.appAsarHash ?? current.appAsarHash}
      : {...input,version:input.targetExpect?.version ?? current.version,appAsarHash:input.targetExpect?.appAsarHash ?? current.appAsarHash}
    const expectedHash=(mode==='disable-auto' || mode==='retry' || mode==='recover') ? null : (input.hash ?? current.hash)

    op.promise=(async()=>{
      let raw=null,err=null
      try {
        raw=await execute(execMode,expectedHash,execOptions,task)
      } catch (e) {
        err=e
      }
      ctx.cancelled=Boolean(op.cancelledByUser || task.userCancelled || err?.message==='cancelled')
      if (disposed || id!==revision || activeOp!==op || preempting) {
        return current
      }
      return await settleAction(mode,raw,err,ctx,id,op)
    })().finally(()=>{
      if (activeOp===op) {
        activeOp=null
        if (mode==='install-default' && !task.timedOut && !op.cancelledByUser && !task.cancelled && id===revision && !preempting) retryStartup()
        if (!disposed && id===revision && !preempting) notify(current)
      }
    })
    op.exitPromise=task.exitPromise || op.promise
    if (task.exitPromise) {
      // Item 06: Hold childExit across BOTH business settlement AND real child exit, then perform
      // one read-only post-exit re-audit while STILL holding childExit before releasing the slot.
      const drain=(async()=>{
        await Promise.allSettled([op.promise,task.exitPromise])
        if (task.timedOut && !disposed && id===revision && !preempting) {
          const info=await execute('audit').catch(error=>({state:'needs-diagnostic',active:false,reason:error.message,consentIoError:true}))
          if (!disposed && id===revision && !preempting) {
            set(info)
            notify(current)
          }
        }
      })().finally(()=>{
        if (childExit===drain) childExit=null
      })
      childExit=drain
    }
    return op.promise
  }

  async function coordinate(latest) {
    // Item 06: All scheduling entry points share childExit guard!
    if (disposed || activeOp || childExit || preempting) return
    const actionId=++nextActionId
    const id=revision
    const op={
      id:actionId,mode:'coordinate',kind:'coordinate',cancellable:false,committing:false,
      cancelledByUser:false,userCancel:()=>false,exitPromise:null,promise:null
    }
    activeOp=op
    op.promise=(async()=>{
      try {
        const next=await execute('coordinate')
        if(disposed || id!==revision || activeOp!==op || preempting) return
        observed=latest
        // Item 09: Use merged snapshot (including memory backoff) before deciding to launch auto!
        const merged=set(next,{actionId,settled:true,outcome:next.error?'error':'ok'})
        if(timer && merged.forward && merged.qualified && !merged.backoff && !merged.error &&
           !merged.consentCorrupt && !merged.consentIoError && merged.state!=='unrecognized-reconstructable') {
          activeOp=null
          void runOp('auto')
          return
        }
        notify(current)
      } catch(error) {
        if(!disposed && id===revision && activeOp===op && !preempting) {
          observed=latest
          set({scope:current.scope,state:'needs-diagnostic',reason:error.message},{actionId,settled:true,outcome:'error',error:true})
          notify(current)
        }
      } finally {
        if (activeOp===op) activeOp=null
      }
    })()
    op.exitPromise=op.promise
    return op.promise
  }

  function checkUpgrade() {
    if(disposed || activeOp || childExit || preempting || !timer) return
    const latest=stamp()
    if(!latest) return
    if(latest===observed) {
      const transient=current.state==='needs-diagnostic' || (current.backoff && !current.permanent)
      if(!transient || retries>=3) return
      retries++
    } else {
      retries=0
    }
    void coordinate(latest)
  }

  // A freshly started worker may see the current pointer or the profile
  // consent before the other one has been published. Re-audit both on each
  // attempt. Only the locked installer can authorize a first installation.
  function retryStartup() {
    if(disposed || current.active || current.disabled || current.permanent || current.pausedReason ||
       current.consentCorrupt || current.consentIoError ||
       current.scope==='auto-heal-mac' || current.reason==='different_host' || startupAttempts>=3) return
    if(!current.installDefault && !current.retryDefault && current.state!=='needs-diagnostic') return
    const delay=current.retryDefault ? 65000 : [3000,15000,65000][startupAttempts]
    startupAttempts++
    const waitActionId=++nextActionId
    publish({...current,retrying:true,cancellable:true,actionId:waitActionId,settled:false})
    startupTimer=setTimeout(startup,delay)
    startupTimer.unref?.()
  }

  async function startup() {
    if(disposed || activeOp || childExit || preempting) return
    const id=revision
    const info=await execute('audit').catch(error=>({
      scope:null,state:'needs-diagnostic',reason:error.message,active:false
    }))
    if(disposed || id!==revision || activeOp || childExit || preempting) return
    const merged=set(info)
    if(merged.installDefault && !merged.backoff) {
      void runOp('install-default')
    } else if(merged.scope==='auto-heal-mac' && !merged.pausedReason && !merged.consentCorrupt && !merged.consentIoError && merged.state!=='pending-recovery') {
      await coordinate(observed)
    } else {
      retryStartup()
      notify(current)
    }
  }
  const ready=startup()
  return {
    controllerId,
    dispose() {
      disposed=true
      revision++
      clearTimeout(startupTimer)
      clearInterval(timer)
      timer=undefined
      if(activeOp && !activeOp.committing) {
        activeOp.cancelledByUser=true
        activeOp.userCancel?.()
      }
    },
    windows,
    status:async()=>{await ready;return status()},
    async change(input) {
      await ready
      if(disposed) throw Error('inactive')
      const mode=input?.action
      if(mode==='cancel') {
        // Item 07: Require BOTH current controllerId AND exact targetActionId.
        if (input?.controllerId!==controllerId) throw Error('控制器已重启')
        const targetId=input?.targetActionId
        if (!Number.isSafeInteger(targetId)) throw Error('取消请求缺少目标动作标识')
        if (activeOp && activeOp.id===targetId) {
          if (!activeOp.cancellable || activeOp.committing) throw Error('当前阶段不可取消')
          activeOp.userCancel()
          return current
        }
        if (!activeOp && current.retrying && current.cancellable && current.actionId===targetId) {
          clearTimeout(startupTimer)
          revision++
          const cancelId=++nextActionId
          const snap=publish({...current,retrying:false,cancellable:false,actionId:cancelId,settled:true,outcome:'cancelled'})
          notify(snap)
          return {...snap,acceptedActionId:cancelId}
        }
        throw Error('目标任务已结束或已变更')
      }
      if(mode==='retry') {
        if (activeOp || childExit || preempting) throw Error('操作正在进行中，请稍候')
        clearTimeout(startupTimer)
        const actionId=++nextActionId
        const promise=runOp('retry',{},actionId,'retry')
        if (execute===runRail) {void promise; return {...current,acceptedActionId:actionId}}
        const res=await promise
        return {...res,acceptedActionId:actionId}
      }
      const revoke=['revoke','revoke-revert'].includes(mode)
      const disableAuto=mode==='disable-auto'
      const retryRevert=mode==='retry-revert'
      const upgrade=mode==='upgrade'
      const enabling=mode==='enable' || mode==='enable-once' || mode==='enable-auto'
      const granting=mode==='enable-auto' || mode==='grant'
      const allowed=['enable','enable-once','enable-auto','upgrade','grant','disable-auto',
        'revert','retry-revert','revoke','revoke-revert','recover']
      if(input?.confirm!==true || !allowed.includes(mode)) throw Error('活动栏状态已变化，请刷新')
      if(preempting) throw Error('已有撤销操作正在进行')
      if(!revoke) {
        if (activeOp || childExit) throw Error('操作正在进行中，请稍候')
        if (!disableAuto && mode!=='recover' && (!current.hash || input.hash!==current.hash))
          throw Error('活动栏状态已变化，请刷新')
        if (upgrade && (!bridgeUpgrade(current) || (failures.get(fingerprint(current))?.until>Date.now())))
          throw Error('活动栏状态已变化，请刷新')
        if ((granting || disableAuto || mode==='enable-once' || upgrade) &&
            (!Number.isSafeInteger(input.generation) || input.generation!==current.generation))
          throw Error('活动栏状态已变化，请刷新')
        if ((granting || mode==='enable-once' || upgrade) && !current.qualified)
          throw Error('活动栏状态已变化，请刷新')
        if (enabling && (current.active || (failures.get(fingerprint(current))?.until>Date.now())))
          throw Error('活动栏状态已变化，请刷新')
        if ((mode==='enable-once' || (mode==='enable-auto' && input.targetExpect)) &&
            input.targetExpect && !targetMatchesExpect(current,input.targetExpect))
          throw Error('活动栏状态已变化，请刷新')
        if (retryRevert && (!matchesRetry(current,pendingRetry) || !matchesRetry(current,input.retryOf)))
          throw Error('活动栏状态已变化，请刷新')
        if (mode==='revert' && input.targetExpect && (current.active || !targetMatchesExpect(current,input.targetExpect)))
          throw Error('活动栏状态已变化，请刷新')
        if (mode==='recover' && (current.state!=='pending-recovery' ||
            current.transaction==='conflict-manual-recovery' || current.manualOnly || current.consentIoError))
          throw Error('活动栏状态已变化，请刷新')
      } else if (mode==='revoke-revert' && input.targetExpect && !targetMatchesExpect(current,input.targetExpect)) {
        throw Error('活动栏状态已变化，请刷新')
      }
      clearTimeout(startupTimer)
      const actionId=++nextActionId
      if(revoke) {
        // Item 05 & 06: Reserve preemption, wait for BOTH child exit AND prior settlement to retire.
        preempting=true
        revision++
        const prior=activeOp
        const pendingExit=childExit
        publish({...current,active:false,retrying:false,busy:true,metaBusy:false,
          stage:'checking',cancellable:false,actionId,settled:false,outcome:null})
        notify(current)
        const runPreempted=async()=>{
          try {
            if (prior) {
              if (prior.cancellable && !prior.committing) prior.userCancel?.()
              await Promise.allSettled([prior.exitPromise,prior.promise].filter(Boolean))
            }
            if (pendingExit) await pendingExit.catch?.(()=>{})
          } finally {
            preempting=false
          }
          if (disposed) return current
          return runOp(mode,input,actionId,'work')
        }
        const promise=runPreempted()
        if (execute===runRail) {void promise; return {...current,acceptedActionId:actionId}}
        const res=await promise
        return {...res,acceptedActionId:actionId}
      }
      // A bridge upgrade never grants automatic recovery or clears a stop flag.
      const promise=upgrade
        ? runOp('enable',{confirm:true,generation:input.generation,upgrade:true},actionId,'work')
        : runOp(mode,input,actionId,'work')
      if(execute===runRail) {void promise; return {...current,acceptedActionId:actionId}}
      const res=await promise
      return {...res,acceptedActionId:actionId}
    }
  }
}

export function railStatus(status,rail) {
  if (rail.active) status.tooltip=('[MB] '+status.tooltip).slice(0,256)
  return status
}

// Orca publishes a count and the maximum othersLastEventId of the unsnoozed
// items for each Bot. Only reconcile an exact match to that desktop snapshot.
export function botBadgeStatus(sources,board) {
  const signal = {id:'bot-replies',visible:false,text:String(board.at),tooltip:''}
  if (board.problems.some(p=>!p.relationsOnly)) return signal
  const answered = new Map(board.rows.filter(row=>row.replied && row.lane==='waiting')
    .map(row=>[row.id,row]))
  if (!answered.size) return signal
  for (const {host,items} of sources) {
    if (!host.id || !/^[\w.-]+$/.test(host.id)) continue
    const machine = host.id==='local' ? 'local' : 'runtime:'+host.id
    const groups = new Map()
    const unique = new Map(items.map(item=>[item.uid,item]))
    for (const item of unique.values()) {
      if (item.status!=='needs_you' || item.snoozedUntil>board.at) continue
      const id = item.owner?.botId
      if (!id || !/^[\w.-]+$/.test(id)) continue
      const group = groups.get(id) || {count:0,last:0,answered:0}
      const event = /^e([0-9]+)$/.exec(item.othersLastEventId)
      group.last = Math.max(group.last,event ? Number(event[1]) : NaN)
      group.count++
      const row = answered.get(host.id+'/item/'+item.uid)
      if (row?.jump?.bot===id && row.question?.event && row.question.event===item.question?.eventId) {
        group.answered++
      }
      groups.set(id,group)
    }
    for (const [bot,group] of groups) {
      if (!group.answered || !Number.isSafeInteger(group.last) || !group.last) continue
      // Only whole records fit in a hidden status item. Any unmatched Bot
      // falls back to its own current count, including on older clients.
      const row = [machine,bot,group.count,group.last,group.answered].join('/')
      const next = signal.tooltip ? signal.tooltip+';'+row : row
      if (next.length<=256) signal.tooltip = next
    }
  }
  return signal
}
