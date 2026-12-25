import {pathToFileURL} from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {load} from '../../built.mjs'
import {onText} from '../../../dist/utils/chunks.js'
const packages=pathToFileURL(path.resolve('node_modules')+path.sep)
const {Client}=await load(packages,'@modelcontextprotocol/sdk/dist/esm/client/index.js')
const {StdioClientTransport}=await load(packages,'@modelcontextprotocol/sdk/dist/esm/client/stdio.js')
const {CallToolResultSchema}=await load(packages,'@modelcontextprotocol/sdk/dist/esm/types.js')
const dir=import.meta.dirname
const root=path.join(dir,'corpus')
/** @type {Map<string,string>} */
const answers=new Map()
const median=(/** @type {number[]} */ ns,p=.5)=>ns.slice().sort((x,y)=>x-y)[Math.ceil(ns.length*p)-1]?.toFixed(3)
/** @type {string[]} */
let lines=[]
const emit=(/** @type {(string|number|boolean|undefined)[]} */ ...i)=>{console.log(...i);lines.push(i.join(' '));fs.writeFileSync(path.join(dir,process.argv.includes('--js')?'mcp-js-results.txt':'mcp-results.txt'),lines.join('\n'))}
const js=process.argv.includes('--js')
for(const variant of (js?['disk','tri','pool']:['disk','tri'])){
 const c=new Client({name:"bench-speed",version:"1.0.0"})
 const t=new StdioClientTransport({command:process.execPath,args:[path.join(dir,'wrapper.mjs'),pathToFileURL(path.resolve('dist/index.js')).href],env:{...process.env,NREKI_NATIVE:js?'0':'1',NREKI_SEMANTIC:'off',NREKI_PROJECT_ROOT:root,BENCH_VARIANT:variant},cwd:root,stderr:'pipe'})
 let err=''
 onText(t.stderr,text=>{err+=text})
 const call=async(/** @type {string} */ query,regex=false)=>CallToolResultSchema.parse(await c.callTool({name:'nreki_navigate',arguments:{action:'fast_grep',query,regex}})).content.map(x=>x.type==='text'?x.text:'').join('\n')
 try{
   await c.connect(t)
   for(let k=0;k<20;k++){
     let s=await call('bench_grep_827401')
     if(err.includes('CORPUS='))break
     if(k===19)throw Error('no corpus '+s.slice(0,240))
     await new Promise((/** @type {(value: void) => void} */ r)=>setTimeout(r,500))
   }
   emit(variant,err.split('\n').find(x=>x.includes('CORPUS=')))
   for (const a of ['fastGrepRegexOnFiles','handleFastGrep'])for(const regex of [false,true]){
      const q=regex?a+'\\s*\\(':a
      let s=await call(q,regex)
      assert(s.includes('Semantic Fast Grep')&&!s.includes('partial coverage'),s.slice(0,200))
      if(variant==='disk')answers.set(q,s)
      else if(answers.get(q)!==s)throw Error('different responses '+q+' '+s.slice(-100)+' vs '+answers.get(q)?.slice(-100))
      for(let i=0;i<3;i++)await call(q,regex)
      err=''
      /** @type {number[]} */
      const elapsed=[]
      for(let i=0;i<21;i++){
        const start=performance.now();let answer=await call(q,regex);elapsed.push(performance.now()-start)
        assert(answer===s,'output changed')
      }
      let bpe=[...err.matchAll(/BPEMS=\s*([0-9.]+)/g)].map(m=>Number(m[1]))
      emit(variant,q,'chars',s.length,'p50_ms',median(elapsed),'p95_ms',median(elapsed,.95),'bpe_p50_ms',median(bpe),'same',s===answers.get(q))
   }
 }catch(e){console.error(e instanceof Error?e.message:String(e),err.slice(-650));process.exitCode=1;break}finally{await c.close()}
}
