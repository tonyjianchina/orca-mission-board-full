import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {directoryFor,initial,ownerKey,searchDirectory,select} from './filter.js'

function snapshot() {
  const folder = {folderId:'work',folderName:'研发'}
  const hosts = [
    {id:'local',name:'本机',sidebar:[
      {id:'empty',folderName:'空目录'},
      {id:'z'},
      {id:'b',...folder,pinned:true},
      {id:'loose'},
      {id:'a',...folder,folderPinned:true},
      {id:'b',folderId:'duplicate',folderName:'重复'},
      {id:'c',folderId:'other',folderName:'研发'}
    ]},
    {id:'peer',name:'公司',sidebar:[{id:'b',...folder}]}
  ]
  const rows = [
    {id:'a',botId:'a',owner:'助手',lane:'needs'},
    {id:'b',botId:'b',owner:'助手',lane:'running'},
    {id:'unread',botId:'b',owner:'助手',lane:'done'},
    {id:'read',botId:'b',owner:'助手',lane:'done',read:true},
    {id:'c',botId:'c',owner:'设计'},
    {id:'loose',botId:'loose',owner:'未分组'},
    {id:'z',botId:'z',owner:'Z'},
    {id:'extra',botId:'extra',owner:'A'},
    {id:'project',source:'project',owner:'助手'},
    {id:'idle',source:'project',owner:'旧项目',lane:'quiet'},
    {id:'peer',host:'peer',botId:'b',owner:'助手',lane:'running'}
  ].map(row=>({host:'local',source:'bot',lane:'waiting',title:row.id,at:Date.now(),...row}))
  return {hosts,rows,at:Date.now(),problems:[]}
}

test('按主机原生顺序排列，文件夹和 Bot 去重，保留同名归属、项目和静默工作区',()=>{
  const board = snapshot()
  const before = structuredClone(board)
  const {branches,hosts,owners,total} = directoryFor(board,initial)
  const [local,peer] = branches.map(branch=>branch.children)
  assert.deepEqual(local.map(o=>o.botId || o.name),['z','b','a','loose','c','extra','助手','旧项目'])
  assert.deepEqual(local.filter(o=>o.pinned).map(o=>o.botId),['b'])
  assert.equal(local[1].folder,local[2].folder)
  assert.equal(local[1].folder.pinned,true)
  assert.equal(peer[0].folder.pinned,false)
  assert.notEqual(local[1].label,local[2].label)
  assert.notEqual(local[1].folder.label,local[4].folder.label)
  assert.notEqual(local[1].folder.id,peer[0].folder.id)
  assert.deepEqual(hosts.map(h=>[h.needs,h.running,h.unread || 0]),[[1,1,1],[0,1,0]])
  assert.equal(total,10)
  assert.equal(owners.size,9)
  const owner = local[1].id
  assert.equal(owners.get(owner).total,3)
  assert.deepEqual(select(board,{...initial,owner}).groups.flatMap(g=>g.rows.map(r=>r.id)),['unread','read','b'])
  const hidden = directoryFor(board,{...initial,owner,hideRead:true})
  assert.equal(hidden.total,9)
  assert.deepEqual(hidden.hosts.map(host=>host.total),[8,1])
  assert.equal(hidden.owners.get(owner).total,2)
  assert.deepEqual(board,before)
})

test('目录和任务搜索命中文件夹，单主机和来源筛选沿用各自计数',()=>{
  const board = snapshot()
  const {branches} = directoryFor(board,initial)
  const result = searchDirectory(branches,'本机 研发 Bot 助手')
  assert.equal(result.length,1)
  assert.deepEqual(result[0].children.map(o=>o.botId),['b','a'])
  assert.deepEqual(select(board,{...initial,query:'公司 研发'}).counts,{needs:0,running:1,waiting:0,done:0})
  const single = directoryFor(board,{...initial,host:'local'})
  assert.deepEqual(single.branches.map(b=>[b.id,b.children.length]),[['bot',6],['project',2]])
  const projects = directoryFor(board,{...initial,source:'project'})
  assert.deepEqual(projects.branches[0].children.map(o=>o.name),['助手','旧项目'])
  assert.equal(searchDirectory(projects.branches,'研发').length,0)
  assert.equal(projects.hosts[0].needs,0)
})

test('缺失侧栏时按名称回退，名称与 ID 不冲突，文件夹可仅有名称或 ID',()=>{
  const board = snapshot()
  const host = board.hosts[0]
  delete host.sidebar
  board.rows.push({id:'old',host:'local',source:'bot',owner:'b',lane:'running'})
  const state = {...initial,host:'local',source:'bot'}
  const legacy = directoryFor(board,state).branches[0].children
  assert.ok(legacy.every(o=>!o.folder && !o.pinned))
  const old = board.rows.at(-1)
  const key = ownerKey(board.rows[1])
  assert.notEqual(ownerKey(old),key)
  const view = select(board,{...state,owner:ownerKey(old)})
  assert.deepEqual(view.groups.find(group=>group.lane==='running').rows,[old])
  host.sidebar = [{id:'a',folderName:'同事'},{id:'b',folderName:'同事'},{id:'c',folderId:'f'}]
  const [a,b,c] = directoryFor(board,state).branches[0].children
  assert.equal(a.folder,b.folder)
  assert.equal(c.folder.name,'未命名文件夹')
  assert.equal(b.id,key)
})

async function openPanel(t,view) {
  const html = readFileSync(new URL('./index.html',import.meta.url),'utf8')
  const {window} = new JSDOM(html,{pretendToBeVisual:true})
  const {document,Option} = window
  const $ = id=>document.getElementById(id)
  const cards = ()=>[...$('board').querySelectorAll('.card')].map(card=>card.dataset.rowId)
  const matchMedia = ()=>({matches:false,addEventListener(){}})
  class ResizeObserver { observe() {} }
  Object.assign(globalThis,{window,document,Option,matchMedia,ResizeObserver})
  t.mock.method(globalThis,'setInterval',()=>{})
  t.after(()=>{
    window.close()
    for (const key of ['window','document','Option','matchMedia','ResizeObserver']) delete globalThis[key]
  })
  window.HTMLElement.prototype.scrollIntoView = ()=>{}
  $('board').scrollTo = ()=>{}
  const board = snapshot()
  const events = new Map()
  window.orca = {plugin:{
    on:(name,fn)=>events.set(name,fn),
    async request(name) {
      if (name==='snapshot') return structuredClone(board)
    }
  }}
  await import('./board.js?'+view)
  return {window,$,cards,board,events}
}

test('分组及状态视图下全部主机保留各机计数，切换、筛选、缺数和恢复时同步更新',async t=>{
  const {$,cards,board,events} = await openPanel(t,'hosts')
  assert.equal($('issueList').textContent,'')
  assert.equal($('issues').hidden,true)
  assert.equal($('issueToggle').hidden,true)
  assert.equal($('allCount').textContent,'10')
  const tab = id=>$('hosts').querySelector('[data-host="'+id+'"]')
  const totals = ()=>[...$('hosts').querySelectorAll('.host-total')].map(node=>node.textContent)
  const checkHostBadges = ()=>{
    assert.equal(tab('local').querySelector('.badge.needs')?.textContent,'1')
    assert.equal(tab('local').querySelector('.badge.running')?.textContent,'1')
    assert.ok(tab('local').querySelector('.unread-dot'))
    assert.equal(tab('peer').querySelector('.badge.needs'),null)
    assert.equal(tab('peer').querySelector('.badge.running')?.textContent,'1')
    assert.equal(tab('peer').querySelector('.unread-dot'),null)
    assert.deepEqual(totals(),['9','1'])
  }
  const allCards = cards()
  assert.equal(tab('all').querySelector('.host-total,.badge,.unread-dot'),null)
  checkHostBadges()
  tab('local').click()
  checkHostBadges()
  const localCards = cards()
  tab('peer').click()
  assert.deepEqual(cards(),['peer'])
  assert.deepEqual([...localCards,...cards()].sort(),[...allCards].sort())
  tab('all').click()
  assert.deepEqual(cards(),allCards)
  checkHostBadges()
  document.querySelector('[data-mode="status"]').click()
  checkHostBadges()
  document.querySelector('[data-mode="group"]').click()
  document.querySelector('[data-source="project"]').click()
  assert.deepEqual(totals(),['1','0'])
  assert.equal($('hosts').querySelector('.badge,.unread-dot'),null)
  document.querySelector('[data-source="all"]').click()
  const beforeSync = document.querySelector('.card')
  board.problems.push({host:'peer',code:'timeout',source:'Agent',at:Date.now()-120000})
  await events.get('updated')()
  assert.deepEqual(totals(),['9','同步异常'])
  assert.equal(tab('peer').querySelector('.running')?.textContent,'1')
  assert.ok(document.querySelector('.card')===beforeSync)
  const peerRow = board.rows.find(row=>row.host==='peer')
  board.rows = board.rows.filter(row=>row!==peerRow)
  board.problems = [{host:'peer',code:'remote_runtime_unavailable',source:'Agent'}]
  await events.get('updated')()
  assert.deepEqual(totals(),['9','同步异常'])
  assert.match($('machine').options[2].text,/同步异常/)
  const activeTab = tab('peer')
  activeTab.focus()
  board.problems.length = 0
  await events.get('updated')()
  assert.deepEqual(totals(),['9','0'])
  assert.ok(document.activeElement===activeTab)
  board.rows.push(peerRow)
  await events.get('updated')()
  checkHostBadges()
  assert.equal($('machine').options[2].text,'公司 · 1')
  board.problems = [{code:'timeout',label:'主机目录'}]
  await events.get('updated')()
  assert.deepEqual(totals(),['同步异常','同步异常'])
})

test('面板搜索临时展开，折叠、定位、键盘切换和刷新使用同一份 Bot 顺序',async t=>{
  const {window,$,cards,board,events} = await openPanel(t,'directory')
  const find = selector=>$('directory').querySelector(selector)
  const folder = ()=>find('.folder-toggle')
  assert.equal(folder().querySelector('.needs').textContent,'1')
  assert.equal(folder().querySelector('.running').textContent,'1')
  assert.ok(folder().querySelector('.unread-dot'))
  assert.match(folder().title,/研发.*已置顶/)
  assert.equal(folder().querySelector('.pin').getAttribute('aria-label'),'已置顶')
  assert.equal(find('.branch:last-child .folder-toggle .pin'),null)
  assert.equal(find('.folder-bots .entry:nth-child(2) .pin'),null)
  assert.match(find('.folder-bots .entry').title,/已置顶/)
  assert.equal(find('.folder-bots .pin').title,'已置顶')
  assert.equal(find('.quiet-projects').hidden,true)
  const press = (node,key)=>node.dispatchEvent(new window.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}))
  press(folder(),'ArrowLeft')
  assert.equal(folder().nextElementSibling.hidden,true)
  assert.equal(find('.branch:last-child .folder-bots').hidden,false)
  press(folder(),'ArrowRight')
  assert.equal(folder().nextElementSibling.hidden,false)
  folder().click()
  await events.get('updated')()
  assert.equal(folder().nextElementSibling.hidden,true)
  const search = $('findGroup')
  const query = value=>{ search.value = value; search.oninput() }
  query('本机 研发 助手')
  assert.equal(folder().nextElementSibling.hidden,false)
  assert.equal($('directory').querySelectorAll('.entry').length,2)
  query('')
  assert.equal(folder().nextElementSibling.hidden,true)
  query('本机 研发 助手')
  press(search,'Enter')
  assert.equal(search.value,'')
  assert.deepEqual(cards(),['unread','read','b'])
  assert.equal(find('.entry[aria-current=true]').closest('[hidden]'),null)
  press(document.body,']')
  assert.deepEqual(cards(),['a'])
  $('foldAll').click()
  assert.equal(folder().getAttribute('aria-expanded'),'false')
  assert.ok(folder().classList.contains('has-selection'))
  $('reveal').click()
  assert.equal(find('.entry[aria-current=true]').closest('[hidden]'),null)
  board.hosts[0].sidebar = [{id:'a',folderName:'新目录'}]
  board.rows[0].owner = '已改名'
  await events.get('updated')()
  assert.deepEqual(cards(),['a'])
  assert.equal(folder().querySelector('.pin'),null)
  assert.match($('reveal').title,/新目录.*已改名/)
  $('clearOwner').click()
  $('search').value = '新目录'
  $('search').oninput()
  assert.deepEqual(cards(),['a'])
})
