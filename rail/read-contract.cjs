// Match reviewed reducer bodies, including their helper calls, independently
// of chunk names and module-level symbol renaming. Never load the renderer.
const {createHash}=require('node:crypto')
const assert=require('node:assert/strict')
const acorn=require('acorn')
const scope=require('eslint-scope')

const parse=source=>acorn.parse(source,{ecmaVersion:'latest',sourceType:'module',ranges:true})
const builtins=new Set(['Object','Math','Number','Set','Map','WeakRef','Date','window','console'])
function expression(source,node) {
  const text='('+source.slice(node.start,node.end)+')'
  const tree=parse(text)
  const refs=scope.analyze(tree,{ecmaVersion:2022,sourceType:'module'}).globalScope.through
  const names=[]
  let code='',pos=0
  for (const {identifier:id} of refs) {
    if (builtins.has(id.name)) continue
    if(!names.includes(id.name)) names.push(id.name)
    code+=text.slice(pos,id.start)+'external'+names.indexOf(id.name)
    pos=id.end
  }
  return {code:code+text.slice(pos),names}
}

function nativeSlices(source,storeExport) {
  const ast=parse(source)
  const defs=new Map()
  for(const statement of ast.body) {
    if(statement.type==='FunctionDeclaration') defs.set(statement.id.name,statement)
    for(const d of statement.declarations || []) if(d.id.name && d.init) defs.set(d.id.name,d.init)
  }
  function find(method) {
    const matches=[...defs].filter(([,node])=>node.body?.type==='BlockStatement' && node.body.body.some(s=>
      s.type==='ReturnStatement' && s.argument?.properties?.some(p=>p.key?.name===method)))
    assert.equal(matches.length,1,method)
    return matches[0][0]
  }
  const reads=find('acknowledgeAgents'), marks=find('markAgentAttentionUnread')
  if(storeExport) {
    const binding=ast.body.flatMap(n=>n.specifiers||[]).find(s=>s.exported?.name===storeExport)
    function spread(node,name) {
      if (!source.slice(node.start,node.end).includes('...'+name+'(')) return false
      function hasCall(n) {
        if (n.type==='SpreadElement' && n.argument.type==='CallExpression') return n.argument.callee.name===name
        return Object.values(n).some(value=>Array.isArray(value)
          ? value.some(child=>child?.type && hasCall(child))
          : value?.type && hasCall(value))
      }
      return hasCall(node)
    }
    const store=defs.get(binding.local.name)
    assert(spread(store,marks))
    let slice=reads
    for(let i=0;i<2;i++){
      const wrappers=[...defs].filter(([,node])=>spread(node,slice))
      assert.equal(wrappers.length,1)
      slice=wrappers[0][0]
    }
    assert(spread(store,slice))
  }

  // Each array lists free references in first-use order. Verify the entire
  // linked slice before replay. Unused UI handlers have no implementations.
  const linked=new Map()
  const bodies=[]
  function include(role,name) {
    const node=defs.get(name)
    assert(node,role)
    let {code,names}=expression(source,node)
    if(node.type==='FunctionDeclaration') code=code.replace('function '+name+'(','function (')
    const refs=names.map(dep=>{
      if(!linked.has(dep)) linked.set(dep,'dep'+linked.size)
      return linked.get(dep)
    })
    bodies.push('const '+role+'='+code.replace(/external(\d+)/g,(_,index)=>refs[index]))
    return names
  }
  const readRefs=include('reads',reads)
  // 1.4.328 batches marker cleanup around the same synchronous store edit.
  // Validate the wrapper as well as the edit before executing either in QA.
  const batch=readRefs.length===12 ? readRefs.splice(9,1)[0] : null
  const [notify,edit,aliases,remove,collect,workspace,latest,stamp,age,turn,lookup]=readRefs
  const [clearMarker]=include('marks',marks)
  const actions=defs.get(marks).body.body.find(s=>s.type==='ReturnStatement').argument.properties
  const mark=actions.find(p=>p.key?.name==='markAgentAttentionUnread')
  const [markWorkspace]=expression(source,mark.value).names
  const [draft,record]=include('edit',edit)
  const [assign,cache]=include('draft',draft)
  const [,has]=include('record',record)
  const [aliasKeys]=include('aliases',aliases)
  const [get,started,prefix]=include('turn',turn)
  const [capture,listeners]=include('notify',notify)
  const [observers]=include('capture',capture)
  const [aliasIndex]=include('lookup',lookup)
  const functions={remove,latest,stamp,age,assign,has,get,started,clearMarker}
  for(const [role,name] of Object.entries(functions)) include(role,name)
  // No real workspace, migration aliases, listeners, storage or notifications.
  const stubs=new Map([[cache,'new WeakMap'],[aliasKeys,'()=>[]'],[aliasIndex,'()=>null'],
    [listeners,'new Set'],[observers,'new Map'],[prefix,'"structured-agent-session-"'],
    [collect,'()=>{}'],[workspace,'()=>null'],[markWorkspace,'()=>{}']])
  const helpers={edit,draft,record,aliases,turn,notify,capture,lookup,...functions}
  for(const [role,name] of Object.entries(helpers)) stubs.set(name,role)
  if (batch) {
    const [changes,settle,flush]=include('batch',batch)
    // Replay only the pane edit. No workspace marker writes or UI events.
    stubs.set(batch,'batch')
    stubs.set(changes,'()=>null')
    stubs.set(settle,'()=>{}')
    stubs.set(flush,'()=>{}')
  }
  for(const [name,value] of stubs) bodies.push('const '+linked.get(name)+'='+value)
  const code=bodies.join('\n')+'\n;({marks,reads})'
  const digest=createHash('sha256').update(code).digest('hex')
  assert.equal(digest,batch?'76d0b6e70b2a22d7404be15ac5d6d2e7e14e217787b534d4a46d09254e15b6f1':'9b0e45ae644eaaef6c5a9f5f0e038aaafc5ea58b75a190766037ea17412be8ae','read reducer contract '+digest)
  return code
}

module.exports={nativeSlices}
