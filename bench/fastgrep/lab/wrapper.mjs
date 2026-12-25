import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { load } from '../../built.mjs'
const dir = import.meta.dirname, root=path.join(dir, 'corpus')
/** @typedef {import("./study.mjs").Study} Study */
const main=new URL('engine.js',process.argv[2]).href
/** @type {Study} */
globalThis.study={mode:'disk',subset:new Set(),texts:new Map()}
registerHooks({ load(url,context,next){
  let r=next(url,context)
  if(url===new URL('utils/regex-worker.js',process.argv[2]).href && process.env.BENCH_VARIANT==='pool'){
   const s=String(r.source)
   const start=s.indexOf('const multiline = workerData.multiline;')
   const end=s.indexOf('/** The matches of one text',start)
   assert(start>0&&end>start)
   let result=s.slice(0,start)+'let multiline,regex;\n'+s.slice(end)
   const compile=s.slice(start,end).replace('const multiline','multiline').replace('let regex;','')
   result=result.replace('parentPort.on("message", texts => {','parentPort.on("message", ({texts,info:workerData}) => { '+compile)
   result=result.replace('active.postMessage(texts);','active.postMessage({texts,info:{source,flags,multiline:isMultilineRegexPattern(source)}});')
   result=result.replace('export async function runRegexOverBatches(', 'let idle=null;\nexport async function runRegexOverBatches(')
   result=result.replace('let worker = null;','let worker = idle;idle=null; worker?.ref();let good=true;')
   result=result.replace(/finally\s*\{\s*if \(worker\)\s*void worker.terminate\(\);/, 'catch(err){good=false;throw err;}finally {if(worker){if(good&&!idle){idle=worker;worker.unref()}else void worker.terminate()}')
   assert(result.includes('good=false')&&result.includes('info:workerData'))
   return {...r,source:result}
 }
 if (url===new URL('handlers/navigate.js',process.argv[2]).href) return {...r,source:String(r.source).replace('const grepTok = estimateTokens(finalText);', 'const tStartBench=performance.now(); const grepTok = estimateTokens(finalText); console.error("BPEMS=",performance.now()-tStartBench);')}; if(url!==main) return r
  const s=String(r.source)
  let a=s.indexOf('const slotsByFile = new Map();',s.indexOf('async fastGrepRegexOnFiles(')),b=s.indexOf('// Files go to the worker',a)
  assert(a>0&&b>a)
  const orig=s.slice(a,b).replace('const slotsByFile =','slotsByFile =').replace('const files =','files =')
  const t=s.slice(0,a)+'let slotsByFile,files;if(study.mode==="disk" || study.mode==="ram"){'+orig+'}else{slotsByFile=cache.slotsByFile();files=this.literalFiles(inScope).map(file=>({file,textFile:false})).concat(textFiles.map(file=>({file,textFile:true})));} if(study.mode==="tri") files=files.filter(v=>study.subset.has(v.file)); \n'+s.slice(b)
  const marker='const texts = await Promise.all(batch.map(async ({ file, textFile }) => {'
  assert(t.includes(marker))
  const changed=t.replace(marker, marker+' if(study.mode!=="disk" && study.texts.has(file))return study.texts.get(file);')
  return {...r,source:changed}
}})
assert.equal(path.resolve(process.cwd()),root)
const {NrekiEngine}=await load(process.argv[2],'engine.js')
const {nativeBackend}=await load(process.argv[2],'native/accelerator.js')
const {ReadChecks}=await load(process.argv[2],'utils/safe-read.js')
const build=async (/** @type {import("../../../src/engine.js").NrekiEngine} */ engine)=>{
 const cache=engine.fgCache
 const texts=study.texts=new Map([...cache.slotsByFile().keys()].flatMap(f=>cache.textOf(f)?[[f,cache.textOf(f)?.text??'']]:[]))
 await engine['textFiles'].eachText(await engine['textFiles'].list(),new ReadChecks(),(f,s)=>{if(s!==null)texts.set(f,s);return false})
 /** @type {number} */
 let start
 const time=()=>performance.now()
 /** @type {Map<number,{bits: Uint32Array, n: number}>} */
 const tri=new Map()
 const files=[...texts.keys()]
 const code=(/** @type {string} */ s,/** @type {number} */ i)=>s.charCodeAt(i)*4294967296+s.charCodeAt(i+1)*65536+s.charCodeAt(i+2)
 start=time()
 for(let k=0;k<files.length;k++){
    const s=texts.get(files[k])??''
    for(let i=0;i<s.length-2;i++){
       const key=code(s,i)
       let e=tri.get(key);if(!e){e={bits:new Uint32Array(Math.ceil(files.length/32)),n:0};tri.set(key,e)}
       const m=1<<(k&31);if(!(e.bits[k>>5]&m)){e.bits[k>>5]|=m;e.n++}
    }
 }
 /** @param {string} q @returns {Set<string>} */
 function subset(q){
   /** @type {{bits: Uint32Array, n: number}[]} */
   const es=[];for(let i=0;i<q.length-2;i++){const e=tri.get(code(q,i));if(!e)return new Set(); es.push(e)}
   es.sort((x,y)=>x.n-y.n)
   /** @type {Set<string>} */
   const set=new Set()
   for(let i=0;i<es[0].bits.length;i++){
     let bits=es[0].bits[i];for(let j=1;j<Math.min(es.length,3);j++)bits&=es[j].bits[i]
     while(bits){let bit=31-Math.clz32(bits&-bits);set.add(files[i*32+bit]);bits&=bits-1}
   }
   return set
 }

 console.error('CORPUS='+texts.size+' bytes='+[...texts.values()].reduce((s,t)=>s+Buffer.byteLength(t),0)+' backend='+nativeBackend())
 return subset
}
const fn=NrekiEngine.prototype.fastGrep
/**
 * @this {import("../../../src/engine.js").NrekiEngine}
 * @param {string} q
 * @param {number} [n]
 * @param {Parameters<typeof fn>[2]} [opts]
 */
const measured=async function(q,n,opts){
  if (q==='bench_grep_827401' && !opts?.onlyFiles) {
    const res=await fn.call(this,q,n,opts)
    if(!study.filter) study.filter=await build(this)
    return res
  }
  const literal=['fastGrepRegexOnFiles','handleFastGrep'].find(a=>q===a||q===a+'\\s*\\(')
  if(study.filter&&process.env.BENCH_VARIANT!=='disk'&&literal&&!opts?.ignoreCase){
    study.mode='tri';study.subset=study.filter(literal)
    try{
      return await fn.call(this,q,n,{...opts,accepts:(file)=>(!study.texts.has(file)||study.subset.has(file))&&(!opts?.accepts||opts.accepts(file))})
    }finally{study.mode='disk'}
  }
  return await fn.call(this,q,n,opts)
}
NrekiEngine.prototype.fastGrep=measured
await load(process.argv[2],'index.js')
