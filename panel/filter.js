import {t,locale} from './locale.js'
export const lanes = {unread:t('未读'),needs:t('待我处理'),done:t('最近完成'),running:t('进行中'),waiting:t('等待/计划'),quiet:t('静默工作区')}
export const short = {needs:t('待我'),done:t('完成'),running:t('进行'),waiting:t('等待')}
export const initial = {mode:'group',host:'all',owner:null,source:'all',lane:'',query:'',quiet:false,hideRead:false,row:false}
const types = {bot:'Bot',project:t('项目')}
const order = new Intl.Collator(locale,{numeric:true})

export function fullyReplied(choices,receipts) {
  return receipts.manual==='accepted' ||
    (choices.length>0 && choices.every((_,index)=>receipts[index]==='accepted'))
}

export function unansweredChoices(choices,receipts) {
  return choices.flatMap((choice,index)=>choice.replies.length && !receipts[index] ? [index] : [])
}

// Keep legacy name keys separate from IDs, even when a name equals an ID.
export function ownerKey(row) {
  if (row.source==='bot' && row.botId) return JSON.stringify([row.host,'bot','id',row.botId])
  return JSON.stringify([row.host,row.source,row.owner])
}

function keywords(query) {
  return query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
}

function matches(words,fields) {
  const text = fields.join(' ').toLocaleLowerCase()
  return words.every(word=>text.includes(word))
}

function distinguishNames(items) {
  for (const group of Map.groupBy(items,item=>item.name).values()) {
    if (group.length<2) continue
    // Number the copies by identity so that a task update cannot renumber them.
    group.sort((a,b)=>a.id.localeCompare(b.id))
    group.forEach((item,index)=>{item.label = item.name+' · '+(index+1)})
  }
}

export function directoryGroups(owners) {
  return Map.groupBy(owners,owner=>owner.folder || owner).values()
}

// Keep a flat list of leaves for navigation. Each folder occupies its first
// native position, including when the feed interleaves members and loose bots.
function hostEntries(host,entries) {
  const bots = entries.filter(owner=>owner.source==='bot')
  distinguishNames(bots)
  if (!Array.isArray(host.sidebar) || !bots.length) return entries
  const byId = new Map(bots.filter(bot=>bot.botId).map(bot=>[bot.botId,bot]))
  const remaining = new Set(entries)
  const folders = new Map()
  const ordered = []
  for (const item of host.sidebar) {
    const bot = byId.get(item?.id)
    if (!bot || !remaining.delete(bot)) continue
    bot.pinned = item.pinned===true
    const name = typeof item.folderName==='string' ? item.folderName.trim() : ''
    if (item.folderId || name) {
      const id = JSON.stringify([host.id,'folder',item.folderId ? 'id' : 'name',item.folderId || name])
      if (!folders.has(id)) folders.set(id,{id,pinned:false})
      bot.folder = folders.get(id)
      bot.folder.name ||= name
      if (item.folderPinned===true) bot.folder.pinned = true
    }
    ordered.push(bot)
  }
  for (const folder of folders.values()) folder.name ||= t('未命名文件夹')
  distinguishNames(folders.values())
  return [...directoryGroups(ordered)].flat().concat([...remaining])
}

// Directory counts describe the surrounding scope, independent of the selected
// leaf and the board's text search. Quiet workspaces are reachable but not tasks.
export function directoryFor(board,state) {
  const all = state.host==='all'
  const hosts = new Map(board.hosts.map(h=>[h.id,{...h,total:0,needs:0,running:0,unread:0}]))
  const owners = new Map()
  let total = 0
  for (const row of board.rows) {
    const host = hosts.get(row.host)
    if (!host) continue
    const inHost = all || state.host===row.host
    const visible = !(state.hideRead && row.read)
    const task = visible && row.lane!=='quiet'
    if (inHost && task) total++
    if (state.source!=='all' && state.source!==row.source) continue
    if (task) host.total++
    const badge = row.lane==='needs' || row.lane==='running'
    if (visible && badge) host[row.lane]++
    if (row.lane==='done' && !row.read) host.unread++
    if (!inHost) continue
    const id = ownerKey(row)
    if (!owners.has(id)) {
      owners.set(id,{id,host:row.host,hostName:host.name,source:row.source,type:types[row.source],botId:row.botId,
        name:row.owner || t('未命名'),needs:0,running:0,total:0,quiet:0})
    }
    const owner = owners.get(id)
    if (!visible) continue
    if (badge) owner[row.lane]++
    if (row.lane==='done' && !row.read) owner.unread = (owner.unread || 0)+1
    if (row.lane==='quiet') owner.quiet++
    else owner.total++
  }
  const parents = all ? [...hosts.values()] : Object.entries(types).map(([id,name])=>({id,name}))
  const sorted = [...owners.values()].sort((a,b)=>
    Number(!a.total)-Number(!b.total) || a.source.localeCompare(b.source) || order.compare(a.name,b.name))
  const byHost = Map.groupBy(sorted,owner=>owner.host)
  const entries = [...byHost].flatMap(([id,items])=>hostEntries(hosts.get(id),items))
  const branches = parents.map(parent=>({
    ...parent,
    key:JSON.stringify([state.host,parent.id]),
    children:entries.filter(owner=>(all ? owner.host : owner.source)===parent.id)
  })).filter(branch=>branch.children.length || (all && state.source==='all'))
  return {hosts:[...hosts.values()],branches,owners,total}
}

export function searchDirectory(branches,query) {
  const words = keywords(query)
  if (!words.length) return branches
  return branches.map(branch=>({
    ...branch,
    children:branch.children.filter(owner=>matches(words,[owner.hostName,owner.type,owner.label || owner.name,
      owner.folder?.label || owner.folder?.name]))
  })).filter(branch=>branch.children.length)
}

// Host-scoped IDs can be reused by a later completion at the same timestamp.
export function completionKey(row) {
  return JSON.stringify([row.host,row.id,row.roundId ?? row.at])
}

export function select(board,state,owners,previous=new Map()) {
  const names = new Map(board.hosts.map(h=>[h.id,h.name]))
  const words = keywords(state.query)
  if (words.length && !owners) owners = directoryFor(board,state).owners
  const columns = Object.keys(short).map(lane=>({lane,title:lanes[lane],rows:[]}))
  const byLane = new Map(columns.map(column=>[column.lane,column.rows]))
  const quiet = []
  byLane.set('quiet',quiet)
  for (const row of board.rows) {
    if (state.host!=='all' && row.host!==state.host) continue
    if (state.source!=='all' && row.source!==state.source) continue
    if (state.mode==='group' && state.owner && state.owner!==ownerKey(row)) continue
    if (state.hideRead && row.read) continue
    if (words.length) {
      const owner = owners.get(ownerKey(row))
      if (!matches(words,[row.title,row.context,row.note,row.owner,row.workspace,owner?.label,
        ...(row.workers || []).flatMap(worker=>[worker.title,worker.workspace]),
        owner?.folder?.label || owner?.folder?.name,
        names.get(row.host),row.number && '#'+row.number])) continue
    }
    byLane.get(row.lane).push(row)
  }
  const counts = Object.fromEntries(columns.map(column=>[column.lane,column.rows.length]))
  const done = byLane.get('done')
  // New completions precede the surviving cards. Never retain stale row data.
  const ranks = new Map(done.map(row=>[row,previous.get(completionKey(row))?.index ?? -1]))
  done.sort((a,b)=>ranks.get(a)-ranks.get(b) || Number(!!a.read)-Number(!!b.read) || b.at-a.at)
  const unread = done.filter(row=>!row.read)
  const groups = columns.filter(column=>!state.lane || state.lane===column.lane)
  if (state.lane==='unread') {
    // Keep the current reading queue visible. Counts and bulk actions use only live unread rows.
    groups.push({lane:'done',title:t('未读'),rows:done.filter(row=>!row.read || ranks.get(row)>=0)})
  }
  return {counts,quiet,groups,unread}
}
