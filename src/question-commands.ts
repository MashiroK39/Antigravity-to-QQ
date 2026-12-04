import type { QuestionAnswer, QuestionEntry } from './desktop-questions.js';

export const ANSWER_USAGE='选择：/answer Q7 2；多选：/answer Q7 1,3；自定义：/answer Q7 text 内容；跳过：/answer Q7 skip。只有一个待答提问时可省略 Q7。发送 /question 重新查看。简写：/ans 作答，/ques 查看提问。';
export type AnswerCommand={id?:number;index?:number;value:string};
export function parseAnswer(command:string):AnswerCommand|undefined {
  const match=/^\/(?:answer|ans)\s+(?:(Q([1-9][0-9]*)(?:\.([1-9][0-9]*))?)\s+)?([\s\S]+)$/i.exec(command.trim());
  if(!match)return;
  const id=match[2]?Number(match[2]):undefined,index=match[3]?Number(match[3])-1:undefined;
  if((id!==undefined&&!Number.isSafeInteger(id))||(index!==undefined&&!Number.isSafeInteger(index)))return;
  return {id,index,value:match[4].trim()};
}
export function questionAnswer(entry:QuestionEntry,value:string):QuestionAnswer {
  if(value==='skip')return {selectedOptionIds:[],writeInResponse:'',skipped:true};
  const text=/^text\s+([\s\S]+)$/.exec(value);
  if(text){
    const writeInResponse=text[1].trim();
    if(!writeInResponse||writeInResponse.length>20000)throw new Error('自定义答案应为 1–20,000 字符。');
    return {selectedOptionIds:[],writeInResponse,skipped:false};
  }
  if(!/^[1-9][0-9]*(?:\s*[,，]\s*[1-9][0-9]*)*$/.test(value))throw new Error(ANSWER_USAGE);
  const indexes=value.split(/[,，]/).map(n=>Number(n.trim())-1);
  if(indexes.some(i=>!Number.isSafeInteger(i)||i<0||i>=entry.options.length)||new Set(indexes).size!==indexes.length)
    throw new Error('选项编号不存在或重复，请发送 /question 查看。');
  if(!entry.isMultiSelect&&indexes.length!==1)throw new Error('这道题只能选择一个选项。');
  return {selectedOptionIds:indexes.map(i=>entry.options[i].id),writeInResponse:'',skipped:false};
}
