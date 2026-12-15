// Pure calculations, shared by Node and the offline dashboard.
export function group(items,key){
  const m=new Map();
  for(const item of items){
    const value=key(item);
    if(!m.has(value))m.set(value,[]);
    m.get(value).push(item);
  }
  return m;
}
export function percentile(values,p=.5){
  const a=values.filter(Number.isFinite).sort((a,b)=>a-b);
  if(!a.length)return null;
  const x=(a.length-1)*p,lo=Math.floor(x);
  return a[lo]+(x-lo)*(a[Math.ceil(x)]-a[lo]);
}
export function sumKnown(rows,read){
  const values=rows.map(read);
  return values.length&&values.every(Number.isFinite)?values.reduce((a,b)=>a+b,0):null;
}
export function times(rows){
  if(!rows.length)return {};
  let work=0,busy=0,peak=0,active=0,last=null;
  const edges=rows.flatMap(r=>r.intervals.flatMap(([a,b])=>[[a+r.start,1],[b+r.start,-1]]));
  for(const [at,n] of edges.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){
    if(active>0){busy+=at-last;work+=active*(at-last)}
    active+=n;peak=Math.max(peak,active);last=at;
  }
  return {agent_ms:work,busy_ms:busy,peak,parallel:busy?work/busy:null};
}
export function tasks(rows){
  const entries=[];
  for(const [key,list] of group(rows.filter(x=>x.task),r=>r.run+'/'+r.task)){
    list.sort((a,b)=>a.start-b.start);
    const reviews=list.filter(r=>r.role==='review');
    const first=reviews[0]?.outcome;
    const distinct=predicate=>reviews.length&&reviews.every(r=>r.findings)
      ?new Set(reviews.flatMap(r=>r.findings.filter(predicate).map(f=>f.key))).size:null;
    const final=list.filter(r=>r.task_status).at(-1);
    const accepted=final?.task_status==='accepted';
    const end=accepted?final.accepted_at:null;
    const cost=list.some(r=>r.gaps.includes('missing-requests'))?null:sumKnown(list,r=>r.uncached_input_tokens);
    const duration=end!=null&&end>=list[0].start?end-list[0].start:null;
    const pauses=sumKnown(list,r=>r.quality?.user_wait_ms==='measured'?r.user_wait_ms:null);
    const passed=first==='pass'&&accepted&&!list.some(r=>r.role==='fix')&&!reviews.some(r=>r.outcome==='fix');
    entries.push({key,accepted,status:final?.task_status??'open',duration,
      net:duration!=null&&pauses!=null?Math.max(0,duration-pauses):null,
      cost:accepted?cost:null,first:passed?1:first==='fix'||(first==='pass'&&list.some(r=>r.role==='fix'))?0:null,
      rounds:reviews.length,regressions:distinct(f=>f.regression),
      issues:distinct(f=>['critical','major'].includes(f.severity)),
      incomplete:reviews.some(r=>r.outcome==='incomplete')||final?.task_status==='incomplete',
      ...times(list),scale:list.at(-1).scale});
  }
  return entries;
}
