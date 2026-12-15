#!/usr/bin/env node
// Локальная сверка safe. Заключения могут только ограничить результат проверки фактов.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { results, history, describe, unresolved } from './history.mjs';
import { parseReview, reviewState, reviewGate, decision } from './reviews.mjs';
import { obligations, expand, hash, need } from './obligations.mjs';
import { observations, assess, risks } from './evidence.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const options = {encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','pipe']};
const git = (...args) => execFileSync('git',args,options).trim();
const read = file => fs.readFileSync(file,'utf8');
const digest = file => hash(fs.readFileSync(file));
const stat = file => fs.lstatSync(file,{throwIfNoEntry:false});
const serial = value => JSON.stringify(value,null,2) + '\n';

// Все указатели из состояния и отчётов относительны. Ссылки и переходы наружу недопустимы.
function inside(root, rel, directory=false) {
  need(typeof rel==='string' && !/[\\:\x00-\x1f]/.test(rel),'Проверь путь ' + rel);
  let file = root;
  const parts = rel.split('/');
  for (const [i,part] of parts.entries()) {
    need(part && !['.','..','.git'].includes(part.toLowerCase()),'Проверь путь ' + rel);
    file = path.join(file,part);
    const info = stat(file);
    need((directory || i<parts.length-1) ? info?.isDirectory() : info?.isFile(), 'Нет обычного файла или каталога ' + rel);
  }
  return file;
}

function replace(file, content, previous) {
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp,content,{flag:'wx'});
  try {
    if (previous===undefined) {
      // Не заменяем появившийся параллельно файл.
      fs.linkSync(temp,file);
    } else {
      need(stat(file)?.isFile() && read(file)===previous,'Файл изменился параллельно ' + file);
      fs.renameSync(temp,file);
    }
  } finally { if (stat(temp)) fs.unlinkSync(temp); }
}

function inspectState(state, runs, reports, review, packages=false) {
  const installed = path.join(process.env.ProgramFiles || 'C:/Program Files','Git','bin','bash.exe');
  const shell = process.platform==='win32' && fs.existsSync(installed) ? installed : 'bash';
  const native = p => p.replaceAll(path.sep,'/');
  const args = ['--noprofile','--norc',native(path.join(here,'check-state.sh')),native(state)];
  for (const run of runs) args.push('--check',native(inside(state,'checks/'+run+'/result.md')));
  for (const file of reports) args.push('--report',native(file));
  if (review) args.push('--task',review.task,'--review',native(review.file));
  if (packages) args.push('--packages');
  if (typeof packages==='string') args.push('--local','--task',packages);
  if (!packages) args.push('--local');
  return execFileSync(shell,args,options);
}

function collect(root,state,inputs,base) {
  need(/^(?:unborn|[a-f0-9]{40}|[a-f0-9]{64})$/.test(base),'Проверь исходный коммит');
  const planRel=read(inside(state,'plan-path')).trim();
  const specRel=path.posix.join(path.posix.dirname(planRel),'spec.md');
  const plan=inside(root,planRel), spec=inside(root,specRel);
  const files = Object.fromEntries([...new Set([specRel,planRel,...inputs])].sort()
    .map(rel=>[rel,digest(inside(root,rel))]));
  return {format:3, base, files, ...obligations(read(spec),read(plan))};
}

function prepare(root,state,inputs,renew) {
  const dest=path.join(state,'obligations.json');
  const prev = stat(dest) ? read(inside(state,'obligations.json')) : undefined;
  const old=prev===undefined ? null : JSON.parse(prev);
  const base=old?.base ?? (git('rev-parse','--revs-only','HEAD') || 'unborn');
  const basis = collect(root,state,inputs,base);
  const next = serial(basis);
  if (prev!==next) {
    if (prev!==undefined) {
      need(renew,'Основание изменилось. Сравни изменения и после согласования используй renew.');
      for (const before of old.items) {
        const after=basis.items.find(i=>i.id===before.id);
        if (!after) console.error('Убран вариант '+before.id);
        else if (serial(before)!==serial(after)) console.error('Пересмотреть '+before.id+' · '+
          serial(before.expected ?? {}).trim()+' → '+serial(after.expected).trim());
      }
      const archive = path.join(state,'obligations.'+hash(prev)+'.json');
      if (!stat(archive)) replace(archive,prev);
      else need(stat(archive).isFile() && read(archive)===prev,'Конфликт сохранённого основания');
    }
    replace(dest,next,prev);
  }
  return basis;
}

function current(root,state) {
  const original=read(inside(state,'obligations.json'));
  const saved=JSON.parse(original);
  need(saved.format===3,'Сверь прежний перечень и выполни renew с полным набором входов, затем повтори проверки');
  const inputs=Object.keys(saved.files);
  const changed=inputs.filter(rel=>digest(inside(root,rel))!==saved.files[rel]);
  let actual;
  try { actual=collect(root,state,inputs,saved.base); }
  catch(e) { throw new Error([...changed,e.message].join(' · ')); }
  if (original!==serial(actual)) {
    const keys = new Set([...Object.keys(saved.rules),...Object.keys(actual.rules)]);
    const refs = [...keys].filter(k=>saved.rules[k]!==actual.rules[k]);
    const old = new Map(saved.items.map(i=>[i.id,i]));
    for (const item of actual.items) {
      if (item.rules.some(k=>refs.includes(k)) || serial(item)!==serial(old.get(item.id))) refs.push(item.id);
      old.delete(item.id);
    }
    throw new Error('Основание устарело или повреждено. Сверь ' + [...changed,...refs,...old.keys()].join(', '));
  }
  return saved;
}

// Читаем только явно переданные отчёты. Произвольный текст и готовый вердикт не являются фактами.
function facts(file) {
  const blocks = [...read(file).matchAll(/^```sdd-proof[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
  need(blocks.length,'Нет блока sdd-proof в ' + file);
  return blocks.flatMap(m=>{
    const rows=JSON.parse(m[1]);
    need(Array.isArray(rows) && rows.length,'Ожидается непустой список связей в '+file);
    return rows;
  });
}

export function testResult(lines,name) {
  if (/\s#\s*(skip|todo)\b/i.test(name)) return 'пропуск или пометка';
  return results(lines).get(name) ?? 'нет результата';
}

const matchesCheck=(test,name)=>test===name || test.startsWith(name+'(') && test.endsWith(')');

function plannedCheck(item,row,test,plannedNames,aliases) {
  const inferred=item.checks.filter(name=>matchesCheck(test,name));
  const planned=row.planned ?? (inferred.length===1 ? inferred[0] : null);
  if (row.planned!==undefined) {
    need(item.checks.includes(planned),'Нет проверки '+planned+' в плане для '+item.id);
    need(![...plannedNames].some(name=>name!==planned && matchesCheck(test,name)),
      'Тест '+test+' уже соответствует другой проверке плана');
  }
  if (planned) {
    need(!aliases.has(test) || aliases.get(test)===planned,'Один тест назначен разным проверкам: '+test);
    aliases.set(test,planned);
  }
  return planned;
}

function collectFacts(root,state,basis,reports,packages=false) {
  const cases=new Map(basis.items.map(i=>[i.id,[]]));
  const runs=new Map(), seen=new Map(), snapshots=new Map();
  const plannedNames=new Set(basis.items.flatMap(item=>item.checks));
  const aliases=new Map();
  const basisHash=git('hash-object','--no-filters','--',inside(state,'obligations.json'));
  const files=reports.map(rel=>{
    need(rel.startsWith('reports/'),'Нужен путь reports/… относительно STATE');
    return inside(state,rel);
  });
  need(new Set(files).size===files.length,'Повтор отчёта');
  const held=new Map(files.map(file=>[file,digest(file)]));
  for (const file of files) for (const row of facts(file)) {
    const {run,code}=row;
    need(typeof run==='string' && /^[\w.-]+$/.test(run),'Неверный ID прогона');
    need(typeof row.test==='string' && row.test.trim() && !/[\r\n]/.test(row.test),'Нужно имя теста');
    need(typeof code==='string' && code.trim(),'Нет реализации');
    const [source,anchor] = code.split('#',2);
    need(!/^\.sdd\//i.test(source),'Нужен путь к коду');
    const location=inside(root,source);
    if (anchor!==undefined) need(code.split('#').length===2 && anchor.trim() && read(location).includes(anchor),'Нет места реализации '+code);
    const matches=basis.items.filter(i=>i.id===row.case || i.label===row.case);
    need(matches.length,'Неизвестный вариант '+row.case);
    if (!runs.has(run)) {
      const log=inside(state,'checks/'+run+'/output.log');
      const meta=inside(state,'checks/'+run+'/result.md');
      held.set(meta,digest(meta));
      const metadata=read(meta);
      need(optional(metadata,'proof_phase','check')==='check','Контрольный запуск не служит подтверждением · '+run);
      need(field(metadata,'proof_basis')===basisHash,'Устарел запуск '+run+' · другой перечень. Нужна актуальная проверка');
      const before=inside(state,'checks/'+run+'/before.txt');
      held.set(before,digest(before));
      snapshots.set(run,field(read(before),'head')+' · '+field(metadata,'before_fingerprint'));
      held.set(log,digest(log));
      runs.set(run,read(log).split(/\r?\n/));
    }
    for (const item of matches) {
      const task=row.task ?? (item.tasks.length===1 ? item.tasks[0] : null);
      need(item.tasks.includes(task),'Проверь задачу '+task+' для '+item.id);
      const test=expand(row.test,item.params);
      const planned=plannedCheck(item,row,test,plannedNames,aliases);
      const key=JSON.stringify([item.label,test]);
      need(!seen.has(key) || seen.get(key)===item.id,'Один результат назначен разным вариантам '+item.label);
      seen.set(key,item.id);
      const log=runs.get(run);
      let issue=testResult(log,test);
      need(!row.facts || Array.isArray(row.facts),'Нужен массив facts');
      const observations=(row.facts ?? []).map(fact=>{
        need(typeof fact==='string' && fact.trim(),'Пустое наблюдение');
        const text=expand(fact,item.params);
        if (log.includes(text)) return text;
        if (!issue) issue='нет наблюдения';
        return 'не найдено '+text;
      });
      if (!issue && item.checks.length && !planned) issue='нет связи с проверкой плана · '+test;
      cases.get(item.id).push({task,code,run,test,planned,observations,issue,report:path.relative(state,file).split(path.sep).join('/')});
    }
  }
  const inspection=inspectState(state,runs.keys(),files,null,packages);
  for (const [file,original] of held) need(digest(file)===original,'Изменилось свидетельство '+file);
  const byRun=new Map([...runs].map(([run,lines])=>[run,observations(lines)]));
  for (const item of basis.items) {
    const records=cases.get(item.id);
    if (!records.length) continue;
    for (const record of records) {
      if (!record.planned || matchesCheck(record.test,record.planned)) continue;
      // Переименование не должно скрывать результат под исходным именем.
      for (const [run,log] of runs) {
        const status=testResult(log,record.planned);
        if (status==='нет результата') continue;
        const original=record.planned+' · '+(status || 'есть отдельный результат')+' ('+run+')';
        record.issue=[record.issue,original].filter(Boolean).join(' · ');
      }
    }
    const result=assess(item,records,byRun);
    for (const {record,text} of result.facts) record.observations.push(text);
    if (result.issue) records[0].issue=[records[0].issue,result.issue].filter(Boolean).join(' · ');
  }
  return {cases,snapshots,inspection,held};
}

// Список кандидатов для обратного прохода. Включает и старые незакоммиченные правки.
// Существенность отличия и принадлежность задаче устанавливает рецензент.
function unlinked(root,basis,cases) {
  const linked=new Set(Object.keys(basis.files));
  for (const records of cases.values()) for (const record of records) linked.add(record.code.split('#')[0]);
  const names=(...args)=>execFileSync('git',['-C',root,...args,'-z','--','.',':(top,exclude).sdd'],options)
    .split('\0').filter(Boolean);
  const files=basis.base==='unborn' ? names('ls-files','--cached') :
    names('diff','--no-ext-diff','--no-renames','--name-only',basis.base);
  return [...new Set([...files,...names('ls-files','--others','--exclude-standard')])]
    .filter(file=>!linked.has(file)).sort();
}

function view(basis,cases,query,files,snapshots) {
  const rows=[];
  const cell=text=>String(text).replaceAll('|','\\|').replace(/[\r\n]/g,' ');
  let complete=0,links=0;
  for (const item of basis.items) {
    const records=cases.get(item.id);
    const missing=item.tasks.filter(task=>!records.some(r=>r.task===task));
    const omitted=item.checks.filter(check=>!records.some(r=>r.planned===check));
    const ready=!missing.length && !omitted.length && records.every(r=>!r.issue);
    if (ready) complete++;
    links+=item.rules.length;
    const entries=[...records,...missing.map(task=>({task,issue:'нет результата'})),
      ...omitted.map(check=>({task:'—',issue:'нет результата для проверки '+check}))];
    const planned=[...item.checks,...Object.entries(item.expected).map(([k,v])=>k+'='+v)];
    const group=entries.map(r=>[item.rules.join(', ')||'Решение',item.id,r.task,planned.join(' · ')||'—',r.code||'—',
      r.run ? [r.run,r.planned && r.planned!==r.test ? r.planned+' → '+r.test : r.test,...r.observations,r.report].join(' · ') : '—',
      r.issue || (ready ? 'к ревью' : 'вариант требует проверки')]);
    if (!query || group.some(values=>values.some(v=>v.toLowerCase().includes(query.toLowerCase()))))
      for (const values of group) rows.push('| '+values.map(cell).join(' | ')+' |');
  }
  const extra=files.filter(f=>!query || f.toLowerCase().includes(query.toLowerCase()));
  need(rows.length || extra.length,'Нет связей по этому запросу');
  return {
    ready:complete===basis.items.length,
    text:['# Проверки текущего изменения','',
      'Основание '+hash(serial(basis)),'',
      'Во всём изменении к ревью '+complete+' из '+basis.items.length+' обязательств. Связей с FT/QA — '+links+'.',
      'Достаточность фактов, согласования и решение о готовности проверяются отдельно.','',
      ...[...new Set(snapshots.values())].map(v=>'Проверенная версия и снимок · '+v),'',
      '| Требования | Вариант | Задачи | По плану | Код | Запуск, тест и наблюдения | Сверка |',
      '|---|---|---|---|---|---|---|', ...rows,'',
      ...(extra.length ? ['Сверить по diff файлы без прямой ссылки на реализацию (включая тесты и прежние правки)',
        ...extra.map(f=>'- '+cell(f)),''] : [])].join('\n')
  };
}

function field(text,key) {
  const values=text.split(/\r?\n/).filter(v=>v.startsWith(key+': '));
  need(values.length===1 && values[0].length>key.length+2,'Нет однозначного поля '+key);
  return values[0].slice(key.length+2);
}

function optional(text,key,fallback) {
  return text.split(/\r?\n/).some(line=>line.startsWith(key+':')) ? field(text,key) : fallback;
}

// Исторические результаты можно сопоставлять, но ими нельзя закрывать текущую задачу.
// Проверяем копию байтов, с которой будем работать, по манифесту capture-check.
function historical(state,run) {
  need(/^[\w.-]+$/.test(run),'Неверный ID прогона');
  const dir=inside(state,'checks/'+run,true);
  const names=['repo-root','before.txt','after.txt','result.md','output.log'];
  const manifest=read(inside(dir,'integrity.tsv')).trimEnd();
  const data={};
  const actual=names.map(name=>{
    const bytes=fs.readFileSync(inside(dir,name));
    data[name]=bytes.toString('utf8');
    const blob=createHash(manifest.indexOf('\t')===64 ? 'sha256' : 'sha1')
      .update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    return blob+'\t'+name;
  });
  need(read(inside(dir,'capture-complete')).trim()==='1' && actual.join('\n')===manifest,
    'Повреждено свидетельство '+run);
  const meta=data['result.md'];
  need(field(meta,'capture_status')==='recorded' && data['before.txt']===data['after.txt'] &&
    field(data['before.txt'],'fingerprint')===field(meta,'before_fingerprint') &&
    field(meta,'before_fingerprint')===field(meta,'after_fingerprint'),'Неустойчивый снимок '+run);
  const log=data['output.log'].split(/\r?\n/);
  const argv=meta.split('```bash\n')[1]?.split('\n')[0];
  need(argv,'Нет команды запуска '+run);
  return {meta,log,argv,root:data['repo-root'],points:observations(log),seal:hash(manifest),
    version:field(data['before.txt'],'head')+' · '+field(meta,'before_fingerprint')};
}

function compare(state,basis,oldRun,newRun) {
  need(oldRun!==newRun,'Для сравнения нужны два разных прогона');
  const a=historical(state,oldRun), b=historical(state,newRun);
  const currentBasis=git('hash-object','--no-filters','--',inside(state,'obligations.json'));
  const reasons=[],delta=[];
  if (a.argv!==b.argv) reasons.push('изменена команда или фильтр запуска');
  if (a.root!==b.root || field(a.meta,'cwd')!==field(b.meta,'cwd')) reasons.push('различаются рабочие каталоги');
  if ([a,b].some(r=>field(r.meta,'proof_basis')!==currentBasis)) reasons.push('другие ожидания');
  const env=field(a.meta,'proof_env');
  if (env==='unknown' || env!==field(b.meta,'proof_env')) reasons.push('разные или неизвестные условия');
  for (const [run,data] of [[oldRun,a],[newRun,b]]) {
    if (field(data.meta,'exit_code')!=='0') delta.push('Отрицательный результат '+run);
  }
  if (reasons.length) return ['Несопоставимые запуски · '+reasons.join(' · '),...delta];
  let compared=0;
  for (const item of basis.items) {
    const keys=Object.keys(item.expected);
    if (!keys.length) continue;
    const tests=new Set([...a.points,...b.points].filter(p=>p.case===item.id).map(p=>p.test));
    if (!tests.size) delta.push(item.id+' · нет измерений ни в одном прогоне');
    for (const test of tests) {
      const prefix=item.id+' · '+test+' · ';
      const results=[a,b].map(r=>testResult(r.log,test));
      if (results.some(Boolean)) delta.push(prefix+results.map(x=>x||'успех').join(' → '));
      const points=[a,b].map(r=>r.points.filter(p=>p.case===item.id && p.test===test));
      for (const key of keys) {
        const pair=points.map(group=>group.filter(p=>Object.hasOwn(p,key)).map(p=>String(p[key])));
        if (pair.every(x=>!x.length)) continue;
        compared++;
        if (pair.some(x=>x.length!==1) || pair[0][0]!==pair[1][0] || pair[1][0]!==item.expected[key])
          delta.push(prefix+key+' · '+pair.map(x=>x.join(', ')||'нет данных').join(' → ')+' · ожидалось '+item.expected[key]);
      }
    }
    if (tests.size) for (const key of keys) {
      if (![...a.points,...b.points].some(p=>p.case===item.id && Object.hasOwn(p,key)))
        delta.push(item.id+' · нет обоих наблюдений '+key);
    }
  }
  if (!compared) delta.push('Нет сопоставимых наблюдений');
  return delta;
}

// Читаем только штатные патчи, включая изменения между попытками и staged-only.
function audit(state,task,version) {
  need(/^T-\d+$/.test(task) && /^review\.[\w-]+$/.test(version),'Нужны T-001 и имя каталога review.…');
  const dir=inside(state,'tasks/'+task+'/'+version,true);
  const file=inside(dir,'review.diff');
  inspectState(state,[],[],{task,file});
  const names=['task.patch','index.patch'];
  if (read(inside(dir,'previous-package')).trim()!=='none') names.push('fix.patch','fix-index.patch');
  const findings=names.flatMap(name=>risks(read(inside(dir,name))).map(flag=>name+' · '+flag));
  if (!findings.length) console.log('Явных признаков не найдено. Проверь смысл изменений по diff.');
  else console.log(findings.join('\n'));
}

function allAttempts(state,inspection) {
  const basis=git('hash-object','--no-filters','--',inside(state,'obligations.json'));
  const root=field(inspection,'basis_root');
  const runs=[], errors=[];
  if(stat(path.join(state,'interrupted'))){
    for(const id of fs.readdirSync(inside(state,'interrupted',true)))
      console.error('Прервано, не зачтено · interrupted/'+id);
  }
  for (const id of fs.readdirSync(inside(state,'checks',true)).sort()) {
    try {
      const {meta,log,root:owner,...data}=historical(state,id);
      need(owner.trim()===root,'Другая рабочая копия');
      const original=optional(meta,'proof_basis','legacy');
      runs.push({...data,id,tests:results(log),time:field(meta,'started_utc'),cwd:field(meta,'cwd'),
        basis:original,currentBasis:original===basis,exit:Number(field(meta,'exit_code')),
        phase:optional(meta,'proof_phase','check'),suite:optional(meta,'proof_suite','auto'),
        env:optional(meta,'proof_env','unknown')});
    } catch (e) { errors.push(id+' · '+e.message); }
  }
  return {runs,errors};
}

function reviewFiles(state) {
  const reports=[], workers=[];
  function scan(dir) {
    for (const entry of fs.readdirSync(inside(state,dir,true),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const file=dir+'/'+entry.name;
      need(!entry.isSymbolicLink(),'Ссылка в reports · '+file);
      if (entry.isDirectory()) { scan(file); continue; }
      if (!/\.md$/i.test(file)) continue;
      const source=read(inside(state,file));
      if (/^review-(?:T-\d+|behavior|integration|tests|extra-[\w-]+)-\d+\.md$/i.test(entry.name) ||
          /^```sdd-review/m.test(source))
        reports.push({...parseReview(source,file),digest:hash(source)});
      if (/^```sdd-proof/m.test(source)) workers.push(file);
    }
  }
  scan('reports');
  return {reports,workers};
}

function packageKeys(state,basis,inspection) {
  const packages=new Map();
  for (const [,task,version] of inspection.matchAll(/^package: (T-\d+) (review\.\w+)\r?$/gm)) {
    const dir=inside(state,'tasks/'+task+'/'+version,true);
    const seal=digest(inside(dir,'integrity.tsv'));
    packages.set(task,version+':'+hash(serial([basis,task,version,seal])));
  }
  return packages;
}

// В контекст допускаем прежние отчёты как указатели. В итоговую сверку они не попадают.
function explain(root,state,basis,id,files,review,rows,packages) {
  const f=review.findings.get(id);
  need(f,'Нет находки '+id);
  const task=f.task ?? (f.role.startsWith('T-') ? f.role : undefined);
  const items=basis.items.filter(i=>f.case ? i.id===f.case : task && i.tasks.includes(task));
  const tasks=new Set(task ? [task] : items.flatMap(i=>i.tasks));
  const labels=new Set(items.flatMap(i=>[i.id,i.label]));
  const tests=new Set(items.flatMap(i=>i.checks)), runs=new Set();
  const spec=path.posix.join(path.posix.dirname(read(inside(state,'plan-path')).trim()),'spec.md');
  const specText=read(inside(root,spec)).split(/\r?\n/);
  console.log(serial(f),'План · '+read(inside(state,'plan-path')).trim(),'Основание · '+hash(serial(basis)));
  if (!items.length) console.log('Нет точной связи с текущим перечнем. Сверь область находки и прежнюю версию.');
  for (const rule of new Set(items.flatMap(item=>item.rules)))
    console.log(specText.find(line=>line.includes('|') && line.includes(rule)) ?? rule);
  for (const item of items) console.log(serial(item));
  for (const t of tasks) {
    const version=packages.get(t)?.split(':')[0];
    if (!version) { console.log(t+' · нет пакета'); continue; }
    const dir='tasks/'+t+'/'+version+'/';
    console.log(dir+'review.diff',read(inside(state,dir+'brief.md')));
    if (read(inside(state,dir+'previous-package')).trim()!=='none') console.log(dir+'fix.patch',dir+'fix-index.patch');
  }
  for (const file of files) for (const link of facts(inside(state,file))) {
    if (!labels.has(link.case) && link.code!==f.where) continue;
    console.log('Указатель из '+file+' · '+JSON.stringify(link));
    runs.add(link.run);
    for (const item of items) if ([item.id,item.label].includes(link.case)) tests.add(expand(link.test,item.params));
  }
  for (const row of rows) {
    const relevant=[...row.tests].filter(([name])=>[...tests].some(t=>matchesCheck(name,t)));
    if (!runs.has(row.id) && !relevant.length && !row.points.some(p=>labels.has(p.case))) continue;
    console.log('checks/'+row.id+'/result.md · '+describe(row));
    for (const [name,status] of relevant) console.log(name+' · '+(status || 'успех'));
    for (const point of row.points) if (labels.has(point.case)) console.log(JSON.stringify(point));
    runs.delete(row.id);
  }
  for (const run of runs) console.log('Нет целого результата · '+run);
}

function reviewCommand(cmd,root,state,basis,args) {
  const taskKey=cmd==='review-key' && args.length===1 && /^T-\d+$/.test(args[0]);
  const final=cmd==='finalize' || cmd==='review-key' && !taskKey;
  const id=cmd==='explain' ? args.shift() : undefined;
  need(cmd!=='history' || !args.length,'history STATE читает все попытки');
  const selected=final || cmd==='explain' && args.length;
  const data=selected ? collectFacts(root,state,basis,args,true) :
    {inspection:inspectState(state,[],[],null,taskKey?args[0]:cmd!=='history')};
  const {inspection,cases,snapshots}=data;
  const version=field(inspection,'basis_head')+' · '+field(inspection,'basis_fingerprint');
  const packages=packageKeys(state,basis,inspection);
  if (taskKey) {
    need(packages.has(args[0]),'Нет проверенного пакета '+args[0]);
    const dir=inside(state,'tasks/'+args[0]+'/'+packages.get(args[0]).split(':')[0],true);
    need(version===read(inside(dir,'head')).trim()+' · '+read(inside(dir,'fingerprint')).trim() &&
      digest(inside(dir,'plan.md'))===basis.files[read(inside(state,'plan-path')).trim()],
      'Пакет задачи устарел. Перед ревью собери новый пакет');
    const again=inspectState(state,[],[],null,args[0]);
    need(again===inspection && packageKeys(state,basis,again).get(args[0])===packages.get(args[0]) &&
      serial(current(root,state))===serial(basis),'Изменились основания '+args[0]);
    return console.log(packages.get(args[0]));
  }
  const {runs,errors}=allAttempts(state,inspection);
  const rows=history(runs,basis);
  if (cmd==='history' || cmd==='explain') {
    for (const error of errors) console.error(error);
    if (errors.length) process.exitCode=2;
    if (cmd==='history') {
      console.log(rows.map(describe).join('\n') || 'Нет записанных попыток');
      if (!errors.length && rows.some(r=>r.issues.length)) process.exitCode=1;
      return;
    }
  }
  need(!final || !errors.length,errors.join('\n'));
  const {reports,workers}=reviewFiles(state);
  const review=reviewState(reports);
  if (cmd==='explain') {
    console.log('Сейчас · '+version);
    explain(root,state,basis,id,workers,review,rows,packages);
    if (!selected) return;
    const match=review.findings.get(id);
    const query=match.case || match.task || (match.role.startsWith('T-') ? match.role : null);
    return console.log(view(basis,cases,query,[],snapshots).text);
  }
  // Одно основание для всех финальных линз. Их собственные ответы в ключ не входят.
  const key=hash(serial([basis,version,[...packages],reports.filter(r=>r.role.startsWith('T-')).map(r=>r.digest),
    args.map(rel=>[rel,data.held.get(inside(state,rel))]),runs.map(r=>[r.id,r.seal])]));
  need(serial(current(root,state))===serial(basis),'Изменилось основание');
  const fresh=collectFacts(root,state,basis,args,true);
  need(fresh.inspection===inspection && serial([...packageKeys(state,basis,fresh.inspection)])===serial([...packages]) &&
    serial([...fresh.held])===serial([...data.held]) && serial(reviewFiles(state).reports)===serial(reports) &&
    serial(allAttempts(state,inspection))===serial({runs,errors}),'Изменились основания общей проверки');
  if (cmd==='review-key') return console.log(key);
  const result=view(basis,cases,null,unlinked(root,basis,cases),snapshots);
  const {blocks,pending,deferred,analysis}=reviewGate(review,packages,key,basis);
  pending.push(...unresolved(rows,analysis,version));
  if (!result.ready) pending.push('не подтверждены все обязательства');
  const contradicted=[...cases.values()].flat().some(r=>r.issue.includes('опровергнут'));
  const verdict=decision(result.ready,contradicted,{blocks,pending});
  console.log(result.text,'\nКлюч ревью · '+key);
  for (const reason of blocks) console.log('Блокер · '+reason);
  for (const reason of pending) console.log('Не проверено · '+reason);
  for (const reason of deferred) console.log('Отложено · '+reason);
  console.log('Итог · '+verdict);
  if (verdict!=='блокеров не найдено') process.exitCode=1;
}

// Восстановление не публикует оценку готовности и не меняет прежние материалы.
function resume(root,state){
  const basis=current(root,state);
  const inspection=inspectState(state,[],[],null,true);
  const packages=packageKeys(state,basis,inspection);
  const {reports}=reviewFiles(state);
  const {latest,findings}=reviewState(reports);
  const {errors}=allAttempts(state,inspection);
  const blockers=[...findings.values()].filter(f=>!f.resolution && ['critical','major'].includes(f.severity));
  const confirmed=[];
  for(const [task,key] of packages){
    const report=latest.get(task);
    if(report?.key===key && report.verdict==='pass' &&
        !blockers.some(f=>(f.task??f.role)===task))confirmed.push(task);
  }
  const missing=errors.map(message=>message.split(' · ')[0]);
  need(serial(current(root,state))===serial(basis),'Изменилось основание при восстановлении');
  console.log(serial({confirmed,missing,errors,blockers,migrations:0}));
  if(errors.length || blockers.length)process.exitCode=1;
}

function main([cmd,arg,...args]) {
  if (cmd==='plan') {
    need(arg && args.length===1,'plan SPEC PLAN');
    console.log(serial(obligations(read(arg),read(args[0]))));
    return;
  }
  const usage='proof.mjs plan SPEC PLAN | prepare|renew STATE [INPUT...] | check|build|finalize STATE [reports/FILE...] | show|explain STATE QUERY [reports/FILE...] | audit STATE TASK review.ID | compare STATE OLD_RUN NEW_RUN | resume STATE | history STATE | review-key STATE [T-001 | reports/FILE...]';
  if (!cmd || cmd==='--help') return console.log(usage);
  need(arg && ['prepare','renew','check','build','show','audit','compare','verify-inputs',
    'history','resume','review-key','finalize','explain'].includes(cmd),usage);
  const root=fs.realpathSync(git('rev-parse','--show-toplevel'));
  const name=path.basename(arg);
  const state=inside(root,'.sdd/'+name,true);
  need(fs.realpathSync(arg)===fs.realpathSync(state) && name!=='local','Нужен STATE этой рабочей копии');
  need(read(inside(state,'sdd-mode')).trim()==='safe','Помощник только для safe');
  if(cmd==='resume'){
    need(!args.length,usage);
    return resume(root,state);
  }
  if (cmd==='verify-inputs') {
    need(!args.length,usage);
    current(root,state);
    return;
  }
  if (cmd==='audit' || cmd==='compare') {
    need(args.length===2,usage);
    if (cmd==='audit') return audit(state,...args);
    inspectState(state,[],[]);
    const basis=current(root,state);
    const changes=compare(state,basis,...args);
    need(serial(current(root,state))===serial(basis),'Изменилось основание');
    console.log(args.join(' → '),changes.length ? changes.join('\n') : 'Заявленные наблюдения совпадают');
    if (changes.length) process.exitCode=1;
    return;
  }
  const preparing=['prepare','renew'].includes(cmd);
  const writing=preparing || cmd==='build';
  if (writing) {
    const paths=['trace.md','obligations.json'].map(f=>'.sdd/'+name+'/'+f);
    const ignored=execFileSync('git',['check-ignore','-z','--stdin'],{
      ...options,cwd:root,stdio:'pipe',input:paths.join('\0')+'\0'
    });
    need(ignored===paths.join('\0')+'\0','Файлы состояния видны Git');
  }
  if (preparing) {
    inspectState(state,[],[]);
    const extra=args.map(v=>path.relative(root,path.resolve(v)).split(path.sep).join('/'));
    const basis=prepare(root,state,extra,cmd==='renew');
    console.log('Обязательств: '+basis.items.length+' · '+hash(serial(basis)));
    return;
  }
  if (['history','review-key','finalize','explain'].includes(cmd))
    return reviewCommand(cmd,root,state,current(root,state),args);
  const query=cmd==='show' ? args.shift() : null;
  need(cmd!=='show' || query,usage);
  const basis=current(root,state);
  const {cases,snapshots}=collectFacts(root,state,basis,args);
  need(serial(current(root,state))===serial(basis),'Изменилось основание');
  const result=view(basis,cases,query,unlinked(root,basis,cases),snapshots);
  if (cmd==='build') {
    const dest=path.join(state,'trace.md');
    const previous=stat(dest) ? read(inside(state,'trace.md')) : undefined;
    const marked=text=>'<!-- sdd-proof-v1 '+hash(text)+' -->\n'+text;
    if (previous!==undefined) need(previous===marked(previous.slice(previous.indexOf('\n')+1)),
      'Ручной или изменённый trace.md, не перезаписываю');
    if (previous!==marked(result.text)) replace(dest,marked(result.text),previous);
  }
  process.stdout.write(result.text);
  if (!result.ready) process.exitCode=1;
}
try { if (process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) main(process.argv.slice(2)); }
catch(error) {
  console.error('Ошибка: '+(error.stderr?.trim() || error.message));
  process.exitCode=2;
}
