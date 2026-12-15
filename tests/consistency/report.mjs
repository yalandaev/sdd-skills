import {readFileSync} from 'node:fs'
import {strict as assert} from 'node:assert'
const read = file => JSON.parse(readFileSync(new URL(file,import.meta.url)))
const cases = read('cases.json')
const rows = read('results.json')
assert.equal(new Set(rows.map(r=>r.id)).size,9)
const defects = cases.filter(c=>c[2]).length
for(const variant of 'ABC'){
  const group = rows.filter(r=>r.id.startsWith(variant))
  assert.equal(group.length,3)
  let hits=0, falseAlarms=0
  for(const row of group){
    const lines = row.answer.split(/\r?\n/).filter(s=>s.trim())
    assert.equal(lines.length,cases.length)
    const missed=[], extra=[]
    for(const [id,,expected] of cases){
      const matches = lines.filter(s=>s.startsWith(id+' — '))
      assert.equal(matches.length,1)
      const raised = !/ — OK\.?\s*$/.test(matches[0])
      if(expected && raised) hits++
      if(expected && !raised) missed.push(id)
      if(!expected && raised) extra.push(id)
    }
    falseAlarms += extra.length
    console.log(row.id,{missed,extra})
  }
  const mean = f => Math.round(group.reduce((sum,r)=>sum+f(r),0)/group.length)
  console.log(variant,{hits,misses:defects*group.length-hits,falseAlarms,questions:hits+falseAlarms,
    input:mean(r=>r.input_tokens),output:mean(r=>r.output_tokens),
    total:mean(r=>r.input_tokens+r.output_tokens),uncachedInput:mean(r=>r.input_tokens-r.cached_input_tokens),
    ms:mean(r=>r.duration_ms)})
}
