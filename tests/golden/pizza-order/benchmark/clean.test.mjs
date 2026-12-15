import test from 'node:test'
import assert from 'node:assert/strict'
import {parse,read} from './parse.mjs'

const clean = read('clean/spec.md')
const {scenarios,count} = parse(clean)

test('Оба реестра, теги и подстановки в примерах',()=>{
  assert.equal(scenarios.size,64)
  assert.equal(count,152)
})

function discount(sum,fresh,pickup){
  const percent = fresh?15:pickup&&sum>=1500?12:sum>=1000?10:0
  return Math.min(400,Math.floor(sum*percent/100))
}
test('Порядок выбора ставки и проигравшие коды в примерах',()=>{
  for(const row of scenarios.get('rates').rows){
    assert.equal(+row.скидка,discount(+row.сумма,!row.история.includes('выдача'),row.способ==='самовывоз'))
  }
  for(const row of scenarios.get('compare').rows){
    const price=+row.сумма
    const auto=discount(price,true,true)
    assert.equal(+row.авто,auto)
    assert.equal(+row.остаток,price-Math.max(auto,150))
    assert.equal(row.статус==='удержан',auto<150)
  }
})
test('Каждая зона имеет единственный тариф, а граничные примеры совпадают с таблицей',()=>{
  const fees=[...clean.replace(/(?<=\d) (?=\d{3}\b)/g,'').matchAll(/^\| Z\d \| (\S+) \| (?:от )?(\d+)(?:–(\d+))? ₽ \| (\d+) ₽ \|$/gm)]
  assert.equal(fees.length,4)
  function rate(zone,n){
    const values=fees.filter(([,z,a,b])=>z.toLowerCase()===zone && n>=+a && (!b||n<=+b))
    assert.equal(values.length,n<600?0:1,zone+' '+n)
    return values.length ? +values[0][4] : Infinity
  }
  for(const zone of ['ближняя','дальняя']){
    for(let n=599;n<=1501;n++)rate(zone,n)
    rate(zone,100000)
  }
  for(const row of scenarios.get('fees').rows){
    const n=+row.товары
    const fee=row.зона==='обе зоны'?Math.min(rate('ближняя',n),rate('дальняя',n)):rate(row.зона,n)
    assert.equal(row.сбор,Number.isFinite(fee)?String(fee):'недоступна')
  }
})
test('Смешанная оплата и возврат, сумма списания и начисления на сквозном пути',()=>{
  for(const [id,price,points] of [['bill',1250,300],['mixed',1250,300],['office',1500,250]]){
    const goods=price-250
    assert.ok(points<=Math.floor(goods*30/100))
    const card=goods+199-points
    const steps=scenarios.get(id).steps.replaceAll(' ','')
    const reward=Math.floor((goods-points)*5/100)
    if(id==='mixed'){
      assert.ok(steps.includes('одинвозврат'+card))
      assert.ok(steps.includes('счётпополненна'+points))
    }else if(id==='office'){
      assert.ok(steps.includes('покартена'+card+'₽'))
      assert.ok(steps.includes('списано'+points+'баллов'))
      assert.ok(steps.includes('начислено'+reward+'баллов'))
    }else{
      assert.ok(steps.includes('коплатекартой'+card))
      assert.ok(steps.includes('пределбаллов'+points))
      assert.ok(steps.includes('прогнозначисления'+reward+'баллов'))
    }
  }
})
