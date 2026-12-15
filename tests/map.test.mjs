import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {fileURLToPath} from 'node:url'

const script=fileURLToPath(new URL('../skills/sdd-spec/scripts/map.mjs',import.meta.url))
test('MCP returns map and demo tree',()=>{
 const input=['initialize','tools/list','tools/call','resources/read'].map((method,id)=>
   JSON.stringify({jsonrpc:'2.0',id,method,params:{name:'show_interview',uri:'ui://sdd/map.html'}})).join('\n')
 const result=spawnSync(process.execPath,[script,'mcp-demo'],{input,encoding:'utf8'})
 const [,list,call,read]=result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line).result)
 assert.equal(list.tools[0]._meta.ui.resourceUri,read.contents[0].uri)
 assert.match(read.contents[0].text,/ui\/initialize/)
 assert.equal(call.structuredContent.rows.length,7)
})
test('live tree outside project and invalid updates',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'sdd-map-'))
 const cwd=fs.mkdirSync(path.join(home,'project'),{recursive:true})
 const opts={cwd,env:{...process.env,HOME:home,USERPROFILE:home}}
 const spec=path.join(cwd,'spec.md')
 const update=rows=>spawnSync(process.execPath,[script,'update',spec],{...opts,input:JSON.stringify(rows)}).status
 const rows=[['root',null,'Тема','open','Вопрос']]
 assert.equal(update(rows),0)
 const child=spawn(process.execPath,[script,'serve',spec],opts)
 t.after(()=>child.kill())
 const url=String((await once(child.stdout,'data'))[0]).trim()
 assert.equal((await fetch(new URL('/',url))).status,404)
 const read=async()=> (await (await fetch(url+'data')).json()).rows
 assert.deepEqual(await read(),rows)
 rows.push(['Q1','root','Выбор','now','Да?'])
 assert.equal(update(rows),0)
 assert.notEqual(update([...rows,rows[1]]),0)
 assert.deepEqual(await read(),rows)
 assert.deepEqual(fs.readdirSync(cwd),[])
})
