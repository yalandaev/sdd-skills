import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

export const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8').replaceAll('\r\n','\n')
export const ids = (prefix,n) => Array.from({length:n},(_,i)=>prefix+'-'+String(i+1).padStart(2,'0'))
export const requirements = [...ids('FT',145),...ids('QA',15)]
export function parse(text){
  const registry = [...text.matchAll(/^\| ((?:FT|QA)-\d+) \| ([^|\n]+) \|$/gm)]
  assert.deepEqual(registry.map(m=>m[1]),requirements)
  for(const section of ['Зачем и что изменится','Требования','Границы и ответственность','Как это работает','Как проверим','Как измерим результат','Альтернативы и основания выбора','Источники и основания'])
    assert.equal(text.split('\n## '+section+'\n').length,2,section)
  const scenarios = new Map(), covered = new Set()
  let count=0
  for(const [,tags,id,body] of text.matchAll(/^```gherkin\n([^\n]+) @case-([a-z0-9-]+)\n([\s\S]*?)\n```$/gm)){
    assert(!scenarios.has(id),id)
    for(const tag of tags.split(' ')){
      assert(tag.startsWith('@') && requirements.includes(tag.slice(1)),tag)
      covered.add(tag.slice(1))
    }
    assert.match(body,/^Scenario( Outline)?: .+\n  Given .+\n[\s\S]*?  When .+\n[\s\S]*?  Then .+/)
    const [steps,examples] = body.split('\n  Examples:\n')
    assert.equal(steps.startsWith('Scenario Outline'),!!examples,id)
    const vars = [...new Set([...steps.matchAll(/<([^>]+)>/g)].map(m=>m[1]))].sort()
    let rows = []
    if(examples){
      const [header,...values] = examples.split('\n').map(l=>l.trim().slice(1,-1).split('|').map(v=>v.trim()))
      assert.deepEqual([...header].sort(),vars,id)
      assert(values.length>0,id)
      rows=values.map(v=>{
        assert.equal(v.length,header.length,id)
        assert(v.every(Boolean),id)
        return Object.fromEntries(header.map((h,i)=>[h,v[i]]))
      })
    }else assert.equal(vars.length,0,id)
    scenarios.set(id,{tags,steps,rows})
    count+=rows.length||1
  }
  assert.equal(scenarios.size,64)
  assert.equal(text.split('```gherkin').length,65)
  assert.deepEqual([...covered].sort(),[...requirements].sort())
  return {scenarios,count}
}
