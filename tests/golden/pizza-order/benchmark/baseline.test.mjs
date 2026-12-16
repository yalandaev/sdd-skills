import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {publish,open,report,summary,schedule,saved,freeze} from './baseline.mjs'
import {zVerify} from './zcode.mjs'
import {evaluate} from './interview.mjs'
import {score} from './suite.mjs'

test('GLM requires one completed model request, no tools or search',()=>{
  const data={sessionId:'s',turnId:'t',response:'answer',tools:0,
    projection:{turnCount:1,status:'idle'},usage:{modelRequestCount:1,webFetchRequests:0,webSearchRequests:0},
    requests:[{model_id:'GLM-5.4',variant:'high',status:'completed',input_tokens:100,output_tokens:10,cache_read_input_tokens:20}]}
  assert.equal(zVerify(data).model,'GLM-5.4')
  assert.throws(()=>zVerify({...data,tools:1}))
  assert.throws(()=>zVerify({...data,requests:[]}))
  assert.throws(()=>zVerify({...data,usage:{...data.usage,webSearchRequests:1}}))
  assert.throws(()=>zVerify({...data,requests:[{...data.requests[0],model_id:'other'}]}))
})

test('Freeze nine synthetic results, compare snapshots and reject changes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'baseline-')),dest=join(dir,'fixture')
  t.after(()=>{
    for(const f of ['manifest.json','runs.json','report.md'])unlinkSync(join(dest,f))
    rmdirSync(dest)
    rmdirSync(dir)
  })
  const usage={spec:{input:80,output:20,total:100,peak:70,ms:1000},router:{total:10,ms:100},review:{input:90,output:20,total:110,peak:80,ms:1500}}
  const rows=[1,2,3].flatMap(i=>['interview','clean','full'].map(task=>({
    task,id:task+i,usage:task==='interview'?{spec:usage.spec,router:usage.router}:{review:usage.review},
    model:'fixture',effort:'low',exhausted:false,
    score:task==='interview'?evaluate([],{coverage:[],unsupported:[]}):score(task,[])
  })))
  const m={commit:'123456789',client:'test',label:'sample',suite:'v1',repeats:3}
  assert.throws(()=>publish(m,dest,rows.slice(1)))
  assert.throws(()=>publish(m,dest,rows.map((r,i)=>i?r:{...r,model:'other'})))
  publish(m,dest,rows)
  const a=open(dest)
  assert.equal(summary(a.rows)['interview / со стендом total'],110)
  assert.equal(summary(a.rows)['full / fn'],25)
  assert.match(report(a,{...a,manifest:{...a.manifest,suite:'v2'}}),/Условия различаются/)
  assert.doesNotMatch(report(a,a),/Условия различаются/)
  assert.throws(()=>publish(m,dest,rows))
  writeFileSync(join(dest,'runs.json'),'[]')
  assert.throws(()=>open(dest),/Snapshot changed/)
})

test('Freeze the first triplet from an older three-repeat series without changing it',t=>{
  assert.deepEqual(schedule(),['interview-1','clean-1','full-1'])
  assert.equal(schedule(2).length,6)
  for(const n of [0,-1,1.5,NaN])assert.throws(()=>schedule(n))
  const dir=mkdtempSync(join(tmpdir(),'saved-')),dest=join(dir,'snapshot')
  const old={label:'old',client:'codex',profile:'astra',repeats:3,commit:'12345678',suite:'original'}
  writeFileSync(join(dir,'manifest.json'),JSON.stringify(old))
  for(const task of ['clean','full'])writeFileSync(join(dir,task+'-1.marks.json'),JSON.stringify({id:task,findings:[]}))
  t.after(()=>{
    for(const f of ['manifest.json','runs.json','report.md'])unlinkSync(join(dest,f))
    for(const f of ['manifest.json','clean-1.marks.json','full-1.marks.json'])unlinkSync(join(dir,f))
    rmdirSync(dest)
    rmdirSync(dir)
  })
  const seen=[]
  freeze(dir,saved(dir,'old','astra'),dest,(_,key)=>{
    seen.push(key)
    const task=key.split('-')[0],u={input:12,output:4,total:16,peak:12,ms:50}
    return {task,id:task,model:'fixture',effort:'low',...(task==='interview'?
      {usage:{spec:u},score:evaluate([],{coverage:[],unsupported:[]}),exhausted:false}:
      {usage:{review:u},answer:'OK'})}
  })
  const a=open(dest)
  assert.deepEqual(seen,schedule())
  assert.equal(a.manifest.repeats,1)
  assert.equal(a.manifest.commit,old.commit)
  assert.deepEqual(saved(dir,'old','astra',3),old)
  assert.match(report(a,{manifest:old,rows:[...a.rows,...a.rows,...a.rows]}),/различаются.*repeats/)
})
