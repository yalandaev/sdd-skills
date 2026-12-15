import path from 'node:path';
import fs from 'node:fs';
import {regular,check,atomic} from './storage.mjs';

function cell(value){
  let s=String(value??'');
  if(typeof value==='string'&&/^[\s]*[-+=@]/.test(s))s="'"+s;
  return /[",\r\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
}
export function csv(rows,base){
  const columns=[...new Set([...base,...rows.flatMap(Object.keys)])];
  return '\uFEFF'+[columns,...rows.map(row=>columns.map(c=>row[c]))].map(r=>r.map(cell).join(',')).join('\r\n')+'\r\n';
}
function flatten(obj,out={},prefix=''){
  for(const [key,v] of Object.entries(obj)){
    if(Array.isArray(v))continue;
    if(v&&typeof v==='object')flatten(v,out,prefix+key+'.');
    else out[prefix+key]=v;
  }
  return out;
}
export function report(store,rows){
  const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
  const records=rows.map(({last,position,cursor,...r})=>r);
  const sum=records.map(r=>({...flatten(r),start_utc:new Date(r.start).toISOString(),
    compactions:r.compactions.length,subagents:new Set(records.filter(c=>c.parent===r.id).map(c=>c.session)).size}));
  const series=records.flatMap(r=>r.series.map(([ms,input,cached,output],i)=>({
    id:r.id,request:i+1,offset_ms:ms,input,cached,output,first_edit:r.edit?.index===i,first_check:r.test?.index===i,
    compactions:r.compactions.filter(t=>t<=ms&&(i===0||t>r.series[i-1][0])).length
  })));
  const html=read('dashboard.html')
    .replace('/*ANALYSIS*/',()=>read('analysis.mjs').replace(/^export /gm,''))
    .replace('/*RECORDS*/',()=>JSON.stringify(records).replaceAll('<','\\u003c'));
  const dir=path.join(store.meta,'reports');
  if(!fs.existsSync(dir))fs.mkdirSync(dir);
  check(regular(dir,true),'Нужен обычный каталог отчётов');
  const files=[];
  for(const [name,data] of [['index.html',html],['roles.csv',csv(sum,['id','parent','run','project','change','task','role','attempt'])],
      ['requests.csv',csv(series,['id','request','offset_ms','input','cached','output'])]]){
    const file=path.join(dir,name);
    store.ignored(file);
    atomic(file,data);files.push(file);
  }
  return files;
}
