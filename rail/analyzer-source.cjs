// Only parse and link renderer modules. Never evaluate the graph.
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const acorn = require('acorn')
const {nativeSlices}=require('./read-contract.cjs')
const scope = require('eslint-scope')
const parse = code=>acorn.parse(code,{ecmaVersion:'latest',sourceType:'module',ranges:true})
const analyze = ast=>scope.analyze(ast,{ecmaVersion:2022,sourceType:'module',fallback:'iteration'})
const literal = n=>n?.type==='TemplateLiteral' && !n.expressions.length ? n.quasis[0].value.cooked : n?.value
const prop = n=>n?.property?.name
const key = n=>n.key?.name ?? literal(n.key)
function nodes(root, type) {
  const out=[]
  function walk(n) {
    if (!n?.type) return
    if (!type || type===n.type) out.push(n)
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk)
      else if (v?.type) walk(v)
    }
  }
  walk(root)
  return out
}
function one(values,label) {
  assert.equal(values.length,1,label)
  return values[0]
}
const calls = n=>nodes(n,'CallExpression')
const has = (node,value)=>nodes(node).some(n=>literal(n)===value)
const imported = (ast,file,name)=>one(ast.body.filter(n=>n.type==='ImportDeclaration' && n.source.value===file)
  .flatMap(n=>n.specifiers).filter(n=>n.imported?.name===name),'import '+file+' '+name).local.name
function exportsOf(ast) {
  return ast.body.filter(n=>n.type==='ExportNamedDeclaration' && !n.source).flatMap(n=>n.specifiers)
}
const direct = (ast,name)=>one(exportsOf(ast).filter(s=>s.local.name===name),'direct export '+name).exported.name
function links(ast) {
  const s=analyze(ast)
  const top=s.scopes[1].set
  const refs=new Map()
  for (const v of top.values()) for (const r of v.references) refs.set(r.identifier,v)
  return {s,top,refs}
}
// Resolve the exact switcher used by NativeChatComposer and its two catalog
// hooks. A renamed export is fine. Ambiguous or changed contracts are not.
function nativePicker(chunk,read) {
  const composer=chunk('NativeChatComposer')
  const root=parse(read(composer))
  const dropdown=chunk('AgentLaunchPickerDropdown'), menu=chunk('use-new-tab-agent-menu-rows')
  let ast=root
  // 1.4.328 moved the switcher into a directly rendered field. Follow
  // that exact import, never any other picker with similar properties.
  if (!root.body.some(n=>n.source?.value===dropdown)) {
    const field=chunk('NativeChatComposerField'), linksRoot=links(root)
    const call=one(calls(root).filter(c=>prop(c.callee)==='jsx' &&
      linksRoot.refs.get(c.arguments[0])?.defs[0]?.parent?.source?.value===field &&
      ['autocomplete','mentionFiles'].every(k=>c.arguments[1]?.properties?.some(p=>key(p)===k))),
      'chat field')
    ast=parse(read(field))
    const name=linksRoot.refs.get(call.arguments[0]).defs[0].node.imported.name
    one(exportsOf(ast).filter(e=>e.exported.name===name),'chat field export')
  }
  const {refs}=links(ast)
  const entries=chunk('useDetectedAgents')
  const binding=(node,file)=>{
    const def=refs.get(node)?.defs[0]
    if (def?.parent?.source?.value===file) return def.node.imported?.name
  }
  const all=calls(ast)
  const view=one(all.filter(c=>prop(c.callee)==='jsx' && binding(c.arguments[0],dropdown) &&
    c.arguments[1]?.properties?.some(p=>key(p)==='variant' && literal(p.value)==='switcher')),'chat picker')
  for (const k of ['entries','value','agent','draftScope','onPick','onClose','browseOnTab','selectAgentOnTab',
    'flatModelList','inPopover','effortDefault','onPaneChange']) assert(view.arguments[1].properties.some(p=>key(p)===k))
  const hook=(file,n)=>one(all.filter(c=>binding(c.callee,file) && c.arguments.length===n &&
    (literal(c.arguments[n-2])===true || (c.arguments[n-2].operator==='!' && literal(c.arguments[n-2].argument)===0))),
    'catalog hook '+file)
  const getMenu=hook(menu,3), getEntries=hook(entries,4)
  assert(ast.body.some(f=>f.type==='FunctionDeclaration' && f.start<getMenu.start &&
    getMenu.end<getEntries.start && f.end>getEntries.end),'paired catalog hooks')
  const result={composer}
  for (const [name,file,id] of [['dropdown',dropdown,view.arguments[0]],['menu',menu,getMenu.callee],
    ['entries',entries,getEntries.callee]]) {
    const symbol=binding(id,file)
    assert(/^[a-zA-Z_$][\w$]*$/.test(symbol) && exportsOf(parse(read(file))).some(s=>s.exported.name===symbol))
    result[name]={file,symbol}
  }
  return result
}
// Start from the actual structured tab and follow its imports. None of
// these internal names or minified exports are stable between builds.
function nativeChat(chunk,read,app) {
  const asset=(file,prefix)=>one(nodes(parse(read(file)),'ImportExpression')
    .map(n=>literal(n.source)).filter(s=>s?.startsWith('./'+prefix+'-') && s.endsWith('.js')),prefix)
  const parent=chunk('use-floating-terminal-create-actions')
  const overlay=asset(parent,'StructuredAgentSessionPaneOverlayLayer')
  const ast=parse(read(overlay)), {refs}=links(ast)
  const terminal=chunk('TerminalPane')
  const view=asset(terminal,'NativeChatView')
  const result={parent,overlay,view,modules:{}}
  const jsx=c=>prop(c.callee)==='jsx'
  const props=c=>c.arguments[1]?.properties??[]
  const propOf=(c,k)=>props(c).find(p=>key(p)===k)?.value
  const all=calls(ast).filter(jsx)
  const activity=one(all.filter(c=>prop(c.arguments[0])==='Activity' &&
    propOf(c,'mode') && propOf(c,'children')),'chat activity')
  assert(refs.has(activity.arguments[0].object),'activity binding')
  const chat=one(all.filter(c=>prop(c.arguments[0])==='WithFallback' &&
    literal(propOf(c,'mode'))==='structured'),'structured pane')
  const fields=['tabId','groupId','sessionId','agent','target','isVisible','isFocusedGroup','fallback','mode']
  assert.deepEqual(props(chat).map(key).sort(),fields.sort(),'chat props')
  for (const [k,attr] of [['agent','agentSessionAgent'],['tabId','id'],['sessionId','entityId']])
    assert.equal(prop(propOf(chat,k)),attr)
  function bind(name,id,prefix) {
    const def=refs.get(id)?.defs[0], file=chunk(prefix), symbol=def?.node.imported?.name
    assert(def?.parent?.source?.value===file && /^[a-zA-Z_$][\w$]*$/.test(symbol),prefix)
    const source=parse(read(file))
    const local=one(exportsOf(source).filter(s=>s.exported.name===symbol),prefix).local.name
    result.modules[name]={file,symbol}
    return {source,local}
  }
  const lazy=bind('lazy',chat.arguments[0].object,'TerminalPane')
  const init=one(nodes(lazy.source,'VariableDeclarator').filter(d=>d.id.name===lazy.local &&
    nodes(d,'ImportExpression').some(n=>literal(n.source)===view)),'lazy chat')
  const loaded=one(calls(init).filter(c=>prop(c.callee)==='then' &&
    literal(c.callee.object?.source)===view),'lazy export').arguments[0]
  assert(loaded.body.object.name===loaded.params[0].name)
  const viewAst=parse(read(view))
  // Verify that the session hook distinguishes an active subscription
  // from a viewed chat, and is consumed by the structured controller.
  const prepare=chunk('use-structured-prompt-response-hold')
  const session=parse(read(prepare))
  const hook=one(session.body.filter(f=>f.type==='FunctionDeclaration' &&
    nodes(f,'MemberExpression').some(n=>prop(n)==='isViewed') &&
    nodes(f,'Property').some(p=>key(p)==='observedCursor') &&
    calls(f).some(c=>prop(c.callee)==='activate')),'observation gate')
  const exported=one(exportsOf(session).filter(s=>s.local.name===hook.id.name),'session hook')
  const controllerFile=one(nodes(viewAst,'ImportDeclaration').map(n=>literal(n.source))
    .filter(s=>s?.startsWith('./structured-agent-session-delivery-notices-') && s.endsWith('.js')),'controller')
  result.controller=controllerFile
  result.viewExport=prop(loaded.body)
  const controller=parse(read(controllerFile))
  const link=one(nodes(controller,'ImportDeclaration').filter(n=>literal(n.source)===prepare),'session import')
  const sessionImport=one(link.specifiers.filter(s=>s.imported?.name===exported.exported.name),'session export')
  const controllerRefs=links(controller).refs
  assert(calls(controller).some(c=>controllerRefs.get(c.callee)?.defs[0]?.node===sessionImport),'session consumer')
  result.modules.prepare={file:prepare,symbol:exported.exported.name}
  const component=one(exportsOf(viewAst).filter(s=>s.exported.name===prop(loaded.body)),'native chat').local.name
  assert(viewAst.body.some(n=>n.declarations?.some(d=>d.id.name===component && d.init)))
  assert(has(viewAst,'structured'))
  assert(nodes(viewAst,'MemberExpression').some(n=>prop(n)==='sessionId'))
  const tree=one(nodes(ast,'FunctionExpression').filter(f=>f.start<chat.start && f.end>chat.end),'pane owner')
  const providers=[
    ['portal','activity-portal-container','visible'],['editor','native-chat-composer-editor-owner'],
    ['outage','native-chat-host-outage-owner','target'],['lifetime','native-chat-pane-lifetime','isVisible'],
    ['memory','native-chat-view-memory','value'],['card','PaneCard']
  ]
  for (const [name,prefix,field] of providers) {
    const file=chunk(prefix)
    const call=one(all.filter(c=>c.start>tree.start && c.end<tree.end &&
      refs.get(c.arguments[0])?.defs[0]?.parent?.source?.value===file),prefix)
    assert(propOf(call,'children') && (!field || propOf(call,field)),prefix)
    const child=bind(name,call.arguments[0],prefix)
    if (name==='portal') {
      const edge=one(calls(child.source).filter(n=>jsx(n) && propOf(n,'value') && propOf(n,'children')),'portal context')
      const ref=links(child.source).refs.get(edge.arguments[0])?.defs[0]
      const file=chunk('ime-overlay-escape'), symbol=ref?.node.imported?.name
      assert(ref?.parent?.source?.value===file && /^[a-zA-Z_$][\w$]*$/.test(symbol))
      const provider=parse(read(file))
      const local=one(exportsOf(provider).filter(s=>s.exported.name===symbol),'portal scope').local.name
      assert(nodes(provider,'VariableDeclarator').some(n=>n.id.name===local && prop(n.init?.callee)==='createContext'))
      result.modules.scope={file,symbol}
    }
  }
  const appScope=links(app)
  const portals=calls(app).filter(c=>prop(c.callee)==='createPortal' &&
    prop(c.arguments[1])==='body' && c.arguments[1].object.name==='document')
  const dom=one([...new Set(portals.map(c=>appScope.refs.get(c.callee.object)))],'ReactDOM')
  assert(dom && dom===appScope.top.get(dom.name))
  // On 328 the editor uses the provider's shared session-scoped draft map.
  // Resolve the actual import, and pin its use and scope key in the signed view.
  const provider=chunk('I18nProvider')
  const providerAst=parse(read(provider)), viewRefs=links(viewAst).refs
  // Follow the host's own structured-view subscription and per-subject
  // capture helper. The observed cursor never crosses the plugin boundary.
  result.services=chunk('AppShellDeferredServices')
  const services=parse(read(result.services))
  const subscribe=one(nodes(services,'Property').filter(p=>key(p)==='subscribeStructuredViews' &&
    p.value?.type==='Identifier'),'view subscription').value
  const linkView=links(services).refs.get(subscribe)?.defs[0]
  assert.equal(linkView?.parent?.source?.value,provider)
  const observer=linkView.node.imported.name
  const observe=one(exportsOf(providerAst).filter(s=>s.exported.name===observer),'view observer').local.name
  const definitionOf=name=>one(providerAst.body.filter(f=>f.type==='FunctionDeclaration' && f.id.name===name),'view helper')
  const emitted=one(nodes(hook,'Property').filter(p=>key(p)==='observedCursor'),'current observation')
  const dispatch=one(calls(hook).filter(c=>c.arguments.some(arg=>arg.properties?.includes(emitted))),'publish observation')
  const origin=links(session).refs.get(dispatch.callee)?.defs[0]
  assert.equal(origin?.parent?.source?.value,provider)
  const publish=definitionOf(one(exportsOf(providerAst).filter(s=>s.exported.name===origin.node.imported.name),'view publisher').local.name)
  const listeners=one(nodes(publish,'ForOfStatement'),'observers').right.name
  assert(listeners && ['add','delete'].every(op=>calls(definitionOf(observe)).some(c=>
    c.callee?.object?.name===listeners && prop(c.callee)===op)))
  const capture=one(providerAst.body.filter(f=>f.type==='FunctionDeclaration' &&
    has(f,'[agent-subject-read] could not capture accepted view') &&
    ['subjectKey','structured'].every(k=>nodes(f,'Property').some(p=>key(p)===k))),'capture subject')
  const captured=direct(providerAst,capture.id.name)
  imported(services,provider,captured)
  result.modules.observe={file:provider,symbol:observer}
  result.modules.capture={file:provider,symbol:captured}
  function definition(id) {
    const def=viewRefs.get(id)?.defs[0]
    assert(def?.parent?.source?.value===provider,'draft import')
    const symbol=def.node.imported.name
    const local=one(exportsOf(providerAst).filter(s=>s.exported.name===symbol),'draft export').local.name
    return {symbol,fn:one(providerAst.body.filter(f=>f.type==='FunctionDeclaration' && f.id.name===local),'draft helper')}
  }
  const scope=one(nodes(viewAst,'Property').filter(p=>key(p)==='draftScopeKey' &&
    prop(p.value?.arguments?.[0])==='sessionId'),'session scope')
  const scoped=definition(scope.value.callee).fn
  const expr=one(nodes(scoped,'TemplateLiteral'),'draft template').expressions
  assert(expr.length===2 && expr[1].name===scoped.params[0].name)
  const prefix=one(nodes(providerAst,'VariableDeclarator').filter(n=>n.id.name===expr[0].name),'draft key')
  assert.equal(literal(prefix.init),'agent-session:')
  const reads=nodes(viewAst,'VariableDeclarator').filter(n=>n.id.type==='ObjectPattern' &&
    ['images','pastedTextFiles'].every(k=>n.id.properties.some(p=>key(p)===k)) &&
    viewRefs.get(n.init?.callee)?.defs[0]?.parent?.source?.value===provider)
  const get=one(reads,'draft images').init
  const {symbol,fn}=definition(get.callee)
  assert(calls(fn).some(c=>prop(c.callee)==='get'))
  assert(nodes(viewAst,'MemberExpression').some(n=>prop(n)==='text' &&
    viewRefs.get(n.object?.callee)===viewRefs.get(get.callee) &&
    n.object.arguments[0]?.name===get.arguments[0].name))
  return {...result,dom:dom.name,draft:imported(app,provider,symbol)}
}
const pickerImports=b=>b.picker?['dropdown','menu','entries'].map(k=>b.picker[k].file):[]
function discover(base,paths,read) {
  const app=parse(base), appLinks=links(app)
  const chunk = prefix=>one(paths.filter(p=>p.startsWith('./'+prefix+'-') && p.endsWith('.js') &&
    !p.startsWith('./worktree-activation-visit-')),prefix)
  const provider=chunk('I18nProvider'), work=chunk('worktree-activation')
  const open=chunk('open-existing-structured-session')
  const w=parse(read(work)), o=parse(read(open))
  const getFn=(ast,name)=>one(ast.body.filter(n=>n.type==='FunctionDeclaration' && n.id.name===name),'function '+name)
  const mapping=name=>one(nodes(w,'Property').filter(p=>key(p)===name),name).value.body.name
  const wrapper=mapping('activateAndRevealWorkspace')
  const wrap=getFn(w,wrapper).body.body[0].argument
  const inner=wrap.arguments[0]
  assert(inner.type==='CallExpression' && wrap.arguments.length===1 && inner.arguments.length===1 &&
    inner.arguments[0].type==='SpreadElement' && inner.arguments[0].argument.name===getFn(w,wrapper).params[0].argument.name)
  assert.equal(inner.callee.name,mapping('activateAndRevealWorkspaceWithOutcome'))
  assert(has(getFn(w,wrap.callee.name),'opened'))
  const branch=getFn(w,inner.callee.name)
  assert(has(branch,'folder'))
  const fork=one(nodes(branch,'ConditionalExpression'),'workspace dispatch')
  assert.equal(fork.consequent.callee.name,mapping('activateAndRevealFolderWorkspaceWithOutcome'))
  assert.equal(fork.alternate.callee.name,mapping('activateAndRevealWorktreeWithOutcome'))
  const workspace=imported(app,work,direct(w,wrapper))
  const appCalls=calls(app)
  const uses=(name,predicate)=>appCalls.some(c=>c.callee.name===name &&
    appLinks.refs.get(c.callee)===appLinks.top.get(name) && predicate(c.arguments))
  const fields=(obj,...keys)=>keys.every(k=>obj?.properties?.some(p=>key(p)===k))
  assert(uses(workspace,a=>a.length===2 && fields(a[1],'navigationIntent')),'workspace call')
  const ol=links(o)
  const reveal=one(o.body.filter(f=>f.type==='FunctionDeclaration' && f.async &&
    calls(f).some(c=>c.arguments.some(a=>literal(a)==='agentSession.reveal'))),'reveal')
  assert(calls(reveal).some(c=>{
    const fn=ol.refs.get(c.callee)?.defs[0]?.node
    return fn?.type==='FunctionDeclaration' && has(fn,'workspace-missing') &&
      c.arguments.some(a=>prop(a)==='refusal')
  }),'reveal refusal')
  const inventory=one(o.body.filter(n=>n.type==='VariableDeclaration').flatMap(n=>n.declarations)
    .filter(d=>fields(d.init,'activate','tabs','refresh','reveal')),'inventory')
  const field=k=>inventory.init.properties.find(p=>key(p)===k).value
  assert(field('activate').type==='Identifier' && ol.refs.has(field('activate')))
  for (const k of ['tabs','refresh']) assert(['ArrowFunctionExpression','FunctionExpression'].includes(field(k).type))
  assert.equal(ol.refs.get(field('reveal'))?.defs[0]?.node,reveal)
  const result={open,reveal:direct(o,reveal.id.name),inventory:direct(o,inventory.id.name),workspace}
  if (provider==='./I18nProvider-BPrCT72Y.js') {
    // Older build predates the unified switcher. Its aliases are pinned to
    // the signed provider and cross-checked against the importing module.
    result.store=imported(app,provider,'ct')
    result.host=imported(app,provider,'VW')
    const focus=app.body.find(n=>n.source?.value===provider)?.specifiers.find(s=>s.imported.name==='Sj')
    if (focus && uses(focus.local.name,a=>a.length===1 && prop(a[0])==='id')) result.focus=focus.local.name
  } else {
    const file=chunk('structured-agent-session-tab-activation')
    const tab=parse(read(file)), tl=links(tab)
    const activate=one(tab.body.filter(f=>f.type==='FunctionDeclaration' &&
      ['focusGroup','activateTab','setActiveTabType'].every(k=>calls(f).some(c=>prop(c.callee)===k &&
        (k!=='setActiveTabType'||literal(c.arguments[0])==='agent-session')))),'activateTab')
    const receiver=one(nodes(activate,'VariableDeclarator').filter(d=>prop(d.init?.callee)==='getState'),'store receiver')
    for (const method of ['focusGroup','activateTab','setActiveTabType'])
      assert(calls(activate).some(c=>prop(c.callee)===method && c.callee.object.name===receiver.id.name))
    const rpc=calls(activate).some(c=>{
      const f=tl.refs.get(c.callee)?.defs[0]?.node
      return f?.type==='FunctionDeclaration' && calls(f).some(b=>literal(b.arguments[1])==='session.tabs.activate')
    })
    assert(rpc,'remote activation')
    const state=receiver
    const host=one(calls(activate).filter(c=>c.callee.type==='Identifier' && c.arguments.length===2 &&
      c.arguments[0].name===state.id.name && c.arguments[1].type==='Identifier' && tl.refs.has(c.callee)),'tab host')
    function fromProvider(id) {
      const def=tl.refs.get(id).defs[0]
      assert.equal(def.parent.source.value,provider)
      return imported(app,provider,def.node.imported.name)
    }
    result.store=fromProvider(state.init.callee.object)
    result.host=fromProvider(host.callee)
    result.tab=imported(app,file,direct(tab,activate.id.name))
    assert(uses(result.tab,a=>fields(a[0],'worktreeId','tabId')),'tab call')
  }
  assert(uses(result.host,a=>a.length===2 && a[0].type==='Identifier' && a[1].type==='Identifier'),'host call')
  assert(nodes(app,'MemberExpression').some(n=>['activeWorktreeId','unifiedTabsByWorktree'].includes(prop(n)) &&
    prop(n.object?.callee)==='getState' && appLinks.refs.get(n.object.callee.object)===appLinks.top.get(result.store)),'store fields')
  const providerAst=parse(read(provider))
  const storeExport=appLinks.top.get(result.store).defs[0].node.imported.name
  result.readProvider={file:provider,storeExport}
  const maps=nodes(providerAst,'Property').filter(p=>key(p)==='latestSessionTabsSnapshotByWorktree')
  if (maps.length) {
    const name=direct(providerAst,one(maps,'frame cursor').value.body.name)
    const slot=app.body.find(n=>n.source?.value===provider)?.specifiers.find(s=>s.imported.name===name)
    if(slot) result.frames=slot.local.name
  }
  // Model controls are optional. Both references must already be imported
  // and used for these exact operations, never inferred from minified names.
  const bound=(id,file)=>id?.type==='Identifier' &&
    appLinks.refs.get(id)?.defs[0]?.parent?.source?.value===file
  const methods=['agentSession.restartResumable','agentSession.sendRecorded']
  const rpc=appCalls.filter(c=>bound(c.callee,provider) && literal(c.arguments[1])===methods[0])
  const feeds=appCalls.filter(c=>prop(c.callee)==='get' && prop(c.arguments[0])==='entityId' &&
    prop(c.callee.object?.callee)==='getSnapshot' && bound(c.callee.object.callee.object?.callee,work))
  const parsers=providerAst.body.filter(f=>f.type==='FunctionDeclaration' && f.params.length===1 &&
    calls(f).some(c=>prop(c.callee)==='lastIndexOf' && literal(c.arguments[0])===':') &&
    calls(f).some(c=>prop(c.callee)==='startsWith'))
  const exports=new Set(exportsOf(providerAst).filter(x=>parsers.some(f=>f.id.name===x.local.name)).map(x=>x.exported.name))
  const parser=appCalls.filter(c=>bound(c.callee,provider) && c.arguments.length===1 &&
    prop(c.arguments[0])==='paneKey' && exports.has(appLinks.refs.get(c.callee).defs[0].node.imported.name))
  // The tab close and keep-alive paths may read the same feed. Require
  // one bound import (including scope), not a particular number of users.
  const feedBindings=new Set(feeds.map(c=>appLinks.refs.get(c.callee.object.callee.object.callee)))
  if(parser.length===1 && feedBindings.size===1 && ['getSessionObservation','getSnapshot','activate'].every(k=>
        nodes(w,'Property').some(p=>key(p)===k))) {
    // Each optional surface has a separate, fail-closed contract.
    if (rpc.length===1 && uses(rpc[0].callee.name,a=>literal(a[1])===methods[1])) {
      try {
        result.picker=nativePicker(chunk,read)
        result.rpc=rpc[0].callee.name
      } catch {}
    }
    try { result.drawer=nativeChat(chunk,read,app) } catch { /* optional, never guess an export */ }
    if (result.picker || result.drawer) {
      result.pane=parser[0].callee.name
      result.feed=feeds[0].callee.object.callee.object.callee.name
    }
  }
  return result
}
function audit(base,candidate,b) {
  const before=links(parse(base)), ast=parse(candidate), after=links(ast)
  const names=s=>new Set(s.globalScope.through.map(ref=>ref.identifier.name))
  const old=names(before.s)
  assert.deepEqual([...names(after.s)].filter(n=>!old.has(n)),[],'new global')
  assert(!before.top.has('useLocalMissionBoardRail'))
  assert.deepEqual([...after.top.keys()].filter(k=>!before.top.has(k)),['useLocalMissionBoardRail'])
  const call=after.top.get('useLocalMissionBoardRail').defs[0].node.init
  const params=['__mbStore','__mbActivateWorktree','__mbTabHost','__mbActivateTab','__mbFocusInput','__mbFrames','__mbRpc','__mbFeed','__mbPane']
  if (b.drawer) params.push('__mbDOM','__mbDraft')
  assert.deepEqual(call.callee.params.map(n=>n.name),params)
  assert.equal(call.arguments.length,params.length)
  for (const s of after.s.scopes) if(s.block!==call.callee)
    for (const p of params) assert(!s.set.has(p),'shadowed factory parameter')
  ;[b.store,b.workspace,b.host,b.tab,b.focus,b.frames,b.rpc,b.feed,b.pane,...b.drawer?[b.drawer.dom,b.drawer.draft]:[]].forEach((name,i)=>{
    const a=call.arguments[i]
    if (!name) return assert.equal(literal(a),null)
    assert.equal(a.name,name,'factory binding')
    assert(before.top.has(name) && after.refs.get(a)===after.top.get(name),'unbound argument')
  })
  const imports=ast=>nodes(ast,'ImportExpression').map(n=>literal(n.source)??'<expression>').sort()
  const chats=Object.values(b.drawer?.modules||{}).map(m=>m.file)
  assert.deepEqual(imports(ast),[...imports(parse(base)),b.open,...pickerImports(b),...chats].sort(),'dynamic edges')
  return {globals:old.size}
}
async function graph(config,source) {
  const {root,entry,file,status,bindings:b}=config
  const modules=new Map(), edges=[], paired=new Set(), rails=[]
  const resolve=(parent,name)=>{
    const ref=path.normalize(path.join(path.dirname(parent),name))
    assert(/^\.{1,2}\/[$\w./-]+\.js$/.test(name) && !ref.startsWith('..') && !path.isAbsolute(ref),'unsafe dependency')
    return ref
  }
  function load(id) {
    if (!modules.has(id)) {
      const full=path.join(root,id)
      assert.equal(fs.realpathSync(full),full,'linked dependency')
      const code=id===file?source:fs.readFileSync(full,'utf8')
      if (code.includes('appRail.navigationLabel') && code.includes('appRail.more')) rails.push(id)
      if (code.includes('paired-chat-tab-reply-')) {
        for(const m of code.matchAll(/["'`](\.\.?\/paired-chat-tab-reply-[\w-]+\.js)["'`]/g))
          paired.add(resolve(id,m[1]))
      }
      modules.set(id,new vm.SourceTextModule(code,{identifier:id}))
    }
    return modules.get(id)
  }
  async function link(id) {
    const mod=load(id)
    if (mod.status==='unlinked') await mod.link((spec,parent)=>{
      const child=resolve(parent.identifier,spec)
      edges.push([parent.identifier,child])
      return load(child)
    })
  }
  await link(entry)
  // A lazy import is not followed by SourceTextModule.link. Resolve every
  // generated call site and its exact export without evaluating the module.
  async function binding(name,...symbols) {
    const id=resolve(file,name)
    await link(id)
    const exports=Object.getOwnPropertyNames(load(id).namespace)
    for (const symbol of symbols) assert(exports.includes(symbol),'missing dynamic export '+name)
  }
  await binding(b.open,b.reveal,b.inventory)
  await link(status)
  for (const id of paired) await link(id)
  if (b.picker) try {
    await binding(b.picker.composer)
    for (const name of ['dropdown','menu','entries']) {
      const {file,symbol}=b.picker[name]
      await binding(file,symbol)
    }
  } catch (e) { throw Object.assign(Error('optional:picker: '+e.message),{optional:'picker'}) }
  if (b.drawer) try {
    for (const name of ['parent','overlay','controller','services']) await binding(b.drawer[name])
    await binding(b.drawer.view,b.drawer.viewExport)
    for (const {file,symbol} of Object.values(b.drawer.modules)) await binding(file,symbol)
  } catch (e) { throw Object.assign(Error('optional:drawer: '+e.message),{optional:'drawer'}) }
  for (const id of paired) await link(id)
  assert.deepEqual(rails,[file])
  const exports=[...modules].map(([id,m])=>[id,Object.getOwnPropertyNames(m.namespace).sort()]).sort()
  return {edges:[...new Set(edges.map(e=>JSON.stringify(e)))].sort(),exports}
}
async function main(c) {
  const base=fs.readFileSync(c.baseline,'utf8')
  if (!c.bindings) return discover(base,c.paths,n=>{
    assert(/^\.\/[$\w.-]+\.js$/.test(n),'unsafe component')
    const full=path.join(c.root,path.dirname(c.file),n)
    assert.equal(fs.realpathSync(full),full,'linked component')
    return fs.readFileSync(full,'utf8')
  })
  const target=path.join(c.root,c.file)
  const candidate=fs.readFileSync(target,'utf8')
  const scope=audit(base,candidate,c.bindings)
  const a=await graph(c,base), b=await graph(c,candidate)
  assert.deepEqual(b,a,'static graph changed')
  return {...scope,edges:b.edges.length,files:b.exports.map(e=>e[0])}
}
module.exports={discover,audit,graph,nativePicker,nativeChat,nativeSlices}
if(require.main===module && process.argv[2]) main(JSON.parse(fs.readFileSync(process.argv[2],'utf8')))
  .then(value=>console.log(JSON.stringify(value))).catch(e=>{
    console.error(e.message.slice(0,300),e.stack.split('\n').slice(-5))
    if (e.optional) console.error('optional:'+e.optional)
    process.exitCode=1
  })
