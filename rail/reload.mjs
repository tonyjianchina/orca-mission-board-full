import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {dirname,join} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {findPython,installationKey,pluginKey} from './lifecycle.mjs'

async function startMenu() {
  const root=dirname(dirname(fileURLToPath(import.meta.url)))
  if (process.platform!=='darwin' || !pluginKey || installationKey(root)!==pluginKey ||
      !process.execPath.startsWith('/Applications/Orca.app/Contents/')) return null
  const python=await findPython(undefined,'')
  if (!python) return null
  const child=spawn(python,['-IB',join(root,'rail/reload_window.py')],{
    stdio:['pipe','pipe','ignore'],timeout:5000
  })
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  child.on('error',()=>child.stdout.destroy())
  child.stdin.on('error',()=>child.kill())
  return {
    read:async()=> (await lines.next()).value || 'unavailable',
    confirm:()=>child.stdin.end('reload\n'),
    stop:()=>child.kill()
  }
}

// The native helper holds the original focused window while the initiating
// panel rechecks its focus and drafts. Only that same live panel can proceed.
export function windowReload(reloadEvent,start=startMenu) {
  let pending
  function cancel(job) {
    job.menu?.stop()
    if (pending===job) pending=null
  }
  async function prepare(input,{panel,signal}) {
    const event=reloadEvent(panel.id)
    if (!event || input?.event!==event || signal.aborted) return {status:'cancelled'}
    if (pending && Date.now()<pending.expires) return {status:'busy'}
    if (pending) cancel(pending)
    const job={panel:panel.id,event,expires:Date.now()+5000,ticket:randomUUID()}
    pending=job
    try {
      job.menu=await start()
      const status=await job.menu?.read() || 'unavailable'
      if (status==='ready' && pending===job && !signal.aborted && Date.now()<job.expires)
        return {status,ticket:job.ticket}
      cancel(job)
      return {status:status==='ready'?'cancelled':status}
    } catch {
      cancel(job)
      return {status:'unavailable'}
    }
  }
  async function commit(input,{panel,signal}) {
    const job=pending
    if (!job || job.panel!==panel.id || job.ticket!==input?.ticket || job.used) return 'cancelled'
    job.used=true
    try {
      if (input.confirm!==true || signal.aborted || Date.now()>=job.expires ||
          reloadEvent(panel.id)!==job.event) return 'cancelled'
      job.menu.confirm()
      return await job.menu.read()
    } catch {
      return 'unavailable'
    } finally { cancel(job) }
  }
  return {prepare,commit,dispose(){if(pending) cancel(pending)}}
}
