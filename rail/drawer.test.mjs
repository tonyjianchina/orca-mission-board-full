import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const source=readFileSync(new URL('./drawer.js',import.meta.url),'utf8')
const job={host:'local',worktree:'folder:W',sessionId:'session-A',agent:'codex',paneKey:'verified'}
const tab={worktreeId:job.worktree,entityId:job.sessionId,agentSessionAgent:job.agent,
  id:'tab-A',groupId:'group',executionHostId:'local',contentType:'agent-session'}
const guest={url:'fixture://wide',partition:'board'}
const box=[1200,800,650,110,550,690]
function setup(code=source,context={}) {
  const registration=[],panels=[]
  const fixture={draft:{text:'',images:[]},others:[],snapshot:{ownerByWorkspace:{'local|folder:W':'main'}}}
  const api={ownership:{
    windowKey:'main',get:async()=>fixture.snapshot,listOtherWindowTabs:async()=>fixture.others,
    onChanged:fn=>{fixture.change=fn;return ()=>{fixture.change=null}}
  }}
  const frame={src:guest.url,tagName:'WEBVIEW',isConnected:true,getURL:()=>guest.url,
    getAttribute:name=>name==='partition'?guest.partition:null,checkVisibility:()=>true,
    getBoundingClientRect:()=>({width:900,height:600,left:100,top:40}),
    closest:()=>({dataset:{pluginEditorSurface:'id'}})}
  const document={hidden:false,querySelectorAll:()=>panels,addEventListener:(name,fn)=>registration.push([name,fn]),
    removeEventListener:(name,fn)=>registration.splice(registration.findIndex(pair=>pair[1]===fn),1)}
  const state={activeWorktreeId:'board',activeFileId:'id',activeView:'terminal',activeTabType:'editor',
    getActiveTab:()=>({contentType:'editor',entityId:'id',worktreeId:'board'}),
    unifiedTabsByWorktree:{[job.worktree]:[tab]}}
  panels.push(frame)
  const impl=runInNewContext(code+'\n;({drawerTab,drawerWindow,drawerRect,drawerKey,EmbeddedChat})',{
    window:{api,...context.window},document,__mbDOM:{createPortal:layer=>layer},__mbTabHost:(_,item)=>item.executionHostId,
    __mbPane:key=>key==='verified'?job.sessionId:null,__mbDraft:key=>{
      assert.equal(key,'agent-session:'+job.sessionId)
      return fixture.draft
    },...context.globals
  })
  return Object.assign(fixture,{impl,registration,panels,api,document,state,frame})
}

test('only the unique, decoded session in this workspace and host may mount, even for equal names',()=>{
  const x=setup()
  const match=(j=job)=>x.impl.drawerTab(x.state,j)
  assert.equal(match(),tab)
  for (const bad of [{paneKey:'unchecked'},{host:'paired'},{sessionId:'session-B'},
      {worktree:'other'},{agent:''},{host:''}])
    assert.throws(()=>match({...job,...bad}),e=>e==='invalid')
  assert.equal(match({...job,agent:'antigravity'}),tab)
  const list=x.state.unifiedTabsByWorktree[job.worktree]
  list.push({...tab,id:'duplicate',executionHostId:'runtime:other'})
  assert.throws(match,e=>e==='ambiguous')
  list.splice(0,list.length)
  assert.throws(match,e=>e==='missing')
  list.push({...tab,executionHostId:'runtime:peer%2Fhome'})
  assert.equal(match({...job,host:'peer/home'}),list[0])
  list[0].paneKey='other'
  assert.throws(()=>match({...job,host:'peer/home'}),e=>e==='invalid')
})

// Drive the real IPC listener through mount and admission. Only Orca's lazy
// imports, React/DOM, the worker reply and the live feed are fixtures.
async function openDrawer(code,grant,snapshot,observation='live',draft) {
  const phases=[],frames=[],views=[],listeners=new Map()
  const noop=()=>{}
  let now=1000,changed,layer,cleanup,storeChanged
  const feed={activate:()=>noop,getSnapshot:()=>new Map([[job.sessionId,snapshot]]),
    getSessionObservation:()=>observation,subscribeSession:(_,fn)=>{changed=fn;return noop}}
  const x=setup(code.replace(/\bimport\(/g,'loadModule('),{
    window:{crypto:{randomUUID:()=>'chat'},addEventListener:(key,fn)=>listeners.set(key,fn),
      removeEventListener:key=>listeners.delete(key)},
    globals:{generation:'123456abcdef',Date:{now:()=>now},setInterval:noop,clearInterval:noop,
      requestAnimationFrame:fn=>frames.push(fn),cancelAnimationFrame:noop,
      setTimeout:fn=>fn(),__mbStore:{getState:()=>x.state,subscribe:fn=>{storeChanged=fn;return noop}},__mbFeed:()=>feed,
      loadModule:path=>({[path.slice(2,-3)]:path.includes('LAZY')?{WithFallback:'chat'}:noop})}
  })
  if (draft) x.draft=draft
  const root={inert:true,style:{},contains:el=>el===root,querySelector:()=>true}
  Object.assign(x.frame,{addEventListener:noop,removeEventListener:noop})
  x.document.querySelectorAll=selector=>selector==='webview'?[x.frame]:[]
  x.document.elementFromPoint=()=>root.inert?x.frame:root
  x.api.plugins={readCustomEditorEntry:async()=>({sessionToken:'token',guest}),
    panelAction:async({params:{input:{phase}}})=>{
      phases.push(phase)
      return {ok:true,value:{output:phase==='mount'?grant:true}}
    }}
  const React={Activity:Symbol(),Component:class{},useContext:()=>null,
    useLayoutEffect:fn=>{cleanup=fn() || cleanup},useState:init=>[init,el=>{if(init===null)layer=el}]}
  const jsx=(type,props)=>({type,props})
  x.impl.EmbeddedChat({React,jsx,pluginKey:'tonyjianchina.mission-board'})
  const input={box,ticket:'t'.repeat(36),cycle:1}
  x.registration[0][1]({target:x.frame,channel:'orca-plugin-frame',args:[
    {orca:1,kind:'req',method:'plugin.request',params:{name:'drawerSignal',input}}]})
  const flush=()=>new Promise(resolve=>setImmediate(resolve))
  await flush()
  if (layer) {
    layer.props.ref(root)
    const boundary=layer.props.children
    let node=new boundary.type().render()
    while (node.props.children) node=node.props.children
    const chat=node.type()
    assert.equal(chat.type,'chat')
    views.push(chat.props)
    for (let i=0;i<3;i++) {
      now+=250
      frames.shift()()
      await flush()
    }
  }
  function refresh(next) {
    const old={...x.state}
    x.state.unifiedTabsByWorktree={[job.worktree]:[next]}
    storeChanged(x.state,old)
  }
  return {phases,views,root,cleanup,refresh,update:next=>{snapshot=next;changed()},input:next=>{
    snapshot=next
    const blocked=[]
    listeners.get('beforeinput')({target:root,preventDefault:()=>blocked.push('default'),
      stopImmediatePropagation:()=>blocked.push('propagation')})
    return blocked
  }}
}

for (const file of ['drawer.js','vendor/drawer.js']) {
  const code=readFileSync(new URL('./'+file,import.meta.url),'utf8')
  const switched={...job,agent:'antigravity'}
  const live={sessionId:job.sessionId,agent:switched.agent,workspaceId:job.worktree}
  test(file+' mounts with the authorized live agent even when the tab still names codex',async t=>{
    for (const grant of [job,switched]) {
      const x=await openDrawer(code,grant,{...live,agent:grant.agent})
      t.after(x.cleanup)
      assert.deepEqual(x.phases,['mount','ready','visible'])
      assert.equal(x.views[0].agent,grant.agent)
      assert.equal(x.views[0].sessionId,grant.sessionId)
      assert.equal(tab.agentSessionAgent,'codex')
      assert.equal(x.root.inert,false)
      assert.deepEqual(x.input({...live,agent:grant.agent}),[])
      const mismatch={...live,agent:'claude'}
      if (grant===job) x.update(mismatch)
      // Input must fail closed even before the subscription delivers the change.
      else assert.deepEqual(x.input(mismatch),['default','propagation'])
      assert.equal(x.root.inert,true)
      assert.equal(x.phases.at(-1),'recheck')
    }
  })
  test(file+' keeps an owned draft through tab refresh but revokes input on a pane change',async t=>{
    const draft={owner:{workspaceId:job.worktree,executionHostId:'local'},text:''}
    const x=await openDrawer(code,switched,live,'live',draft)
    t.after(x.cleanup)
    assert.deepEqual(x.input(live),[])
    draft.text='not sent'
    x.refresh({...tab})
    assert.deepEqual(x.phases,['mount','ready','visible'])
    assert.deepEqual(x.input(live),[])
    assert.equal(draft.text,'not sent')
    x.refresh({...tab,paneKey:'different'})
    assert.equal(x.root.inert,true)
    assert.equal(x.phases.at(-1),'invalid')
    assert.equal(draft.text,'not sent')
  })
  test(file+' refuses mismatched or unconfirmed sessions before rendering',async t=>{
    for (const [grant,value,phase,observation] of [
      [switched,{...live,agent:'codex'},'recheck'],
      [switched,{...live,sessionId:'other'},'invalid'],
      [switched,{...live,workspaceId:'other'},'invalid'],
      [switched,{...live,worktreeId:'other'},'invalid'],
      [switched,{...live,agent:''},'invalid'],
      [switched,live,'unavailable','cached'],
      [null,live,'invalid']
    ]) {
      const x=await openDrawer(code,grant,value,observation)
      t.after(x.cleanup)
      assert.deepEqual(x.views,[])
      assert.deepEqual(x.phases,['mount',phase])
    }
  })
}

test('non-empty drafts, images and target selections must be owned by the matching execution host',()=>{
  const x=setup()
  const match=()=>x.impl.drawerTab(x.state,job)
  for(const data of [{text:'A'},{unsavedText:'A'},{pastedTextFiles:{file:'A'}},
    {images:[{}]},{targetSelection:{agent:'codex'}},{document:{}},{skillOrigin:{}}]){
    for(const owner of [undefined,{workspaceId:'other',executionHostId:'local'},
      {workspaceId:job.worktree,executionHostId:'runtime:paired'}]){
      x.draft={...data,owner}
      assert.throws(match,e=>e===(owner?'invalid':'unowned'))
    }
    x.draft={...data,owner:{workspaceId:job.worktree,executionHostId:'local'}}
    assert.equal(match(),tab)
  }
})

test('window ownership changes revoke and split/foreign duplicates fail closed',async()=>{
  const x=setup(),owner={cleanup:[]}
  const key='local|folder:W'
  let revoked=0
  const verify=async()=>x.impl.drawerWindow(job,tab,owner,()=>revoked++)
  await verify()
  x.change(x.snapshot)
  assert.equal(revoked,0)
  const moved={ownerByWorkspace:{[key]:'other'}}
  x.change(moved)
  assert.equal(revoked,1)
  x.snapshot=moved
  await assert.rejects(verify,e=>e==='invalid')
  const group={windowKey:'main',agentSessionIds:[job.sessionId],tabIds:[tab.id]}
  x.snapshot={...moved,splitByWorkspace:{[key]:[group]}}
  await verify()
  x.others=[tab]
  await assert.rejects(verify,e=>e==='ambiguous')
  x.others=[]
  x.snapshot.splitByWorkspace[key].push({...group,windowKey:'other'})
  await assert.rejects(verify,e=>e==='invalid')
  delete x.api.ownership.get
  await assert.rejects(verify,e=>e==='unavailable')
  for(const remove of owner.cleanup)remove()
  assert.equal(x.change,null)
})

test('layout must belong to the one visible wide editor in the active document, with exact guest partition and URL',()=>{
  const x=setup()
  const rect=(area=box,web=x.frame,entry=guest,state=x.state)=>x.impl.drawerRect(web,entry,area,state,true)
  assert.deepEqual({...rect()},{left:587.5,top:122.5,width:412.5,height:517.5})
  const rejected=fn=>assert.throws(fn,e=>e==='suspended')
  for(const patch of [{isConnected:false},{checkVisibility:()=>false},{src:'other'},{getURL:()=>''},
    {closest:()=>null},{getBoundingClientRect:()=>({width:0,height:0})}])
    rejected(()=>rect(box,{...x.frame,...patch}))
  assert.throws(()=>rect(box,{...x.frame,getBoundingClientRect:()=>({width:500,height:510})}),e=>e==='layout')
  for(const patch of [{url:'other'},{partition:'different'},{partition:''}])
    rejected(()=>rect(box,x.frame,{...guest,...patch}))
  for(const patch of [{activeView:'settings'},{activeTabType:'terminal'},{activeWorktreeId:'other'},
    {activeFileId:'other'},{getActiveTab:()=>null}])rejected(()=>rect(box,x.frame,guest,{...x.state,...patch}))
  for (const [index,value] of [[0,500],[1,Infinity],[2,0],[3,-2],[4,350],[5,710],[5,NaN]]) {
    const changed=box.slice()
    changed[index]=value
    rejected(()=>rect(changed))
  }
  x.document.hidden=true
  rejected(()=>rect())
  x.document.hidden=false
  x.panels.push(x.frame)
  rejected(()=>rect())
})

test('reject unrelated plugin IDs and remove the only IPC listener on unmount',()=>{
  for(const pluginKey of ['evil.mission-board','local.mission-board','tonyjianchina.mission-board']){
    const x=setup()
    let cleanup
    const React={useLayoutEffect:f=>{cleanup=f()},useState:()=>[null,()=>{}]}
    x.impl.EmbeddedChat({React,jsx:()=>{},pluginKey})
    assert.equal(x.registration.length,pluginKey.startsWith('evil.')?0:1)
    cleanup?.()
    assert.equal(x.registration.length,0)
  }
})

test('board shortcuts are local to the conversation and do not consume IME or editing keys',()=>{
  const {impl}=setup()
  function fire(key,editing,attrs={}) {
    const log=[]
    impl.drawerKey({key,nativeEvent:{},target:{closest:()=>editing},preventDefault:()=>log.push('prevent'),
      stopPropagation:()=>log.push('stop'),...attrs},phase=>log.push(phase))
    return log
  }
  for(const [key,phase] of [['[','previousGroup'],[']','nextGroup'],['ArrowLeft','previous'],['ArrowRight','next']]){
    assert.deepEqual(fire(key,false),['stop','prevent',phase])
    assert.deepEqual(fire(key,true),[])
    assert.deepEqual(fire(key,false,{metaKey:true}),[])
    assert.deepEqual(fire(key,false,{repeat:true}),[])
  }
  for(const flags of [{nativeEvent:{isComposing:true}},{keyCode:229},{defaultPrevented:true}])
    assert.deepEqual(fire('Escape',false,flags),[])
  assert.deepEqual(fire('K',false,{metaKey:true}),['stop','prevent','search'])
  assert.deepEqual(fire('k',true,{metaKey:true}),[])
  assert.deepEqual(fire('Escape',true),['stop','prevent','close'])
  assert.deepEqual(fire('Enter',true),[])
})

test('a native read uses only the visible local observation, exact epoch, pane, turn and owner',()=>{
  const read=runInNewContext(source+'\n;drawerRead')
  const view={sessionId:job.sessionId,target:{kind:'local'},observationKey:'epoch:done',
    observedCursor:{epoch:'epoch',sequence:15}}
  const agent={state:'done',updatedAt:550}
  const notices=[]
  const k=job.paneKey
  const state={agentStatusByPaneKey:new Map([[k,agent]]),unreadAgentCompletionPanes:{},
    acknowledgedAgentsByPaneKey:{},manuallyUnreadTurnsByPaneKey:{},
    acknowledgeAgents:(keys,reads)=>notices.push({keys:[...keys],reads:[...reads]})}
  const snapshot={subjectKey:k,structured:view}
  const accept=(s=state,target=job,at=550,event=view,current=snapshot)=>read(s,target,at,event,()=>[current])
  for(const kind of ['waiting','working','unknown'])accept({...state,agentStatusByPaneKey:new Map([[k,{...agent,state:kind}]])})
  for(const partial of [{restoredUnconfirmed:true},{mainAgent:{state:'running'}},{updatedAt:551}])
    accept({...state,agentStatusByPaneKey:new Map([[k,{...agent,...partial}]])})
  for(const field of ['unreadAgentCompletionPanes','manuallyUnreadTurnsByPaneKey','acknowledgedAgentsByPaneKey'])
    accept({...state,[field]:{[k]:550}})
  for(const mismatch of [{host:'other'},{paneKey:'other'},{sessionId:'other'}])accept(state,{...job,...mismatch})
  for(const mismatch of [{sessionId:'other'},{target:{kind:'environment',environmentId:'remote'}},
      {observationKey:'old'},{observedCursor:{epoch:'other',sequence:15}},{observedCursor:{epoch:'epoch',sequence:14}}]){
    accept(state,job,550,{...view,...mismatch})
    accept(state,job,550,view,{...snapshot,structured:{...view,...mismatch}})
  }
  accept(state,job,550,view,{subjectKey:'other',structured:view})
  accept(state,job,549)
  assert.equal(notices.length,0)
  accept()
  assert.equal(notices.length,1)
  assert.deepEqual(notices[0],{keys:[k],reads:[snapshot]})
})

test('only the hosting renderer can announce complete live native APIs, without reading a draft',()=>{
  const callable=()=>{}
  const ctx={__mbStore:{getState:callable,subscribe:callable},__mbDraft:()=>assert.fail('no draft during handshake'),
    __mbDOM:{createPortal:callable},__mbFeed:callable,__mbPane:callable,__mbTabHost:callable,
    document:{addEventListener:callable,elementFromPoint:callable},window:{crypto:{randomUUID:()=>String(++count)},
      api:{ownership:{windowKey:'main',get:callable,onChanged:callable,listOtherWindowTabs:callable}}}}
  let count=0
  const react={Activity:Symbol(),Component:class{},useContext:callable,useLayoutEffect:callable}
  const plugins={readCustomEditorEntry:callable,panelAction:callable}
  const required=Object.keys(ctx)
  const hello=runInNewContext(source+'\n;drawerHello',ctx)
  const current=hello(react,plugins)
  assert(current && current===hello(react,plugins))
  for(const object of [react,plugins,ctx.__mbStore,ctx.__mbDOM,ctx.window.api.ownership,ctx.document,ctx]) {
    for(const key of object===ctx?required:Object.keys(object)) {
      const value=object[key],prior=hello(react,plugins)
      object[key]=null
      assert.equal(hello(react,plugins),null,key)
      object[key]=value
      assert.notEqual(hello(react,plugins),prior,key)
    }
  }
})

test('a native question replaces the composer, history alone never establishes readiness',()=>{
  // Check both shipped and source selectors used by the frame loop.
  for (const file of ['drawer.js','vendor/drawer.js']) {
    const code=readFileSync(new URL('./'+file,import.meta.url),'utf8')
    const selector=code.match(/querySelector\(['"](\[data-composer-field\][^'"]*)['"]\)/)?.[1]
    assert.ok(selector,file)
    for (const marker of ['data-native-chat-question-card','data-native-chat-approval-card','data-composer-field'])
      assert(selector.split(',').includes('['+marker+']'),file+' '+marker)
    assert(!selector.includes('data-native-chat-message-id'))
  }
})
