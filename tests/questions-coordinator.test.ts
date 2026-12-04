import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Coordinator } from '../src/coordinator.js';
import { Store } from '../src/store.js';
import type { ReplySegment } from '../src/reply-math.js';
import type { Config } from '../src/config.js';
import type { DesktopBridge, RunOptions } from '../src/desktop.js';
import type { OneBotServer, SendOptions } from '../src/onebot.js';
import type { DesktopQuestion, QuestionRunSnapshot, QuestionSubmission } from '../src/desktop-questions.js';
import type { DesktopBinding, IncomingMessage, Route } from '../src/types.js';

const binding:DesktopBinding={endpoint:'http://127.0.0.1:9222',targetId:'window',targetTitle:'Antigravity',conversationKey:'id:aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',conversationTitle:'Chat'};
const question:DesktopQuestion={trajectoryId:'eeeeeeee-1111-2222-3333-ffffffffffff',stepIndex:2,questions:[{question:'你希望怎么度过周末？',options:[{id:'a',text:'写代码'},{id:'b',text:'去散步'}],isMultiSelect:false}]};
const msg=(id:string,text:string,extra:Partial<IncomingMessage>={}):IncomingMessage=>({selfId:'12345',kind:'private',userId:'67890',messageId:id,text,segments:[],...extra});
async function until(test:()=>boolean){const end=Date.now()+1500;while(!test()){if(Date.now()>end)assert.fail('Timed out');await delay(2);}}
class QQ extends EventEmitter {
  calls:Array<{route:Route;text:string;options?:SendOptions}>=[];
  mixed:Array<{route:Route;segments:ReplySegment[];options?:SendOptions}>=[];
  async sendFormulaMessage(route:Route,segments:ReplySegment[],options?:SendOptions){this.mixed.push({route,segments,options});return 'mixed-'+this.mixed.length;}
  async send(route:Route,text:string,options?:SendOptions){this.calls.push({route,text,options});return 'sent-'+this.calls.length;}
}
class Desktop {
  submissions=0;calls=0;stops=0;prompt='';
  onSubmit:()=>Promise<QuestionSubmission>=async()=>({status:'submitted'});
  snapshot:QuestionRunSnapshot={turn:0,prompt:'',trajectoryId:question.trajectoryId,ended:false,idle:false,question:structuredClone(question),lastQuestionStep:2,lastReplyStep:1,replies:[{id:'1:before',text:'了解一下你的偏好。',done:true}]};
  async resolveWindow(){return binding;}
  async runConversation(_base:unknown,_saved:unknown,_label:string,prompt:string,options:RunOptions){
    this.calls++;this.prompt=prompt;this.snapshot.prompt=prompt;await options.onBinding?.(binding);
    return {status:'waiting' as const,text:'',question:{turn:0,prompt,question:this.snapshot.question!}};
  }
  async readQuestions(){return structuredClone(this.snapshot);}
  async answerQuestion(){this.submissions++;return this.onSubmit();}
  async readConversationReplies(){return {turn:0,prompt:this.prompt,ended:false,replies:this.snapshot.replies};}
  async stop(){this.stops++;}
  complete(){delete this.snapshot.question;this.snapshot.idle=true;this.snapshot.lastReplyStep=3;this.snapshot.replies.push({id:'3:after',text:'已根据你的答案继续完成。',done:true});}
}
function fixture(path=':memory:',desktop=new Desktop()){
  const config:Config={port:18300,onebotPort:18301,adminToken:'admin',onebotToken:'onebot',allowedUserIds:['67890','99999'],allowedGroupIds:['55555'],enabled:true,endpoints:[binding.endpoint],timeoutMs:10000,replyOnReceipt:false,desktop:binding};
  const store=new Store(path),qq=new QQ();let now=100000;
  const coordinator=new Coordinator(config,store,qq as unknown as OneBotServer,desktop as unknown as DesktopBridge,{now:()=>now});
  return {store,qq,desktop,coordinator,config,advance:()=>{now+=6000;},async start(extra:Partial<IncomingMessage>={}){
    await coordinator.receive(msg('start','请向我提问',extra));await until(()=>store.questionRuns().length===1);await until(()=>!coordinator.getStatus().activeTaskId);
    return store.questions(store.questionRuns()[0].task.id)[0];
  },async close(){await coordinator.shutdown();store.close();}};
}
test('question reaches QQ; answer bypasses the blocked queue and final public replies reach the original route once',async t=>{
  const f=fixture();t.after(()=>f.close());const q=await f.start();
  assert.ok(f.qq.calls.some(c=>c.text.includes('写代码')&&c.text.includes('[Q'+q.id+']')));
  assert.equal(f.store.blockers().length,1);
  const answer=msg('answer','/answer 2');await f.coordinator.receive(answer);await f.coordinator.receive(answer);
  assert.equal(f.desktop.submissions,1);assert.equal(f.desktop.calls,1);assert.equal(f.store.list().length,1);
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'completed');assert.equal(f.store.questionRuns().length,0);
  const results=f.qq.calls.filter(c=>c.text.includes('已根据你的答案继续完成。'));assert.equal(results.length,1);assert.equal(results[0].route.userId,'67890');
  await f.coordinator.receive(msg('answer-again',`/answer Q${q.id} 1`));await f.coordinator.flushReplies();
  assert.equal(f.desktop.submissions,1);assert.equal(f.qq.calls.filter(c=>c.text.includes('已根据你的答案继续完成。')).length,1);
});
test('a resumed answer and a later formula are delivered to the same QQ chat exactly once', async t => {
  const f=fixture();t.after(()=>f.close());
  await f.start();
  await f.coordinator.receive(msg('answer','/answer 2'));
  f.desktop.complete();
  f.desktop.snapshot.replies.at(-1)!.text=String.raw`**答案** $\frac{1}{2}$`;
  await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.qq.calls.filter(c=>c.text.includes('答案 1 ÷ 2')).length,1);
  const late=String.raw`**稍后 $\begin{pmatrix}1&2\\3&4\end{pmatrix}$ 完成**`;
  f.desktop.snapshot.replies.push({id:'5:timer',text:late,done:true});
  await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  await f.coordinator.flushReplies();
  assert.equal(f.qq.mixed.length,1);
  assert.equal(f.qq.mixed[0].route.userId,'67890');
  const [before,image,after]=f.qq.mixed[0].segments;
  assert.deepEqual(before,{text:'稍后 '});assert.ok('png' in image);assert.deepEqual(after,{text:' 完成'});
  assert.ok(f.store.list()[0].result?.endsWith(late));
});

test('group questions and later public responses keep the original quote after answering', async t => {
  const f=fixture();t.after(()=>f.close());
  const group={kind:'group' as const,groupId:'55555',mentioned:true};
  await f.start({...group,messageId:'301'});
  assert.equal(f.qq.calls.find(c=>c.text.includes('Antigravity 提问'))?.options?.quoteMessageId,'301');
  await f.coordinator.receive(msg('302','/question',group));
  assert.equal(f.qq.calls.at(-1)?.options?.quoteMessageId,'302');
  await f.coordinator.receive(msg('303','/answer 2',group));
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.qq.calls.find(c=>c.text.includes('已根据你的答案继续完成。'))?.options?.quoteMessageId,'301');
  f.desktop.snapshot.replies.push({id:'5:later',text:'补充说明',done:true});
  await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.qq.calls.find(c=>c.text==='补充说明')?.options?.quoteMessageId,'301');
});

test('multiple questions collect answers by stable indexes and submit only once after all questions are answered',async t=>{
  const f=fixture();t.after(()=>f.close());
  f.desktop.snapshot.question!.questions.push({...structuredClone(question.questions[0]),question:'哪些活动？',isMultiSelect:true});
  const q=await f.start();await f.coordinator.receive(msg('first',`/answer Q${q.id}.1 text 自定义周末`));
  assert.equal(f.desktop.submissions,0);
  await f.coordinator.receive(msg('first-duplicate',`/answer Q${q.id}.1 1`));assert.equal(f.desktop.submissions,0);
  assert.match(f.qq.calls.at(-1)!.text,/已回答/);
  await f.coordinator.receive(msg('second',`/answer Q${q.id}.2 1,2`));assert.equal(f.desktop.submissions,1);
  const saved=f.store.questions(f.store.list()[0].id)[0];assert.equal(saved.answers[0]?.writeInResponse,'自定义周末');assert.deepEqual(saved.answers[1]?.selectedOptionIds,['a','b']);
});
test('group answer requires mention and the original requester; another source cannot answer by Q number',async t=>{
  const f=fixture();t.after(()=>f.close());const group={kind:'group' as const,groupId:'55555',mentioned:true};const q=await f.start(group);
  await f.coordinator.receive(msg('no-mention',`/answer Q${q.id} 1`,{...group,mentioned:false}));
  await f.coordinator.receive(msg('other-person',`/answer Q${q.id} 1`,{...group,userId:'88888'}));
  await f.coordinator.receive(msg('private',`/answer Q${q.id} 1`));
  await f.coordinator.receive(msg('other-bot',`/answer Q${q.id} 1`,{...group,selfId:'77777'}));
  assert.equal(f.desktop.submissions,0);assert.equal(f.store.list().length,1);
  await f.coordinator.receive(msg('owner','/answer skip',group));assert.equal(f.desktop.submissions,1);
});
test('desktop answers expire QQ controls; a new question in the same run gets a new Q number',async t=>{
  const f=fixture();t.after(()=>f.close());const first=await f.start();
  f.desktop.snapshot.question={...structuredClone(question),stepIndex:4,questions:[{...question.questions[0],question:'另一个问题？'}]};f.desktop.snapshot.lastQuestionStep=4;
  await f.coordinator.receive(msg('stale',`/answer Q${first.id} 1`));assert.equal(f.desktop.submissions,0);
  const qs=f.store.questions(f.store.list()[0].id);assert.equal(qs[0].status,'closed');assert.ok(qs[1].id>first.id);
  await f.coordinator.receive(msg('new',`/answer Q${qs[1].id} 2`));assert.equal(f.desktop.submissions,1);
});
test('pause, malformed answers and image commands do not submit or enter the normal prompt queue',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();
  for(const text of ['/answer 8','/answer 1,2','/answer Q999 1','/question bogus','/answer'])await f.coordinator.receive(msg(text,text));
  await f.coordinator.receive(msg('image','/answer 1',{images:[{file:'image.png'}]}));
  f.config.enabled=false;await f.coordinator.receive(msg('paused','/answer 1'));
  await f.coordinator.receive(msg('show','/question'));assert.ok(f.qq.calls.at(-1)!.text.includes('写代码'));
  assert.equal(f.desktop.submissions,0);assert.equal(f.desktop.calls,1);assert.equal(f.store.list().length,1);
});
test('ambiguous answer receipt blocks duplicate submissions while continuing to observe desktop completion',async t=>{
  const f=fixture();t.after(()=>f.close());const q=await f.start();f.desktop.onSubmit=async()=>{throw new Error('connection lost');};
  await f.coordinator.receive(msg('a','/answer 1'));await f.coordinator.receive(msg('b',`/answer Q${q.id} 1`));
  assert.equal(f.desktop.submissions,1);assert.equal(f.store.questions(f.store.list()[0].id)[0].status,'uncertain');
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();assert.equal(f.store.list()[0].status,'completed');
});
test('pending answers survive restart, and submitting state becomes uncertain without automatic resubmission',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'agy-questions-')),path=join(dir,'bridge.sqlite');const desktop=new Desktop();let f=fixture(path,desktop);
  try{
    desktop.snapshot.question!.questions.push({...structuredClone(question.questions[0]),question:'第二题？'});
    const q=await f.start();await f.coordinator.receive(msg('partial',`/answer Q${q.id}.1 2`));await f.close();
    f=fixture(path,desktop);assert.equal(f.store.recover(),0);await f.coordinator.flushReplies();assert.equal(f.store.blockers()[0].status,'waiting');
    assert.equal(f.qq.calls.length,0);await f.coordinator.receive(msg('finish',`/answer Q${q.id}.2 text 继续`));assert.equal(desktop.submissions,1);
    f.store.questionState(q.id,'submitting');await f.close();f=fixture(path,desktop);f.store.recover();await f.coordinator.flushReplies();
    await f.coordinator.receive(msg('again',`/answer Q${q.id} 1`));assert.equal(desktop.submissions,1);assert.equal(f.store.questions(f.store.list()[0].id)[0].status,'uncertain');
  }finally{await f.close();rmSync(dir,{recursive:true,force:true});}
});
test('waiting for a human does not consume generation timeout and stop cancels the original waiting task',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();for(let i=0;i<5;i++)f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'waiting');await f.coordinator.receive(msg('stop','/stop'));assert.equal(f.desktop.stops,1);assert.equal(f.store.list()[0].status,'cancelled');assert.equal(f.store.questionRuns().length,0);
});
test('a changed trajectory never receives answers or advances the ordinary queue',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();f.desktop.snapshot.trajectoryId='changed';await f.coordinator.receive(msg('answer','/answer 1'));
  assert.equal(f.desktop.submissions,0);assert.equal(f.store.list()[0].status,'uncertain');assert.equal(f.store.questionRuns().length,0);
});
test('answers arriving during a background question read wait for that read and then submit once',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();
  let unblock!:()=>void;const gate=new Promise<void>(r=>{unblock=r;});const original=f.desktop.readQuestions.bind(f.desktop);let reading=false;
  f.desktop.readQuestions=async()=>{reading=true;await gate;return original();};
  const poll=f.coordinator.flushReplies();await until(()=>reading);
  const answer=f.coordinator.receive(msg('during-poll','/answer 2'));assert.equal(f.desktop.submissions,0);unblock();await Promise.all([poll,answer]);
  assert.equal(f.desktop.submissions,1);assert.equal(f.store.questions(f.store.list()[0].id)[0].status,'submitted');
});
test('generation timeout starts when the question ends, preserves the original task and never resubmits',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();await f.coordinator.receive(msg('answer','/answer 2'));delete f.desktop.snapshot.question;
  await f.coordinator.flushReplies();for(let i=0;i<3;i++)f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'uncertain');assert.equal(f.store.questionRuns().length,0);assert.equal(f.desktop.submissions,1);assert.equal(f.desktop.calls,1);
});
test('a fully collected draft can be submitted explicitly after interruption without selecting new answers',async t=>{
  const f=fixture();t.after(()=>f.close());const q=await f.start();
  f.store.saveQuestionAnswer(q.id,0,{selectedOptionIds:['b'],writeInResponse:'',skipped:false});
  await f.coordinator.receive(msg('resume',`/answer Q${q.id} submit`));assert.equal(f.desktop.submissions,1);
});
test('a lost question notice does not turn the task uncertain and can be recovered by querying',async t=>{
  const f=fixture();t.after(()=>f.close());const original=f.qq.send.bind(f.qq);let fail=true;
  f.qq.send=async(route,text)=>{if(fail){fail=false;throw new Error('QQ temporary failure');}return original(route,text);};
  await f.start();assert.equal(f.store.list()[0].status,'waiting');await f.coordinator.receive(msg('show','/question'));assert.match(f.qq.calls.at(-1)!.text,/写代码/);
  await f.coordinator.receive(msg('answer','/answer 1'));assert.equal(f.desktop.submissions,1);
});

for(const kind of ['private','group'] as const)test(`/ques and /ans preserve question IDs, answer modes and ownership in ${kind} chats`,async t=>{
  const f=fixture();t.after(()=>f.close());
  const route:Partial<IncomingMessage>=kind==='group'?{kind,groupId:'55555',mentioned:true}:{};
  f.desktop.snapshot.question!.questions.push({...structuredClone(question.questions[0]),question:'哪些活动？',isMultiSelect:true});
  const q=await f.start(route);
  await f.coordinator.receive(msg('alias-question',`/ques Q${q.id}`,route));
  assert.ok(f.qq.calls.at(-1)!.text.includes(`[Q${q.id}]`));
  await f.coordinator.receive(msg('alias-question-upper',`/QUES Q${q.id}`,route));
  assert.ok(f.qq.calls.at(-1)!.text.includes(`[Q${q.id}]`));
  for(const text of ['/ans','/ans Q999 1','/ques bogus','/answering 1','/questionnaire'])
    await f.coordinator.receive(msg('invalid-'+text,text,route));
  await f.coordinator.receive(msg('alias-other-requester',`/ans Q${q.id}.1 1`,{...route,userId:'99999'}));
  await f.coordinator.receive(msg('alias-image',`/ans Q${q.id}.1 1`,{...route,images:[{file:'ignored'}]}));
  if(kind==='group')await f.coordinator.receive(msg('alias-no-mention',`/ans Q${q.id}.1 1`,{...route,mentioned:false}));
  f.config.enabled=false;await f.coordinator.receive(msg('alias-paused',`/ans Q${q.id}.1 1`,route));
  assert.match(f.qq.calls.at(-1)!.text,/桥接已暂停/);f.config.enabled=true;
  assert.equal(f.desktop.submissions,0);assert.equal(f.store.list().length,1);
  await f.coordinator.receive(msg('alias-first',`/ans Q${q.id}.1 text 自定义周末`,route));
  assert.equal(f.desktop.submissions,0);
  const answer=msg('alias-second',`/ans Q${q.id}.2 1,2`,route);
  await f.coordinator.receive(answer);await f.coordinator.receive(answer);
  assert.equal(f.desktop.submissions,1);
  const saved=f.store.questions(f.store.list()[0].id)[0];
  assert.equal(saved.answers[0]?.writeInResponse,'自定义周末');assert.deepEqual(saved.answers[1]?.selectedOptionIds,['a','b']);
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.desktop.calls,1);assert.equal(f.store.list().length,1);assert.equal(f.store.list()[0].status,'completed');
  assert.equal(f.qq.calls.filter(c=>c.text.includes('已根据你的答案继续完成。')).length,1);
});
