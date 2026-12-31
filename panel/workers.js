import {english,t} from './locale.js'
import {el,button} from './dom.js'

const labels={needs:'待我处理',running:'进行中',done:'已完成',failed:'失败',stopped:'已停止',unknown:'状态未知'}
const status=lane=>t(labels[lane] || labels.unknown)

export function progress(workers) {
  const count=workers.length
  const total=english ? count+(count===1?' worker':' workers') : count+' 个工作者'
  const parts=[total]
  for (const [lane] of Object.entries(labels)) {
    const n=workers.filter(w=>w.lane===lane).length
    if (n) parts.push(n+' '+(english ? status(lane).toLowerCase() : status(lane)))
  }
  return parts.join(' · ')
}

export function workerList(box,workers,ready,open) {
  const prior=box.querySelector('details')
  const alert=workers.some(c=>c.lane==='needs')
  const list=el('details','worker-list')
  list.open=prior?.open || (alert && !prior?.classList.contains('attention'))
  list.classList.toggle('attention',alert)
  const header=el('summary','')
  header.append(el('i','chev'),progress(workers))
  list.append(header)
  for (const c of workers) {
    const line=el('div','worker-line '+c.lane)
    const heading=el('div','worker-heading')
    const name=el('span','worker-title',c.title)
    name.dir='auto'
    heading.append(el('strong','worker-state',status(c.lane)),name)
    if (c.jump && ready) {
      const b=button('',t('原会话 ↗'),()=>open(c,b))
      b.setAttribute('aria-label',[c.title,t('原会话 ↗')].filter(Boolean).join(' · '))
      heading.append(b)
    }
    line.append(heading)
    if (c.outcomes) {
      const label=english ? 'Dispatches' : '历次派单'
      line.append(el('div','worker-guide',label+' · '+c.outcomes.map(status).join(' / ')))
    }
    if (c.lane==='needs') {
      if (c.preview) line.append(el('div','worker-preview',t('最近消息 · ')+c.preview))
      line.append(el('div','worker-guide',t('请在工作者原会话核对并处理')))
    }
    if (!c.jump || !ready) line.append(el('div','worker-guide',
      !c.jump ? t('缺少可核实的原会话，无法直达') : t('精准跳转未就绪，请查看看板底部的「左侧入口与精准跳转」')))
    list.append(line)
  }
  box.replaceChildren(...(workers.length?[list]:[]))
}
