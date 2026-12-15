import assert from 'node:assert/strict'
import {read} from './parse.mjs'

export const clean = read('clean/spec.md')
export const defects = JSON.parse(read('oracle/defects.json'))
export const controls = JSON.parse(read('oracle/false-positives.json'))

export function select(name){
  if(name==='clean') return []
  if(name==='full') return defects
  const rows=defects.filter(d=>d.partition===name || d.id===name)
  assert.ok(rows.length, 'Unknown variant: '+name)
  return rows
}

export function change(text,rows,undo=false){
  for(const d of rows){
    const [before,after]=undo?[d.to,d.from]:[d.from,d.to]
    assert.equal(text.split(before).length,2,d.id+' anchor')
    assert.ok(!text.replace(before,'').includes(after),d.id+' ambiguous replacement')
    text=text.replace(before,()=>after)
  }
  return text
}

export function variant(name){
  return change(clean,select(name))
}

// A reviewer maps each distinct finding to one defect, a known trap or a new claim.
export function score(name,findings){
  const expected=select(name)
  const open=new Set(expected.map(d=>d.id))
  const falseAlarms=[],duplicates=[],disputed=[]
  assert.ok(Array.isArray(findings))
  for(const {match,evidence} of findings){
    assert.ok(typeof evidence==='string' && evidence.trim(),'Missing evidence')
    if(match==='review') disputed.push(evidence)
    else if(match==='other'||controls.some(c=>c.id===match)) falseAlarms.push({match,evidence})
    else {
      assert.ok(expected.some(d=>d.id===match),'Unknown or absent defect: '+match)
      if(!open.delete(match)) duplicates.push(match)
    }
  }
  const tp=expected.length-open.size,fp=falseAlarms.length,fn=open.size
  const ratio=(n,d)=>d?n/d:null
  return {variant:name,provisional:disputed.length>0,tp,fp,fn,precision:ratio(tp,tp+fp),
    recall:ratio(tp,tp+fn),f1:expected.length?ratio(2*tp,2*tp+fp+fn):null,
    missed:[...open],falseAlarms,duplicates,disputed}
}
