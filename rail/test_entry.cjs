// Component-level verification. The plugin IPC and workspace opening are
// deliberately replaced by local spies; this never invokes the Orca CLI.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = process.env.BOARD_QA_ROOT || path.resolve(__dirname,'../.orca/qa')
const load = require('node:module').createRequire(path.join(root, 'package.json'))
const React = load('react')
const {create,act} = load('react-test-renderer')
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const assets = path.resolve(process.env.BOARD_TEST_DIR,'received')
assert.ok(assets.startsWith(path.resolve(require('node:os').tmpdir())))
const files = fs.readdirSync(assets).filter(name => /^App-[\w-]+\.js$/.test(name))
assert.equal(files.length,1)
const source = fs.readFileSync(path.join(assets,files[0]),'utf8')

// Exercise the actual Vite resolver from the bytes received over file:.
const original = fs.readFileSync(path.join(path.dirname(assets),'baseline.js'),'utf8')
const paths = JSON.parse(original.slice(original.indexOf('['),original.indexOf(']')+1))
const indices = paths.map((_,i)=>i)
const resolve = vm.runInNewContext(source.split('\n',1)[0]+'\n__vite__mapDeps')
assert.deepEqual(Array.from(resolve(indices)),paths)
assert.deepEqual(Array.from(resolve(indices.reverse())),[...paths].reverse())
console.log('Verified dependency paths:',paths.length)

// Match the accepted 1.4.323 components modulo bundler identifier names.
const {code,bindings} = require('./test_rail_shape.cjs')(source,load)

async function test(slots,menu,pluginKey) {
  const {showBoard} = await import('../actions.mjs')
  const {badge} = await import('../model.mjs')
  const {railStatus} = await import('./lifecycle.mjs')
  const gen=JSON.parse(fs.readFileSync(path.join(path.dirname(assets),'meta.json'))).bridgeGen
  const state = (needs,active=true,unread) => ({
    'unrelated.plugin':{counts:{text:'22 待我 · 5 进行中',tooltip:'打开跨主机任务看板 · 活动栏 · '}},
    [pluginKey]:{'board-bridge':active?{text:['MB1',gen,needs,unread||0].join(' ')}:undefined,counts:railStatus(
      badge({counts:{needs,running:5,unread},at:1,problems:[]}),{active}
    )}
  })
  const calls = []
  const directory = path.join(path.dirname(assets),'任务看板')
  let syncCount = 0
  const tokens = []
  let focused = false
  let notify,fail=false
  const plugins = {
    statusBarState:async()=>state(0),
    onStatusBarChanged(fn) {
      notify=fn
      return ()=>{notify=null}
    },
    async readCustomEditorEntry({editorId}) {
      assert.equal(editorId,'wide')
      return {sessionToken:'wide'}
    },
    async readPanelEntry({panelId}) {
      assert.equal(panelId,'board')
      return {sessionToken:'board'}
    },
    async panelAction({sessionToken,params}) {
      if(params.name==='bridgeHello') {
        assert.equal(params.input.generation,gen)
        syncCount++
        return {ok:true,value:{output:{}}}
      }
      assert.equal(params.name,'claimNavigation')
      tokens.push([sessionToken,params.input.token])
      return {ok:true,value:{output:null}}
    },
    async invokeCommand(command) {
      assert.equal(command.pluginKey,pluginKey)
      if (command.commandId==='syncRead') {
        syncCount++
        assert.equal(command.args.turns.length,0)
        return []
      }
      assert.equal(command.commandId,'showBoard')
      if (fail) throw Error('isolated failure')
      await showBoard(async (host,args)=>{
        if (args[0]==='repo') return {repo:{path:directory,id:'board',kind:'folder',hiddenAt:1}}
        calls.push([host,...args])
      },command.pluginKey,directory)
    }
  }
  const nothing = ()=>null
  const subscribe = ()=>()=>{}
  const wrap = p=>p.children
  const targets = ['tasks','automations','artifacts','plugins']
  const errors = []
  const context = {
    Z:React, $:load('react/jsx-runtime'), Q:load('react/compiler-runtime'),
    window:{api:{plugins}}, To:{error:msg=>errors.push(msg)},
    Sp:()=>((_,fallback)=>fallback), K:Object.assign(fn=>fn(),{subscribe,getState:()=>({agentStatusByPaneKey:new Map()})}),
    cU:()=>0, iU:1,aU:2,oU:4,sU:8,G:()=>false,jhe:null,Ahe:null,iB:null,
    OS:()=>false,uB:()=>targets.join(','),dB:nothing,ZH:{subscribe},QH:nothing,
    eU:{subscribe},tU:nothing,dH:(item,scope)=>{
      assert.equal(item,null)
      assert(['grouped','app'].includes(scope),'feedback scope')
      return {dialog:null}
    },phe:()=>slots,
    AS:targets,khe:nothing,Js:()=>false,r1:nothing,Ohe:nothing,$me:wrap,
    em:nothing,um:nothing,dU:1.75,Ehe:nothing,bhe:nothing,
    Es:(...args)=>args.filter(Boolean).join(' '), uU:'data-app-rail-item',
    Cl:wrap,Gl:nothing,Zr:wrap,km:wrap,jm:wrap,Gp:()=>false,
    fhe:row=>row.current,hU:()=>'Customize'
  }
  const hook=source.slice(source.lastIndexOf(';const useLocalMissionBoardRail='),source.lastIndexOf('/*mission-board:end*/')).trimEnd()
  const args=JSON.parse(fs.readFileSync(path.join(path.dirname(assets),'config.json'))).bindings
  Object.assign(context.window,{addEventListener(){},removeEventListener(){}})
  const globals = {}
  for (const [before,after] of bindings) {
    if (Object.hasOwn(context,before)) globals[after]=context[before]
  }
  for (const k of ['workspace','host','tab','focus','frames','rpc','feed','pane']) if(args[k]) globals[args[k]]??=nothing
  if (args.drawer) {
    globals[args.drawer.dom]={createPortal:node=>node}
    globals[args.drawer.draft]=()=>assert.fail('an idle rail must not read any conversation draft')
  }
  globals[args.store]??=context.K
  const Rail = vm.runInNewContext(hook+'\n'+code,{
    window:context.window,document:{hasFocus:()=>focused},setInterval,clearInterval,...globals
  })
  let tree
  await act(async()=>{tree=create(React.createElement(Rail,{listVisible:false}))})
  const buttons = ()=>tree.root.findAllByType('button')
  const ids = ()=>buttons().map(n=>n.props['data-app-rail-item'])
  const tile = ()=>buttons().find(n=>n.props['data-app-rail-item']==='mission-board')
  assert.deepEqual(ids().slice(-2),[menu,'mission-board'])
  assert.equal(tile().findAllByType('span').length,0)
  if (hook.includes('watchBoardReads')) {
    await act(async()=>notify(state(0,true,3)))
    assert.ok(syncCount>=2)
    assert.deepEqual(tile().findByType('span').children,['3'])
    assert.equal(tile().findByType('span').props.style.background,'#e88309')
    await act(async()=>notify(state(12,true,3)))
    assert.notEqual(tile().findByType('span').props.style.background,'#e88309')
  } else {
    await act(async()=>notify(state(12)))
  }
  assert.deepEqual(tile().findByType('span').children,['12'])
  assert.match(tile().props['aria-label'],/12 待我 · 5 进行中/)
  assert.equal(tree.root.findAllByType('style').length,1)
  await act(async()=>{await Promise.all([tile().props.onClick(),tile().props.onClick()])})
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0],['local','plugin','open',pluginKey,'--editor',path.join(directory,'任务看板.orcaboard')])
  if (hook.includes('navigateBoardTask')) {
    pluginKey = 'another-org.mission-board'
    await act(async()=>notify(state(1,true,3)))
    assert.ok(syncCount>=4)
    if (hook.includes('navigateBoardTask')) {
      const signal = state(1,true,3)
      signal[pluginKey].navigation = {visible:false,text:'editor:first'}
      await act(async()=>notify(signal))
      focused = true
      await act(async()=>notify(signal))
      signal[pluginKey].navigation.text = 'panel:fresh'
      await act(async()=>notify(signal))
      await act(async()=>notify(signal))
      assert.deepEqual(tokens,[['wide','editor:first'],['board','panel:fresh']])
    }
    await act(async()=>tile().props.onClick())
    assert.equal(calls[1][3],pluginKey)
    const duplicate = state(1,true,3)
    duplicate['other.mission-board'] = duplicate[pluginKey]
    await act(async()=>notify(duplicate))
    assert.equal(tile(),undefined)
  }
  await act(async()=>notify(state(0,false)))
  assert.equal(tile(),undefined)
  assert.equal(tree.root.findAllByType('style').length,0)
  await act(async()=>notify(state(2)))
  fail=true
  await act(async()=>tile().props.onClick())
  assert.equal(tile(),undefined)
  assert.equal(errors.length,1)
  assert.equal(tree.root.findAllByType('style').length,0)
  await act(async()=>tree.unmount())
  assert.equal(notify,null)
  console.log(menu, 'placement, counts, command, fallback and cleanup passed')
}

async function run() {
  for (const key of ['local.mission-board','tonyjianchina.mission-board']) {
    await test(5,'more',key)
    await test(12,'customize',key)
  }
}
run().catch(error=>{
  console.error(error.message,error.stack.split('\n').slice(-5))
  process.exit(1)
})
