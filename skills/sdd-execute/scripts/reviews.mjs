import {need} from './obligations.mjs';

const lenses=['behavior','integration','tests'];
const text=value=>typeof value==='string' && value.trim();
const blocker=f=>['critical','major'].includes(f.severity);
const taskRole=role=>/^T-\d+$/.test(role);

function shape(object,fields,file) {
  need(object && typeof object==='object' && !Array.isArray(object) &&
    Object.keys(object).every(k=>fields.includes(k)),'Проверь поля sdd-review · '+file);
}

// Один файл на один проход. Отчёт без находок тоже фиксирует область и ограничения.
export function parseReview(source,file) {
  const blocks=[...source.matchAll(/^```sdd-review[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
  need(blocks.length===1 && source.match(/^```sdd-review/gm)?.length===1,'Нужен один блок sdd-review · '+file);
  // JSON.parse молча оставляет последнее значение повторного поля, включая verdict.
  let fields=0;
  const review=JSON.parse(blocks[0][1],function(name,value) {
    if (name && !Array.isArray(this)) fields++;
    return value;
  });
  need(fields===[...blocks[0][1].matchAll(/"(?:\\.|[^"\\])*"\s*:/g)].length,
    'Повтор или пустое имя поля sdd-review · '+file);
  shape(review,['role','round','key','verdict','summary','findings','resolved','analysis'],file);
  const {role,round,key,verdict,summary,findings,resolved=[],analysis=[]}=review;
  need(text(role) && (taskRole(role) || lenses.includes(role) || /^extra-[a-z0-9-]+$/.test(role)) &&
    Number.isSafeInteger(round) && round>0 && text(key) &&
    (taskRole(role) ? /^review\.[\w-]+:[a-f0-9]{64}$/ : /^[a-f0-9]{64}$/).test(key) &&
    ['pass','changes','incomplete'].includes(verdict) && text(summary) &&
    [findings,resolved,analysis].every(Array.isArray),'Неполное заключение · '+file);
  const ids=new Set();
  for (const f of findings) {
    shape(f,['id','severity','case','task','where','problem','fix'],file);
    need(text(f.id) && /^R-\d+$/.test(f.id) && !ids.has(f.id) &&
      ['critical','major','minor','suggestion'].includes(f.severity) && text(f.problem) && text(f.where) &&
      (f.case===undefined || text(f.case)) && (f.task===undefined || text(f.task) && taskRole(f.task)) &&
      (f.fix===undefined || text(f.fix)) && (!taskRole(role) || !f.task || role===f.task),
      'Некорректная находка · '+file);
    ids.add(f.id);
  }
  need(verdict==='incomplete' || (verdict==='changes')===findings.some(blocker),
    'Вердикт расходится с блокерами · '+file);
  for (const r of resolved) {
    shape(r,['id','reason','status'],file);
    need(text(r.reason) && text(r.id) && !ids.has(r.id) && ['fixed','rejected'].includes(r.status),
      'Проверь решение по замечанию · '+file);
    ids.add(r.id);
  }
  const runs=new Set();
  for (const a of analysis) {
    shape(a,['run','recheck','reason'],file);
    need(role==='tests' && text(a.run) && text(a.reason) && !runs.has(a.run) &&
      (a.recheck===undefined || text(a.recheck)),'Проверь разбор запусков · '+file);
    runs.add(a.run);
  }
  return {...review,file,resolved,analysis};
}

export function reviewState(reports) {
  const latest=new Map(), findings=new Map();
  for (const report of [...reports].sort((a,b)=>a.round-b.round)) {
    const {role,round,key,file}=report;
    need(round===(latest.get(role)?.round ?? 0)+1,'Повтор или пропуск раунда · '+file);
    latest.set(role,report);
    for (const f of report.findings) {
      const prior=findings.get(f.id);
      if (prior) {
        need(prior.role===role && !prior.resolution && (!blocker(prior) || blocker(f)),
          'Нельзя переиспользовать ID или понизить блокер · '+f.id);
      }
      const entries=prior?.entries ?? [];
      entries.push({file,round,key,...f});
      findings.set(f.id,{...f,role,entries});
    }
    for (const r of report.resolved) {
      const prior=findings.get(r.id);
      need(prior?.role===role && !prior.resolution,'Нет открытого замечания этой линзы · '+r.id);
      need(r.status!=='fixed' || prior.entries.at(-1).key!==key,'Для исправления нужна новая версия · '+r.id);
      prior.resolution={...r,file,round,key};
    }
  }
  return {latest,findings};
}

export function reviewGate({latest,findings},packages,key,basis) {
  const tasks=new Set(basis.items.flatMap(item=>item.tasks));
  const pending=[],blocks=[],deferred=[];
  const roles=new Set([...tasks,...lenses,...[...latest.keys()].filter(role=>role.startsWith('extra-'))]);
  for (const role of roles) {
    const report=latest.get(role);
    const expected=taskRole(role) ? packages.get(role) : key;
    if (!expected) pending.push(role+' · нет проверенного пакета');
    if (!report) pending.push(role+' · нет заключения');
    else if (!expected || report.key!==expected) pending.push(role+' · устарело заключение');
    else {
      if (report.verdict==='incomplete') pending.push(role+' · '+report.summary);
      if (report.verdict==='changes') blocks.push(role+' · '+report.summary);
      for (const f of report.findings) {
        const task=f.task ?? (taskRole(role) ? role : null);
        const item=basis.items.find(i=>i.id===f.case);
        if ((f.case && !item) || (task && !(item ? item.tasks.includes(task) : tasks.has(task))))
          pending.push(f.id+' · проверь ссылки на вариант и задачу');
      }
    }
  }
  for (const f of findings.values()) if (!f.resolution)
    (blocker(f) ? blocks : deferred).push(f.id+' · '+f.problem+' · '+f.where);
  return {pending,blocks,deferred,analysis:latest.get('tests')?.key===key ? latest.get('tests').analysis : []};
}

export function decision(ready,contradicted,{blocks,pending}) {
  if (contradicted || blocks.length) return 'требуются исправления';
  if (!ready || pending.length) return 'проверка не завершена';
  return 'блокеров не найдено';
}
