import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function objectId(type,bytes,algorithm) {
  return createHash(algorithm).update(type+' '+bytes.length+'\0').update(bytes).digest('hex');
}
export const blobId=(bytes,algorithm)=>objectId('blob',bytes,algorithm);

export function manifest(dir,names,algorithm) {
  return names.map(name=>{
    let file=dir;
    for(const part of name.split('/')){
      if(!part || part==='.' || part==='..' || /[\\:\0]/.test(part)) throw Error('Недопустимый путь '+name);
      file=path.join(file,part);
      if(fs.lstatSync(file).isSymbolicLink())throw Error('Ссылка: '+file);
    }
    if(!fs.lstatSync(file).isFile())throw Error('Нет обычного файла '+file);
    return blobId(fs.readFileSync(file),algorithm)+'\t'+name+'\n';
  }).join('');
}

export function verifyTrees(store,roots) {
  if(!roots.length)return;
  const git=(args,input)=>execFileSync('git',['--no-replace-objects','--git-dir='+store,...args],
    {input,windowsHide:true,maxBuffer:256*1024*1024});
  const algorithm=git(['rev-parse','--show-object-format']).toString().trim();
  const width=algorithm==='sha256'?32:20;
  const types=new Map();
  function add(id,type){
    if(id.length!==width*2 || !/^[0-9a-f]+$/.test(id) || types.has(id)&&types.get(id)!==type)
      throw Error('Неверный объект '+id);
    types.set(id,type);
  }
  for(const root of new Set(roots)){
    add(root,'tree');
    const listing=git(['ls-tree','-rtz',root]).toString('latin1');
    for(const entry of listing.split('\0')){
      if(!entry)continue;
      const [,type,id]=entry.split('\t',1)[0].split(' ');
      if(type!=='commit')add(id,type); // gitlink относится к другому хранилищу
    }
  }
  const input=[...types.keys()].join('\n')+'\n';
  const headers=git(['cat-file','--batch-check'],input).toString().trimEnd().split('\n');
  // Не буферизуем весь проект в памяти. На крупном наборе Git сам читает содержимое.
  let total=0,position=0;
  for(const [id,type] of types){
    const header=headers[position++];
    if(!header?.startsWith(id+' '+type+' '))throw Error('Отсутствует объект '+id);
    total+=Number(header.split(' ')[2])+header.length+2;
  }
  if(total>32*1024*1024){
    git(['fsck','--full','--no-reflogs','--no-dangling']);
    return;
  }
  const bytes=git(['cat-file','--batch'],input);
  let offset=0,index=0;
  for(const [id,type] of types){
    const end=bytes.indexOf(10,offset);
    const header=bytes.toString('ascii',offset,end);
    const size=Number(header.split(' ')[2]);
    const data=bytes.subarray(end+1,end+1+size);
    if(header!==headers[index++] || header!==id+' '+type+' '+size || data.length!==size ||
        bytes[end+1+size]!==10 || objectId(type,data,algorithm)!==id)
      throw Error('Повреждён или отсутствует объект '+id+' в '+store);
    offset=end+2+size;
  }
  if(offset!==bytes.length || index!==headers.length)throw Error('Неполная сверка объектов '+store);
}

// Список Git и имена файлов сохраняем как байты, включая переводы строк.
function untracked(){
  const algorithm=execFileSync('git',['rev-parse','--show-object-format'],{encoding:'utf8'}).trim();
  const data=fs.readFileSync(0);
  for(let offset=0;offset<data.length;){
    const end=data.indexOf(0,offset);
    if(end<0)throw Error('Незавершённое имя файла');
    const file=data.subarray(offset,end);
    offset=end+1;
    const info=fs.lstatSync(file);
    process.stdout.write(file);
    process.stdout.write('\0');
    if(info.isSymbolicLink()){
      process.stdout.write('symlink\0');
      process.stdout.write(fs.readlinkSync(file,{encoding:'buffer'}));
    }else if(info.isFile()){
      process.stdout.write(blobId(fs.readFileSync(file),algorithm));
    }else throw Error('Необычный новый файл '+file);
    process.stdout.write('\n\0');
  }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const [cmd,dir,...names]=process.argv.slice(2);
  if(cmd==='untracked')untracked();
  else if(cmd==='trees')verifyTrees(dir,names);
  else if(cmd==='manifest'){
    const algorithm=execFileSync('git',['rev-parse','--show-object-format'],{encoding:'utf8'}).trim();
    process.stdout.write(manifest(dir,names,algorithm));
  } else throw Error('Неизвестная проверка '+cmd);
}
