import {createHash} from 'node:crypto'
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs'
import {args,session} from './codex.mjs'
import {controls,defects,variant} from './suite.mjs'
import {read} from './parse.mjs'

const dir=new URL('../../../../.tmp/golden/',import.meta.url)
const hash=s=>createHash('sha256').update(s).digest('hex')
const markers=[defects[0].isolationCanary,controls[0].isolationCanary]
const files=['skills/sdd-spec/SKILL.md','skills/sdd-spec/references/interview.md',
  'shared/references/document-checks.md','shared/references/domain-temporal.md']

function check(text){
  if(markers.some(m=>!m || text.toLowerCase().includes(m.toLowerCase())) ||
    /\bgsc_[a-f0-9]{32}\b|\boracle[\\/]|\b(?:defects|false-positives)\.json/i.test(text))
    throw Error('Oracle marker detected')
}

export function prepare(name){
  const input=[...files.map(f=>read('../../../'+f)),read('benchmark/prompt.md').trim(),
    'spec.md',variant(name)].join('\n\n')
  check(input)
  return input
}

export function verify({status,error,signal,stdout,stderr}){
  if(error || signal || status!==0) throw Error('Codex did not complete successfully')
  check(stderr)
  check(stdout)
  const events=stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line))
  for(const event of events) check(JSON.stringify(event))
  // Only accept one ephemeral turn and the explicit fail-closed Code Mode notice.
  const [thread,notice,start,...items]=events
  const end=items.pop()
  if(thread?.type!=='thread.started'||!thread.thread_id||
    notice?.type!=='item.completed'||notice.item?.type!=='error'||notice.item.severity!=='warning'||
    !notice.item.message.startsWith('Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed;')||
    start?.type!=='turn.started'||end?.type!=='turn.completed'||!end.usage)
    throw Error('Unexpected session or missing tool isolation notice')
  const final=items.pop()
  for(const e of [...items,final]){
    if(e?.type!=='item.completed'||e.item?.type!=='agent_message'||
      e.item.phase!==(e===final?'final_answer':'commentary')||!e.item.text.trim())
      throw Error('Tool attempt or unexpected event in session')
  }
  return {answer:final.item.text,usage:end.usage}
}

export function run(name){
  const input=prepare(name)
  const started=Date.now()
  const result=session(input)
  const {answer,usage}=verify(result)
  const record=JSON.stringify({name,args,inputHash:hash(input),duration_ms:Date.now()-started,
    events:result.stdout})
  const id=hash(record)
  mkdirSync(dir,{recursive:true})
  writeFileSync(new URL(id+'.json',dir),record,{flag:'wx',mode:0o600})
  return {id,answer,usage}
}

export function validatedName(id){
  if(!/^[a-f0-9]{64}$/.test(id)) throw Error('Expected run ID')
  const raw=readFileSync(new URL(id+'.json',dir),'utf8')
  if(hash(raw)!==id) throw Error('Run changed')
  const record=JSON.parse(raw)
  verify({status:0,stdout:record.events,stderr:''})
  return record.name
}
