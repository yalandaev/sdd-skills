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
  const facts=[],gaps=[],conflicts=[];
  const selected=new Set(records.map(r=>r.run));
  for (const [key,expected] of Object.entries(item.expected)) {
    let count=0;
    for (const run of selected) {
      const seen=new Set();
      for (const point of byRun.get(run)) {
        if (point.case!==item.id || !Object.hasOwn(point,key)) continue;
        const actual=String(point[key]);
        const source=run+' · '+point.test;
        // Противоречие не исчезает при выборе другого теста того же варианта.
        if (actual!==expected) conflicts.push(key+' ожидалось '+expected+', получено '+actual+' ('+source+')');
        if (seen.has(point.test)) gaps.push('неоднозначное наблюдение '+key+' ('+source+')');
        seen.add(point.test);
        if (!records.some(r=>r.run===run && r.test===point.test && !r.issue)) continue;
        count++;
        facts.push(key+'='+actual+' ('+source+')');
      }
    }
    if (!count) gaps.push(key+' ожидалось '+expected);
  }
  const issues=[];
  if (conflicts.length) issues.push('опровергнут · '+conflicts.join(' · '));
  if (gaps.length) issues.push('не проверен · '+gaps.join(' · '));
  return {facts,issue:issues.join(' / ')};
}

// Сигналы для разбора из task.patch и fix.patch. Не выносим вердикт по синтаксису.
export function risks(patch) {
  const flags=new Set();
  let file='?',line=0;
  for (const row of patch.split(/\r?\n/)) {
    line++;
    if (/^(---|\+\+\+) /.test(row)) {
      if (!row.endsWith('/dev/null')) file=row.slice(4).replace(/^[ab]\//,'');
      continue;
    }
    if (!/^[+-]/.test(row)) continue;
    const flag=text=>flags.add(file+' · строка патча '+line+' · '+text);
    if (row.startsWith('-')) {
      if (/\b(assert\w*|expect|should|verify\w*|require|check|fail)\b/i.test(row)) flag('удалена или изменена проверка assertion');
      if (/^\-\s*(?:\||@(?:case|check)-|Scenario|Examples:|test\s*\(|it\s*\(|(?:public |async )*(?:void |def )?test)/i.test(row))
        flag('изменён или удалён пример либо тест');
      if (/@expect|SDD-OBS|\b(Then|And|But|expected)\b/i.test(row)) flag('изменено ожидание или наблюдение');
    } else {
      if (/\b(skip\w*|todo|only|ignore|disabled|explicit|xit|xdescribe|xfail)\b/i.test(row)) flag('пропуск или ограничение набора');
      if (/\b(mock\w*|stub\w*|fake\w*|substitute\w*|spyOn|patch|Moq)\b/i.test(row)) flag('возможная подмена зависимости');
    }
    if (/(--(?:filter|test-name-pattern|test-skip-pattern|exclude|grep)|-k\s|testFilter|testMatch|testPathIgnorePatterns)/i.test(row))
      flag('изменён фильтр запуска');
  }
  return [...flags];
}
