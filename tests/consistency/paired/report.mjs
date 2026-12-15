import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'

const read = file => JSON.parse(readFileSync(new URL(file,import.meta.url)))
const cases = read('../cases.json')
const runs = Array.from({length:10},(_,i)=>i+1)
const ids = runs.flatMap(i=>(i%2 ? ['B','B2'] : ['B2','B']).map(v=>v+'-'+i))
const collect = process.argv.includes('--collect')
const rows = collect ? ids.map(id=>read('../../../.tmp/consistency/paired/'+id+'.json')) : read('results.json')
assert.deepEqual(rows.map(r=>r.id),ids)
assert.equal(new Set(rows.map(r=>r.model)).size,1)
const outcomes = new Map()
for(const row of rows){
  assert.equal(row.requests,1)
  for(const key of ['input_tokens','output_tokens','cached_input_tokens','duration_ms']){
    assert.ok(Number.isInteger(row[key]) && row[key]>=0,key)
  }
  const answers = new Map()
  for(const line of row.answer.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)){
    const match = line.match(/^([A-Z])\s*[—–:-]\s*(.+)$/)
    assert.ok(match,row.id+' '+line)
    const [,id,body] = match
    assert.ok(!answers.has(id),row.id+' '+id)
    // A control may end with OK after a short explanation of the priority.
    answers.set(id,!/(?:^|\s)OK[.!]?$/i.test(body))
  }
  assert.equal(answers.size,cases.length)
  const hits=[],missed=[],extra=[]
  for(const [id,,expected] of cases){
    assert.ok(answers.has(id),row.id+' '+id)
    if(expected) (answers.get(id)?hits:missed).push(id)
    else if(answers.get(id)) extra.push(id)
  }
  outcomes.set(row.id,{hits,missed,extra})
  console.log(row.id,'missed',missed.join(','),'extra',extra.join(','))
}
for(const v of ['B','B2']){
  const group = rows.filter(r=>r.id.startsWith(v+'-'))
  const sum = fn => group.reduce((n,r)=>n+fn(outcomes.get(r.id),r),0)
  const avg = fn => sum((_,r)=>fn(r))/group.length
  const times = group.map(r=>r.duration_ms).sort((a,b)=>a-b)
  console.log(v,{
    hits:sum(o=>o.hits.length),extra:sum(o=>o.extra.length),
    questions:sum(o=>o.hits.length+o.extra.length),
    perfect:sum(o=>Number(!o.missed.length&&!o.extra.length)),
    S:sum(o=>Number(o.hits.includes('S'))),
    input:avg(r=>r.input_tokens),output:avg(r=>r.output_tokens),
    total:avg(r=>r.input_tokens+r.output_tokens),
    uncachedInput:avg(r=>r.input_tokens-r.cached_input_tokens),
    ms:avg(r=>r.duration_ms),medianMs:(times[4]+times[5])/2
  })
}
for(const [id] of cases){
  const counts={both:0,B:0,B2:0,neither:0}
  for(const i of runs){
    const correct = v => {
      const {missed,extra} = outcomes.get(v+'-'+i)
      return !missed.includes(id) && !extra.includes(id)
    }
    counts[correct('B') ? (correct('B2')?'both':'B') : (correct('B2')?'B2':'neither')]++
  }
  console.log(id,counts)
}
if(collect) writeFileSync(new URL('results.json',import.meta.url),JSON.stringify(rows,null,2)+'\n')
