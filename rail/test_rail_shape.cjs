// Signature and free-variable order from the desktop-tested 1.4.323 rail.
// Local compiler names can change. Keep property names, literals, statement
// order, binding relationships and references to built-ins significant.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const signature = '8f341bf1625af60030f89b19e2bb8d66d68d9132fb154c79b2245d61368cfd5d'
const hookSignature = '1a03b0aac35f70693afd4a568a4e1bc306541631b642871082b80797f552e49f'
const original = [
  'Q uU Es $ Cl Gl Zr Math Sp Z Gp fhe Symbol em dU km uhe jm hU ghe K cU iU aU oU sU',
  'G jhe Ahe iB OS uB dB ZH QH eU tU dH vU phe lU AS useLocalMissionBoardRail To',
  'requestAnimationFrame document cancelAnimationFrame _U HTMLElement khe Set Js sB r1',
  'bS X Ohe Array Yme fU $me um TS Ehe ihe whe fB ohe she bhe'
].join(' ').split(' ')
const fixed = new Set(['Math','Symbol','Set','Array','useLocalMissionBoardRail',
                       'requestAnimationFrame','document','cancelAnimationFrame','HTMLElement'])

module.exports = function components(source,load) {
  const acorn = load('acorn')
  const scope = load('eslint-scope')
  const anchor = source.indexOf('appRail.navigationLabel')
  const rail = source.slice(source.lastIndexOf('function ',anchor),source.indexOf('}function ',anchor)+1)
  const railName = rail.match(/^function ([\w$]+)\(/)[1]
  const [,button,tooltip] = rail.match(/useLocalMissionBoardRail\([\w$]+,[\w$]+,([\w$]+),([\w$]+),/)
  const budget = rail.match(/,[\w$]+=([\w$]+)\([\w$]+\.length,Math\.max\(0,/)[1]
  const [,more,customize] = rail.match(/\.more\?[\w$]+\.jsx\(([\w$]+),\{tabStop:[^;]+?\):[\w$]+\.jsx\(([\w$]+),\{rows:/)
  const functions = [button,tooltip,budget,more,customize].map(name=>{
    const start = source.indexOf('function '+name+'(')
    assert.ok(start>=0)
    const fn = acorn.parseExpressionAt(source,start,{ecmaVersion:'latest'})
    return source.slice(start,fn.end)
  })
  const code = [...functions,rail].join('\n')
  const ast = acorn.parse(code,{sourceType:'module',ecmaVersion:'latest',ranges:true})
  const result = scope.analyze(ast,{ecmaVersion:2022,sourceType:'module'})
  const edits = new Map()
  const names = []
  for (const {identifier} of result.globalScope.through) {
    if (!names.includes(identifier.name)) names.push(identifier.name)
    edits.set(identifier.start,[identifier.end,'EXT'+names.indexOf(identifier.name)])
  }
  let index = 0
  for (const env of result.scopes) {
    for (const variable of env.variables) {
      const id = 'LOC'+index++
      const uses = variable.references.map(ref=>ref.identifier)
      for (const token of [...variable.identifiers,...uses]) {
        edits.set(token.start,[token.end,id])
      }
    }
  }
  let normalized = '', pos = 0
  for (const [start,[end,value]] of [...edits].sort((a,b)=>a[0]-b[0])) {
    normalized += code.slice(pos,start)+value
    pos = end
  }
  normalized += code.slice(pos)
  // The feedback dialog was renamed from grouped to app. Normalize just
  // that call for comparison. React below still runs the unmodified call.
  normalized=normalized.replace('EXT36(null,`app`)','EXT36(null,`grouped`)')
  const digest = createHash('sha256').update(normalized).digest('hex')
  // 1.4.327 extracts the ZH subscription and QH snapshot into one hook.
  // The remaining bindings and component logic are identical.
  const expected = original.slice()
  if (digest===hookSignature) expected.splice(expected.indexOf('ZH'),2,'QH')
  else assert.equal(digest,signature,'活动栏组件逻辑变化')
  assert.equal(names.length,expected.length)
  const bindings = expected.map((name,i)=>{
    if (fixed.has(name) || fixed.has(names[i])) assert.equal(names[i],name)
    return [name,names[i]]
  })
  return {code:code+'\n'+railName,bindings}
}
