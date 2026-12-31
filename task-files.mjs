import {realpath,stat} from 'node:fs/promises'
import {isAbsolute,join,relative} from 'node:path'
import {agentTurn,cli,expandDetail} from './sources.mjs'

// The worker owns workspace resolution. Do not resolve paired or archived
// references against the machine displaying the board.
async function localFiles(row,text,run) {
  const target = row.jump
  if (row.host!=='local' || row.archived || !row.session || !target?.id ||
      target.session!==row.session || !['session','chat'].includes(target.kind)) return []
  const names = new Set()
  for (const [,file] of text.matchAll(/(?<!`)`([^`\n]{1,512}\.md)`(?!`)/gi)) {
    if (/^[~-]|[\\:\x00-\x1f]/.test(file) || file.split('/').some(part=>!part || part.startsWith('.'))) continue
    names.add(file)
    if (names.size===32) break
  }
  if (!names.size) return []
  const {worktree} = await run('local',['worktree','show','--worktree','id:'+target.id])
  if (worktree?.id!==target.id || !isAbsolute(worktree.path)) return []
  const root = await realpath(worktree.path)
  const files = await Promise.all([...names].map(async file=>{
    try {
      const path = await realpath(join(root,file))
      const rel = relative(root,path)
      if (!rel || isAbsolute(rel) || rel.split('/').some(part=>part.startsWith('.'))) return
      if ((await stat(path)).isFile()) return file
    } catch { /* Missing and inaccessible files remain plain text. */ }
  }))
  return files.filter(Boolean)
}

export async function taskDescription(row,run=cli,turn) {
  // A Bot chat can host many items. Only the linked chat turn owns the
  // transcript. An item description or a shared close note cannot identify it.
  const session = row.archived ? row.jump?.session : row.session
  const ownsTurn = row.archived ? row.id===row.host+'/agent/'+session :
    row.agent || row.followUp || row.chatPreview
  const {answer,prompt,pending} = session && ownsTurn
    ? turn ?? await agentTurn(row.host,session,run,row.archived) : {}
  let detail = row.detail || ''
  let original
  if (row.archived) {
    detail = answer || detail || row.note || '暂时无法读取这条任务的正文，请稍后重试。'
    if (answer && !pending) original = prompt
  } else if (pending && row.lane==='running' && (row.agent || row.followUp)) {
    original = prompt
    detail = ''
  } else if (answer) {
    // Compare the chat preview alone so item notes do not invalidate a
    // short, exact reply after the CLI has flattened its line breaks.
    const preview = row.chatPreview || detail
    if (preview && detail.includes(preview) && expandDetail(preview,answer)===answer) {
      if (!pending) original = prompt
      if (!detail.includes(answer)) detail = detail.replace(preview,()=>answer)
    }
  }
  const files = await localFiles(row,detail,run).catch(()=>[])
  return {detail,files,...(original ? {original} : {})}
}

export async function openTaskFile(row,input,run=cli) {
  if (input.at!==row.at || !(await taskDescription(row,run)).files.includes(input.file)) {
    throw new Error('任务或文件已变化，请重新打开详情')
  }
  const result = await run('local',['file','open','--path',input.file,'--worktree','id:'+row.jump.id,'--focus'])
  if (!result?.opened) throw new Error('未能在原工作区打开文件')
  return '已在原工作区打开文件'
}
