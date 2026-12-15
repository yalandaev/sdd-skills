import {createHash} from 'node:crypto'
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs'
import {args,session} from './codex.mjs'
import {createRow,accumulate} from '../../../../shared/telemetry/metrics.mjs'
import {read} from './parse.mjs'

const dir=new URL('../../../../.tmp/golden/',import.meta.url)
export const hash=s=>createHash('sha256').update(s).digest('hex')
export function instructions(paths){
  return paths.map(p=>read('../../../'+p)).join('\n\n')
}

export function check(text){
  if(/\bgsc_[a-f0-9]{32}\b|\boracle[\\/]|\b(?:defects|false-positives|owner)\.json/i.test(text))
    throw Error('Oracle marker detected')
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
  if(![end.usage.input_tokens,end.usage.output_tokens].every(n=>Number.isSafeInteger(n)&&n>=0))
    throw Error('Missing token usage')
  return {answer:final.item.text,usage:end.usage,thread:thread.thread_id}
}


// The only boundary between the local scenario and the isolated CLI.
export function capture(execute=session){
  const calls=[]
  const seen=new Set()
  function ask(role,input,schema){
    check(input)
    const start=Date.now()
    const result=execute(input,undefined,schema)
    const end=Date.now()
    const {answer,thread}=verify(result)
    if(seen.has(thread)) throw Error('Reused thread')
    seen.add(thread)
    calls.push({role,start,end,inputHash:hash(input),schema,events:result.stdout})
    return answer
  }
  return {ask,calls}
}

export function metrics(calls){
  const groups={}
  const seen=new Set()
  for(const {role,start,end,events} of calls){
    const {usage:u,thread}=verify({events,status:0,stdout:events,stderr:''})
    if(seen.has(thread)) throw Error('Reused thread')
    seen.add(thread)
    const group=role.split('/')[0]
    const row=groups[group]??=createRow({session:thread,client:'codex'},{role:group},
      {id:thread,start,model:args[args.indexOf('--model')+1]},[])
    accumulate(row,{start,end,tools:[],comp:[],answer:'',req:[{time:end,input:u.input_tokens,
      cache:u.cached_input_tokens,output:u.output_tokens,reasoning:u.reasoning_output_tokens,
      total:u.input_tokens+u.output_tokens}]})
  }
  return Object.fromEntries(Object.entries(groups).map(([group,r])=>[group,{
    calls:r.requests,input:r.input_tokens,output:r.output_tokens,cached:r.cached_input_tokens,
    total:r.total_tokens,peak:r.context_peak,ms:r.active_ms
  }]))
}

export function save(record){
  const raw=JSON.stringify({...record,args})
  const id=hash(raw)
  mkdirSync(dir,{recursive:true})
  writeFileSync(new URL(id+'.json',dir),raw,{flag:'wx',mode:0o600})
  return id
}

export function loadRun(id,kind){
  if(!/^[a-f0-9]{64}$/.test(id)) throw Error('Expected run ID')
  const raw=readFileSync(new URL(id+'.json',dir),'utf8')
  if(hash(raw)!==id) throw Error('Run changed')
  const record=JSON.parse(raw)
  if(record.kind!==kind) throw Error('Wrong or legacy scenario')
  metrics(record.calls)
  return record
}

export function json(answer){
  return JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/g,''))
}
