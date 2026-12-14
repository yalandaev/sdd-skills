import test from 'node:test';
import assert from 'node:assert/strict';
import {parseReview,reviewState,reviewGate,decision} from '../skills/sdd-execute/scripts/reviews.mjs';
import {results,history,unresolved} from '../skills/sdd-execute/scripts/history.mjs';
import {obligations} from '../skills/sdd-execute/scripts/obligations.mjs';
import {assess} from '../skills/sdd-execute/scripts/evidence.mjs';

const basis=obligations('| FT-01 | Заказы |\n```gherkin\n@FT-01 @case-confirm\nScenario: Заказ\nWhen подтверждён\nThen передан\n```',[
  '| Тест | Проверка |','|---|---|',
  '| OrderFlow | @case-confirm @expect(order=confirmed>sent,early=0) |',
  '| Deduplicate | @check-once @expect(calls=1) |',
  '### T-001 — Отправка','OrderFlow, Deduplicate'
].join('\n'));
const key='a'.repeat(64), changed='b'.repeat(64), task='T-001';
const packages=new Map([[task,'review.A01:'+key]]);
const parse=(role,extra={})=>parseReview('```sdd-review\n'+JSON.stringify({
  role,round:1,key:packages.get(role) ?? key,summary:'Проверено',verdict:'pass',findings:[],...extra
})+'\n```','review-'+role+'.md');
const approved=[task,'behavior','integration','tests'].map(role=>parse(role));
const gate=reports=>reviewGate(reviewState(reports),packages,key,basis);
const issue={id:'R-001',severity:'major',case:'case-confirm',where:'file:3',problem:'Ранняя отправка'};
const changes=parse('behavior',{round:2,findings:[issue],verdict:'changes'});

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

test('a unanimous pass cannot erase a gap or a contradiction and a reviewer can veto green facts',()=>{
  assert.equal(decision(true,false,gate(approved)),'блокеров не найдено');
  assert.equal(decision(false,false,gate(approved)),'проверка не завершена');
  assert.equal(decision(false,true,gate(approved)),'требуются исправления');
  assert.equal(decision(true,false,gate([...approved,changes])),'требуются исправления');
  assert.throws(()=>parseReview('```sdd-review\n{"verdict":"changes","verdict":"pass"}\n```','dup'),/Повтор/);
});

test('every lens and task required, incomplete and stale reviews cannot approve',()=>{
  assert.deepEqual(gate(approved).pending,[]);
  for (const omitted of approved) assert.ok(gate(approved.filter(r=>r!==omitted)).pending.length);
  assert.ok(gate([...approved,parse('tests',{round:2,key:changed})]).pending.length);
  assert.ok(gate([...approved,parse('extra-data',{verdict:'incomplete'})]).pending.length);
  assert.ok(gate([...approved,parse('tests',{round:2,findings:[{...issue,severity:'minor'}]})]).deferred.length);
});

test('cannot silently drop, demote or resolve another reviewer’s blocker',()=>{
  const reports=[...approved,changes];
  assert.ok(gate([...reports,parse('behavior',{round:3})]).blocks.length);
  assert.throws(()=>gate([...reports,parse('behavior',{round:3,findings:[{...issue,severity:'minor'}]})]));
  const resolved=[{id:'R-001',status:'fixed',reason:'Устранено, повторили тест'}];
  assert.throws(()=>gate([...reports,parse('tests',{round:2,resolved})]));
  assert.throws(()=>gate([...reports,parse('behavior',{round:3,resolved})]));
  const next=reviewState([...reports,parse('behavior',{round:3,resolved,key:changed})]);
  assert.equal(next.findings.get(issue.id).resolution.status,'fixed');
  assert.ok(!reviewGate(next,packages,changed,basis).blocks.length);
  assert.throws(()=>parse('behavior',{findings:[issue]}));
  assert.throws(()=>parse('behavior',{verdict:'changes'}));
  assert.throws(()=>gate([...reports,changes]));
  assert.throws(()=>parseReview('```sdd-review\n{}\n','bad'));
});

const run=(id,lines,extra={})=>({id,time:'2026-01-01T00:00:0'+id+'Z',tests:results(lines),phase:'check',
  argv:'dotnet test',suite:'auto',env:'dev',cwd:'root',basis:key,currentBasis:true,version:'v2',exit:0,points:[],...extra});

test('history sees omitted failure, changed filters, skips and unstable results, and requires a real repeat',()=>{
  const a=run('1',['Failed A','Passed B'],{exit:1});
  const b=run('2',['Passed A','Skipped B']);
  const c=run('3',['Passed B'],{argv:'dotnet test --filter B'});
  const rows=history([c,b,a],basis);
  assert.match(rows[1].issues.join(' '),/нестабильный/);
  assert.match(rows[1].issues.join(' '),/пропуск/);
  assert.match(rows[2].issues.join(' '),/фильтр.*исчез тест A/);
  const review=[{run:'1',recheck:'3',reason:'Разобрано'},{run:'2',reason:'Проверили B'},{run:'3',reason:'Точечно'}];
  assert.equal(unresolved(rows,review,'v2').length,1);
  review[0].recheck='2';
  assert.deepEqual(unresolved(rows,review,'v2'),[]);
  assert.ok(unresolved(rows,review,'v3').length);
});

test('red and mutation do not mask real failures, missing measurements survive a successful exit',()=>{
  const a=run('1',['not ok 1 - A'],{phase:'red',exit:1});
  const b=run('2',['ok 1 - A'],{phase:'mutation'});
  const c=run('3',['ok 1 - A'],{points:[{case:'case-confirm',test:'A',early:1}]});
  const d=run('4',['ok 1 - A']);
  const rows=history([a,b,c,d],basis);
  assert.equal(rows[0].issues.length,0);
  assert.match(rows[1].issues.join(),/ожидалось/);
  assert.match(rows[2].issues.join(),/early/);
  assert.match(rows[3].issues.join(),/исчезло наблюдение/);
  const analysis=[{run:'3',recheck:'4',reason:'измерили'},{run:'4',reason:'разобрали'}];
  assert.ok(unresolved(rows.slice(2),analysis,'v2').length);
  const good={...d,points:[{case:'case-confirm',test:'A',early:0}]};
  assert.deepEqual(unresolved(history([c,good],basis),analysis,'v2'),[]);
  assert.ok(unresolved(history([c,{...good,env:'other'}],basis),analysis,'v2').length);
  assert.ok(!history([c,{...d,env:'other'}],basis)[1].issues.length);
  const middle=run('3a',['ok 1 - A'],{env:'other'});
  assert.match(history([c,middle,d],basis)[2].issues.join(),/исчезло наблюдение/);
});
