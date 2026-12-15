import {hash} from './storage.mjs';
import {classify,toolKind,source,outcome} from './events.mjs';

export const total=(a,key)=>a.length&&a.every(r=>Number.isFinite(r[key]))?a.reduce((s,r)=>s+r[key],0):null;
export function unionMs(intervals){
  let last=-Infinity,sum=0;
  for(const [a,b] of [...intervals].sort((a,b)=>a[0]-b[0])){
    sum+=Math.max(0,b-Math.max(last,a));last=Math.max(last,b);
  }
  return sum;
}
export function createRow(info,b,part,rows,parent){
  const role=b.role==='worker'&&rows.some(r=>r.run===info.run&&r.task===b.task&&r.role==='review'&&r.outcome==='fix')?'fix':b.role;
  const previous=rows.filter(r=>r.run===info.run&&r.role===role&&r.task===b.task&&r.lens===b.lens);
  return {schema:1,...info,...b,role,id:hash(info.session+'/'+part.id),parent:parent?.id??null,
    attempt:previous.length+1,start:part.start,end:part.start,closed:false,outcome:null,
    model:part.model,effort:part.effort,limit:part.limit,turns:0,series:[],compactions:[],intervals:[],
    tools:{},categories:{},phases:{},before:{calls:0,bytes:0},sources:[],reads:[],last:[],
    checks:null,review:null,scale:null,quality:{},gaps:[]};
}
function add(r,key,v){
  if(r[key]===null)return;
  r[key]=Number.isFinite(v)?(r[key]||0)+v:null;
}
function toolStats(group,key,t){
  const stat=group[key]??={calls:0};
  stat.calls++;
  add(stat,'ms',t.ms??(t.end!=null?Math.max(0,t.end-t.time):null));
  add(stat,'bytes',t.bytes);
  add(stat,'errors',t.failed==null?null:Number(t.failed));
  add(stat,'truncated',t.truncated==null?null:Number(t.truncated));
  add(stat,'retries',t.retries);
}
function phaseStats(r,key,q){
  const p=r.phases[key]??={calls:0};
  p.calls++;
  add(p,'input',q.input);add(p,'output',q.output);add(p,'cached',q.cache);
}
function countSources(r,tools,category,tool,time){
  const s=source(tool,category);
  if(!tool.input)return;
  const top=(key,value,by)=>{
    let list=tools[key];
    const hit=list.find(x=>x.key===s.key);
    if(hit){hit.bytes+=value.bytes;hit.count+=1;hit.repeated+=value.repeated}
    else list.push(value);
    list.sort((a,b)=>b[by]-a[by]);
  };
  const last=r.last;
  const signature=hash([s.key,s.range,tool.outputHash,category].join(':'));
  const prev=last.find(e=>e[0]===signature);
  const same=!!(prev&&tool.outputHash&&!tool.failed&&!tool.truncated);
  const value={key:s.key,label:s.label,category,bytes:tool.bytes??0,count:1,repeated:+same};
  if(tool.bytes!=null)top('sources',{...value},'bytes');
  if(s.read)top('reads',{...value},'repeated');
  if(same){
    const type=s.read?'repeat_reads':category==='search'?'repeat_searches':'repeat_commands';
    add(r,type,1);
    if(r.compactions.some(at=>at>prev[1]&&at<=time))add(r,'repeat_after_compact',1);
  }
  if(tool.outputHash&&!tool.failed&&!tool.truncated){
    if(prev)last.splice(last.indexOf(prev),1);
    last.push([signature,time]);
  }
}
function sample(r,t,tool){
  if(tool.idx>=0&&t.req[tool.idx])return tool.idx;
  const i=t.req.findLastIndex(q=>q.time<=tool.time);
  return i>=0?i:null;
}
export function accumulate(r,t){
  const base=r.start,offset=t.start-base,first=r.series.length;
  if(r.turns&&t.user&&t.start>r.end)add(r,'user_wait_ms',t.start-r.end);
  r.turns++;r.end=Math.max(r.end,t.end);
  r.intervals.push([offset,t.end-base]);
  r.limit=t.limit??r.limit;
  if(r.model&&t.model&&r.model!==t.model)r.model='mixed';
  else r.model??=t.model;
  r.effort??=t.effort;
  if(!t.req.length&&!r.gaps.includes('missing-requests'))r.gaps.push('missing-requests');
  const top={sources:r.sources,reads:r.reads};
  r.compactions.push(...t.comp.map(x=>x-base));
  const tools=t.tools.slice().sort((a,b)=>a.time-b.time);
  const testing=new Set();
  for(const tool of tools){
    const at=tool.time-base,cat=classify(tool),kind=toolKind(tool.name);
    const idx=sample(r,t,tool);
    if(cat==='tests'){
      if(idx!=null)testing.add(idx);
      if(!r.test)r.test={at,index:idx==null?null:first+idx};
    }
    const input=String(tool.input||'').replaceAll('\\','/');
    const doc=r.role==='spec'||r.role==='plan';
    const target=doc?input.includes('/'+r.role+'.md'):!/(?:^|[\s"'\/])\.sdd\/|docs\/sdd\//.test(input);
    if(!r.edit&&cat==='write'&&target&&!tool.failed&&['worker','fix','spec','plan'].includes(r.role)){
      r.edit={at,index:idx==null?null:first+idx};
      r.quality.edit=idx==null?'unknown':r.client==='zcode'&&tool.idx>=0&&/^(Edit|Write)$/i.test(tool.name)?'measured':'estimated';
    }
    if(tool.eventOnly)continue;
    if(!r.edit&&r.before.calls!=null){
      r.before.calls++;add(r.before,'bytes',tool.bytes);
    }
    toolStats(r.tools,kind,tool);toolStats(r.categories,cat,tool);
    if(cat==='sdd'||/sdd-(?:spec|plan|execute|review)|shared\/references|\.sdd\/.*(?:reports|progress\.md)/i.test(input)&&cat!=='tests')
      toolStats(r,'overhead',tool);
    countSources(r,top,cat,tool,at);
    if(/^(wait_agent|wait)$/i.test(tool.name)&&tool.end)add(r,'agent_wait_ms',tool.end-tool.time);
    const trace=tool.result?.match(/Подтверждено (\d+)\/(\d+)/);
    if(trace)r.trace={covered:+trace[1],total:+trace[2]};
  }
  r.sources=top.sources.slice(0,5);r.reads=top.reads.slice(0,5);r.last=r.last.slice(-16);
  for(const [i,q] of t.req.entries()){
    r.series.push([q.time-base,q.input,q.cache,q.output]);
    add(r,'write_tokens',q.write);add(r,'reasoning_tokens',q.reasoning);add(r,'total_tokens',q.total);
    add(r,'model_ms',q.duration);add(r,'model_retries',q.retries);
    const phase=q.compact?'compaction':testing.has(i)?'checks':
      r.role==='worker'?(r.edit?.index!=null&&first+i>=r.edit.index?'implementation':'preparation'):r.role;
    phaseStats(r,phase,q);
  }
  const answer=outcome(r,t.answer);
  if(answer&&!t.aborted){r.outcome=answer;r.closed=true}
  if(t.aborted)r.gaps.push('interrupted');
  if(r.closed)r.last=[];
  derive(r);
}

export function derive(r){
  const series=r.series,ins=series.map(x=>x[1]).filter(Number.isFinite);
  const before=r.edit?.index==null?[]:series.slice(0,r.edit.index+1);
  const peak=a=>a.length?a.reduce((x,v)=>Math.max(x,v),0):null;
  const value=i=>series[i]?.[1]??null;
  const diff=(a,b)=>a==null||b==null?null:a-b;
  const cached=total(series,2),input=total(series,1);
  const knownCache=series.every(q=>q[2]==null||q[2]<=q[1]);
  const all=Object.values(r.tools);
  Object.assign(r,{
    duration_ms:r.end-r.start,active_ms:unionMs(r.intervals),requests:series.length,
    input_tokens:input,cached_input_tokens:cached,uncached_input_tokens:knownCache?diff(input,cached):null,
    cache_hit_rate:knownCache&&input&&cached!=null?cached/input:null,output_tokens:total(series,3),
    context_start:value(0),context_end:value(series.length-1),context_peak:peak(ins),
    context_peak_percent:r.limit&&ins.length?100*peak(ins)/r.limit:null,
    context_before_first_edit:value(r.edit?.index),peak_before_edit:peak(before.map(x=>x[1]).filter(Number.isFinite)),
    context_growth_before_edit:diff(value(r.edit?.index),value(0)),
    context_before_test:value(r.test?.index),time_to_first_edit_ms:r.edit?.at??null,
    preparation_ratio:r.end>r.start&&r.edit?r.edit.at/(r.end-r.start):null,
    tokens_before_edit:before.length&&total(before,1)!=null&&total(before,3)!=null?total(before,1)+total(before,3):null,
    max_context_jump:peak(ins.slice(1).map((n,i)=>n-ins[i])),first_compaction_ms:r.compactions[0]??null,
    tool_calls:total(all,'calls')??0,tool_ms:total(all,'ms'),tool_bytes:total(all,'bytes'),
    tool_errors:total(all,'errors'),tool_retries:total(all,'retries'),truncated:total(all,'truncated')
  });
  r.quality.edit??=['review','coordinator'].includes(r.role)?'n/a':'unknown';
  r.compression=r.compactions.map(at=>{
    const i=series.findIndex(q=>q[0]>at);
    return [at,i===-1?r.context_end:value(i-1),i===-1?null:value(i)];
  });
  r.quality.phase='estimated';
  r.quality.user_wait_ms=r.user_wait_ms==null?'unknown':'estimated';
  r.quality.active_ms='observed-turns';
  r.quality.repeats='estimated';
  r.quality.bytes=r.client==='codex'?'estimated':'measured';
  if(r.quality.edit==='n/a')r.before={calls:null,bytes:null};
  return r;
}
