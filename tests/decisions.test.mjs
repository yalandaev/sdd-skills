import test from 'node:test';
import assert from 'node:assert/strict';
import {check} from '../skills/sdd-execute/scripts/trace.mjs';
import {obligations} from '../skills/sdd-execute/scripts/obligations.mjs';
import {assess,results,observations} from '../skills/sdd-execute/scripts/evidence.mjs';

const basis=obligations('| FT-01 | Заказы |\n```gherkin\n@FT-01 @case-confirm\nScenario: Заказ\nWhen подтверждён\nThen передан\n```',[
  '| Тест | Проверка |','|---|---|',
  '| OrderFlow | @case-confirm @expect(order=confirmed>sent,early=0) |',
  '| Deduplicate | @check-once @expect(calls=1) |',
  '### T-001 — Отправка','OrderFlow, Deduplicate'
].join('\n'));
test('named invariant and order are separate obligations, equal final states do not hide an early send',()=>{
  assert.deepEqual(basis.items.map(i=>i.checks),[['OrderFlow'],['Deduplicate']]);
  const [item,invariant]=basis.items;
  const check=(item,observed)=>assess(item,[{run:'run',test:item.checks[0],planned:item.checks[0]}],
    new Map([['run',[{test:item.checks[0],case:item.id,...observed}]]])).issue;
  assert.equal(check(item,{order:'confirmed>sent',early:0}),'');
  assert.match(check(item,{order:'sent>confirmed',early:1}),/опровергнут/);
  assert.match(check(item,{order:'confirmed>sent'}),/не проверен/);
  assert.match(check(invariant,{calls:2}),/опровергнут/);
});


const run=(text,time=1,extra={})=>({id:'run'+time,suite:'tests',owner:'all',success:true,time,
  tests:results(text.split('\n')),points:observations(text.split('\n')),...extra});
const spec='| FT-01 | Платёж |\n```gherkin\n@FT-01 @case-pay\nScenario Outline: Платёж\nWhen сумма <n>\nThen принято\nAnd баланс обновлён\nExamples:\n| n |\n| 1 |\n| 2 |\n```';
const plan='| Pay({n}) | @case-pay |\n### T-001 — Оплата\n@case-pay';
const {items}=obligations(spec,plan);
test('Examples require distinct real names, observations optional',()=>{
  assert.equal(items.length,2);
  assert.deepEqual(check(items,[run('ok 1 - Pay(1)\nok 2 - Pay(2)')]),{covered:2,issues:[]});
  for(const log of ['ok 1 - Pay','ok 1 - Pay(1)\nok 2 - Pay(1)','ok 1 - Pay(1) # SKIP','ok 1 - Pay(1) # TODO']){
    assert.ok(check(items,[run(log)]).issues.length);
  }
  assert.equal(check(items,[run('Passed Pay(1) [3 ms]\nPassed Pay(2) [2 ms]')]).covered,2);
  assert.throws(()=>obligations(spec,plan.replaceAll('@case-pay','@case-lost')));
});
test('a filtered green run cannot hide a prior failure or a missing test',()=>{
  const bad=run('not ok 1 - Pay(1)\nok 2 - Pay(2)',1,{success:false});
  assert.ok(check(items,[bad,run('ok 1 - Pay(2)',2)]).issues.some(v=>v.includes('исчез')));
  assert.equal(check(items,[bad,run('ok 1 - Pay(1)\nok 2 - Pay(2)',2)]).issues.length,0);
  assert.ok(check(items,[bad,run('ok 1 - Pay(1)\nok 2 - Pay(2)',2,{suite:'different'})]).issues.length);
});
test('compound effects must be from a single matching operation',()=>{
  const first=basis.items.slice(0,1);
  const point=fields=>'# SDD-OBS '+JSON.stringify({case:'case-confirm',test:'OrderFlow',...fields});
  const evidence=(...facts)=>check(first,[run(['ok 1 - OrderFlow',...facts.map(point)].join('\n'))]);
  assert.equal(evidence({order:'confirmed>sent',early:0}).covered,1);
  assert.equal(evidence({order:'confirmed>sent'},{early:0}).covered,0);
  assert.equal(evidence({order:'confirmed>sent',early:1}).covered,0);
  assert.equal(evidence().covered,0);
  assert.throws(()=>observations(['SDD-OBS {"test":"A","case":"x","x":1,"x":2}']));
});
test('unmeasured named variants remain open when one title is ambiguous',()=>{
  const same=obligations(spec,plan.replace('Pay({n})','Pay')).items;
  assert.equal(check(same,[run('ok 1 - Pay')]).covered,0);
  assert.equal(check(same,[run('ok 1 - Pay\n# SDD-OBS {"test":"Pay","case":"case-pay[n=1]"}')]).covered,1);
});

test('task filtering cannot make a shared title unique',()=>{
  const all=items.map((item,index)=>({...item,checks:['Save'],tasks:['T-00'+(index+1)]}));
  for(const item of all)assert.equal(check([item],[run('ok 1 - Save')],all).covered,0);
});
test('a specific name never also proves the base name',()=>{
  const item={...items[0],checks:['Save','Save(2)']};
  const single=run('ok 1 - Save(2)\n# SDD-OBS '+JSON.stringify({test:'Save(2)',case:item.id}));
  assert.equal(check([item],[single]).covered,0);
});
test('foreign skips are irrelevant, foreign failures are visible',()=>{
  const pass='ok 1 - Pay(1)\nok 2 - Pay(2)\n';
  assert.equal(check(items,[run(pass+'ok 3 - Other # SKIP')]).issues.length,0);
  assert.ok(check(items,[run(pass+'not ok 3 - Other')]).issues.length);
});

import {readFile} from 'node:fs/promises';
const sampleSpec=new URL('../shared/assets/examples/short-spec.md',import.meta.url);
const defaultPlan='### T-001 — Первая\n';
const raceSpec = [
  'Статус: согласовано.', '| QA-01 | Исключить отправку после отмены |', '',
  '```gherkin', '@QA-01 @case-race', 'Scenario Outline: Гонка',
  'Given ready', 'When первая <операция>', 'Then получен <ответ>',
  'Examples:', '| операция | ответ |', '| отмена | да |', '| отправка | нет |', '```', ''
].join('\n');
const racePlan = [
  '| Проверка | Что проверяет |', '|---|---|', '| RaceTest | @case-race |',
  '### T-001 — Переход', 'Использовать RaceTest', 'Проверить @check-compat', ''
].join('\n');
const compoundSpec = [
  '| QA-01 | После отмены не отправляем. |',
  '```gherkin', '@QA-01 @case-cancel', 'Scenario: Отмена',
  'When отменяем', 'Then ответ отменено', 'And провайдер не вызван', '```'
].join('\n');
const compoundPlan = defaultPlan + '\n@case-cancel @expect(reply=отменено,providerCalls=0)\n';
test('trace: legacy title and shared test names never create implicit extra links', async () => {
  const {obligations} = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const legacy = ['| FT-01 | Лимит |', '| FT-02 | Отправка |', '```gherkin',
    '@FT-01','Scenario: Лимит','When a','Then 1',
    '@FT-02','Scenario: Лимит на отправку','When b','Then 2','```'].join('\n');
  assert.throws(()=>obligations(legacy, '### T-001 — Лимит на отправку'), /Нет задачи/);
  const exact=obligations(legacy, '### T-001 — Лимит на отправку\n### T-002 — Проверить «Лимит»');
  assert.deepEqual(exact.items.find(i=>i.rules[0]==='FT-01').tasks,['T-002']);
  const spec=legacy.replace('@FT-01','@FT-01 @case-a').replace('@FT-02','@FT-02 @case-b');
  const both='| Limit | @case-a |\n| Limit | @case-b |\n';
  assert.throws(()=>obligations(spec, both+'### T-001 — Limit\n### T-002 — Limit'), /[Нн]еоднознач/);
  const explicit=obligations(spec,both+'### T-001 — @case-a\n### T-002 — @case-b');
  assert.deepEqual(explicit.items.map(i=>i.tasks),[['T-001'],['T-002']]);
});

test('trace: joint observations must be from one operation, independent checks may run separately', async () => {
  const {assess} = await import('../skills/sdd-execute/scripts/evidence.mjs');
  const {obligations} = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const records=['a','b'].map(run=>({run,test:'Cancel',issue:''}));
  const point=values=>({case:'case-cancel',test:'Cancel',...values});
  const logs=new Map([['a',[point({reply:'отменено'})]],['b',[point({providerCalls:0})]]]);
  const item=obligations(compoundSpec,compoundPlan).items[0];
  assert.match(assess(item,records,logs).issue,/не проверен/);
  assert.match(assess(item,[records[0]],new Map([['a',[...logs.get('a'),...logs.get('b')]]])).issue,/не проверен/);
  const separate=obligations(compoundSpec,
    '| Cancel | @case-cancel @expect(reply=отменено) |\n| Provider | @case-cancel @expect(providerCalls=0) |\n'+
    defaultPlan+'Cancel Provider').items[0];
  logs.get('b')[0].test='Provider';
  const independent=[{...records[0],planned:'Cancel'},{...records[1],test:'Provider',planned:'Provider'}];
  assert.equal(assess(separate,independent,logs).issue,'');
  logs.get('a').push(point({providerCalls:1}));
  assert.match(assess(separate,independent,logs).issue,/опровергнут/);
});
test('trace: 18 named variants, 26 links, 6 rules, no task inferred from an unrelated mention', async () => {
  const { obligations } = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const spec = await readFile(sampleSpec,'utf8');
  const plan = `### T-001 — Пакетная отмена
@case-cancel @expect(outcomes=ordered,cancelled=2)
@case-mixed @expect(outcomes=ordered,cancelled=N-10,sent=N-20,scheduled=N-30)
@case-size-ok @expect(replies={различных},cancelled={различных})
@case-size-reject @expect(result=rejected,changes=0)
@case-access @expect(result=rejected,changes=0)
@case-hidden @expect(result=unavailable,second=unchanged,third={результат})
@case-repeat @expect(result=already,changes=0)
@case-interrupted @expect(first=already,second={исход},stored={итог})
@case-lost @expect(result=already,changes=0)
@case-race @expect(first={действие},reply={исход},stored={состояние})
@case-race[действие=отмена] @expect(calls=0)
@case-race[действие=отправка] @expect(calls=1)`;
  const {items} = obligations(spec,plan);
  assert.equal(items.length,18);
  assert.equal(items.flatMap(i=>i.rules).length,26);
  assert.equal(items.filter(i=>i.id==='case-cancel').length,1);
  assert.throws(()=>obligations(spec,plan.split('\n').filter(l=>!l.includes('@case-cancel')).join('\n')), /case-cancel/);
  assert.equal(new Set(items.flatMap(i=>i.rules)).size,6);
  assert.ok(items.some(i=>i.id==='case-race[действие=отмена]'));
  assert.throws(()=>obligations(spec,plan.split('\n').filter(l=>!l.includes('@case-race')).join('\n')), /case-race/);
  assert.throws(()=>obligations(spec, plan+' @case-absent'), /case-absent/);
  assert.throws(()=>obligations(spec, plan+'\n### T-002 — Orphan'), /T-002/);
  assert.throws(()=>obligations(spec,plan.replace('### T-001','### T-001\n### T-001')), /T-001/);
});

test('trace: variant order independent, duplicates and gaps rejected, technical checks supported', async () => {
  const { obligations } = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const first = obligations(raceSpec,racePlan);
  const reorder = raceSpec.replace('| отмена | да |\n| отправка | нет |','| отправка | нет |\n| отмена | да |');
  assert.deepEqual(first, obligations(reorder,racePlan));
  assert.equal(first.items.length,3);
  assert.deepEqual(first.items.find(i=>i.label==='case-race').checks,['RaceTest']);
  assert.ok(first.items.every(i=>i.tasks[0]==='T-001'));
  assert.throws(()=>obligations(raceSpec.replace('отправка','отмена'),racePlan), /отмена/);
  assert.throws(()=>obligations(raceSpec,racePlan.replace('Использовать RaceTest','')), /case-race/);
  assert.throws(()=>obligations(raceSpec.replace('QA-01 |','QA-02 |'), racePlan), /QA-0/);
  assert.throws(()=>obligations(raceSpec.replace('| отправка | нет |','| отправка |'), racePlan),/Examples/);
  assert.equal(obligations('# Рефакторинг',defaultPlan+' @check-compat').items[0].id,'check-compat');
});
test('trace: separate obligations survive outline selection and cannot be dropped',async ()=>{
  const {obligations}=await import('../skills/sdd-execute/scripts/obligations.mjs');
  const spec=raceSpec.replace('Then получен <ответ>', 'Then получен <ответ>\nAnd проверены вызовы');
  const plan=defaultPlan + '\n@case-race @expect(reply={ответ})\n' +
    '@case-race[операция=отмена] @expect(calls=0)\n' +
    '@case-race[операция=отправка] @expect(calls=1)\n';
  const data=obligations(spec,plan);
  assert.deepEqual(data.items.map(x=>x.expected),[{reply:'да',calls:'0'},{reply:'нет',calls:'1'}]);
  // Без @expect проверяются assertions, частичная декларация задаёт только выбранный эффект.
  assert.deepEqual(obligations(compoundSpec,defaultPlan+'@case-cancel').items[0].expected,{});
  assert.deepEqual(obligations(compoundSpec,defaultPlan+'@case-cancel @expect(reply=ок)').items[0].expected,{reply:'ок'});
  for (const invalid of [
    '@case-cancel @expect(x=1,x=2)','@case-cancel @expect(x={bad},y=1)',
    '@case-cancel @expect(x=1,y=2','@case-cancel @expect(x=1,y=2) @expect(y=3)']) {
    assert.throws(()=>obligations(compoundSpec,defaultPlan+invalid));
  }
  assert.throws(()=>obligations(spec,plan.replace('операция=отмена','операция=никто')));
  const split=obligations(raceSpec, defaultPlan+'@case-race[операция=отмена]\n### T-002 — Другое\n@case-race[операция=отправка]');
  assert.deepEqual(split.items.map(i=>i.tasks),[['T-001'],['T-002']]);
  assert.throws(()=>obligations(raceSpec,defaultPlan+'@case-race[операция=отмена]'));
});

test('trace: counterexample, scope, missing and contradictory observations are distinct',async ()=>{
  const {observations,assess}=await import('../skills/sdd-execute/scripts/evidence.mjs');
  const item={id:'case-cancel',expected:{reply:'ok',calls:'0'}};
  const line=(values,test='cancel',id=item.id)=>'# SDD-OBS '+JSON.stringify({case:id,test,...values});
  function run(...lines){
    return assess(item,[{run:'run.1',test:'cancel',issue:''}],new Map([['run.1',observations(lines)]]));
  }
  assert.equal(run(line({reply:'ok',calls:0})).issue,'');
  assert.match(run(line({reply:'ok'})).issue,/не проверен.*calls/);
  assert.match(run(line({reply:'ok',calls:1})).issue,/опровергнут.*calls.*0.*1/);
  assert.match(run(line({reply:'ok',calls:0}),line({calls:1})).issue,/опровергнут/);
  assert.match(run(line({reply:'ok',calls:0},'other')).issue,/не проверен/);
  assert.match(run(line({reply:'ok',calls:0},'cancel','case-other')).issue,/не проверен/);
  assert.match(run(line({reply:'ok',calls:0}),line({calls:0})).issue,/неоднознач/);
  assert.throws(()=>run('SDD-OBS {bad}'));
});
