import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { readQuestionsExpression, answerQuestionExpression, type DesktopQuestion } from '../src/desktop-questions.js';
import { parseAnswer, questionAnswer } from '../src/question-commands.js';

const id='aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',trajectory='eeeeeeee-1111-2222-3333-ffffffffffff';
const question:DesktopQuestion={trajectoryId:trajectory,stepIndex:2,questions:[{question:'周末怎么过？',options:[{id:'coffee',text:'喝咖啡'},{id:'walk',text:'去散步'}],isMultiSelect:false}]};
function fixture(){
  const dom=new JSDOM('<body class="theme-standalone"><div class="agy-shell"></div></body>',{url:`https://127.0.0.1:12345/c/${id}`,runScripts:'outside-only'});
  (dom.window as any).__APP_CONFIG__={csrfToken:'SECRET'};
  const steps:any[]=[{type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text:'prompt'}]}},
    {type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',status:'CORTEX_STEP_STATUS_DONE',plannerResponse:{response:'我想了解你的偏好',messageId:'before',thinking:'PRIVATE'}},
    {type:'CORTEX_STEP_TYPE_ASK_QUESTION',status:'CORTEX_STEP_STATUS_WAITING',askQuestion:{questions:question.questions},metadata:{sourceTrajectoryStepInfo:{cascadeId:id,trajectoryId:trajectory,stepIndex:2}}}];
  const calls:Array<{method:string;body:any}>=[];
  let failSubmit=false;
  (dom.window as any).fetch=async(url:string,init:any)=>{
    assert.equal(init.headers['x-codeium-csrf-token'],'SECRET');
    const method=url.split('/').at(-1)!,body=JSON.parse(init.body);calls.push({method,body});
    if(method==='HandleCascadeUserInteraction'){
      if(failSubmit)throw new Error('network failed');
      return {ok:true,json:async()=>({})};
    }
    return {ok:true,json:async()=>method==='GetCascadeTrajectory'?{trajectory:{cascadeId:id,trajectoryId:trajectory,steps:steps.slice(0,2)},numTotalSteps:steps.length,status:'CASCADE_RUN_STATUS_RUNNING'}:{steps:steps.slice(body.stepOffset)}};
  };
  return {dom,steps,calls,fail:()=>{failSubmit=true;},read:()=>dom.window.eval(readQuestionsExpression('id:'+id,0,'prompt')),
    answer:(q=question,answers=[questionAnswer(q.questions[0],'2')])=>dom.window.eval(answerQuestionExpression('id:'+id,0,'prompt',q,answers))};
}
test('question reader pages native data and returns public questions and replies without private fields or navigation',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());const actual=await f.read();
  assert.deepEqual(JSON.parse(JSON.stringify(actual.question)),question);
  assert.equal(actual.turn,0);assert.equal(actual.lastReplyStep,1);assert.equal(actual.lastQuestionStep,2);
  assert.equal(actual.replies[0].text,'我想了解你的偏好');
  assert.doesNotMatch(JSON.stringify(actual),/SECRET|PRIVATE/);
  assert.equal(f.calls.length,2);assert.equal(f.dom.window.location.pathname,'/c/'+id);
});
test('answer uses original native interaction IDs and maps displayed choice to the native option ID',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());assert.equal((await f.answer()).status,'submitted');
  const submissions=f.calls.filter(c=>c.method==='HandleCascadeUserInteraction');assert.equal(submissions.length,1);
  const body=submissions[0].body;
  assert.equal(body.cascadeId,id);assert.equal(body.interaction.trajectoryId,trajectory);assert.equal(body.interaction.stepIndex,2);
  assert.deepEqual(body.interaction.askQuestion.responses[0],{...question.questions[0],selectedOptionIds:['walk'],writeInResponse:'',skipped:false});
  assert.equal(body.interaction.askQuestion.cancelled,false);
});
test('native persona scope items do not enter question relays or break original-message checks',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());
  f.steps[0].userInput.items.push({item:{rule:{ruleName:'qq-bridge-角色.md',rulePath:'file:///fixture/role.md',description:'PRIVATE_ROLE_BODY'}}},{text:'  '});
  const snapshot=await f.read();assert.deepEqual(JSON.parse(JSON.stringify(snapshot.question)),question);assert.doesNotMatch(JSON.stringify(snapshot),/PRIVATE_ROLE_BODY|qq-bridge/);
  assert.equal((await f.answer()).status,'submitted');assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,1);
});
for(const mode of ['answered','changed','later-turn','permission'] as const)test(`stale or unrelated interaction cannot receive an answer: ${mode}`,async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());
  if(mode==='answered')f.steps[2].status='CORTEX_STEP_STATUS_DONE';
  if(mode==='changed')f.steps[2].askQuestion={questions:[{...question.questions[0],question:'Changed'}]};
  if(mode==='later-turn')f.steps.push({type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text:'another prompt'}]}});
  if(mode==='permission'){delete f.steps[2].askQuestion;f.steps[2].requestedInteraction={permission:{action:'execute'}};}
  assert.equal((await f.answer()).status,'stale');assert.ok(!f.calls.some(c=>c.method==='HandleCascadeUserInteraction'));
});
test('foreign source trajectory and wrong original prompt fail before mutation',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());
  f.steps[2].metadata.sourceTrajectoryStepInfo.cascadeId='foreign';
  await assert.rejects(f.answer(),/归属不一致/);
  f.steps[2].metadata.sourceTrajectoryStepInfo.cascadeId=id;f.steps[0].userInput.items[0].text='wrong';
  await assert.rejects(f.answer(),/原消息校验失败/);assert.ok(!f.calls.some(c=>c.method==='HandleCascadeUserInteraction'));
});
test('ambiguous submission is reported once and the native API is never retried',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());f.fail();assert.equal((await f.answer()).status,'uncertain');
  assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,1);
});
test('native validator rejects invalid answers before the native API',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());
  await assert.rejects(f.answer(question,[{selectedOptionIds:['coffee','walk'],writeInResponse:'',skipped:false}]),/答案格式无效/);
  assert.ok(!f.calls.some(c=>c.method==='HandleCascadeUserInteraction'));
});
test('command syntax supports explicit question numbers, multi-question indexes, multiselect, write-in and skip',()=>{
  assert.deepEqual(parseAnswer('/answer Q12.2 text 我想写代码\n再散步'),{id:12,index:1,value:'text 我想写代码\n再散步'});
  assert.deepEqual(parseAnswer('/answer 2'),{id:undefined,index:undefined,value:'2'});
  assert.equal(questionAnswer(question.questions[0],'2').selectedOptionIds[0],'walk');
  assert.throws(()=>questionAnswer(question.questions[0],'1,2'),/只能/);
  assert.throws(()=>questionAnswer(question.questions[0],'0'),/选择/);
  assert.throws(()=>questionAnswer(question.questions[0],'3'),/不存在/);
  assert.throws(()=>questionAnswer(question.questions[0],'1,1'),/重复/);
  assert.deepEqual(questionAnswer({...question.questions[0],isMultiSelect:true},'1，2').selectedOptionIds,['coffee','walk']);
  assert.equal(questionAnswer(question.questions[0],'skip').skipped,true);
  assert.equal(questionAnswer(question.questions[0],'text 自定义答案').writeInResponse,'自定义答案');
});
