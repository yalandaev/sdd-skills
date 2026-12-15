import {readFileSync,writeFileSync} from 'node:fs'
import {variant,score} from './suite.mjs'
import {read} from './parse.mjs'
import {run,validatedName} from './blind.mjs'

const [, ,action,name,path]=process.argv
if(action==='build'&&name==='full'&&!path){
  writeFileSync(new URL('../defective/spec.md',import.meta.url),variant('full'))
}else if(action==='input'&&name&&!path){
  process.stdout.write(read('benchmark/prompt.md').trim()+'\n\n'+variant(name))
}else if(action==='run'&&name&&!path){
  console.log(JSON.stringify(run(name),null,2))
}else if((action==='score' || action==='score-run')&&name&&path){
  const isolated=action==='score-run'
  const selected=isolated?validatedName(name):name
  const findings=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))
  console.log(JSON.stringify({...score(selected,findings),isolated},null,2))
}else throw Error('Use build full | input VARIANT | run VARIANT | score-run ID FILE | score VARIANT FILE')
