import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {createInterface} from 'node:readline'

const [, , mode, spec] = process.argv
const html = fs.readFileSync(new URL('./map.html',import.meta.url),'utf8')
const demo = [
 ['root',null,'Отмена рассылки','open','Оператор хочет остановить отправку.'],
 ['goal','root','Кто может отменить','done','Только автор рассылки.'],
 ['rules','root','Правила отмены','open','Уточняем момент отмены.'],
 ['early','rules','До начала отправки','done','Удаляем задачу из очереди.'],
 ['Q7','rules','Во время отправки','now','Разрешить остановку? Уже доставленные сообщения останутся у получателей.'],
 ['provider','root','Возможности провайдера','research','Проверить поддержку отмены.'],
 ['audit','root','Отдельный журнал','out','В этом выпуске достаточно истории статусов.']
]
if (!spec && !['demo','mcp-demo','export'].includes(mode)) throw Error('Specify absolute spec.md path')
const dir = path.join(os.homedir(),'.sdd','sessions',createHash('sha256').update(path.resolve(spec||'demo')).digest('hex'))
const file = path.join(dir,'interview.json')
const read = ()=> spec ? JSON.parse(fs.readFileSync(file,'utf8')) : demo
if(mode==='export'){
 process.stdout.write(html.replace('if(parent===window){','if(true){update('+JSON.stringify({rows:demo,demo:true})+')}else if(parent===window){'))
}else if(mode==='update'){
 let input=''
 process.stdin.setEncoding('utf8')
 for await(const part of process.stdin) input+=part
 const rows=JSON.parse(input.replace(/^\uFEFF/,''))
 const seen=new Set()
 if(!Array.isArray(rows)||!rows.length) throw Error('Empty tree')
 for(const [id,parent,title,status,note] of rows){
   if(!id||seen.has(id)||(seen.size ? !seen.has(parent):parent!==null)||
     ![id,title,note].every(v=>typeof v==='string')||
     !['open','done','now','wait','out','research','review'].includes(status)) throw Error('Invalid node '+id)
   seen.add(id)
 }
 fs.mkdirSync(dir,{recursive:true})
 const tmp=file+randomUUID()
 fs.writeFileSync(tmp,JSON.stringify(rows),{mode:0o600})
 fs.renameSync(tmp,file)
 console.log(file)
}else if(['mcp','mcp-demo'].includes(mode)){
 const uri='ui://sdd/map.html'
 const tool={name:'show_interview',description:'Show interview decisions',inputSchema:{type:'object',properties:{}},_meta:{ui:{resourceUri:uri}}}
 const resource={uri,name:'Interview Map',mimeType:'text/html;profile=mcp-app'}
 for await(const line of createInterface({input:process.stdin})){
   let id=null
   try{
     const req=JSON.parse(line)
     id=req.id
     if(id===undefined) continue
     const handlers={
       initialize:()=>({protocolVersion:'2025-06-18',capabilities:{tools:{},resources:{}},serverInfo:{name:'sdd-map',version:'0.1.0'}}),
       ping:()=>({}),
       'tools/list':()=>({tools:[tool]}),
       'tools/call':()=>{if(req.params.name!==tool.name)throw Error('Unknown tool')
         const rows=read()
         return {content:[{type:'text',text:JSON.stringify(rows)}],structuredContent:{rows,demo:!spec}}},
       'resources/list':()=>({resources:[resource]}),
       'resources/read':()=>{if(req.params.uri!==uri)throw Error('Unknown URI')
         return {contents:[{...resource,text:spec?html:html.replace("const send=message", "update("+JSON.stringify({rows:demo,demo:true})+");const send=message")}]}}
     }
     if(!Object.hasOwn(handlers,req.method)) throw Error('Unsupported method')
     console.log(JSON.stringify({jsonrpc:'2.0',id,result:handlers[req.method]()}))
   }catch(e){console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32603,message:e.message}}))}
 }
}else if(['serve','demo'].includes(mode)){
 read()
 const prefix='/'+randomUUID()+'/'
 let last=Date.now()
 const server=http.createServer((req,res)=>{
   res.setHeader('Cache-Control','no-store')
   res.setHeader('Referrer-Policy','no-referrer')
   if(req.headers.host!=='127.0.0.1:'+server.address().port||req.method!=='GET'||![prefix,prefix+'data'].includes(req.url)){
     res.writeHead(404).end()
     return
   }
   last=Date.now()
   try{
     if(req.url===prefix) res.setHeader('Content-Type','text/html;charset=utf-8').end(html)
     else res.setHeader('Content-Type','application/json').end(JSON.stringify({rows:read(),demo:!spec}))
   }catch{res.writeHead(503).end()}
 })
 server.listen(0,'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port+prefix))
 setInterval(()=>{if(Date.now()-last>120000)server.close()},10000).unref()
}else throw Error('Expected demo, serve, update, mcp or mcp-demo')
