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

const scope=run=>JSON.stringify([run.cwd,run.suite==='auto'
  ? run.argv.replace(/ (?:--filter|--test-name-pattern|-k|--grep|--testPathPattern)(?:=| )(?:\\.|[^ ])+/g,'').trim()
  : run.suite]);

// Не сравниваем по случайному суффиксу mktemp или по времени редактирования отчёта.
export function history(attempts,basis) {
  const groups=new Map();
  const items=new Map(basis.items.map(i=>[i.id,i]));
  const rows=attempts.map(run=>({...run,issues:[],notes:[],failed:new Set(),conflicts:[],scope:scope(run)}))
    .sort((a,b)=>a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  for (const row of rows) {
    const {issues,notes,tests,points,phase,exit}=row;
    const failures=[...tests].filter(([,issue])=>issue==='падение').map(([name])=>name);
    if (phase==='red' || phase==='mutation') {
      if (!exit || !failures.length) issues.push('ожидалось именованное падение');
      else notes.push('ожидаемый отрицательный контроль · '+failures.join(', '));
      continue;
    }
    if (phase==='experiment') {
      notes.push('техническая проба');
      continue;
    }
    if (exit) issues.push('код выхода '+exit);
    for (const [name,issue] of tests) {
      if (!issue) continue;
      issues.push(issue+' · '+name);
      if (issue==='падение') row.failed.add(name);
    }
    if (row.currentBasis) for (const point of points) {
      const expected=items.get(point.case)?.expected;
      if (!expected) { issues.push('неизвестный вариант '+point.case); continue; }
      for (const [key,value] of Object.entries(expected)) {
        if (Object.hasOwn(point,key) && String(point[key])!==value) {
          issues.push(point.case+' · '+point.test+' · '+key+'='+point[key]+' вместо '+value);
          row.failed.add(point.test);
          row.conflicts.push({test:point.test,id:point.case,key,value});
        }
      }
    }
    const group=JSON.stringify([row.scope,row.basis,row.env]);
    const previous=groups.get(group);
    if (previous) {
      const ref=' · после '+previous.id;
      if (row.argv!==previous.argv) issues.push('изменилась команда или фильтр'+ref);
      if (row.env==='unknown') {
        notes.push('неизвестны условия · '+previous.id);
      } else {
        for (const [name,status] of previous.tests) {
          if (!tests.has(name)) issues.push('исчез тест '+name+ref);
          else if (tests.get(name)!==status && row.version===previous.version && row.argv===previous.argv)
            issues.push('нестабильный исход '+name+ref);
        }
        for (const before of previous.points) {
          const keys=Object.keys(items.get(before.case)?.expected ?? {});
          const after=points.filter(p=>p.case===before.case && p.test===before.test);
          for (const k of keys) if (Object.hasOwn(before,k) && !after.some(p=>Object.hasOwn(p,k)))
            issues.push('исчезло наблюдение '+before.case+' · '+before.test+' · '+k+ref);
        }
      }
    }
    groups.set(group,row);
  }
  return rows;
}

export function describe(row) {
  return [row.id,row.time,row.phase,row.env,row.suite,'exit '+row.exit,'тестов '+row.tests.size,
    row.currentBasis ? '' : 'другое основание',row.version,row.argv,...row.notes,
    ...row.issues.map(issue=>'разобрать: '+issue)].filter(Boolean).join(' · ');
}

// Рецензент объясняет отличия. Чтобы списать падение, одного текста недостаточно.
export function unresolved(rows,analysis,version) {
  const pending=[];
  for (const row of rows) {
    if (!row.issues.length) continue;
    const decision=analysis.find(a=>a.run===row.id);
    const next=rows.find(r=>r.id===decision?.recheck);
    if (!decision) pending.push(row.id+' · '+row.issues.join(' · '));
    else if (row.failed.size || row.exit || decision.recheck) {
      if (!next || next.time<=row.time || next.phase!=='check' || next.exit || next.failed.size ||
          next.scope!==row.scope || next.version!==version || !next.currentBasis ||
          (row.env!=='unknown' && next.env!==row.env) ||
          row.conflicts.some(({test,id,key,value})=>!next.points.some(point=>
            point.test===test && point.case===id && Object.hasOwn(point,key) && String(point[key])===value)) ||
          [...row.failed].some(name=>next.tests.get(name)!==''))
        pending.push(row.id+' · нужен более поздний успешный повтор этого набора на общей версии');
    }
  }
  return pending;
}
