import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {collect} from '../shared/telemetry/collect.mjs';
import {getStore,readRows,writeRows,hash,regular} from '../shared/telemetry/storage.mjs';
import {tasks,percentile,times} from '../shared/telemetry/analysis.mjs';
import {marker} from '../shared/telemetry/events.mjs';
import {csv,report} from '../shared/telemetry/report.mjs';
const {DatabaseSync}=await import('node:sqlite').catch(()=>({}));
const integration=(name,fn)=>test(name,{skip:!DatabaseSync},fn);
const base=Date.parse('2026-03-10T09:00:00Z');
const iso=n=>new Date(base+n).toISOString();
const plugin=fileURLToPath(new URL('../',import.meta.url));
function setup(t,initialise=true){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'sdd metrics ')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  execFileSync('git',['init','-q',root]);
  const home=path.join(root,'.client');
  for(const name of ['sessions','db'])fs.mkdirSync(path.join(home,name),{recursive:true});
  const store=initialise?getStore(root,true):null;
  return {root,store,home};
}
function codex(home,root,id='parent',parent=null){
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  const dest=path.join(home,'sessions',id+'.jsonl');
  db.exec('CREATE TABLE IF NOT EXISTS threads(id TEXT,cwd TEXT,rollout_path TEXT);CREATE TABLE IF NOT EXISTS thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)');
  db.prepare('INSERT INTO threads VALUES(?,?,?)').run(id,root,path.toNamespacedPath(dest));
  if(parent)db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run(parent,id);
  db.close();
  const write=(when,type,payload)=>fs.appendFileSync(dest,JSON.stringify({timestamp:iso(when),type,payload})+'\n');
  const event=(n,type,other={})=>write(n,'event_msg',{type,...other});
  const start=(n,turn)=>{event(n,'task_started',{turn_id:turn,model_context_window:200000});write(n,'turn_context',{model:'test-model',effort:'high'})};
  const req=(n,turn,input,cached)=>write(n,'token_usage_record',{thread_id:id,turn_id:turn,response_id:'r'+n,usage:{input_tokens:input,cached_input_tokens:cached,output_tokens:30,reasoning_output_tokens:10,total_tokens:input+30}});
  write(0,'session_meta',{id,cwd:root,source:{subagent:{thread_spawn:{parent_thread_id:parent}}}});
  return {write,event,start,req,dest};
}
function fixture(t){
  const c=setup(t),{home,root,store}=c;
  const src=codex(home,root);
  src.start(5,'a');
  src.event(6,'user_message',{message:'[sdd:demo worker T-001] private-user-string'});
  src.req(10,'a',150000,100000);src.req(10,'a',150000,100000);
  src.write(20,'compacted',{message:'secret'});
  src.req(30,'a',12000,5000);
  src.write(35,'response_item',{type:'custom_tool_call',name:'apply_patch',call_id:'abc',input:'*** Update File: app.js\nsecret-body'});
  src.write(40,'response_item',{type:'custom_tool_call_output',call_id:'abc',output:'private-output'});
  src.event(50,'task_complete',{turn_id:'a'});
  const run=()=>collect(store,{home,client:'codex',id:'parent',history:true});
  return {...c,src,run};
}
integration('Codex counts native request IDs once, keeps compaction, edit timing and no content',t=>{
  const {store,run,src}=fixture(t);
  const a=run(),r=a.rows[0];
  assert.equal(a.processed,1);
  assert.deepEqual([r.context_start,r.context_before_first_edit,r.peak_before_edit],[150000,12000,150000]);
  assert.deepEqual(r.compactions,[15]);
  assert.equal(r.time_to_first_edit_ms,30);
  assert.equal(r.quality.edit,'estimated');
  assert.equal(r.uncached_input_tokens,57000);assert.equal(r.total_tokens,162060);
  assert.equal(r.closed,false);
  const file=path.join(store.dir,'demo.metrics.jsonl');
  const text=fs.readFileSync(file,'utf8');
  assert.doesNotMatch(text,/private|secret|app\.js|apply_patch.*Update File/);
  assert.equal(run().processed,0);
  assert.equal(fs.readFileSync(file,'utf8'),text);
  src.start(70,'b');src.req(80,'b',12200,9000);
  assert.equal(run().processed,0);
  src.event(95,'task_complete',{turn_id:'b',last_agent_message:'Результат: выполнено'});
  const updated=run();
  assert.equal(updated.rows.length,1);assert.equal(updated.rows[0].requests,3);assert.equal(updated.rows[0].closed,true);
  assert.equal(readRows(store).length,1);
});
integration('child review, quality and accepted ledger are attached without adding child usage to parent',t=>{
  const {store,root,home,run}=fixture(t);
  const sub=codex(home,root,'child','parent');
  sub.start(60,'c');sub.event(61,'user_message',{message:'[sdd:demo review T-001 tests]'});
  sub.req(65,'c',100,60);
  sub.event(75,'task_complete',{turn_id:'c',last_agent_message:'Вердикт: блокеров не найдено'});
  const dir=path.join(store.dir,'demo');fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'progress.md'),iso(90)+' T-001 — завершена\n');
  const [a,b]=run().rows;
  assert.equal(b.parent,a.id);assert.equal(b.run,a.run);
  assert.equal(b.outcome,'pass');assert.equal(b.lens,'tests');assert.equal(a.input_tokens,162000);
  const [task]=tasks([a,b]);
  assert.deepEqual([task.first,task.duration,task.cost],[1,85,57040]);
  assert.equal(run().rows.length,2);
});
integration('unrelated conversations, opt-in cutoff and foreign working directories do not import',t=>{
  const {store,home,root,src}=fixture(t);
  assert.equal(collect(store,{home,client:'codex',id:'parent'}).rows.length,0);
  const other=codex(home,root,'standalone');other.start(5,'d');other.req(6,'d',800,600);other.event(7,'task_complete',{turn_id:'d'});
  assert.equal(collect(store,{home,client:'codex',id:'standalone',history:true}).rows.length,0);
  codex(home,home,'foreign');
  assert.throws(()=>collect(store,{home,client:'codex',id:'foreign',history:true}),/сессия проекта/);
  assert.ok(regular(src.dest));
});
integration('ZCode joins Edit to the exact model step even when another step is closer',t=>{
  const {store,home,root}=setup(t);
  const db=new DatabaseSync(path.join(home,'db/db.sqlite'));
  db.exec(`
    CREATE TABLE session(id,directory,parent_id);
    CREATE TABLE turn_usage(session_id,turn_id,started_at,completed_at,status,user_message_id);
    CREATE TABLE model_usage(id,session_id,turn_id,assistant_message_id,model_id,variant,query_source,started_at,completed_at,duration_ms,input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens,computed_total_tokens,reasoning_tokens,retry_count,status);
    CREATE TABLE tool_usage(id,session_id,turn_id,tool_call_id,tool_name,started_at,completed_at,duration_ms,output_bytes,status,truncated,retry_count);
    CREATE TABLE part(session_id,message_id,data,sequence);
    CREATE TABLE message(session_id,id,data);
    INSERT INTO turn_usage VALUES('s','t',1000,2000,'completed',null);
    INSERT INTO model_usage VALUES(1,'s','t','msg1','GLM','high','main_turn',1110,1250,140,8000,200,6000,0,8200,90,0,'completed'),
      (2,'s','t','msg2','GLM','high','main_turn',1410,1500,90,8300,100,8000,0,8400,0,1,'completed');
    INSERT INTO tool_usage VALUES(1,'s','t','edit','Edit',1600,1640,40,644,'completed',0,0);
  `);
  db.prepare('INSERT INTO session VALUES(?,?,null)').run('s',root);
  db.prepare('INSERT INTO part VALUES(?,?,?,1)').run('s','msg1',JSON.stringify({type:'tool',callID:'edit',state:{input:{file_path:'index.js'},output:'secret-data'}}));
  db.close();
  const run=()=>collect(store,{home,client:'zcode',id:'s',history:true,bind:marker('[sdd:demo worker T-002]')});
  const [r]=run().rows;
  assert.equal(r.quality.edit,'measured');
  assert.deepEqual([r.context_before_first_edit,r.total_tokens,r.model_ms,r.tool_bytes,r.tool_ms,r.model_retries],[8000,16600,230,644,40,1]);
  assert.equal(run().processed,0);
  assert.equal(readRows(store)[0].requests,2);
  const late=new DatabaseSync(path.join(home,'db/db.sqlite'));
  late.exec("INSERT INTO model_usage VALUES(3,'s','t','msg3','GLM','high','main_turn',1700,1800,100,1000,100,800,0,1100,0,0,'completed')");
  late.close();
  assert.equal(run().rows[0].total_tokens,17700);
  assert.equal(run().processed,0);
  assert.equal(readRows(store)[0].requests,3);
  const parts=new DatabaseSync(path.join(home,'db/db.sqlite'));
  const insert=parts.prepare('INSERT INTO part VALUES(?,?,?,2)');
  insert.run('s','msg2',JSON.stringify({type:'tool',callID:'edit',state:{input:{file_path:'app.js'}}}));
  insert.run('s','msg3',JSON.stringify({type:'text',text:'Результат: выполнено'}));
  parts.close();
  const after=run().rows[0];
  assert.equal(after.context_before_first_edit,8300);
  assert.equal(after.outcome,'done');
  assert.equal(after.total_tokens,17700);
  assert.equal(run().processed,0);
});
test('parallel intervals, percentiles and missing values',()=>{
  assert.deepEqual(times([6,5,4].map(t=>({start:0,intervals:[[0,t]]}))),{agent_ms:15,busy_ms:6,peak:3,parallel:2.5});
  assert.equal(percentile([1,null,9]),5);assert.equal(percentile([null]),null);
  assert.equal(marker('[sdd:demo worker]'),null);assert.equal(marker('[sdd:../outside spec]'),null);
});
integration('CSV and autonomous HTML cover all three views, without executable field values',t=>{
  const {store,run}=fixture(t);
  const data=run().rows;
  data[0].model='</script><img src=x>';
  const [html,roles,requests]=report(store,data);
  assert.ok(fs.readFileSync(roles,'utf8').includes('uncached_input_tokens'));
  assert.equal(fs.readFileSync(requests,'utf8').trim().split('\n').length,3);
  const content=fs.readFileSync(html,'utf8');
  assert.doesNotMatch(content,/<img|secret|private-output|\/\*ANALYSIS\*\//);
  assert.match(content,/Один запуск/);
  assert.match(csv([{field:'=A1'}],['field']),/'=A1/);
  assert.throws(()=>writeRows(store,[{change:'../outside'}]),/ID/);
});
test('opt-in stays local, tracked state is rejected, disable preserves unrelated files',t=>{
  const {root,store}=setup(t);
  const cli=path.join(plugin,'shared/telemetry/index.mjs');
  const call=(cmd)=>execFileSync(process.execPath,[cli,cmd],{cwd:root,stdio:'pipe'}).toString();
  assert.equal(execFileSync('git',['status','--porcelain'],{cwd:root}).length,0);
  call('disable');assert.ok(!fs.existsSync(store.enabled));
  assert.throws(()=>call('report'));
  call('enable');
  execFileSync('git',['add','-f','.sdd/.telemetry/enabled.json'],{cwd:root});
  assert.throws(()=>getStore(root),/индексе/);
});
test('plugin adapters use separate supported runner formats',()=>{
  const read=p=>JSON.parse(fs.readFileSync(path.join(plugin,p),'utf8'));
  const doc=read('.codex-plugin/plugin.json');
  assert.ok(read(doc.hooks).hooks.Stop[0].hooks[0].async);
  assert.equal(read('hooks/hooks.json').hooks.Stop[0].hooks[0].type,'process');
  assert.ok(hash('abc').length>0);
});

integration('outgoing assignment stays with coordinator, child is counted only in its own branch',t=>{
  const {root,store,home}=setup(t);
  const c=codex(home,root);
  c.start(5,'a');c.event(6,'user_message',{message:'[sdd:demo coordinator T-001]'});
  c.req(10,'a',100,0);c.req(20,'a',200,0);
  c.write(25,'response_item',{type:'function_call',name:'spawn_agent',call_id:'abc',arguments:JSON.stringify({message:'[sdd:demo review T-001 tests] ...'})});
  c.req(30,'a',300,0);c.event(50,'task_complete',{turn_id:'a'});
  const [r,...others]=collect(store,{home,client:'codex',id:'parent',history:true}).rows;
  assert.equal(r.role,'coordinator');assert.equal(r.input_tokens,600);assert.equal(others.length,0);
});
integration('Codex recovery cannot replay an earlier turn on failure before registry replace',t=>{
  const {src,store,run}=fixture(t);
  src.start(60,'b');src.req(70,'b',120,0);src.event(90,'task_complete',{turn_id:'b'});
  const rows=run().rows;
  const file=path.join(store.meta,'sources.json');
  const registry=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeFileSync(file,'{}');
  assert.equal(run().rows[0].requests,3);
  fs.writeFileSync(path.join(store.meta,'pending.json'),JSON.stringify({rows,registry}));
  fs.writeFileSync(file,'{}');
  assert.equal(run().rows[0].requests,3);
  assert.equal(run().processed,0);
});
integration('automatic refresh ignores work during disable, even after explicit history import',t=>{
  const {src,run,store,home}=fixture(t);
  run();
  for(const time of [65,110]){
    src.start(time,'turn'+time);src.req(time+1,'turn'+time,100,0);src.event(time+2,'task_complete',{turn_id:'turn'+time});
  }
  store.since=base+100;
  const data=collect(store,{home,refresh:true});
  assert.equal(data.rows[0].requests,3);
  assert.equal(data.rows[0].input_tokens,162100);
});
integration('only product edit ends preparation, coverage values come from captured logs',t=>{
  const {root,store,home}=setup(t);
  const c=codex(home,root);
  c.start(5,'a');c.event(6,'user_message',{message:'[sdd:demo worker T-001]'});
  for(const [at,file] of [[10,'.sdd/demo/progress.md'],[50,'src/app.js']]){
    c.req(at,'a',at,0);
    c.write(at+1,'response_item',{type:'custom_tool_call',name:'apply_patch',call_id:String(at),input:'*** Update File: '+file});
    c.write(at+2,'response_item',{type:'custom_tool_call_output',call_id:String(at),output:'success'});
  }
  c.event(4000,'task_complete',{turn_id:'a'});
  for(const i of [1,2]){
    const dir=path.join(store.dir,'demo/checks/'+i);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'capture-complete'),'1\n');
    fs.writeFileSync(path.join(dir,'result.md'),'task: T-001\nstarted_utc: '+iso(i*1000)+'\nphase: check\ncapture_status: recorded\nduration_ms: 52\nsuite: full\nexit_code: 0\n');
    fs.writeFileSync(path.join(dir,'output.log'),'Lines : '+(70+i)+'%\n');
  }
  const [row]=collect(store,{home,client:'codex',id:'parent',history:true}).rows;
  assert.equal(row.context_before_first_edit,50);
  assert.equal(row.time_to_first_edit_ms,46);
  assert.deepEqual([row.checks.coverage_before,row.checks.coverage_after,row.checks.duration_ms],[71,72,104]);
});
test('review IDs count once and a user turn does not prove a pause',()=>{
  const r={run:'run',task:'T-001',role:'review',start:0,intervals:[[0,100]],review:{major:1},outcome:'fix',
    gaps:[],findings:[{key:'same',severity:'major'}],user_wait_ms:100,quality:{user_wait_ms:'estimated'}};
  const [g]=tasks([r,{...r,start:100,task_status:'accepted',accepted_at:230}]);
  assert.equal(g.issues,1);assert.equal(g.net,null);assert.equal(g.duration,230);
});

integration('default Stop ignores ordinary chats, retains first SDD turn and respects persistent disable',async t=>{
  const {home,root}=setup(t,false);
  const src=codex(home,root);
  const call=(...args)=>execFileSync(process.execPath,[path.join(plugin,'shared/telemetry/index.mjs'),...args],{
    cwd:root,env:{...process.env,CODEX_HOME:home},stdio:'pipe'}).toString();
  src.start(5,'a');src.req(10,'a',120,0);src.event(12,'task_complete',{turn_id:'a'});
  assert.match(call('status'),/по умолчанию/);
  call('hook','codex','parent');
  assert.ok(!fs.existsSync(path.join(root,'.sdd')));
  src.start(20,'b');src.event(21,'user_message',{message:'[sdd:demo worker T-001]'});
  src.req(22,'b',500,0);src.req(23,'b',550,10);src.event(25,'task_complete',{turn_id:'b'});
  const store={meta:path.join(root,'.sdd','.telemetry')};
  const hook=JSON.parse(fs.readFileSync(path.join(plugin,'.codex-plugin/hooks.json'),'utf8')).hooks.Stop[0].hooks[0];
  const invoke=()=>execFileSync(process.execPath,['-e',hook.command.match(/^node -e "(.*)"$/)[1]],{
    cwd:root,env:{...process.env,CODEX_HOME:home,PLUGIN_ROOT:plugin},stdio:'pipe',
    input:JSON.stringify({hook_event_name:'Stop',session_id:'parent',cwd:root})}).toString();
  assert.equal(invoke(),'');
  const end=Date.now()+15000;
  while(!fs.existsSync(path.join(store.meta,'sources.json'))&&Date.now()<end)await new Promise(r=>setTimeout(r,150));
  const active=getStore(root);
  assert.equal(readRows(active)[0]?.requests,2);
  call('disable');
  assert.match(call('status'),/отключён/);
  call('hook','codex','parent');
  assert.ok(!fs.existsSync(active.enabled));
  call('enable');
  assert.ok(getStore(root).since>base);
  assert.ok(fs.existsSync(src.dest));
});
test('disable before first SDD use survives new processes',t=>{
  const {root}=setup(t,false);
  const call=cmd=>execFileSync(process.execPath,[path.join(plugin,'shared/telemetry/index.mjs'),cmd],{cwd:root}).toString();
  call('disable');call('disable');
  assert.match(call('status'),/отключён/);
  call('enable');
  assert.match(call('status'),/включён/);
});
