import {spawnSync} from 'node:child_process'
import {mkdtempSync,realpathSync,rmdirSync,writeFileSync,unlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute,sep} from 'node:path'
import {fileURLToPath} from 'node:url'

const repo = realpathSync(fileURLToPath(new URL('../../../../',import.meta.url)))
const disabled = ['shell_tool','unified_exec','shell_snapshot','apps','plugins','hooks','memories',
  'multi_agent','multi_agent_v2','browser_use','computer_use','view_image','image_generation','goals',
  'code_mode_host','code_mode','in_app_browser','skill_mcp_dependency_install','shell_snapshot_v2']
export const args = ['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check',
  '--strict-config','--json','--model',process.env.SDD_BENCH_PROFILE==='astra'?'gpt-6.3-astra':'gpt-6-sol',
  ...disabled.flatMap(key=>['--disable',key]),'--enable','skip_host_skill_discovery',
  ...['model_reasoning_effort="low"','approval_policy="never"','web_search="disabled"','suppress_unstable_features_warning=true',
    'project_doc_max_bytes=0','default_permissions="blind"',
    'permissions.blind.filesystem={":workspace_roots"="read"}',
    'permissions.blind.network.enabled=false'].flatMap(setting=>['-c',setting]),'-']

export function temporary(work){
  const base = realpathSync(tmpdir())
  const rel=relative(repo,base)
  if(!(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))) throw Error('Temporary directory inside repository')
  const cwd=mkdtempSync(join(base,'session-'))
  try{return work(cwd)}finally{rmdirSync(cwd)}
}

export function session(input,spawn=spawnSync,schema,role){
  return temporary(cwd=>{
  const command=args.slice()
  const format=join(cwd,'format.json')
  let written=false
  try{
    if(schema){
      writeFileSync(format,JSON.stringify(schema),{flag:'wx'})
      written=true
      command.splice(-1,0,'--output-schema',format)
    }
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(path|systemroot|windir|comspec|pathext|home|userprofile|localappdata|appdata|lang|tmpdir|tmp|temp)$/i.test(k)))
    return spawn('codex',command,{cwd,env,input,encoding:'utf8',timeout:role==='spec/draft'?600_000:240_000,maxBuffer:4*1024*1024,windowsHide:true})
  }finally{
    if(written) unlinkSync(format)
  }
  })
}
