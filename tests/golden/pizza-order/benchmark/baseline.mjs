import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,mkdtempSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {hash,loadRun,metrics,verify} from './blind.mjs'
import {cli} from './zcode.mjs'
import {interviewReport} from './interview.mjs'
import {score} from './suite.mjs'
import {validatedName} from './review.mjs'

const root=fileURLToPath(new URL('../../../../',import.meta.url))
const here=dirname(fileURLToPath(import.meta.url))
const read=p=>JSON.parse(readFileSync(p,'utf8').replace(/^\uFEFF/,''))
const write=(p,v)=>writeFileSync(p,JSON.stringify(v,null,2)+'\n',{flag:'wx'})
const cmd=(exe,args)=>execFileSync(exe,args,{cwd:root,encoding:'utf8',maxBuffer:8388608}).trim()
const git=(...args)=>cmd('git',args)
const key=k=>{assert(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/.test(k||''));return k}
const target=(label,profile)=>join(root,'tests/golden/baselines',key(label),key(profile))
const tasks=['interview','clean','full']
export function schedule(repeats=1){
  assert(Number.isSafeInteger(repeats)&&repeats>0&&repeats<=100,'Expected --repeats 1..100')
  return Array.from({length:repeats},(_,i)=>tasks.map(s=>s+'-'+(i+1))).flat()
}

export function saved(dir,label,profile,repeats=1){
  const m=read(join(dir,'manifest.json'))
  assert.equal(m.label,label)
  assert.equal(m.profile,profile)
  assert.equal(m.client,profile==='astra'?'codex':'zcode')
  return {...m,repeats}
}

function status(dir,m){
  return schedule(m.repeats).map(k=>{
    if(!existsSync(join(dir,k+'.json')))return [k,'missing']
    const row=result(dir,k,m)
    if(row.answer&&!existsSync(join(dir,k+'.marks.json')))return [k,'needs marks',row.id]
    return [k,'saved',row.id]
  })
}

function manifest(label,profile,repeats){
  const client=profile==='astra'?'codex':'zcode'
  const paths=git('ls-files','tests/golden/pizza-order','shared/telemetry').split('\n')
  const fingerprint=files=>hash(JSON.stringify(files.map(p=>[p,hash(readFileSync(join(root,p),'utf8').replaceAll('\r\n','\n'))])))
  assert(!git('status','--porcelain','--','skills','shared','tests/golden/pizza-order','plugin.json'),'Commit benchmark and skill changes first')
  return {label,profile,client,clientVersion:client==='codex'?cmd('codex',['--version']):cmd(process.execPath,[cli,'--version']),
    commit:git('rev-parse','HEAD'),version:read(join(root,'plugin.json')).version,
    skills:fingerprint(git('ls-files','skills','shared/references').split('\n')),
    suite:fingerprint(paths.filter(p=>!p.endsWith('README.md'))),rounds:12,repeats}
}

function result(dir,k,m){
  const {id}=read(join(dir,k+'.json'))
  const task=k.split('-')[0]
  const spec=task==='interview'
  const r=loadRun(id,spec?'interview':'review')
  if(spec) assert.equal(r.limit,m.rounds)
  else assert.equal(validatedName(id),task)
  const {client,model,effort}=r.calls[0]
  assert.equal(client,m.client)
  assert(client==='codex'?model==='gpt-6.3-astra'&&effort==='low':/^glm-/i.test(model)&&effort)
  assert(r.calls.every(c=>c.client===client&&c.model===model&&c.effort===effort),'Mixed models')
  const usage=metrics(r.calls)
  const base={task,id,model,effort,usage}
  if(spec){
    const {score,exhausted}=interviewReport(id)
    return {...base,score,exhausted}
  }
  const last=r.calls.at(-1)
  const {answer}=verify({status:0,stderr:'',stdout:last.events})
  return {...base,answer}
}

function collect(dir,m){
  mkdirSync(dir,{recursive:true})
  const file=join(dir,'manifest.json')
  if(existsSync(file)){
    const old=saved(dir,m.label,m.profile,m.repeats)
    for(const k of ['version','skills','rounds','clientVersion'])assert.equal(old[k],m[k],k+' changed')
    if(old.suite!==m.suite){
      assert.match(old.commit,/^[a-f0-9]{40}$/)
      const diff=git('diff','--name-only',old.commit,m.commit,'--','tests/golden/pizza-order','shared/telemetry')
      assert(diff && diff.split('\n').every(p=>p.endsWith('/README.md')||
        /^tests\/golden\/pizza-order\/benchmark\/baseline(\.test)?\.mjs$/.test(p)),'Benchmark changed')
    }
  }
  else write(file,m)
  let config
  for(const k of schedule(m.repeats)){
    const p=join(dir,k+'.json')
    if(!existsSync(p)){
      console.log('Starting',k)
      const args=k.startsWith('interview')?['interview',String(m.rounds)]:['review',k.split('-')[0]]
      const raw=execFileSync(process.execPath,[join(here,'cli.mjs'),...args],{cwd:root,encoding:'utf8',
        env:{...process.env,SDD_BENCH_PROFILE:m.profile},maxBuffer:8388608,stdio:['ignore','pipe','inherit']})
      write(p,{id:JSON.parse(raw).id})
    }
    const row=result(dir,k,m)
    config??=[row.model,row.effort]
    assert.deepEqual([row.model,row.effort],config,'Model changed')
    const reportFile=join(dir,k+'.md')
    if(row.answer&&!existsSync(reportFile)) writeFileSync(reportFile,row.answer,{flag:'wx'})
    console.log(k,row.model,row.effort,row.id)
  }
  console.log(dir)
}

export function freeze(dir,m,dest,resolveRow=result){
  const rows=schedule(m.repeats).map(k=>{
    const row=resolveRow(dir,k,m)
    if(row.answer){
      const {id,findings}=read(join(dir,k+'.marks.json'))
      assert.equal(id,row.id)
      row.score=score(row.task,findings)
      assert(!row.score.provisional,'Resolve disputed findings before freezing')
      row.score.falseAlarms=row.score.falseAlarms.map(a=>a.match)
      delete row.answer
    }
    return row
  })
  publish(m,dest,rows)
}

export function publish(m,dest,rows){
  assert(!existsSync(dest),'Baseline already frozen')
  const order=schedule(m.repeats)
  assert.deepEqual(rows.map(r=>r.task),order.map(k=>k.split('-')[0]))
  assert.equal(new Set(rows.map(r=>r.id)).size,order.length)
  const {model,effort}=rows[0]
  assert(rows.every(r=>r.model===model&&r.effort===effort))
  const manifest={...m,model,effort,created:new Date().toISOString(),digest:hash(JSON.stringify(rows))}
  const markdown=report({manifest,rows})
  mkdirSync(dirname(dest),{recursive:true})
  const temp=mkdtempSync(dest+'-staging-')
  write(join(temp,'manifest.json'),manifest)
  write(join(temp,'runs.json'),rows)
  writeFileSync(join(temp,'report.md'),markdown)
  renameSync(temp,dest)
  console.log(dest)
}
export function open(dir){
  const manifest=read(join(dir,'manifest.json')),rows=read(join(dir,'runs.json'))
  assert.equal(hash(JSON.stringify(rows)),manifest.digest,'Snapshot changed')
  return {manifest,rows}
}

export function summary(rows){
  const result={}
  for(const task of tasks){
    const group=rows.filter(r=>r.task===task)
    assert(group.length>0&&group.length*3===rows.length)
    const add=(metric,values)=>{
      assert(values.every(v=>v===null||Number.isFinite(v)),metric)
      const valid=values.filter(Number.isFinite)
      result[task+' / '+metric]=valid.length?valid.reduce((a,b)=>a+b)/valid.length:null
    }
    const fields=task==='interview'?['rounds','questions','completeness','relevance','concrete','repeats','overlap','alreadyKnown','premature','unmatched','unsupported','retention','appliedOfAll']:task==='clean'?['fp']:['tp','fp','fn','precision','recall','f1']
    for(const f of fields)add(f,group.map(r=>r.score[f]))
    if(task==='interview')add('лимит раундов исчерпан',group.map(r=>Number(r.exhausted)))
    for(const f of ['input','output','total','peak','ms'])add(f,group.map(r=>r.usage[task==='interview'?'spec':'review'][f]))
    if(task==='interview')for(const f of ['total','ms'])
      add('со стендом '+f,group.map(r=>Object.values(r.usage).reduce((s,u)=>s+u[f],0)))
  }
  return result
}
export function report(a,b){
  const title=m=>[m.label,m.client,m.clientVersion,m.model,m.effort,m.commit.slice(0,8),'повторов на сценарий — '+m.repeats].join(' · ')
  const left=summary(a.rows),right=b&&summary(b.rows)
  const lines=['# Golden Set','',title(a.manifest)]
  if(b){
    lines.push('',title(b.manifest))
    const changes=['suite','client','clientVersion','model','effort','rounds','repeats'].filter(k=>a.manifest[k]!==b.manifest[k])
    if(changes.length)lines.push('','**Условия различаются.** '+changes.join(', ')+'. Разницу нельзя приписать только скиллу.')
  }
  lines.push('','Средние по выбранным прогонам. Доли от 0 до 1. Неопределённые значения пропущены.','',
    b?'| Метрика | A | B | B − A |':'| Метрика | Среднее |',b?'|---|---:|---:|---:|':'|---|---:|')
  const fmt=n=>n===null?'—':Number(n.toFixed(4))
  for(const [k,v] of Object.entries(left)){
    const w=right?.[k]
    lines.push('| '+k+' | '+fmt(v)+' |'+(b?' '+fmt(w)+' | '+fmt(w===null||v===null?null:w-v)+' |':''))
  }
  return lines.join('\n')+'\n'
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [, ,action,label,profile,...rest]=process.argv
  const dest=target(label,profile)
  if(action==='compare'){
    assert.equal(rest.length,2)
    console.log(report(open(dest),open(target(...rest))))
  }
  else{
    assert(['astra','glm'].includes(profile)&&['collect','freeze','check','status'].includes(action))
    assert(!rest.length||rest.length===2&&rest[0]==='--repeats'&&/^[1-9]\d*$/.test(rest[1]),'Expected --repeats N')
    const repeats=Number(rest[1]??1)
    schedule(repeats)
    if(action!=='status')assert(!existsSync(dest),'Baseline already frozen. Use a new label.')
    const dir=join(root,'.tmp/golden-series',label,profile)
    const m=action==='freeze'||action==='status'
      ? existsSync(join(dir,'manifest.json'))?saved(dir,label,profile,repeats):null
      : manifest(label,profile,repeats)
    if(action==='status') console.log(m?status(dir,m):'No saved series')
    else if(action==='check') console.log(m)
    else if(action==='collect')collect(dir,m)
    else {
      assert(m,'No saved series')
      const missing=status(dir,m).filter(([,state])=>state!=='saved')
      assert(!missing.length,'Incomplete series: '+JSON.stringify(missing))
      freeze(dir,m,dest)
    }
  }
}
