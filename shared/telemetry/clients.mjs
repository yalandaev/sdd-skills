// Client-specific records live in memory only. Persist counters, never transcript text.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {hash,check,regular} from './storage.mjs';

const require=createRequire(import.meta.url);
const number=n=>Number.isFinite(n)&&n>=0?n:null;
const token=s=>typeof s==='string'&&/^[\w.:\-+/]{1,100}$/.test(s)?s:null;
const clock=s=>typeof s==='number'?s:Date.parse(s);
const unpack=s=>{try{return JSON.parse(s)}catch{return null}};
function words(x){
  if(typeof x==='string')return x;
  if(Array.isArray(x))return x.map(words).join('\n');
  return x?.text??'';
}
function sameDir(a,b){
  if(!a)return false;
  try{return fs.realpathSync.native(a.replace(/^\\\\\?\\/,''))===fs.realpathSync.native(b)}catch{return false}
}
function connect(p){
  check(regular(p),'Нет локальной базы клиента');
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(p,{readOnly:true,enableDoubleQuotedStringLiterals:false});
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000');
  return db;
}
export function home(client){
  return client==='codex'?(process.env.CODEX_HOME||path.join(os.homedir(),'.codex')):path.join(os.homedir(),'.zcode','cli');
}
function newTurn(id,start){
  return {id:hash(id),start,req:[],tools:[],comp:[],assign:'',answer:'',model:null,effort:null,limit:null};
}
function request(time,usage,model,extra={}){
  return {time,model:token(model),input:number(usage.input_tokens),cache:number(usage.cached_input_tokens),
    write:number(usage.cache_write_input_tokens),output:number(usage.output_tokens),
    reasoning:number(usage.reasoning_output_tokens),total:number(usage.total_tokens),...extra};
}
function* lines(p,offset){
  const fd=fs.openSync(p,'r'),buf=Buffer.alloc(65536);
  try{
    let carry=Buffer.alloc(0),pos=offset;
    for(;;){
      const size=fs.readSync(fd,buf,0,buf.length,pos);
      if(!size)break;
      pos+=size;
      const data=Buffer.concat([carry,buf.subarray(0,size)]);
      let start=0,end;
      while((end=data.indexOf(10,start))>=0){
        const line=data.toString('utf8',start,end);
        if(line.trim())yield [JSON.parse(line),pos-data.length+end+1];
        start=end+1;
      }
      carry=data.subarray(start);
    }
  }finally{fs.closeSync(fd)}
}
// Cold start in a project with no metrics. Scan backward to the current
// turn's boundary and decode only this turn, even for long-lived chats.
function latestOffset(file){
  const fd=fs.openSync(file,'r');
  try{
    const buf=Buffer.alloc(65536);
    let end=fs.fstatSync(fd).size,tail='';
    while(end>0){
      const start=Math.max(0,end-buf.length);
      const bytes=fs.readSync(fd,buf,0,end-start,start);
      const block=buf.toString('latin1',0,bytes)+tail;
      const at=block.lastIndexOf('"task_started"');
      if(at>=0){
        const line=block.lastIndexOf('\n',at);
        if(line>=0)return start+line+1;
      }
      tail=block.slice(0,at>=0?at+14:14);
      end=start;
    }
    return 0;
  }finally{fs.closeSync(fd)}
}
function toolResult(tool,output,at){
  const text=words(output),json=unpack(text);
  tool.end=at;
  tool.bytes=Buffer.byteLength(text);
  tool.outputHash=hash(text);
  tool.failed=json?.exit_code>0 || /(?:exit code|exited with code|exit_code:?)\s*[1-9]|^Error:|^Script failed/im.test(text);
  tool.truncated=/output truncated|truncated output|output exceeded/i.test(text);
  tool.result=text.slice(0,2000);
}
export function codexStream(file,root,id,offset=0){
  check(regular(file)&&fs.statSync(file).size>=offset,'Журнал недоступен или заменён');
  const turns=[],seen=new Set(),pending=new Map();
  let active,next=offset,parent,known=false;
  const meta=lines(file,0).next().value?.[0]?.payload;
  check(meta&&(meta.id===id||meta.session_id===id)&&sameDir(meta.cwd,root),'Другая ветка или проект Codex');
  parent=meta.source?.subagent?.thread_spawn?.parent_thread_id;
  for(const [r,pos] of lines(file,offset)){
    const p=r.payload||{},time=clock(r.timestamp);
    if(r.type==='event_msg'&&p.type==='task_started'){
      active=newTurn(p.turn_id,time);
      active.limit=number(p.model_context_window);
      known=true;
      continue;
    }
    if(!active)continue;
    if(r.type==='turn_context'){
      active.model=token(p.model);active.effort=token(p.effort);
    }else if(r.type==='token_usage_record'&&p.usage){
      if((p.thread_id&&p.thread_id!==id)||(p.turn_id&&hash(p.turn_id)!==active.id))continue;
      if(p.response_id&&seen.has(p.response_id))continue;
      if(p.response_id)seen.add(p.response_id);
      active.req.push(request(time,p.usage,p.model||active.model));
    }else if(r.type==='compacted')active.comp.push(time);
    else if(r.type==='response_item'){
      if(p.type==='message'&&p.role==='user')active.assign=words(p.content).slice(0,1000);
      if(p.type==='message'&&p.role==='assistant')active.answer=words(p.content);
      if(['function_call','custom_tool_call'].includes(p.type)){
        const args=unpack(p.arguments)||{};
        const tool={time,name:p.name,input:p.input??args.cmd??args.command??p.arguments??'',id:hash(p.call_id)};
        pending.set(p.call_id,tool);active.tools.push(tool);
      }
      if(['function_call_output','custom_tool_call_output'].includes(p.type)){
        const call=pending.get(p.call_id);
        if(call)toolResult(call,p.output,time);
        pending.delete(p.call_id);
      }
    }else if(r.type==='event_msg'){
      if(p.type==='token_count'&&p.info?.model_context_window)active.limit=number(p.info.model_context_window);
      if(p.type==='user_message'){active.assign=words(p.message).slice(0,1000);active.user=true}
      if(p.type==='item_completed'&&/file_?change/i.test(p.item?.type||'')){
        const entry=p.item;
        if(!/failed|declined/i.test(entry.status||'')){
          const paths=Array.isArray(entry.changes)?entry.changes.map(c=>c.path):Object.keys(entry.changes||{});
          if(paths.length)active.tools.push({time:p.started_at_ms||time,name:'fileChange',input:paths.join('\n'),eventOnly:true});
        }
      }
      if(p.type==='task_complete'||p.type==='turn_aborted'){
        if(p.turn_id&&hash(p.turn_id)!==active.id)continue;
        active.end=time;active.aborted=p.type==='turn_aborted';
        if(typeof p.last_agent_message==='string')active.answer=p.last_agent_message;
        turns.push(active);active=null;next=pos;pending.clear();
      }
    }
  }
  return {turns,next,parent,pending:!!active,known};
}
// Compare compact database counters for already seen turns. Rebuild only this
// session when a completed turn gained a late model or tool record.
function zStamp(db,id,until){
  const summary=(name,columns)=>db.prepare('SELECT count(*) n,'+columns+' FROM '+name+
    ' WHERE session_id=? AND turn_id IN (SELECT turn_id FROM turn_usage WHERE session_id=? AND completed_at<=?)').get(id,id,until);
  // Some clients persist the tool binding / review text after turn_usage.
  // Read only part metadata on clients that provide update timestamps.
  const dated=db.prepare('PRAGMA table_info(part)').all().some(col=>col.name==='time_updated');
  const partInfo=db.prepare('SELECT '+(dated?'count(*) n, max(rowid) last, cast(sum(time_updated) as text) modified':'rowid, data')+
    ' FROM part WHERE session_id=? AND message_id IN ('+
    'SELECT assistant_message_id FROM model_usage WHERE session_id=? AND turn_id IN ('+
    'SELECT turn_id FROM turn_usage WHERE session_id=? AND completed_at<=?) '+
    'UNION SELECT user_message_id FROM turn_usage WHERE session_id=? AND completed_at<=?)').all(id,id,id,until,id,until);
  return hash(JSON.stringify([partInfo,
    summary('turn_usage','max(completed_at) latest'),
    summary('model_usage','sum(computed_total_tokens) total, sum(cache_read_input_tokens) cache, sum(duration_ms) ms'),
    summary('tool_usage','sum(output_bytes) bytes, sum(duration_ms) ms, count(completed_at) completed')
  ]));
}
function zcodeTurns(db,id,after){
  const turns=[];
  const turnsQ=db.prepare('SELECT turn_id,user_message_id,started_at,completed_at,status FROM turn_usage WHERE session_id=? AND completed_at IS NOT NULL AND completed_at>? ORDER BY started_at,turn_id');
  const requests=db.prepare('SELECT id,assistant_message_id,model_id,variant,query_source,started_at,completed_at,duration_ms,input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens,computed_total_tokens,reasoning_tokens,retry_count,status FROM model_usage WHERE session_id=? AND turn_id=? ORDER BY started_at,id');
  const tools=db.prepare('SELECT tool_call_id,tool_name,started_at,completed_at,duration_ms,output_bytes,status,truncated,retry_count FROM tool_usage WHERE session_id=? AND turn_id=? ORDER BY started_at,id');
  const parts=db.prepare("SELECT data FROM part WHERE session_id=? AND message_id=? AND json_extract(data,'$.type') IN ('tool','text') ORDER BY sequence");
  const user=db.prepare('SELECT data FROM message WHERE session_id=? AND id=?');
  let next=after;
  for(const t of turnsQ.all(id,after)){
    const a=newTurn(t.turn_id,t.started_at);
    const calls=new Map();
    if(t.user_message_id){
      const initial=unpack(user.get(id,t.user_message_id)?.data);
      a.user=initial?.role==='user'&&initial?.semantics?.origin==='user';
      a.assign=parts.all(id,t.user_message_id).map(p=>unpack(p.data)?.text||'').join(' ').slice(0,1000);
    }
    a.end=t.completed_at;a.aborted=t.status!=='completed';
    for(const r of requests.all(id,t.turn_id)){
      if(r.query_source==='session_title')continue;
      if(r.query_source==='compact')a.comp.push(r.completed_at??r.started_at);
      const idx=a.req.length;
      if(r.query_source!=='compact'){
        const model=token(r.model_id);
        a.model=a.model&&a.model!==model?'mixed':model;
        a.effort=token(r.variant);
      }
      a.req.push(request(r.started_at,{...r,cached_input_tokens:r.cache_read_input_tokens,
        cache_write_input_tokens:r.cache_creation_input_tokens,total_tokens:r.computed_total_tokens},a.model,
        {duration:number(r.duration_ms),retries:number(r.retry_count),compact:r.query_source==='compact',failed:r.status!=='completed'}));
      if(!r.assistant_message_id)continue;
      for(const row of parts.all(id,r.assistant_message_id)){
        const p=unpack(row.data);
        if(p?.type==='tool')calls.set(p.callID,{idx,args:p.state?.input,output:p.state?.output});
        if(p?.type==='text'&&p.text)a.answer=p.text;
      }
    }
    if(!a.req.length)continue;
    for(const r of tools.all(id,t.turn_id)){
      const call=calls.get(r.tool_call_id),arg=call?.args||{};
      a.tools.push({time:r.started_at,end:r.completed_at,ms:number(r.duration_ms),bytes:number(r.output_bytes),
        id:hash(r.tool_call_id),idx:call?.idx,name:r.tool_name,input:arg.command??arg.file_path??arg.filePath??arg.path??arg.pattern??'',
        range:[arg.offset,arg.limit].join(':'),result:words(call?.output).slice(0,2000),
        outputHash:call?.output?hash(words(call.output)):null,
        failed:r.status!=='completed',truncated:!!r.truncated,retries:number(r.retry_count)});
    }
    turns.push(a);next=Math.max(next,a.end);
  }
  return {turns,next};
}

export function clientReader(client,root,base=home(client)){
  const codex=client==='codex';
  check(codex||client==='zcode','Укажите codex или zcode');
  const db=connect(path.join(base,codex?'state_5.sqlite':'db/db.sqlite'));
  const info=db.prepare(codex?'SELECT id,cwd,rollout_path FROM threads WHERE id=?':'SELECT id,directory AS cwd,parent_id FROM session WHERE id=?');
  const descendants=db.prepare(codex?'SELECT child_thread_id AS id FROM thread_spawn_edges WHERE parent_thread_id=?':'SELECT id FROM session WHERE parent_id=?');
  return {
    close:()=>db.close(),
    children:id=>descendants.all(id).map(v=>v.id),
    read(id,offset,stamp){
      const entry=info.get(id);
      check(entry&&sameDir(entry.cwd,root),'Не найдена сессия проекта');
      if(!codex){
        db.exec('BEGIN');
        try{
          if(offset==='latest'){
            const last=db.prepare('SELECT max(completed_at) AS time FROM turn_usage WHERE session_id=?').get(id);
            return zcodeTurns(db,id,(last.time??1)-1);
          }
          const replay=!!stamp&&stamp!==zStamp(db,id,offset);
          const data=zcodeTurns(db,id,replay?0:offset);
          return {...data,replay,stamp:zStamp(db,id,data.next),parent:entry.parent_id};
        }finally{db.exec('ROLLBACK')}
      }
      const file=fs.realpathSync(entry.rollout_path.replace(/^\\\\\?\\([A-Za-z]:\\)/,'$1'));
      const rel=path.relative(fs.realpathSync(base),file);
      check(/^(sessions|archived_sessions)[\\/]/.test(rel)&&file.endsWith('.jsonl'),'Неверный путь журнала');
      return codexStream(file,root,id,offset==='latest'?latestOffset(file):offset);
    }
  };
}
