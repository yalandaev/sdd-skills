// Both runners pass JSON on stdin. The hook never writes to the model.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
try{
  let raw='';
  process.stdin.setEncoding('utf8');
  for await(const chunk of process.stdin){
    raw+=chunk;
    if(raw.length>4_000_000)break;
  }
  const msg=JSON.parse(raw);
  if(['Stop','SubagentStop'].includes(msg.hook_event_name)&&msg.session_id&&path.isAbsolute(msg.cwd)){
    let at=path.resolve(msg.cwd);
    while(path.dirname(at)!==at&&!fs.existsSync(path.join(at,'.git')))at=path.dirname(at);
    if(fs.existsSync(path.join(at,'.git'))&&!fs.existsSync(path.join(at,'.sdd','.telemetry','disabled'))){
      const client=process.argv[2]==='zcode'?'zcode':'codex';
      const id=client==='codex'?msg.thread_id||msg.session_id:msg.session_id;
      if(/^[\w.:-]{1,160}$/.test(id)){
        const child=spawn(process.execPath,[fileURLToPath(new URL('index.mjs',import.meta.url)),'hook',client,id],
          {cwd:at,stdio:'ignore',detached:true,windowsHide:true});
        child.on('error',()=>{});child.unref();
      }
    }
  }
}catch{/* unavailable telemetry must not affect Stop */}
