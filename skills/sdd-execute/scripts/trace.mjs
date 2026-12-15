#!/usr/bin/env node
// Сверка на чтение. В памяти только текущая матрица, на диске обычные логи.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {obligations, expand, need} from './obligations.mjs';
import {results, observations, assess} from './evidence.mjs';
import {manifest,blobId} from './inspection.mjs';

const read = file=>fs.readFileSync(file,'utf8');
const directory=path.dirname(fileURLToPath(import.meta.url));
const options={encoding:'utf8',windowsHide:true};
const git=(...args)=>execFileSync('git',args,options).trim();
const bash=process.platform==='win32'?path.join(process.env.ProgramFiles||'C:/Program Files','Git/bin/bash.exe'):'bash';
const script=name=>path.join(directory,name).replaceAll('\\','/');
const snapshot=()=>execFileSync(bash,[script('snapshot.sh')],options);
const members=['repo-root','before.txt','after.txt','result.md','output.log'];

function field(text,key){
  const values=text.split(/\r?\n/).filter(line=>line.startsWith(key+': '));
  need(values.length===1,'Нет однозначного поля '+key);
  return values[0].slice(key.length+2);
}

function regular(file,dir=false){
  const stat=fs.lstatSync(file);
  need(dir?stat.isDirectory():stat.isFile(),'Недопустимый путь '+file);
  return file;
}

function readRuns(state,version,task,algorithm){
  const checks=regular(path.join(state,'checks'),true);
  const root=execFileSync(bash,['-c','. "$1"; repository','trace',script('common.sh')],options).trim();
  const runs=[];
  for(const id of fs.readdirSync(checks)){
    const dir=regular(path.join(checks,id),true);
    const get=name=>read(regular(path.join(dir,name)));
    try {
      const sealed=get('integrity.tsv');
      const headers=members.slice(0,-1);
      const prefix=manifest(dir,headers,algorithm);
      need(get('capture-complete').trim()==='1' && sealed.startsWith(prefix),
        'повреждена запись');
      const meta=get('result.md');
      // Старые логи без назначения доступны для ручной сверки.
      if(!/^phase: /m.test(meta))continue;
      const owner=field(meta,'task');
      if(task && owner!=='all' && task!==owner)continue;
      if(field(meta,'phase')!=='check')continue;
      const before=get('before.txt'),after=get('after.txt');
      if(before!==version && after!==version)continue;
      need(before===after && field(meta,'capture_status')==='recorded' &&
        field(meta,'before_fingerprint')===field(before,'fingerprint') &&
        field(meta,'after_fingerprint')===field(after,'fingerprint'),'проверка изменила версию');
      need(get('repo-root').trim()===root,'другая рабочая копия');
      const raw=fs.readFileSync(regular(path.join(dir,'output.log')));
      need(sealed===prefix+blobId(raw,algorithm)+'\toutput.log\n','повреждён лог');
      const lines=raw.toString('utf8').split(/\r?\n/);
      const time=Date.parse(field(meta,'started_utc'));
      need(Number.isFinite(time),'время запуска');
      runs.push({id,time,owner,suite:field(meta,'suite'),success:field(meta,'exit_code')==='0',
        tests:results(lines),points:observations(lines),dir,sealed});
    }catch(error){throw Error(id+' · '+error.message);}
  }
  return runs;
}

// Повтор заменяет только свой набор. Смена фильтра не закрывает старое падение.
export function check(items,runs,inventory=items){
  const counts=new Map();
  for(const item of inventory)for(const test of item.checks){
    const title=expand(test,item.params);
    counts.set(title,(counts.get(title)||0)+1);
  }

  const issues=[],groups=new Map();
  for(const run of runs){
    const key=JSON.stringify([run.owner,run.suite]);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(run);
  }
  const active=[];
  for(const group of groups.values()){
    group.sort((a,b)=>a.time-b.time);
    const last=group.at(-1);
    if(group.length>1 && group.at(-2).time===last.time)issues.push(last.id+' · неясен порядок повторов');
    if(!last.success)issues.push(last.id+' · команда завершилась ошибкой');
    const names=new Set(group.flatMap(r=>[...r.tests.keys()]));
    for(const name of names){
      const reason=last.tests.get(name)??'исчез при повторе';
      if(reason && (counts.has(name) || reason==='падение' || group.some(r=>r.tests.get(name)==='падение')))issues.push(last.id+' · '+name+' · '+reason);
    }
    active.push(last);
  }
  const byRun=new Map(active.map(r=>[r.id,r.points]));
  let covered=0;
  for(const item of items){
    const records=[],missing=[];
    if(!item.checks.length)missing.push('нужна адресная ручная сверка');
    for(const planned of item.checks){
      const title=expand(planned,item.params);
      for(const run of active){
        if(!run.success || run.owner!=='all' && !item.tasks.includes(run.owner))continue;
        for(const [name,issue] of run.tests){
          if(issue)continue;
          const linked=run.points.some(p=>p.case===item.id && p.test===name);
          if(name===title && (counts.get(title)===1 || linked) ||
             linked && !counts.has(name) && name.startsWith(title+'(') && name.endsWith(')'))
            records.push({run:run.id,test:name,planned});
        }
      }
      if(!records.some(r=>r.planned===planned))missing.push(title);
    }
    const reason=assess(item,records,byRun).issue;
    if(missing.length || reason)issues.push(item.id+' · '+[...missing,reason].filter(Boolean).join(' · '));
    else covered++;
  }
  return {covered,issues};
}

function main(argv){
  const details=argv.includes('--details');
  const [cmd,planArg,task,...rest]=argv.filter(v=>v!=='--details');
  need(['plan','task','check'].includes(cmd) && planArg && !rest.length &&
    (!task || /^T-\d+$/.test(task)) && (cmd!=='task'||task),
    'trace.mjs plan|task|check PLAN [T-001] [--details]');
  const plan=path.resolve(planArg);
  const spec=path.join(path.dirname(plan),'spec.md');
  const basis=obligations(read(spec),read(plan));
  const items=basis.items.filter(i=>!task||i.tasks.includes(task));
  need(items.length,'Задача отсутствует: '+task);
  console.log((task||'План')+' · требований '+new Set(items.flatMap(i=>i.rules)).size+' · обязательств '+items.length);
  if(cmd==='task'){
    const brief=execFileSync(bash,[script('task-brief.sh'),plan.replaceAll('\\','/'),task],options);
    console.log(brief.trim());
  }
  if(details || cmd==='task')for(const i of items)
    console.log(i.rules.join(',')+' '+i.id+' → '+(i.checks.join(', ')||'вручную')+
      (Object.keys(i.expected).length?' '+JSON.stringify(i.expected):''));
  if(cmd!=='check')return;
  const root=fs.realpathSync(git('rev-parse','--show-toplevel'));
  need(fs.realpathSync('.')===root,'Запусти из корня проекта');
  const state=regular(path.join(regular(path.join(root,'.sdd'),true),path.basename(path.dirname(plan))),true);
  need(git('ls-files','--',state)==='','Состояние попало в индекс');
  execFileSync('git',['check-ignore','-q','--',path.relative(root,state)+'/'],options);
  need(read(regular(path.join(state,'plan-path'))).trim()===path.relative(root,plan).split(path.sep).join('/'),
    'Состояние другого плана');
  const version=snapshot();
  need(fs.realpathSync(plan)===plan && fs.realpathSync(spec)===spec,'Проверь ссылки на документы');
  need(git('ls-files','--cached','--others','--exclude-standard','--',plan,spec).split('\n').filter(Boolean).length===2,
    'Документы должны входить в снимок Git');
  need(JSON.stringify(obligations(read(spec),read(plan)))===JSON.stringify(basis),'Изменились требования');
  const gitAlgorithm=git('rev-parse','--show-object-format');
  const runs=readRuns(state,version,task,gitAlgorithm);
  const {covered,issues}=check(items,runs,basis.items);
  for(const r of runs)need(read(regular(path.join(r.dir,'integrity.tsv')))===r.sealed &&
    manifest(r.dir,members,gitAlgorithm)===r.sealed &&
    read(regular(path.join(r.dir,'capture-complete'))).trim()==='1','Запись изменилась '+r.id);
  need(snapshot()===version,'Изменилась версия во время проверки');
  console.log('Подтверждено '+covered+'/'+items.length+' · замечаний '+issues.length);
  for(const issue of issues.slice(0,details?undefined:5))console.log(details?issue:issue.slice(0,220));
  if(!details && issues.length>5)console.log('Остальные '+(issues.length-5)+' · --details');
  if(issues.length)process.exitCode=1;
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  try{main(process.argv.slice(2));}catch(error){console.error(error.message.slice(0,500));process.exitCode=2;}
}
