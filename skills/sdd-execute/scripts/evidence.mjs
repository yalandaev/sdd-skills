// Сведения из первичного лога. Состав обязательных полей задаёт согласованный план.
import {need} from './obligations.mjs';

export function observations(lines) {
  const result=[];
  for (const raw of lines) {
    const matched=raw.trim().match(/^(?:#\s*)?SDD-OBS\s+(.+)$/);
    if (!matched) continue;
    const value=JSON.parse(matched[1]);
    need(value && ['test','case'].every(k=>typeof value[k]==='string' && value[k].trim()),
      'Для наблюдения нужны имя теста и точный ID варианта');
    // Плоский объект со скалярными значениями, без потери повторных ключей при JSON.parse.
    const keys=[...matched[1].matchAll(/"(?:\\.|[^"\\])*"\s*:/g)];
    need(keys.length===Object.keys(value).length,'Повтор поля наблюдения');
    for (const [k,v] of Object.entries(value)) {
      need(/^[\p{L}][\p{L}\d_.-]*$/u.test(k) &&
        (typeof v==='string' && v.trim() && !/[\r\n]/.test(v) || typeof v==='boolean' || Number.isFinite(v)),
        'Ожидается непустое скалярное наблюдение '+k);
    }
    result.push(value);
  }
  return result;
}

export function assess(item,records,byRun) {
  const facts=[],gaps=[],conflicts=[],points=[];
  const keys=Object.keys(item.expected);
  for (const run of new Set(records.map(r=>r.run))) {
    const seen=new Set();
    for (const point of byRun.get(run)) {
      if (point.case!==item.id) continue;
      const source=run+' · '+point.test;
      const record=records.find(r=>r.run===run && r.test===point.test && !r.issue);
      if (record) points.push({point,record});
      for (const key of keys) {
        if (!Object.hasOwn(point,key)) continue;
        const actual=String(point[key]);
        // Противоречие не исчезает при выборе другого теста того же варианта.
        if (actual!==item.expected[key]) conflicts.push(key+' ожидалось '+item.expected[key]+', получено '+actual+' ('+source+')');
        const id=JSON.stringify([point.test,key]);
        if (seen.has(id)) gaps.push('неоднозначное наблюдение '+key+' ('+source+')');
        seen.add(id);
        if (record) facts.push({record,text:key+'='+actual+' ('+source+')'});
      }
    }
  }
  for (const {check,fields} of item.groups ?? [{fields:keys}]) {
    if (!fields.length) continue;
    const eligible=points.filter(({record})=>!check || record.planned===check);
    if (eligible.some(({point})=>fields.every(k=>Object.hasOwn(point,k)))) continue;
    const missing=fields.filter(k=>!eligible.some(({point})=>Object.hasOwn(point,k)));
    if (missing.length) gaps.push(...missing.map(k=>k+' ожидалось '+item.expected[k]));
    else gaps.push('нет совместного наблюдения для одной операции · '+fields.join(', '));
  }
  const issues=[];
  if (conflicts.length) issues.push('опровергнут · '+conflicts.join(' · '));
  if (gaps.length) issues.push('не проверен · '+gaps.join(' · '));
  return {facts,issue:issues.join(' / ')};
}

// Общий разбор первичных результатов для выбранных проверок и всей истории.
// Достаточно именованного TAP или обычного вывода dotnet test с подробностями.
// Сохраняем регистр и параметры имени. Только у dotnet отсекаем длительность.
const tap=/^(not ok|ok)(?: +[0-9]+)?(?: +-)? +(.+?)(?: +(#.*))?$/;
const dotnet=/^(Passed|Failed|Skipped|Пройден|Пропущен|Не пройден) +(.+?)(?: +\[(?:< *)?\d+(?:[.,]\d+)? *(?:ms|s|m|h|мс|с|мин|ч)(?: +\d+ *(?:ms|s|m|мс|с|мин))*\])?$/;

export function results(lines) {
  const tests=new Map();
  for (const raw of lines) {
    const line=raw.trim();
    const match=line.match(tap) || line.match(dotnet);
    if (!match) continue;
    const [,status,name,note]=match;
    const issue=note || /^(Skipped|Пропущен)$/.test(status) ? 'пропуск или пометка' :
      /^(ok|Passed|Пройден)$/.test(status) ? '' : 'падение';
    tests.set(name,tests.has(name) ? 'неоднозначный результат' : issue);
  }
  return tests;
}
