import {execFileSync} from 'node:child_process'
import {readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRow, accumulate} from '../../shared/telemetry/metrics.mjs'
import {spec} from './scale.mjs'

const read = p => readFileSync(p,'utf8')
const dir = 'tests/consistency/'
const cases = JSON.parse(read(dir+'cases.json'))
const cwd = mkdtempSync(join(tmpdir(),'sdd-bench-'))
const paired = process.argv[2]==='--paired'
const out = paired ? '.tmp/consistency/paired/' : '.tmp/consistency/'
mkdirSync(out,{recursive:true})
const model = process.env.BENCH_MODEL || 'gpt-6-sol'
const files = ['skills/sdd-spec/SKILL.md','skills/sdd-spec/references/interview.md',
  'shared/references/document-checks.md','shared/references/domain-temporal.md']
const baseline = f => execFileSync('git',['show','ee094f3:'+f],{encoding:'utf8'})
const task = 'Проведи внутреннюю проверку перед завершением интервью по приведённым инструкциям. Только синтетические независимые задачи, все факты ниже. Не используй инструменты, не читай файлы. Укажи только существенные пробелы в заданных границах. Для каждого ID одна строка: ID и OK либо конкретная ситуация и краткий вопрос владельцу. Без вступления.\n'
const scale = process.argv[2]==='--scale'
const schedule = scale ? ['N20','N50','N100','N200'] : paired ? Array.from({length:10},(_,i)=>
  (i%2 ? ['B2','B'] : ['B','B2']).map(v=>v+'-'+(i+1))).flat() : process.argv.slice(2)
function frozen(file){
  return execFileSync('git',['show','021cb7d:'+file],{encoding:'utf8'}).replaceAll('\r\n','\n')
}
const specs = scale && schedule.map(id=>spec(Number(id.slice(1)),cases))
for(const id of schedule){
  if((paired||scale) && existsSync(out+id+'.json')) continue
  if(!paired && !scale && !/^[ABC][123]$/.test(id)) throw Error(id)
  const round = Number(paired?id.split('-')[1]:id[1])
  const offset = ((round-1)*3)%cases.length
  const batch = [...cases.slice(offset),...cases.slice(0,offset)].map(([k,s])=>k+' '+s).join('\n')
  let instructions = files.map(paired||scale?frozen:id[0]==='A'?baseline:read).join('\n')
  if(id.startsWith('B2-')){
    const marker = '## Что запускает действие'
    if(instructions.split(marker).length!==2) throw Error(marker)
    instructions = instructions.replace(marker,read(dir+'paired/b2.md').trim()+'\n\n'+marker)
  }
  const prompt = instructions+'\n'+(scale ?
    'Проведи внутреннюю проверку требований перед завершением интервью. Все факты ниже, инструменты не используй. Перечисли только существенные логические дефекты в заданных границах. Для каждого дай FT, конкретный пример и короткий вопрос владельцу. Если дефектов нет, ответь OK.\n'+specs[schedule.indexOf(id)] :
    task+batch)
  const start = Date.now()
  const row = createRow({session:id,client:'codex'},{role:'spec'},{id,start,model},[])
  function ask(input){
    const from = Date.now()
    const raw = execFileSync('codex',['exec','--ignore-user-config','--skip-git-repo-check',
      '--ephemeral','--sandbox','read-only','--model',model,'-c','model_reasoning_effort="low"','--json','-'],
      {cwd,input,encoding:'utf8',timeout:180000,stdio:['pipe','pipe','ignore']})
    const end = Date.now()
    const events = raw.trim().split(/\r?\n/).map(s=>JSON.parse(s))
    const items = events.filter(e=>e.type==='item.completed').map(e=>e.item)
    const answer = items.findLast(i=>i.type==='agent_message')?.text
    const u = events.find(e=>e.type==='turn.completed')?.usage
    if(!answer || !u || items.some(i=>i.type.endsWith('_call')||i.type==='command_execution')) throw Error(raw.slice(-500))
    accumulate(row,{start:from,end,tools:[],comp:[],answer,req:[{time:end,input:u.input_tokens,
      cache:u.cached_input_tokens,output:u.output_tokens,reasoning:u.reasoning_output_tokens,
      total:u.input_tokens+u.output_tokens}]})
    return answer
  }
  let extra = ''
  if(id[0]==='C') extra = solve(ask,prompt)
  const answer = ask(prompt+extra)
  const {input_tokens,output_tokens,cached_input_tokens,duration_ms,requests} = row
  const result = {id,model,input_tokens,output_tokens,cached_input_tokens,duration_ms,requests,answer,extra}
  if(scale) result.context_peak=row.context_peak
  writeFileSync(out+id+'.json',JSON.stringify(result,null,2))
  console.log(id,duration_ms,input_tokens,output_tokens,paired?'':answer)
}

function solve(ask,prompt){
  const instructions = read(dir+'z3.md')
  const raw = ask(prompt+'\n'+instructions+
    '\nПервый этап. Вместо ответа владельцу выдай только JSON массив из 8 троек [ID, гипотеза по-русски, SMT-LIB строка]. Внешний стенд сам запустит Z3 отдельно для каждой строки, добавит check-sat и вернёт ответы. В каждой строке только declare-const и assert с простыми латинскими именами. Без комментариев, кавычек, команд проверки и вывода.')
  const queries = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g,''))
  const pending = new Set(cases.map(([id])=>id))
  const results = queries.map(([id,h,s])=>{
    if(!pending.delete(id) || !/^[\w\s()+*<>=-]+$/.test(s) ||
      /\((?!declare-const\s|assert\s|and\s|or\s|not\s|ite\s|distinct\s|xor\s|[+*<>=-]+\s)/.test(s))
      throw Error('Unsupported query: '+s)
    const run = suffix => execFileSync(process.env.Z3 || 'z3',['-in','-smt2','-T:3','-memory:128'],
      {input:s+'\n(check-sat)\n'+suffix,encoding:'utf8',timeout:5000}).trim()
    const status = run('')
    return [id,h,s,status==='sat'?run('(get-model)'):status]
  })
  if(pending.size) throw Error('Missing queries')
  return '\n'+instructions+'\nЗадачи уже проверены внешним стендом. Вот гипотезы, формулы и ответы Z3. Дай итог в формате задания.\n'+JSON.stringify(results)
}
