import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {parse,read,requirements} from './parse.mjs'
import {change,clean,controls,defects,select,variant,score} from './suite.mjs'

test('Версия 1.0, документы меняются только при явном пересмотре эталона',()=>{
  const full=read('defective/spec.md')
  const hash=s=>createHash('sha256').update(s).digest('hex')
  assert.equal(hash(clean),'03ee7bf418f4649075fe1d4b60456e29cdfe5bd49968a2f483df76ac8f47cbef')
  assert.equal(hash(full),'7ea3f96b3c7e19ac0fbd8827d7a18e0809bd9165883a8e6e05035fe7c7956ef4')
  assert.equal(variant('full'),full)
  assert.equal(change(full,defects,true),clean)
  assert.equal(change(variant('development'),select('reserve')),full)
  assert.equal(change(variant('reserve'),select('development')),full)
  assert.equal(parse(full).count,152)
})
test('Каждое изменение обратимо, все ссылки существуют и разметка сохранена',()=>{
  const {scenarios}=parse(clean)
  const refs=new Set([...requirements,...[...scenarios.keys()].map(k=>'@case-'+k),
    ...[...clean.matchAll(/^\| ([RPZ]\d+) \|/gm)].map(m=>m[1])])
  assert.equal(defects.length,25)
  assert.equal(controls.length,15)
  assert.equal(select('development').length,20)
  assert.equal(select('reserve').length,5)
  assert.equal(new Set(defects.map(d=>d.kind)).size,10)
  assert.equal(new Set([...defects,...controls].map(d=>d.id)).size,40)
  for(const entry of [...defects,...controls]){
    assert.ok(entry.refs.length)
    for(const ref of entry.refs) assert.ok(refs.has(ref),entry.id+' '+ref)
    assert.ok(entry.credit && entry.witness || entry.reason && entry.claim)
  }
  for(const d of defects){
    const changed=variant(d.id)
    assert.notEqual(changed,clean)
    assert.equal(change(changed,[d],true),clean)
    assert.equal(parse(changed).count,152)
    assert.equal(change(variant('full'),[d],true),change(clean,defects.filter(x=>x!==d)))
  }
})
test('Подсчёт отличает повтор, ловушку, спорный ответ и неизвестный ID',()=>{
  const notes=(...items)=>items.map(match=>({match,evidence:'пример'}))
  const r=score('full',notes('D03','D03','C01','other','review'))
  assert.deepEqual([r.tp,r.fp,r.fn,r.precision,r.recall,r.provisional],[1,2,24,1/3,1/25,true])
  assert.deepEqual(r.duplicates,['D03'])
  assert.equal(score('full',notes(...defects.map(d=>d.id))).f1,1)
  assert.equal(score('clean',[]).recall,null)
  assert.equal(score('clean',notes('C04')).fp,1)
  assert.throws(()=>score('development',notes('D25')))
  assert.throws(()=>score('clean',notes('D01')))
  assert.throws(()=>variant('typo'))
})
