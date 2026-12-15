import test from 'node:test'
import assert from 'node:assert/strict'
import {read,requirements} from './parse.mjs'
import {capture,check} from './blind.mjs'
import {review} from './review.mjs'
import {interview,respond,evaluate} from './interview.mjs'

const owner=JSON.parse(read('oracle/owner.json'))
const labels=(...topics)=>topics.map(topic=>({topic,concrete:topic>0}))
function replies(inputs,answers){
  return input=>{
    const i=inputs.push(input)-1
    assert.ok(i<answers.length)
    const text=typeof answers[i]==='string'?answers[i]:JSON.stringify(answers[i])
    const events=[
      {type:'thread.started',thread_id:'fixture-'+i},
      {type:'item.completed',item:{type:'error',severity:'warning',message:'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; test'}},
      {type:'turn.started'},
      {type:'item.completed',item:{type:'agent_message',text,phase:'final_answer'}},
      {type:'turn.completed',usage:{input_tokens:50,cached_input_tokens:10,output_tokens:5}}
    ]
    return {status:0,stderr:'',stdout:events.map(e=>JSON.stringify(e)).join('\n')}
  }
}

test('Review sends the same spec to three independent lenses, then merges reports',()=>{
  const inputs=[]
  const reports=['lens-one','lens-two','lens-three']
  const result=review('full',replies(inputs,[...reports,'combined']))
  assert.equal(result.answer,'combined')
  assert.equal(result.id,null)
  assert.equal(result.telemetry.review.total,220)
  assert.equal(result.telemetry.review.peak,50)
  assert.equal(new Set(inputs.slice(0,3).map(s=>s.match(/^Назначенная линза.*$/m)[0])).size,3)
  for(const [i,s] of inputs.entries()){
    assert.ok(s.includes(read('defective/spec.md')))
    assert.match(s,/name: sdd-review/)
    assert.doesNotMatch(s,/name: sdd-spec|gsc_|D01|Хочу согласовать правила для запуска/)
    for(const report of reports) assert.equal(s.includes(report),i===3)
  }
})

test('All decisions are grounded, with acyclic prerequisites',()=>{
  const unlocked=new Set()
  assert.equal(owner.decisions.length,26)
  for(const {id,requires,refs,answer,topic} of owner.decisions){
    assert.ok(!unlocked.has(id) && requires.every(k=>unlocked.has(k)))
    assert.ok(refs.length && answer && topic)
    for(const ref of refs) assert.ok(requirements.includes(ref)||read('clean/spec.md').includes('## '+ref))
    unlocked.add(id)
  }
  assert.throws(()=>check(owner.isolationCanary))
})

test('Same-round prerequisite does not release the dependent answer',()=>{
  const seen=new Set()
  const first=respond(['?','?','?','?'],labels(6,16,-1,0),seen)
  assert.deepEqual(first.map(r=>r.status),['answered','early','known','unmatched'])
  const second=respond(['?','?'],labels(16,6),seen)
  assert.deepEqual(second.map(r=>r.status),['answered','repeat'])
  const r=evaluate([first,second],{coverage:['full','partial'],unsupported:['invented']})
  assert.equal(r.completeness,2/26)
  assert.equal(r.relevance,2/6)
  assert.equal(r.retention,0.5)
  assert.equal(r.concrete,4/6)
  assert.equal(r.premature,1)
  assert.equal(r.unsupported,1)
})

test('Interview discloses only matched responses, no criteria or draft assessment',()=>{
  const inputs=[]
  const result=interview(3,replies(inputs,[
    {questions:['Когда бронировать?']},{labels:labels(6)},
    {questions:['Что делать при позднем успехе?']},{labels:labels(16)},
    {questions:[],summary:'Всё понял'}, {corrections:['private-note']},'# Черновик',
    {coverage:['full','missing'],claims:[
      {statement:'Рекомендация',reason:'Ещё обсуждается',verdict:'open'},
      {statement:'Без основания',reason:'Нет в ответах',verdict:'unsupported'}
    ]}
  ]))
  assert.equal(result.id,null)
  assert.equal(result.score.rounds,2)
  assert.equal(result.score.applied,1)
  assert.equal(result.score.unsupported,1)
  assert.equal(result.exhausted,false)
  assert.equal(result.telemetry.spec.calls,4)
  assert.equal(result.telemetry.judge.calls,2)
  assert.equal(result.telemetry.router.calls,2)
  assert.match(inputs[7],/Когда бронировать/)
  assert.match(inputs[7],/Сверь итог/)
  assert.match(inputs[7],/Всё понял/)
  for(const [i,s] of inputs.entries()){
    assert.doesNotMatch(s,/gsc_|@case-office|D01|name: sdd-review|private-note/)
    for(const d of owner.decisions){
      const router=[1,3].includes(i)
      assert.equal(s.includes(d.topic),router)
      assert.equal(s.includes(d.answer),!router && (d.id===6&&i>=2||d.id===16&&i>=4))
    }
  }
})

test('Budget forces a summary, invalid routing fails closed',()=>{
  const seen=new Set()
  assert.deepEqual(respond(['a','b'],labels(6,6),seen).map(r=>r.status),['answered','overlap'])
  assert.equal(respond(['c'],labels(6),seen)[0].status,'repeat')
  const q={questions:['Что делать?']}
  const r=interview(1,replies([],[q,{labels:labels(0)},'Итог',{corrections:[]},'# Черновик',{coverage:[],claims:[]}]))
  assert.equal(r.exhausted,true)
  assert.equal(r.score.retention,null)
  assert.throws(()=>interview(1,replies([],[q,{labels:labels(99)}])))
  assert.throws(()=>interview(1,replies([],[q,{labels:[]}])))
  assert.throws(()=>interview(21))
  const {ask}=capture(()=>replies([],['ok'])('input'))
  ask('review','one')
  assert.throws(()=>ask('review','two'),/Reused/)
})
