import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
const dir = import.meta.dirname, root=path.join(dir, 'corpus')
const fromRepo=f=>import(pathToFileURL(path.resolve('dist',f)).href)
const main=pathToFileURL(path.resolve('dist','engine.js')).href
globalThis.study={mode:'disk',subset:null}
registerHooks({ load(url,context,next){
  let r=next(url,context)
  if (url!==main) return r
  const s=r.source.toString()
  let a=s.indexOf('const slotsByFile = new Map();',s.indexOf('async fastGrepRegexOnFiles(')),b=s.indexOf('// Files go to the worker',a)
  assert(a>0&&b>a)
  const orig=s.slice(a,b).replace('const slotsByFile =','slotsByFile =').replace('const files =','files =')
  const t=s.slice(0,a)+'let slotsByFile,files;if(study.mode==="disk" || study.mode==="ram"){'+orig+'}else{slotsByFile=cache.slotsByFile();files=this.literalFiles(inScope).map(file=>({file,textFile:false})).concat(textFiles.map(file=>({file,textFile:true})));} if(study.mode==="tri") files=files.filter(v=>study.subset.has(v.file)); \n'+s.slice(b)
  const marker='const texts = await Promise.all(batch.map(async ({ file, textFile }) => {'
  assert(t.includes(marker))
  const changed=t.replace(marker, marker+' if(study.mode!=="disk" && study.texts.has(file))return study.texts.get(file);')
  return {...r,source:changed}
}})
const {NrekiEngine}=await fromRepo('engine.js')
const {handleFastGrep}=await fromRepo('handlers/navigate.js')
const {nativeBackend,nativeRegexScan}=await fromRepo('native/accelerator.js')
const {ReadChecks}=await fromRepo('utils/safe-read.js')
const engine=new NrekiEngine({watchPaths:[root],dbPath:path.join(dir,'.nreki.db')})
const literal='handleFastGrep'
const time=()=>performance.now()
const measure=async (f,n=15,w=3)=>{let out,ts=[];for(let i=0;i<n+w;i++){let s=time();out=await f();if(i>=w)ts.push(time()-s)}ts.sort((a,b)=>a-b);return {p50:+ts[Math.floor(n/2)].toFixed(3),p95:+ts[Math.ceil(.95*n)-1].toFixed(3),n,out}}
const go=async(q,regex=false)=>{const v=await handleFastGrep({action:"fast_grep",query:q,regex},{engine});const s=v.content[0].text;assert(!v.isError&&!s.includes('partial coverage')&&!s.includes('Error:'),s.slice(0,180));return s}
try{
 let start=time();await engine.ensureIndexed();await engine.startWatcher()
 const coverage={examined:0,skipped:0,text:0}
 await engine.fastGrep('noSuchSymbolGrepBench73',201,{coverage,text:true}); const cache=engine.fgCache
 const texts=study.texts=new Map([...cache.slotsByFile().keys()].flatMap(f=>cache.textOf(f)?[[f,cache.textOf(f).text]]:[]))
 await engine.textFiles.eachText(await engine.textFiles.list(),new ReadChecks(),(f,s)=>{if(s!==null)texts.set(f,s);return false})
 console.log('backend',nativeBackend(),'regex native',!!nativeRegexScan(literal+'\\s*\\(','m'),'warmup ms',Math.round(time()-start),'coverage',coverage,'corpus',texts.size,'bytes',[...texts.values()].reduce((s,t)=>s+Buffer.byteLength(t),0))
 fs.writeFileSync(path.join(dir,'texts.bin'),Buffer.concat([...texts.values()].flatMap(t=>{let buf=Buffer.from(t),l=Buffer.alloc(4);l.writeUInt32LE(buf.length);return[l,buf]})))
 const tri=new Map(),files=[...texts.keys()]
 const code=(s,i)=>s.charCodeAt(i)*4294967296+s.charCodeAt(i+1)*65536+s.charCodeAt(i+2)
 start=time()
 for(let k=0;k<files.length;k++){
    const s=texts.get(files[k])
    for(let i=0;i<s.length-2;i++){
       const key=code(s,i)
       let e=tri.get(key);if(!e){e={bits:new Uint32Array(Math.ceil(files.length/32)),n:0};tri.set(key,e)}
       const m=1<<(k&31);if(!(e.bits[k>>5]&m)){e.bits[k>>5]|=m;e.n++}
    }
 }
 function subset(q){
   const es=[];for(let i=0;i<q.length-2;i++){const e=tri.get(code(q,i));if(!e)return new Set(); es.push(e)}
   es.sort((x,y)=>x.n-y.n);const set=new Set()
   for(let i=0;i<es[0].bits.length;i++){
     let bits=es[0].bits[i];for(let j=1;j<Math.min(es.length,3);j++)bits&=es[j].bits[i]
     while(bits){let bit=31-Math.clz32(bits&-bits);set.add(files[i*32+bit]);bits&=bits-1}
   }
   return set
 }
 console.log('js tri build ms',Math.round(time()-start),'trigrams',tri.size,'candidates',subset(literal).size,'true files',[...texts.values()].filter(s=>s.includes(literal)).length)
 const base=engine.literalFiles.bind(engine)
 engine.literalFiles=(inScope)=>{const f=base(inScope);return study.mode==='tri-lit'?f.filter(k=>study.subset.has(k)):f}
 const each=engine.textFiles.eachText.bind(engine.textFiles)
 engine.textFiles.eachText=(files,checks,visit)=>each(study.mode==='tri-lit'?files.filter(k=>study.subset.has(k)):files,checks,visit)
 const grep=engine.fastGrep.bind(engine)
 let core=0
 engine.fastGrep=async(...args)=>{let s=time();const r=await grep(...args);core+=time()-s;return r}
 for (const anchor of ['handleFastGrep','fastGrepRegexOnFiles']){
   const pattern=anchor+'\\s*\\('
   study.mode='disk'
   const ref=await go(pattern,true),refLit=await go(anchor)
   console.log('query',anchor,'candidates',subset(anchor).size,'regex characters',ref.length,'literal characters',refLit.length)
   for (const mode of ['literal','tri-lit','disk','ram','ram-order','tri']){
     study.mode=mode
     const lit=mode==='literal'||mode==='tri-lit'
     const n=(mode==='disk'?21:31)
     const search=[]
     const v=await measure(async()=>{core=0;if(mode.startsWith('tri'))study.subset=subset(anchor)
        const s=await go(lit?anchor:pattern,!lit)
        search.push(core)
        assert.equal(s,lit?refLit:ref)
        return s},n)
     const st=search.slice(3).sort((a,b)=>a-b)
     console.log(mode,JSON.stringify({...v,out:v.out.length,same:v.out===(lit?refLit:ref),coreP50:+st[Math.floor(n/2)].toFixed(3)}))
   }
 }
}finally{engine.shutdown()}
