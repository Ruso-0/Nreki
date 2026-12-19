import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
let dir=process.argv[2]
for (const NREKI_NATIVE of ['1','0']){
 const r=spawnSync(process.execPath,[path.join(dir,'study.mjs')],{env:{...process.env,NREKI_NATIVE},encoding:'utf-8'})
 console.log(r.stdout)
 fs.writeFileSync(path.join(dir,'results-'+NREKI_NATIVE+'.txt'),r.stdout)
 if(r.status!==0){console.log(r.status,r.stderr.slice(-900));process.exitCode=1;break}
}
