const fs=require('node:fs')
const path=require('node:path')
const read=f=>fs.readFileSync(path.join(__dirname,f+'.js'),'utf8')
const drawer=read('entry').replace('/* optional drawer */',
  ',jsx(EmbeddedChat,{React,jsx,pluginKey:item.pluginKey})')
  .replace('/* optional handshake */',',()=>drawerHello(React,plugins)')+'\n'+read('drawer')
fs.writeFileSync(path.join(__dirname,'vendor','drawer.js'),
  require('esbuild').transformSync(drawer,{minify:true,target:'es2022',charset:'utf8'}).code)
for(const sync of [false,true]) {
  const source=[read('entry'),read('bridge'),read('picker'),sync?read('native'):''].join('\n')
    .replace('__mbReadSync', String(sync))
  const code=require('esbuild').transformSync(source,{minify:true,target:'es2022',charset:'utf8'}).code
  fs.writeFileSync(path.join(__dirname,'vendor',sync?'read.js':'bridge.js'),code)
}
