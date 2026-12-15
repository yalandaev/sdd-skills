import {readFileSync,writeFileSync} from 'node:fs'
import {variant,score} from './suite.mjs'
import {review,validatedName,prepare} from './review.mjs'
import {interview,interviewReport} from './interview.mjs'

const [, ,action,name,path]=process.argv
if(action==='build'&&name==='full'&&!path){
  writeFileSync(new URL('../defective/spec.md',import.meta.url),variant('full'))
}else if(action==='input'&&name&&(!path||/^[123]$/.test(path))){
  process.stdout.write(prepare(name,Number(path??1)-1))
}else if(['review','run'].includes(action)&&name&&!path){
  console.log(JSON.stringify(review(name),null,2))
}else if(action==='interview'&&!path){
  console.log(JSON.stringify(interview(name===undefined?undefined:Number(name)),null,2))
}else if(action==='interview-report'&&name&&!path){
  console.log(JSON.stringify(interviewReport(name),null,2))
}else if((action==='score' || action==='score-run')&&name&&path){
  const isolated=action==='score-run'
  const selected=isolated?validatedName(name):name
  const findings=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))
  console.log(JSON.stringify({...score(selected,findings),isolated},null,2))
}else throw Error('Use review VARIANT | input VARIANT [1..3] | interview [ROUNDS] | interview-report ID | score-run ID FILE | score VARIANT FILE | build full')
