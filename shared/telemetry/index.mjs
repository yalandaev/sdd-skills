import fs from 'node:fs';
import path from 'node:path';
import {atomic,git,getStore,locked,check} from './storage.mjs';
import {marker,segment} from './events.mjs';
import {clientReader} from './clients.mjs';
import {collect} from './collect.mjs';
import {report} from './report.mjs';

const [command,client,id,...args]=process.argv.slice(2);
const hook=command==='hook';
const help='node shared/telemetry/index.mjs enable | disable | status | report | collect codex|zcode ID [CHANGE ROLE [T-001] [LENS]]';
async function main(){
  if(!command||command==='--help'){console.log(help);return}
  if(hook)await new Promise(resolve=>setTimeout(resolve,750));
  const root=fs.realpathSync(git(process.cwd(),'rev-parse','--show-toplevel'));
  const meta=path.join(root,'.sdd','.telemetry');
  const exists=fs.existsSync(path.join(meta,'enabled.json'));
  const off=fs.existsSync(path.join(meta,'disabled'))||
    (!exists&&fs.existsSync(path.join(meta,'sources.json')));
  if(command==='status'||(command==='disable'&&off)){
    console.log(off?'Сбор отключён в этом проекте':exists?'Сбор включён':'Сбор включён по умолчанию. Ожидается работа SDD.');
    return;
  }
  check(!off||command==='enable','Сбор отключён в этом проекте');
  let since=Date.now();
  if(hook&&!exists){
    // Seed from the current SDD turn only. Never initialise ordinary chats.
    const reader=clientReader(client,root);
    try{
      const last=reader.read(id,'latest').turns.at(-1);
      if(!last||!segment(last).some(p=>p.binding))return;
      since=last.start;
    }finally{reader.close()}
  }
  if(command==='report'&&!exists){
    console.log('Сбор включён по умолчанию. Пока нет записей SDD.');
    return;
  }
  const store=getStore(root,command==='enable'||command==='disable'?true:
    hook||command==='collect'?'auto':false,since);
  if(command==='enable'){
    console.log('Сбор включён для проекта '+store.project+' с '+new Date(store.since).toISOString());
    return;
  }
  if(command==='disable'){
    locked(store,()=>{
      atomic(store.disabled,'1\n');
      fs.unlinkSync(store.enabled);
    });
    console.log('Сбор отключён. Ранее записанные метрики сохранены.');
    return;
  }
  if(command==='report'){
    const result=locked(store,()=>{
      const data=collect(store,{refresh:true});
      return {...data,files:report(store,data.rows)};
    });
    console.log('Попыток ролей: '+result.rows.length);
    for(const problem of result.problems)console.warn(problem);
    console.log(result.files.join('\n'));
    return;
  }
  check((command==='collect'||hook)&&id&&['codex','zcode'].includes(client),help);
  const bind=args.length?marker('[sdd:'+args.join(' ')+']'):undefined;
  check(!args.length||bind,'Неизвестный формат привязки');
  const data=locked(store,()=>collect(store,{client,id,bind,history:!hook}));
  if(!hook)console.log('Новых интервалов: '+data.processed+' · попыток ролей: '+data.rows.length);
}
main().catch(e=>{
  if(hook)return;
  console.error(e.code==='ERR_UNKNOWN_BUILTIN_MODULE'?'Для чтения локальной базы нужен Node.js с node:sqlite.':e.message);
  process.exitCode=1;
});
