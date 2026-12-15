import {hash,slug} from './storage.mjs';

const tag=/(?:^|\[|#\s*|\/\/\s*)sdd:([\p{L}\d_.-]+)\s+(spec|plan|coordinator|worker|review|fix)(?:\s+(T-\d+))?(?:\s+(behavior|integration|tests|scope|quality|feasibility))?(?=[\]\s"'\\]|$)/imu;
export function marker(s){
  const m=String(s).match(tag);
  if(!m||!slug.test(m[1]))return null;
  const role=m[2].toLowerCase(),task=m[3]?.toUpperCase()??null;
  if(['worker','fix'].includes(role)&&!task)return null;
  return {change:m[1],role,task,lens:m[4]?.toLowerCase()??null};
}
export function identify(tool){
  if(/^(?:agent|task|spawn_agent|send_message|followup_task|collab_agent_tool_call)$/i.test(tool.name))return null;
  const s=String(tool.input||'').replaceAll('\\','/');
  const hint=marker(s.split(/(?:\r?\n){2}/,1)[0].slice(0,600));
  if(hint)return hint;
  let m=s.match(/(?:^|[\s'"/])review-package\.sh["']?\s+(start|build)\s+["']?(?:[^\s"']*\/)?\.sdd\/([\p{L}\d_.-]+)["']?\s+(T-\d+)/u);
  if(m&&slug.test(m[2]))return {change:m[2],role:'coordinator',task:m[3],lens:null};
  m=s.match(/\.sdd\/([\p{L}\d_.-]+)\/reports\/(T-\d+)[._-](worker|review|fix)/u);
  if(m&&slug.test(m[1])&&classify(tool)==='write')return {change:m[1],role:m[3],task:m[2],lens:null};
  m=s.match(/docs\/sdd\/([\p{L}\d_.-]+)\/(spec|plan)\.md/u);
  if(m&&slug.test(m[1])&&(classify(tool)==='write'||/init-state\.sh/.test(s)))
    return {change:m[1],role:/init-state\.sh/.test(s)?'coordinator':m[2],task:null,lens:null};
  return null;
}
export function classify(tool){
  const n=String(tool.name).toLowerCase(),s=String(tool.input||'').replaceAll('\\','/');
  if(/^(edit|write|multiedit|apply_patch|filechange)$/.test(n)||/\b(?:apply_patch|Set-Content|Add-Content|Out-File)\b/i.test(s))return 'write';
  if(/capture-check\.sh|\b(?:npm test|dotnet test|pytest|cargo test|node --test|go test)\b/i.test(s))return 'tests';
  if(/(?:review-package|check-state|init-state|task-brief|snapshot)\.sh|(?:trace|decisions|map)\.mjs/.test(s))return 'sdd';
  if(/\b(?:npm run build|dotnet build|cargo build|msbuild|make)\b/i.test(s))return 'build';
  if(/\bgit\s+(?:-\S+\s+\S+\s+)*[a-z]/i.test(s))return 'git';
  if(/^(web|mcp)/.test(n))return 'external';
  if(/^(?:grep|glob|search)$/.test(n)||/\b(?:rg|grep|Select-String)\s/i.test(s))return 'search';
  if(/\b(?:SKILL|AGENTS)\.md\b|\/references\//i.test(s)||n==='skill')return 'instructions';
  if(/\.sdd\/|\.log\b/.test(s))return 'logs';
  if(/(?:^|\/)(?:docs|doc)\b|\.md\b/.test(s))return 'docs';
  if(/\b(?:tests?|specs?)\b/i.test(s))return 'testCode';
  if(n==='read'||/Get-Content|\b(?:cat|head|tail|less|sed)\s/i.test(s))return 'code';
  return 'other';
}
function verdict(s){
  const match=String(s).match(/^(?:#+\s*)?(?:\*{0,2}Вердикт\*{0,2}\s*[:—-]\s*)?[*«" ]*(блокеров не найдено|требуются исправления|проверка не завершена)(?=[*»".\s]|$)/im);
  return match?({'блокеров не найдено':'pass','требуются исправления':'fix','проверка не завершена':'incomplete'})[match[1].toLowerCase()]:null;
}
export {verdict};
export function outcome(row,answer){
  if(row.role==='review')return verdict(answer);
  if(['worker','fix'].includes(row.role)&&/^(?:\*{0,2}Результат\*{0,2}\s*[:—-]\s*)?[* ]*выполнено(?=[\s.,*])/imu.test(answer+' '))return 'done';
  return null;
}
export function segment(t,defaultBinding){
  const assigned=marker(t.assign)||defaultBinding;
  const starts=[];
  for(const tool of t.tools){
    const b=identify(tool);
    if(!b)continue;
    if(assigned&&!marker(tool.input))continue;
    let idx=tool.idx??t.req.findLastIndex(r=>r.time<=tool.time);
    idx=Math.max(0,idx);
    const at=starts.length||assigned?t.req[idx]?.time??tool.time:t.start;
    const prev=starts.at(-1)?.binding||assigned;
    if(JSON.stringify(b)!==JSON.stringify(prev))starts.push({at,binding:b});
  }
  if(!starts.length||starts[0].at>t.start)starts.unshift({at:t.start,binding:assigned});
  return starts.map(({at,binding},i)=>{
    const end=starts[i+1]?.at??t.end;
    const within=x=>x>=at&&(!starts[i+1]||x<end);
    const req=t.req.filter(r=>within(r.time));
    const tools=t.tools.filter(r=>within(r.time)).map(r=>({...r,idx:r.idx==null?undefined:req.indexOf(t.req[r.idx])}));
    return {...t,binding,start:at,end,req,tools,comp:t.comp.filter(within),
      answer:starts[i+1]?'':t.answer,id:hash(t.id+'/'+i)};
  }).filter(s=>s.end>s.start||s.req.length||s.tools.length);
}

const commands=/\b(?:bash|exec_command|powershell|shell|exec)\b/i;
export function toolKind(name){
  if(commands.test(name))return 'shell';
  if(/^(wait|spawn_agent|send_message|wait_agent|followup_task)$/i.test(name))return 'agents';
  return /^(read|write|edit|skill|grep|glob|apply_patch|web|search|agent)$/i.test(name)?name.toLowerCase():'other';
}
export function source(tool,cat){
  const command=String(tool.input??'').replaceAll('\\','/');
  const read=/^(read|skill)$/i.test(tool.name)?command:
    command.match(/(?:^|[\s"'])(?:Get-Content|cat)\s+(?:(?:-Raw|-LiteralPath|-Path)\s+)*["']?([^\s'";|]+)/i)?.[1];
  if(!read)return {key:hash(command),label:null};
  const known=read.match(/(?:^|\/)((?:SKILL|AGENTS|testing|coverage|review-protocol|process|domains|domain-temporal)\.md)$/i)?.[1];
  return {key:hash(read),label:known||null,read:true,range:tool.range||hash(command),cat};
}
