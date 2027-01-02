import {homeChatTitle} from './panel/locale.js'

// Filter message excerpts separately from Orca tab titles.
const excluded = [
  /密码|口令|验证码|密钥|机密|私密|隐私|身份证|护照|卡号|手机号|住址|私钥|密文|凭据|原话|聊天记录|收件人/,
  /病历|诊断书|银行卡|银行账户|工资|薪资|持仓|账号[:：]|联系方式|电话[:：]|邮箱[:：]|住在|家庭地址|保密|仅供内部|勿公开|敏感信息|私信内容/,
  /\b(?:confidential|private|otp|pin|ssn|cvv|2fa)\b|passw(?:or)?d|secret|api[ _-]?key|token|bearer|cookie|authorization|ssh-|sk-|ghp_|xox[baprs]-/i,
  /@|:\/\/|(?:^|[\s(（])(?:~?\/|\w:\\)|\/(?:Users|home|var|tmp|etc)\/|\d{6}|(?:\d[ -]?){10}|[a-z0-9+_=-]{26,}|(?:\d{1,3}\.){3}\d{1,3}/i,
  /[<>{}\x00-\x08\u202a-\u202e]|~~~|\x60|orca_session_id|dispatch_id|task_id|worker_done|agent[-_ ]?mail|system prompt|tool(?:_call| result)|agents?\.md/i,
  /traceback|stderr|stdout|stack trace|exit code|===|you are working inside orca|orca orchestration|you are a dispatched worker/i,
  /^\s*(?:[$%>]|#{1,6}\s|\[(?:info|error|warn|debug|system|tool)\]|(?:system|assistant|user|error|debug|info|warn|tool)\s*[:：]|\d{2}:\d{2}:\d{2}|\d{4}-\d\d-\d\d[T ])/im
]
const label = /^(?:任务目标|目标|原始诉求|原始请求|任务|需求|摘要|完成条件|完成标准|进展|最新进展|等待原因|结果|结论)\s*[:：]\s*/
const key = text => (text || '').normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu,'')

function excerpt(value, limit=112) {
  if (typeof value !== 'string') return ''
  const text = value.slice(0,2000).trim()
  if (excluded.some(pattern=>pattern.test(text))) return ''
  const line = text.split(/\r?\n/,1)[0].replace(/\s+/g,' ').replace(label,'').trim()
  if (!line || /^(?:已完成|已收到|收到|好的|完成|进行中|处理中|done|ok)[。！.!]*$/i.test(line)) return ''
  const chars = Array.from(line)
  return chars.length > limit ? chars.slice(0,limit-1).join('')+'…' : line
}

function distinct(value, ...others) {
  const text = key(value)
  return text && !others.some(other=>{
    const match = key(other)
    return match === text || (text.length >= 5 && match.includes(text))
  }) ? value : ''
}

export function specificTitle(value, ...owners) {
  const title = excerpt(value,240)
  if (/^(?:新会话|新对话|新任务|未命名|untitled|new chat|chat|codex|claude|antigravity|gemini)(?:\s*#?\d+)?$/i.test(title)) return ''
  const plain = text => key((text || '').replace(/^【[^】]+】\s*/,''))
  return owners.some(name=>plain(name) === plain(title)) ? '' : title
}

// Only accept a short task clause. Never use arbitrary conversation text as a fallback.
export function requestSubject(value) {
  if (typeof value !== 'string' || value.length > 320 || /[\n\r"'“”「」]/.test(value)) return ''
  const text = excerpt(value).replace(/^(?:请你|麻烦你|请)?(?:帮我|给我|把|将)?\s*/,'')
  const clause = text.split(/[。！？!?；;，,]/,1)[0].trim()
  if (!/^(?:检查|优化|修复|整理|核对|对比|设计|更新|分析|汇总|制作|调整|排查|实现|验证|梳理|统计|生成|改版|复盘|测试|撰写|准备|重构|开发|评估|review |fix |update |build |compare ).{3,72}$/i.test(clause)) return ''
  return clause
}

function progress(value) {
  if (typeof value !== 'string' || value.length > 600 || /["“”「」]/.test(value)) return ''
  const line = excerpt(value).replace(/^我(?=已|正在)/,'')
  if (!/^(?:已(?:经)?(?:完成|验证|核对|测试|整理|复现|定位|更新|修复|确认|通过|按|同步|合并|生成|导出|检查|处理|提交|写入|建立|覆盖|发布|上线|改为|移除|找到|收集)|正在|完成了|还需|等待|需要确认|待确认|剩余|下一步|还差|verified |completed |updated |fixed |waiting for )/i.test(line)) return ''
  return line.match(/^[^。！？!?]+[。！？!?]/)?.[0] || line
}

export function questionNote(question) {
  return excerpt(question?.decisions?.[0]?.question) || excerpt(question?.gist) ||
    excerpt(question?.text) || excerpt(question)
}

export function itemText(item,lane,owner) {
  const goal = excerpt(item.descriptionSnippet) || excerpt(item.description)
  const criteria = excerpt(item.doneMeans)
  const dispatches = (item.links || []).filter(link=>link.kind==='dispatch')
  const linkedTitle = dispatches.length===1 ? specificTitle(dispatches[0].title,owner) : ''
  const title = specificTitle(item.title,owner) || specificTitle(goal,owner) ||
    linkedTitle || specificTitle(criteria,owner) || '事项 #' + item.number
  const context = distinct(goal,title,owner) || distinct(criteria,title,owner) || distinct(linkedTitle,title,owner)
  const question = item.question
  let note = ''
  if (lane==='needs') {
    note = questionNote(question)
  } else if (lane==='waiting') {
    note = excerpt(item.wait?.text) || excerpt(item.wait)
  } else if (lane==='done') {
    note = excerpt(item.closeNote)
  }
  return {title,context,note:distinct(note,title,context,owner)}
}

function isHomeChatTitle(title, owner) {
  if (!title) return true
  const trimmed = typeof title === 'string' ? title.trim() : ''
  const name = typeof owner === 'string' ? owner.trim() : ''
  if (!trimmed || title === owner || trimmed === name ||
      trimmed === 'Home' || trimmed === '主对话' || trimmed === 'Home chat') return true
  if (name && (trimmed === '【' + name + '】-主对话' || trimmed === name + ' · Home chat')) return true
  return false
}

export function agentText(agent,owner,chat) {
  // Only a confirmed Bot home tab gets a label in place of its default name.
  const home = Boolean(chat?.home && isHomeChatTitle(agent.title, owner))
  const title = home ? homeChatTitle(owner, false) : agent.title ?? ''
  const subject = distinct(chat?.subject || '',title,owner)
  const context = subject ? '近期请求 · ' + subject : ''
  const note = distinct(progress(agent.lastAssistantMessage),title,subject,owner)
  return {title,context,note,...(home ? {home:true} : {})}
}
