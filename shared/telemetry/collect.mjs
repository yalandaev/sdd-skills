import path from 'node:path';
import fs from 'node:fs';
import {atomic,check,hash,readRows,writeRows,releaseInfo,textFile} from './storage.mjs';
import {clientReader} from './clients.mjs';
import {segment} from './events.mjs';
import {createRow,accumulate} from './metrics.mjs';
import {attachReview,enrich} from './artifacts.mjs';

const same=(r,b)=>r&&b&&b.change===r.change&&b.task===r.task&&
  (b.role===r.role||r.role==='fix'&&b.role==='worker')&&b.lens===r.lens;
const keyOf=(client,id)=>hash(client+':'+id);
const latest=(rows,key)=>rows.filter(r=>r.session===key).sort((a,b)=>a.start-b.start).at(-1);

// A turn may continue an attempt. A fresh assignment, explicit result or new
// revision separates attempts. Client totals and child rows are never rolled
// into the current row on ingestion.
function record(rows,ctx,part,binding){
  const {client,session,project,release,parent}=ctx;
  let row=latest(rows,session);
  if(!binding&&!row?.closed&&row)binding=row;
  if(!binding)return;
  const {role,change,task,lens}=binding;
  if(!same(row,binding)||row.closed||row.revision!==release.revision){
    if(row&&!row.closed){row.closed=true;row.last=[]}
    const parentRow=parent&&rows.filter(x=>x.session===parent&&x.change===change&&x.start<=part.start).sort((a,b)=>a.start-b.start).at(-1);
    const run=parentRow?.run??(row?.change===change&&row.revision===release.revision?row.run:
      hash([project,session,change,release.revision,part.id].join('/')));
    row=createRow({client,project,session,run,...release},{role,change,task,lens},part,rows,parentRow);
    rows.push(row);
  }
  accumulate(row,part);
  if(!part.aborted&&part.answer)attachReview(row,part.answer);
  row.cursor=part.id;
  return row;
}
export function collect(store,{client,id,bind,home,history=false,refresh=false}={}){
  const dest=path.join(store.meta,'sources.json');
  const pending=path.join(store.meta,'pending.json');
  store.ignored(pending);
  store.ignored(dest);
  // A crash cannot separate the source checkpoint from its rows. The
  // short-lived journal contains only the same derived metrics and cursors.
  function commit(snapshot){
    writeRows(store,snapshot.rows);
    atomic(dest,JSON.stringify(snapshot.registry));
    fs.unlinkSync(pending);
  }
  if(fs.existsSync(pending))commit(JSON.parse(textFile(pending,Infinity)));
  let rows=readRows(store);
  const registry=JSON.parse(textFile(dest,Infinity)||'{}');
  const readers=new Map(),seen=new Set(),problems=new Set();
  let processed=0,release;
  function visit(kind,source,forced,explicit=false){
    check(['codex','zcode'].includes(kind)&&/^[\w.:-]{1,160}$/.test(source),'Недопустимый источник');
    const key=keyOf(kind,source);
    if(seen.has(key))return;
    seen.add(key);
    const prev=registry[key],beforeVisit=processed;
    let db;
    try{
      if(!readers.has(kind))readers.set(kind,clientReader(kind,store.root,home));
      db=readers.get(kind);
      const checkpoint=latest(rows,key)?.position??0;
      const data=db.read(source,Math.max(checkpoint,prev?.offset??0),prev?.stamp);
      const parent=data.parent&&keyOf(kind,data.parent);
      const assigned=forced??prev?.bind;
      const old=data.replay?rows.filter(r=>r.session===key):[];
      if(data.replay){
        check(data.next>=checkpoint,'Неполная история ZCode');
        rows=rows.filter(r=>r.session!==key);
      }
      let active=latest(rows,key);
      if(active?.position>data.next)throw Error('Источник изменился');
      const before=processed;
      for(const turn of data.turns){
        const prior=old.find(r=>r.intervals.some(([at])=>r.start+at===turn.start));
        if(!history&&turn.start<store.since&&!prior)continue;
        const parts=segment(turn,assigned);
        if(active?.position!=null&&kind==='zcode'&&turn.end<active.position)continue;

        for(const part of parts){
          if(active?.cursor===part.id)continue;
          if(!part.binding&&(!active||active.closed)&&!prior)continue;
          release??=releaseInfo();
          const version=prior?{version:prior.version,revision:prior.revision}:release;
          const row=record(rows,{session:key,project:store.project,client:kind,parent,release:version},part,part.binding??prior);
          if(row){
            processed++;active=row;
          }
        }
      }
      if(prev||processed>before||assigned||data.pending&&explicit){
        registry[key]={parent,client:kind,id:source,offset:data.next,stamp:data.stamp,bind:assigned};
        if(active)active.position=data.next;
      }
    }catch(error){
      if(explicit)throw error;
      problems.add(kind+': недоступны данные клиента или формат');
      return;
    }
    if(processed>beforeVisit||prev||explicit)for(const child of db.children(source))visit(kind,child);
  }
  try{
    if(client)visit(client,id,bind,true);
    if(refresh)for(const e of Object.values(registry))visit(e.client,e.id);
    // Reconnect children collected before the parent Stop callback.
    const parents=new Map();
    for(const [key,e] of Object.entries(registry)){
      if(e.parent)parents.set(key,e.parent);
    }
    for(const r of rows){
      const parent=parents.get(r.session);
      if(!parent||r.parent)continue;
      const link=rows.filter(x=>x.session===parent&&x.change===r.change&&x.start<=r.start).sort((a,b)=>a.start-b.start).at(-1);
      if(link){r.parent=link.id;r.run=link.run}
    }
    if(!refresh&&!processed&&!registry[keyOf(client,id)])return {rows,processed,problems:[...problems]};
    enrich(store.root,rows);
    const snapshot={rows,registry};
    atomic(pending,JSON.stringify(snapshot));
    commit(snapshot);
    return {rows,processed,problems:[...problems]};
  }finally{for(const r of readers.values())r.close()}
}
