import {readFileSync,writeFileSync} from 'node:fs'
import {variant,score} from './suite.mjs'
import {read} from './parse.mjs'

const [, ,action,name,path]=process.argv
if(action==='build'&&name==='full'&&!path){
  writeFileSync(new URL('../defective/spec.md',import.meta.url),variant('full'))
}else if(action==='input'&&name&&!path){
  process.stdout.write(read('benchmark/prompt.md').trim()+'\n\n'+variant(name))
}else if(action==='score'&&name&&path){
  const findings=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))
  console.log(JSON.stringify(score(name,findings),null,2))
}else throw Error('Use build full | input VARIANT | score VARIANT FILE')
