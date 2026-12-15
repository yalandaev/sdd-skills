import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';

export const packageDir=fileURLToPath(new URL('../../',import.meta.url));
export const hash=s=>createHash('sha256').update(String(s)).digest('hex').slice(0,20);
export const slug=/^[\p{L}\d_][\p{L}\d_.-]{0,95}$/u;
export function check(value,message){ if(!value) throw new Error(message); }
export function regular(p,dir=false){
  const s=fs.lstatSync(p,{throwIfNoEntry:false});
  return !!s && !s.isSymbolicLink() && s[dir?'isDirectory':'isFile']();
}
export function localFile(root,...components){
  let p=root;
  for(const name of components){
    if(!name || name==='.' || name==='..' || /[\\/:]/.test(name))return;
    p=path.join(p,name);
    if(fs.lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink())return;
  }
  return p;
}
export function textFile(p,max=4*1024*1024){
  if(p && regular(p) && fs.statSync(p).size<=max)return fs.readFileSync(p,'utf8');
}
export function git(root,...args){
  return execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore'],windowsHide:true,timeout:5000}).trim();
}
function folder(p){
  if(!fs.existsSync(p))fs.mkdirSync(p,{mode:0o700});
  check(regular(p,true),'Нужен обычный каталог без ссылок');
}
export function atomic(p,text){
  check(!fs.lstatSync(p,{throwIfNoEntry:false})||regular(p),'Нельзя писать по ссылке');
  const tmp=p+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(tmp,text,{flag:'wx',mode:0o600});
  try{fs.renameSync(tmp,p)}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
}
export function getStore(cwd,enable=false,since=Date.now()){
  const root=fs.realpathSync(git(cwd,'rev-parse','--show-toplevel'));
  const dir=path.join(root,'.sdd'),meta=path.join(dir,'.telemetry');
  const enabled=path.join(meta,'enabled.json');
  if(enable){
    folder(dir);
    if(!fs.lstatSync(path.join(dir,'.gitignore'),{throwIfNoEntry:false}))
      fs.writeFileSync(path.join(dir,'.gitignore'),'*\n',{flag:'wx'});
  }
  check(regular(dir,true),'Телеметрия не включена');
  check(!git(root,'ls-files','--','.sdd'),'Файлы .sdd находятся в индексе Git');
  const ignored=p=>git(root,'check-ignore','-q','--',path.relative(root,p).replaceAll('\\','/'));
  if(enable)folder(meta);
  check(regular(meta,true),'Телеметрия не включена');
  ignored(enabled);
  const disabled=path.join(meta,'disabled');
  ignored(disabled);
  if(fs.existsSync(disabled)){
    check(enable===true,'Сбор отключён в этом проекте');
    atomic(enabled,JSON.stringify({since,project:hash(root)}));
    fs.unlinkSync(disabled);
  }
  if(enable && !fs.existsSync(enabled))atomic(enabled,JSON.stringify({since,project:hash(root)}));
  const config=JSON.parse(textFile(enabled)??'null');
  check(config?.project===hash(root)&&Number.isSafeInteger(config.since),'Телеметрия не включена для этого проекта');
  return {root,dir,meta,enabled,disabled,ignored,...config};
}
export function releaseInfo(){
  const version=JSON.parse(fs.readFileSync(path.join(packageDir,'plugin.json'),'utf8')).version;
  const h=createHash('sha256');
  function visit(base){
    for(const f of fs.readdirSync(base).sort()){
      const p=path.join(base,f);
      if(regular(p,true))visit(p);
      else if(regular(p)&&/\.(md|sh|mjs|json|html|yaml)$/.test(f))
        h.update(path.relative(packageDir,p).replaceAll('\\','/')).update('\0').update(fs.readFileSync(p,'utf8').replaceAll('\r\n','\n')).update('\0');
    }
  }
  for(const d of ['skills','shared','hooks','.codex-plugin'])visit(path.join(packageDir,d));
  return {version,revision:h.digest('hex').slice(0,12)};
}
export function locked(store,work){
  const lock=path.join(store.meta,'writer.lock');
  store.ignored(lock);
  for(let n=0;;n++){
    try{fs.writeFileSync(lock,String(process.pid),{flag:'wx'});break}
    catch(e){
      if(e.code!=='EEXIST'||n>100)throw e;
      const pid=Number(textFile(lock));
      if(Number.isInteger(pid)&&pid>0){
        try{process.kill(pid,0)}catch(error){
          if(error.code==='ESRCH'&&textFile(lock)===String(pid))fs.unlinkSync(lock);
        }
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
    }
  }
  try{
    check(!fs.existsSync(store.disabled),'Сбор отключён в этом проекте');
    return work();
  }finally{fs.unlinkSync(lock)}
}
export function readRows(store){
  const rows=[];
  for(const f of fs.readdirSync(store.dir)){
    if(!f.endsWith('.metrics.jsonl')||!slug.test(f.slice(0,-14)))continue;
    const file=path.join(store.dir,f);
    store.ignored(file);
    check(regular(file),'Неверный файл метрик');
    for(const line of fs.readFileSync(file,'utf8').split('\n')){
      if(!line)continue;
      const r=JSON.parse(line);
      check(r.schema===1&&r.change+'.metrics.jsonl'===f&&r.project===store.project,'Несовместимая запись телеметрии');
      rows.push(r);
    }
  }
  return rows;
}
export function writeRows(store,rows){
  for(const change of new Set(rows.map(r=>r.change))){
    check(slug.test(change),'Неверный ID изменения');
    const dest=path.join(store.dir,change+'.metrics.jsonl');
    store.ignored(dest);
    const text=rows.filter(r=>r.change===change).sort((a,b)=>a.start-b.start||a.id.localeCompare(b.id)).map(r=>JSON.stringify(r)+'\n').join('');
    if(textFile(dest,Infinity)!==text)atomic(dest,text);
  }
}
