import {bridgeUpgrade} from '../panel/bridge-upgrade.js'
import {createInterface} from 'node:readline'
import {createHash} from 'node:crypto'
import {performance} from 'node:perf_hooks'
import {execFile} from 'node:child_process'
import {constants,existsSync,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs'
import {access} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename,delimiter,dirname,isAbsolute,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const plugins = join(homedir(),'Library/Application Support/orca/plugins')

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

async function runRail(mode,expected,options={},job={}) {
  if (!pluginKey && root && mode==='audit') pluginKey=installationKey(root)
  if (!pluginKey || installationKey(root)!==pluginKey) throw Error('inactive')
  // restore.py explicitly targets /Applications/Orca.app. A second copy of
  // Orca must neither inspect that installation as its own nor change it.
  if (!realpathSync(process.execPath).startsWith('/Applications/Orca.app/Contents/')) throw Error('different_host')
  const python=await findPython(async file=>{
    if (file==='/usr/bin/python3') await run('/usr/bin/xcode-select',['-p'])
    await probePython(file)
  },'')
  if (!python) throw Error('Python 3.9+ unavailable')
  const args=['-IB',join(root,'rail/restore.py'),mode,'--options',JSON.stringify({...options,interactive:true})]
  if(expected) args.push('--expected',expected)
  return new Promise((resolve,reject)=>{
    if(job.cancelled) return reject(Error('cancelled'))
    const child=execFile(python,args,{maxBuffer:65536,
      env:{HOME:homedir(),PATH:'/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin'}},(err,out)=>{
      clearTimeout(timer)
      try { resolve(parseRail(out)) } catch { reject(Error(job.cancelled?'cancelled':err?.message||'Invalid diagnostics')) }
    })
    job.cancel=()=>{
      if(job.committing || ['revoke','revoke-revert','recover'].includes(mode)) return
      job.cancelled=true
      child.kill()
    }
    // The isolated preflight has its own 60s budget. Let it persist the
    // outcome even when discovery and interpreter startup took extra time.
    const timer=setTimeout(job.cancel,90000)
    child.stdin.on('error',()=>{})
    createInterface({input:child.stderr}).on('line',line=>{
      let stage
      try { stage=JSON.parse(line).stage } catch {return}
      if(stage==='commit') {
        if(job.cancelled) return
        job.committing=true
        clearTimeout(timer)
        child.stdin.end(JSON.stringify({panels:job.panels?.()||[]})+'\n')
      }
      job.progress?.(stage)
    })
  })
}

export function bridgeStatus(counts,status,probe=0) {
  const gen=status.active && /^[0-9a-f]{12}$/.test(status.bridgeGen) ? status.bridgeGen : '-'
  const number=value=>Number.isSafeInteger(value) && value>0 ? Math.min(value,9999999) : 0
  return {id:'board-bridge',visible:false,text:['MB1',gen,number(counts.needs),number(counts.unread),number(probe)].join(' '),
    tooltip:'Mission Board v1'}
}

export function bridgeWindows(status,persist,now=Date.now) {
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
          if(await persist('confirm',event)) s.firstLaunchConfirmed=true
        } else if(!gen && !canNavigate(id) && !s.noticeConsumed && now()-w.since>=6000 &&
          (s.installedAtStartup || s.staleAtCommit?.includes(id) ||
           (w.gen && w.gen!==s.bridgeGen && now()-w.pulse<15000))) {
          if(await persist('consume',event)) {s.noticeConsumed=true;notice=true}
        }
      }
      return {ready:canNavigate(id),confirmed:!!s.firstLaunchConfirmed,notice:notice && status().active && !s.firstLaunchConfirmed}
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

export function railController(execute=runRail,notify=()=>{},stamp=buildStamp) {
  const targetDigest=targetDigestCache()
  let current={active:false,state:'checking'},job,revision=0
  let disposed=false,checking=false,timer
  let observed,installedStamp,retries=0
  let startupTimer,startupAttempts=0
  const failures=new Map()
  function set(info) {
    current={...info,active:info.active??info.state==='present'}
    installedStamp=current.active ? current.runtimeStamp || stamp() : null
    const watch=current.scope==='auto-heal-mac' && !current.pausedReason && !current.disabled &&
      current.state!=='pending-recovery'
    if(watch && !timer && !disposed) {
      observed=stamp()
      retries=0
      timer=setInterval(checkUpgrade,60000)
      timer.unref?.()
    } else if(!watch && timer) {
      clearInterval(timer)
      timer=undefined
    }
    return current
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
          current={...current,active:false,qualified:false,reason:'dependency changed'}
        if(!activeInstall?.verified || activeInstall.closed || activeInstall.installEventId!==current.installEventId ||
           !['rolled-back','verified'].includes(tx.state) || current.disabledPaths?.some(p=>existsSync(p)) ||
           consent.lastRevokedGeneration!==current.lastRevokedGeneration ||
           targetDigest(current.targetPath)!==current.hash)
          current.active=false
      } catch {current.active=false}
    }
    return current
  }
  const windows=bridgeWindows(status,async(mode,event)=>(await execute(mode,null,{event})).consumed)
  function fingerprint(s) {return [s.version,s.electron,s.hash,s.appAsarHash].join('/')}
  async function work(mode,input={}) {
    const id=++revision, key=fingerprint(current)
    const task={panels:windows.panels,progress:stage=>{
      if(id===revision) {current.stage=stage;notify(current)}
    }}
    job=task
    current={...current,busy:true,stage:'checking'}
    notify(current)
    try {
      const result=await execute(mode,current.hash,{...input,version:current.version,appAsarHash:current.appAsarHash},task)
      if(id!==revision) return current
      if(result.error) {
        const permanent=result.permanent || /analyzer_missing|incompatible rail|shape|budget|ambiguous|binding|explicit restore/.test(result.reason)
        failures.set(key,permanent?Infinity:Date.now()+60000)
      } else failures.delete(key)
      if(mode==='install-default' && result.active && !result.error) result.installedAtStartup=true
      return set({...result,changed:!result.error})
    } catch(error) {
      if(id===revision) {
        failures.set(key,Date.now()+60000)
        const info=await execute('audit').catch(()=>({active:false,scope:current.scope,state:'needs-diagnostic'}))
        if(id===revision) set({...info,reason:error.message})
      }
      return current
    } finally {
      if(job===task) {
        job=null
        if(mode==='install-default' && !task.cancelled) retryStartup()
        if(!disposed) notify(current)
      }
    }
  }

  async function coordinate(latest) {
    checking=true
    const id=revision
    try {
      const next=await execute('coordinate')
      if(disposed || id!==revision) return
      observed=latest
      set(next)
      if(timer && next.forward && next.qualified && !next.backoff && !next.error &&
         next.state!=='unrecognized-reconstructable') {
        void work('auto')
      } else {
        notify(current)
      }
    } catch(error) {
      if(!disposed && id===revision) {
        observed=latest
        set({scope:current.scope,state:'needs-diagnostic',reason:error.message})
        notify(current)
      }
    } finally {
      checking=false
    }
  }

  function checkUpgrade() {
    if(disposed || checking || job || !timer) return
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
       current.scope==='auto-heal-mac' || current.reason==='different_host' || startupAttempts>=3) return
    if(!current.installDefault && !current.retryDefault && current.state!=='needs-diagnostic') return
    const delay=current.retryDefault ? 65000 : [3000,15000,65000][startupAttempts]
    startupAttempts++
    current.retrying=true
    startupTimer=setTimeout(startup,delay)
    startupTimer.unref?.()
  }

  async function startup() {
    const id=revision
    const info=await execute('audit').catch(error=>({
      scope:null,state:'needs-diagnostic',reason:error.message,active:false
    }))
    if(disposed || id!==revision || job) return
    set(info)
    if(info.installDefault) {
      void work('install-default')
    } else if(info.scope==='auto-heal-mac' && info.state!=='pending-recovery') {
      await coordinate(observed)
    } else {
      retryStartup()
      notify(current)
    }
  }
  const ready=startup()
  return {
    dispose() {
      disposed=true
      revision++
      clearTimeout(startupTimer)
      clearInterval(timer)
      timer=undefined
      if(job && !job.committing) {
        job.cancelled=true
        job.cancel?.()
      }
    },
    windows,status:async()=>{await ready;return status()},
    async change(input) {
      await ready
      if(disposed) throw Error('inactive')
      const mode=input?.action
      if(mode==='cancel') {
        if(job && !job.committing) {if(job.cancel)job.cancel();else job.cancelled=true}
        if(!job && current.retrying) {
          clearTimeout(startupTimer)
          revision++
          current={...current,retrying:false}
        }
        return current
      }
      if(mode==='retry' && !job) {
        clearTimeout(startupTimer)
        const id=++revision
        const info=await execute('retry')
        if(id!==revision) return current
        if(!info.error) failures.delete(fingerprint(current))
        return set(info)
      }
      const revoke=['revoke','revoke-revert'].includes(mode)
      const upgrade=mode==='upgrade'
      const enabling=mode==='enable' || mode==='enable-auto'
      const granting=mode==='enable-auto' || mode==='grant'
      if(input?.confirm!==true || !['enable','enable-auto','upgrade','grant','revert','revoke','revoke-revert','recover'].includes(mode) ||
          (!revoke && (job || (mode!=='recover' && (!current.hash || input.hash!==current.hash)))) ||
          (upgrade && (!bridgeUpgrade(current) || failures.get(fingerprint(current))>Date.now())) ||
          ((granting || upgrade) && (!current.qualified || !Number.isSafeInteger(input.generation) || input.generation!==current.generation)) ||
          (enabling && (current.active || failures.get(fingerprint(current))>Date.now()))) throw Error('活动栏状态已变化，请刷新')
      if(mode==='recover' && (current.state!=='pending-recovery'||current.transaction==='conflict-manual-recovery'))
        throw Error('活动栏状态已变化，请刷新')
      clearTimeout(startupTimer)
      if(revoke) {
        current.active=false
        if(job && !job.committing) job.cancel?.()
      }
      // A bridge upgrade never grants automatic recovery or clears a stop flag.
      const promise=upgrade?work('enable',{confirm:true,generation:input.generation,upgrade:true}):work(mode,input)
      if(execute===runRail) {void promise;return current}
      return promise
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
