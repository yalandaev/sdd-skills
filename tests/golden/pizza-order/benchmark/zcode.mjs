import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {writeFileSync,unlinkSync} from 'node:fs'
import {temporary} from './codex.mjs'

export const cli=process.env.SDD_ZCODE_CLI||'F:/Programs/ZCode/resources/glm/zcode.cjs'
const blocked='Bash,Read,Write,Edit,MultiEdit,Glob,Grep,Agent,Task,WebSearch,WebFetch,ToolSearch,Skill,NotebookEdit,PowerShell,AskUserQuestion'
export function zVerify({response,sessionId,turnId,usage,projection,tools,requests}){
  assert.ok(sessionId && turnId && response?.trim() && projection?.status==='idle' && projection.turnCount===1)
  assert.ok(tools===0 && usage.modelRequestCount===1 && requests.length===1 &&
    usage.webFetchRequests===0 && usage.webSearchRequests===0,'Unexpected tools or additional requests')
  const r=requests[0]
  assert.ok(/^glm-/i.test(r.model_id)&&r.variant&&r.status==='completed','Expected GLM')
  assert.ok([r.input_tokens,r.output_tokens,r.cache_read_input_tokens].every(n=>Number.isSafeInteger(n)&&n>=0))
  return {thread:sessionId,answer:response,model:r.model_id,effort:r.variant,
    usage:{input_tokens:r.input_tokens,output_tokens:r.output_tokens,
      cached_input_tokens:r.cache_read_input_tokens,reasoning_output_tokens:r.reasoning_tokens}}
}

export function zSession(input,_,schema){
  return temporary(cwd=>{
    const file=join(cwd,'input.md')
    writeFileSync(file,input+(schema?'\nВерни только JSON по схеме '+JSON.stringify(schema):''),{flag:'wx'})
    try{
      const r=spawnSync(process.execPath,[cli,'--cwd',cwd,'--mode','guarded','--json','--no-color',
        '--disallowed-tools',blocked,'--attach',file,'-p','Выполни задание из приложенного текста. Не вызывай инструменты.'],
        {cwd,timeout:360000,encoding:'utf8',maxBuffer:4194304,windowsHide:true})
      if(r.status!==0) throw Error('ZCode failed: '+(r.error?.code??r.status))
      const data=JSON.parse(r.stdout)
      const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite')
      const db=new DatabaseSync(join(homedir(),'.zcode/cli/db/db.sqlite'),{readOnly:true})
      try{
        const {sessionId,turnId}=data
        data.requests=db.prepare('SELECT model_id,variant,status,input_tokens,output_tokens,cache_read_input_tokens,reasoning_tokens FROM model_usage WHERE session_id=? AND turn_id=?').all(sessionId,turnId)
        data.tools=db.prepare("SELECT (SELECT count(*) FROM tool_usage WHERE session_id=?) + (SELECT count(*) FROM part WHERE session_id=? AND json_extract(data,'$.type')='tool') n").get(sessionId,sessionId).n
      }finally{db.close()}
      return {...r,stdout:'ZCODE\n'+JSON.stringify(data)}
    }finally{unlinkSync(file)}
  })
}
