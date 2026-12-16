import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync} from 'node:fs'
import {verify} from './blind.mjs'
import {prepare} from './review.mjs'
import {session} from './codex.mjs'
import {controls,defects} from './suite.mjs'

test('Only the Codex spec draft gets ten minutes',()=>{
  for(const role of ['spec/draft','spec/summary','spec/questions','review/coordinator',undefined]){
    const timeout=session('test',(_,__,options)=>options.timeout,undefined,role)
    assert.equal(timeout,role==='spec/draft'?600_000:240_000)
  }
})

const events=[
  {type:'thread.started',thread_id:'test'},
  {type:'item.completed',item:{type:'error',severity:'warning',message:'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; test'}},
  {type:'turn.started'},
  {type:'item.completed',item:{type:'agent_message',phase:'final_answer',text:'OK'}},
  {type:'turn.completed',usage:{input_tokens:10,output_tokens:1}}
]
const result=rows=>({status:0,stderr:'',stdout:rows.map(r=>JSON.stringify(r)).join('\n')})

test('Один документ, новая пустая папка и нейтральные аргументы',()=>{
  const dirs=new Set()
  for(const name of ['clean','development','reserve','full','D16']){
    const input=prepare(name)
    assert.equal(input.split('# Заказ к выбранному времени').length,2)
    assert.doesNotMatch(input,/gsc_|\bD\d\d\b|\boracle\b|defective\/|clean\//)
    session(input,(_,args,{cwd,env})=>{
      dirs.add(cwd)
      assert.deepEqual(readdirSync(cwd),[])
      assert.ok(args.includes('--ephemeral') && !args.includes(name))
      assert.equal(env.CODEX_THREAD_ID,undefined)
    })
  }
  assert.equal(dirs.size,5)
})
test('Принят только завершённый ответ без попыток использовать инструменты',()=>{
  assert.equal(verify(result(events)).answer,'OK')
  for(const type of ['tool_call','command_execution','mcp_tool_call','unknown']){
    for(const phase of ['item.started','item.completed']){
      const rows=events.slice()
      rows.splice(3,0,{type:phase,item:{type}})
      assert.throws(()=>verify(result(rows)))
    }
  }
  assert.throws(()=>verify(result(events.slice(0,-1))))
  assert.throws(()=>verify(result(events.filter((_,i)=>i!==1))))
  assert.throws(()=>verify({...result(events),status:1}))
  for(const table of [defects,controls]){
    const leaked=result(events)
    leaked.stdout=leaked.stdout.replace('OK',table[0].isolationCanary)
    assert.throws(()=>verify(leaked),/marker/)
  }
})
