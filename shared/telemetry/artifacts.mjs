import fs from 'node:fs';
import path from 'node:path';
import {hash,localFile,textFile,regular} from './storage.mjs';
import {obligations} from '../../skills/sdd-execute/scripts/obligations.mjs';
import {verdict} from './events.mjs';

function listing(p){
  return p&&regular(p,true)?fs.readdirSync(p):[];
}
const field=(s,k)=>s.match(new RegExp('^'+k+': (.+)$','m'))?.[1]?.trim();
const measure=(s,re)=>s==null?null:(s.match(re)||[]).length;
function scale(root,change,task){
  const read=(...names)=>textFile(localFile(root,...names));
  const spec=read('docs','sdd',change,'spec.md'),plan=read('docs','sdd',change,'plan.md');
  let requirements=null,count=null;
  if(spec&&plan)try{
    const b=obligations(spec,plan);
    const items=b.items.filter(x=>!task||x.tasks.includes(task));
    requirements=task?new Set(items.flatMap(x=>x.rules)).size:Object.keys(b.rules).length;
    count=items.length;
  }catch{/* An unfinished document has no reliable denominator. */}
  const base=['.sdd',change,'tasks',task];
  const pkg=task&&read(...base,'last-review')?.trim();
  const patch=pkg&&/^review\.[\w-]+$/.test(pkg)?read(...base,pkg,'task.patch'):undefined;
  const head=task&&read(...base,'baseline','head')?.trim();
  return {requirements,obligations:count,scenarios:task?null:measure(spec,/^\s*(Scenario(?: Outline)?|Сценарий|Структура сценария):/gm),
    files:measure(patch,/^diff --git /gm),added:measure(patch,/^\+(?!\+\+ )/gm),removed:measure(patch,/^-(?!-- )/gm),
    tests_added:measure(patch,/^\+\s*(?:\[(?:Test|Fact|Theory)\]|(?:it|test)\(|def test_|@Test\b)/gm),
    base:head?hash(head):null,plan:plan?hash(plan):null};
}
function checks(root,change){
  const out=[],seen=new Set();
  for(const name of listing(localFile(root,'.sdd',change,'checks'))){
    const read=file=>textFile(localFile(root,'.sdd',change,'checks',name,file));
    if(read('capture-complete')?.trim()!=='1')continue;
    const s=read('result.md');
    if(!s||field(s,'capture_status')!=='recorded')continue;
    const phase=field(s,'phase'),task=field(s,'task'),at=Date.parse(field(s,'started_utc'));
    if(!Number.isFinite(at))continue;
    const suite=field(s,'suite'),ms=Number(field(s,'duration_ms'));
    const key=hash([task,phase,suite,field(s,'before_fingerprint'),s.split('\x60\x60\x60bash')[1]].join('|'));
    const coverage=field(s,'coverage_percent')??read('output.log')?.match(/^\s*(?:All files\s*\|(?:[^|]*\|){3}\s*|(?:Lines|Line coverage|Покрытие строк)\s*:\s*)(\d+(?:\.\d+)?)\s*(?:%|\|)/im)?.[1];
    out.push({at,task,phase,failed:field(s,'exit_code')!=='0',ms:Number.isFinite(ms)?ms:null,key,
      full:/^(full|all)$/i.test(suite),coverage});
  }
  for(const e of out.sort((a,b)=>a.at-b.at)){e.repeat=seen.has(e.key);seen.add(e.key)}
  return out;
}
function status(s,id){
  const lines=s.split(/\r?\n/).filter(l=>new RegExp('(?:^|[^A-Za-z0-9])'+id+'(?![0-9])').test(l));
  for(const line of lines.reverse()){
    const st=line.match(/(?:^|[\s|«:*–—-])(проверка не завершена|завершена|принята|на исправлении|заблокирована|на ревью)(?:$|[»\s|,.*])/i)?.[1]?.toLowerCase();
    if(!st)continue;
    const date=Date.parse(line.match(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/)?.[0]);
    return {value:({'проверка не завершена':'incomplete','завершена':'accepted','принята':'accepted','на исправлении':'fix','заблокирована':'blocked','на ревью':'review'})[st],time:Number.isFinite(date)?date:null};
  }
}
function findings(text){
  const items=new Map();
  for(const line of text.split(/\r?\n/)){
    const id=line.match(/\bR-[\dA-Z-]+\b/i)?.[0];
    const level=line.match(/критическая|серьёзная|серьезная|незначительная|предложение|\b(?:critical|major|minor|suggestion)\b/i)?.[0]?.toLowerCase();
    if(!id||!level)continue;
    const severity=/^(critical|крит)/.test(level)?'critical':/^(major|серь)/.test(level)?'major':/^(minor|незн)/.test(level)?'minor':'suggestion';
    items.set(hash(id.toUpperCase()),{key:hash(id.toUpperCase()),severity,regression:/\bregression\b|регрессия\s+(?:после|из-за)/i.test(line),reopened:/\breopened\b|открыто повторно/i.test(line)});
  }
  return [...items.values()];
}
export function attachReview(r,text){
  const v=verdict(text);
  if(r.role!=='review'||!v)return;
  r.outcome=v;r.closed=true;r.last=[];
  const data=findings(text);
  r.findings=data;
  r.review={};
  for(const k of ['critical','major','minor','suggestion'])r.review[k]=data.filter(f=>f.severity===k).length;
  r.review.regressions=data.filter(f=>f.regression).length;
  r.review.reopened=data.filter(f=>f.reopened).length;
}
export function enrich(root,all){
  for(const change of new Set(all.map(r=>r.change))){
    const rows=all.filter(r=>r.change===change).sort((a,b)=>a.start-b.start);
    const ledger=textFile(localFile(root,'.sdd',change,'progress.md'))||'';
    const reports=listing(localFile(root,'.sdd',change,'reports'));
    const runs=checks(root,change);
    for(const task of new Set(rows.map(r=>r.task))){
      const relevant=rows.filter(r=>r.task===task);
      const latest=relevant.at(-1),group=relevant.filter(r=>r.run===latest.run);
      const dimensions=scale(root,change,task);
      const state=task&&status(ledger,task);
      const ledgerPath=localFile(root,'.sdd',change,'progress.md');
      const fresh=ledgerPath&&regular(ledgerPath)&&fs.statSync(ledgerPath).mtimeMs>=group[0].start;
      const reviews=group.filter(r=>r.role==='review');
      for(const row of group){
        row.scale=dimensions;
        if(!task||row.role!=='review'||row.outcome)continue;
        const num=reviews.indexOf(row)+1;
        const names=reports.filter(n=>new RegExp('^'+task+'[._-]review(?:[._-]'+num+')'+(reviews.length===1?'?':'')+'\\.md$','i').test(n));
        if(names.length===1){
          const p=localFile(root,'.sdd',change,'reports',names[0]);
          if(p&&regular(p)&&fs.statSync(p).mtimeMs>=row.start&&(!reviews[reviews.indexOf(row)+1]||fs.statSync(p).mtimeMs<reviews[reviews.indexOf(row)+1].start))
            attachReview(row,textFile(p)??'');
        }
      }
      if(state){
        const matched=state.time==null?fresh:state.time>=group[0].start;
        if(matched&&(!latest.accepted_at||state.value==='accepted')){
          latest.task_status=state.value;
          if(state.value==='accepted'){
            latest.accepted_at=state.time??(latest.outcome==='pass'?latest.end:null);
            latest.quality.acceptance=state.time?'measured':latest.accepted_at?'estimated':'unknown';
            latest.closed=true;latest.last=[];
          }
        }
      }
    }
    const match=new Map();
    for(const c of runs){
      const ids=rows.filter(r=>(r.task??'all')===c.task&&c.at>=r.start-999&&c.at<=r.end+999);
      if(!ids.length)continue;
      const workers=ids.filter(r=>['worker','fix'].includes(r.role));
      const candidate=workers.length===1?workers[0]:ids.length===1?ids[0]:null;
      if(!candidate)continue;
      if(!match.has(candidate))match.set(candidate,[]);
      match.get(candidate).push(c);
    }
    for(const [r,list] of match){
      const count=fn=>list.filter(fn).length;
      const cov=list.map(x=>Number(x.coverage)).filter(Number.isFinite);
      r.checks={runs:list.length,failed:count(x=>x.failed&&x.phase==='check'),red:count(x=>x.phase==='red'),
        mutations:count(x=>x.phase==='mutation'),full:count(x=>x.full),repeats:count(x=>x.repeat),
        duration_ms:list.every(x=>x.ms!=null)?list.reduce((a,x)=>a+x.ms,0):null,
        coverage_before:cov.length>1?cov[0]:null,coverage_after:cov.at(-1)??null};
    }
  }
}
