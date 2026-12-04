import assert from 'node:assert/strict';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Coordinator} from '../src/coordinator.js';
import {Store} from '../src/store.js';
import {approvalFromSpec,approvalLabels,type DesktopApproval,type ApprovalDecision,type ApprovalAction} from '../src/approvals.js';
import type {Config} from '../src/config.js';
import type {DesktopBridge,RunOptions} from '../src/desktop.js';
import type {OneBotServer} from '../src/onebot.js';
import type {QuestionRunSnapshot,QuestionSubmission} from '../src/desktop-questions.js';
import type {DesktopBinding,IncomingMessage,Route} from '../src/types.js';

const binding:DesktopBinding={endpoint:'http://127.0.0.1:9222',targetId:'window',targetTitle:'Antigravity',conversationKey:'id:aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',conversationTitle:'Command test'};
const approval=approvalFromSpec('eeeeeeee-1111-2222-3333-ffffffffffff',2,{resource:{action:'command',target:'Get-Date\nWrite-Output done'},persistSuggestionType:'PERSIST_SUGGESTION_TYPE_SUGGESTED',suggestedPersistPattern:'Get-Date',shellName:'powershell'},{cwd:'C:\\test'})!;
const msg=(id:string,text:string,extra:Partial<IncomingMessage>={}):IncomingMessage=>({selfId:'12345',kind:'private',userId:'67890',messageId:id,text,segments:[],...extra});
async function until(predicate:()=>boolean){const end=Date.now()+1800;while(!predicate()){if(Date.now()>end)assert.fail('Timed out');await delay(2);}}
class QQ extends EventEmitter{calls:Array<{route:Route;text:string}>=[];async send(route:Route,text:string){this.calls.push({route,text});return 'sent-'+this.calls.length;}}
class Desktop{
  calls=0;stops=0;submissions:Array<{approval:DesktopApproval;decision:ApprovalDecision}>=[];
  snapshot:QuestionRunSnapshot={turn:0,prompt:'',trajectoryId:approval.trajectoryId,ended:false,idle:false,approvals:[structuredClone(approval)],lastInteractionStep:2,lastQuestionStep:-1,lastReplyStep:1,replies:[{id:'1:before',text:'准备执行命令。',done:true}]};
  onDecide:()=>Promise<QuestionSubmission>=async()=>({status:'submitted'});
  async resolveWindow(){return binding;}
  async runConversation(_base:unknown,_saved:unknown,_label:string,prompt:string,options:RunOptions){
    this.calls++;this.snapshot.prompt=prompt;await options.onBinding?.(binding);
    return {status:'waiting' as const,text:'',...(this.snapshot.question?{question:{turn:0,prompt,question:this.snapshot.question}}:{}),...(this.snapshot.approvals?.length?{approval:{turn:0,prompt,approvals:this.snapshot.approvals}}:{})};
  }
  async readQuestions(){return structuredClone(this.snapshot);}
  async decideApproval(_base:unknown,_key:unknown,_turn:unknown,_prompt:unknown,approval:DesktopApproval,decision:ApprovalDecision){this.submissions.push({approval,decision});return this.onDecide();}
  async answerQuestion(){delete this.snapshot.question;this.snapshot.approvals=[structuredClone(approval)];return {status:'submitted'};}
  async readConversationReplies(){return {turn:0,prompt:this.snapshot.prompt,ended:false,replies:this.snapshot.replies};}
  async stop(){this.stops++;}
  complete(){delete this.snapshot.approvals;delete this.snapshot.question;this.snapshot.idle=true;this.snapshot.lastReplyStep=6;this.snapshot.replies.push({id:'6:final',text:'命令审批后的最终回复。',done:true});}
}
function fixture(path=':memory:',desktop=new Desktop()){
  const config:Config={port:18300,onebotPort:18301,adminToken:'admin',onebotToken:'onebot',allowedUserIds:['67890','99999'],allowedGroupIds:['55555'],enabled:true,endpoints:[binding.endpoint],timeoutMs:10000,replyOnReceipt:false,desktop:binding};
  const store=new Store(path),qq=new QQ();let now=100000;
  const coordinator=new Coordinator(config,store,qq as unknown as OneBotServer,desktop as unknown as DesktopBridge,{now:()=>now});
  return {store,qq,desktop,coordinator,config,advance:()=>{now+=6000;},async start(extra:Partial<IncomingMessage>={}){
    await coordinator.receive(msg('start','请执行命令',extra));await until(()=>store.questionRuns().length===1);await until(()=>!coordinator.getStatus().activeTaskId);
    return store.approvalAudit(store.list()[0].id)[0];
  },async close(){await coordinator.shutdown();store.close();}};
}
for(const [command,decision] of [['/ok',{allow:true,scope:'once'}],['/okc',{allow:true,scope:'conversation'}],['/okg',{allow:true,scope:'global'}],['/no',{allow:false}]] as const)
test(`${command} decides the only private approval once and preserves scope, actor and audit`,async t=>{
  const f=fixture();t.after(()=>f.close());const saved=await f.start();
  assert.match(f.qq.calls.find(c=>c.text.includes(`[A${saved.id}]`))!.text,/\/ok.*\/okc.*\/okg.*\/no/);
  const input=msg('shortcut',command);await f.coordinator.receive(input);await f.coordinator.receive(input);
  assert.equal(f.desktop.submissions.length,1);assert.deepEqual(f.desktop.submissions[0].decision,decision);
  const audit=f.store.approvalAudit(f.store.list()[0].id)[0];
  assert.equal(audit.actorId,'67890');assert.equal(audit.outcome,'submitted');assert.deepEqual(audit.decision,decision);
  assert.equal(f.desktop.calls,1);assert.equal(f.store.list().length,1);
  await f.coordinator.receive(msg('different-id',command));assert.equal(f.desktop.submissions.length,1);
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'completed');
});

for(const action of ['read_file','write_file','read_url','execute_url','download_url','mcp','unsandboxed'] as ApprovalAction[])
test(`/ok uses the existing typed ${action} permission path`,async t=>{
  const f=fixture();t.after(()=>f.close());
  f.desktop.snapshot.approvals=[approvalFromSpec(approval.trajectoryId,2,{resource:{action,target:action.endsWith('file')?'E:\\fixture.txt':action==='mcp'?'service/query':action==='unsandboxed'?'Get-Date':'https://example.com'}},{})!];
  await f.start();await f.coordinator.receive(msg('shortcut','/ok'));
  assert.equal(f.desktop.submissions.length,1);assert.equal(f.desktop.submissions[0].approval.action,action);
  assert.deepEqual(f.desktop.submissions[0].decision,{allow:true,scope:'once'});
});

test('shortcuts never guess among several pending approvals or turn malformed and empty shortcuts into model messages',async t=>{
  const f=fixture();t.after(()=>f.close());
  for(const text of ['/ok','/okc','/okg','/no','/no 请换一种方法'])await f.coordinator.receive(msg('empty'+text,text));
  assert.equal(f.store.list().length,0);assert.match(f.qq.calls.at(-1)!.text,/没有待审批/);
  f.desktop.snapshot.approvals!.push({...structuredClone(approval),stepIndex:3,command:'Get-Location'});await f.start();
  for(const text of ['/ok','/okc','/okg','/no','/no 请换一种方法']){
    await f.coordinator.receive(msg('multiple'+text,text));assert.match(f.qq.calls.at(-1)!.text,/多项待审批/);
  }
  for(const text of ['/ok once','/ok A1','/okg global','/nope'])await f.coordinator.receive(msg(text,text));
  assert.equal(f.desktop.submissions.length,0);assert.equal(f.store.list().length,1);
});

test('shortcut scopes are limited by the native card and unavailable choices never fall back to a broader grant',async t=>{
  const f=fixture();t.after(()=>f.close());f.desktop.snapshot.approvals![0].scopes=['once'];const a=await f.start();
  const card=f.qq.calls.find(c=>c.text.includes(`[A${a.id}]`))!.text;
  assert.match(card,/\/ok 仅本次/);assert.doesNotMatch(card,/\/okc|\/okg/);
  await f.coordinator.receive(msg('conversation','/okc'));await f.coordinator.receive(msg('global','/okg'));
  assert.equal(f.desktop.submissions.length,0);assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].decision,null);
  await f.coordinator.receive(msg('once','/ok'));assert.equal(f.desktop.submissions.length,1);
});

test('shortcuts are private-only, source/account scoped, paused-aware and reject attachments',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();
  for(const command of ['/ok','/okc','/okg','/no','/no 请换一种方法']){
    await f.coordinator.receive(msg('other'+command,command,{userId:'99999'}));
    await f.coordinator.receive(msg('bot'+command,command,{selfId:'54321'}));
    await f.coordinator.receive(msg('unauthorized'+command,command,{userId:'22222'}));
    await f.coordinator.receive(msg('image'+command,command,{images:[{file:'fixture.png'}]}));
    await f.coordinator.receive(msg('file'+command,command,{files:[{id:'fixture',name:'test.txt'}]}));
    await f.coordinator.receive(msg('group'+command,command,{kind:'group',groupId:'55555',mentioned:true}));
    assert.match(f.qq.calls.at(-1)!.text,/群聊不支持权限审批/);
  }
  f.config.enabled=false;await f.coordinator.receive(msg('paused','/ok'));assert.match(f.qq.calls.at(-1)!.text,/连接已暂停/);
  assert.equal(f.desktop.submissions.length,0);assert.equal(f.store.list().length,1);
});

test('/no with an alternative instruction denies once, records the instruction and continues the same task',async t=>{
  const f=fixture();t.after(()=>f.close());const saved=await f.start(),reason='请换一种方法\n不要执行这条命令，保留“报告.csv”。';
  const input=msg('deny-with-reason','/no '+reason);await f.coordinator.receive(input);await f.coordinator.receive(input);
  assert.equal(f.desktop.submissions.length,1);assert.deepEqual(f.desktop.submissions[0],{approval,decision:{allow:false,reason}});
  const audit=f.store.approvalAudit(saved.taskId)[0];
  assert.equal(audit.actorId,'67890');assert.equal(audit.outcome,'submitted');assert.deepEqual(audit.decision,{allow:false,reason});
  assert.equal(f.store.list().length,1);assert.equal(f.desktop.calls,1);
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.get(saved.taskId)!.status,'completed');
  assert.equal(f.qq.calls.filter(c=>c.text.includes('命令审批后的最终回复。')).length,1);
});

test('a newly appeared desktop approval prevents a shortcut from deciding a stale singleton',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();
  f.desktop.snapshot.approvals!.push({...structuredClone(approval),stepIndex:3,command:'Get-Location'});
  await f.coordinator.receive(msg('shortcut','/ok'));assert.equal(f.desktop.submissions.length,0);
  assert.equal(f.store.approvalAudit(f.store.list()[0].id).filter(a=>a.status==='pending').length,2);
  assert.match(f.qq.calls.at(-1)!.text,/项目已变化|多项/);
});

test('a changed approval invalidates the shortcut instead of approving the replacement',async t=>{
  const f=fixture();t.after(()=>f.close());const old=await f.start();f.desktop.snapshot.approvals![0].command='Different command';
  await f.coordinator.receive(msg('old','/ok'));assert.equal(f.desktop.submissions.length,0);
  const list=f.store.approvalAudit(f.store.list()[0].id);assert.equal(list[0].id,old.id);assert.equal(list[0].status,'closed');assert.equal(list[1].status,'pending');
  await f.coordinator.receive(msg('old','/ok'));assert.equal(f.desktop.submissions.length,0,'replayed QQ message must not approve a newer request');
  await f.coordinator.receive(msg('new','/ok'));assert.equal(f.desktop.submissions.length,1);assert.equal(f.desktop.submissions[0].approval.command,'Different command');
});

test('concurrent shortcuts submit once and a lost native receipt never enables an implicit retry',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();let release!:(value:QuestionSubmission)=>void;
  f.desktop.onDecide=()=>new Promise(resolve=>{release=resolve;});
  const first=f.coordinator.receive(msg('first','/ok'));await until(()=>f.desktop.submissions.length===1);
  await f.coordinator.receive(msg('concurrent','/no'));assert.equal(f.desktop.submissions.length,1);
  assert.match(f.qq.calls.at(-1)!.text,/提交中|待核对/);release({status:'uncertain'});await first;
  await f.coordinator.receive(msg('retry','/okg'));assert.equal(f.desktop.submissions.length,1);assert.match(f.qq.calls.at(-1)!.text,/待核对/);
});

test('revoking the controller during shortcut preflight leaves the approval untouched',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();const read=f.desktop.readQuestions.bind(f.desktop);
  f.desktop.readQuestions=async()=>{const snapshot=await read();f.config.allowedUserIds=[];return snapshot;};
  await f.coordinator.receive(msg('shortcut','/ok'));assert.equal(f.desktop.submissions.length,0);
  assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].decision,null);
});

test('shortcut uniqueness covers all waiting histories in the same private chat',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();
  const otherBinding={...binding,conversationKey:'id:cccccccc-1111-2222-3333-dddddddddddd'};
  const task=f.store.enqueue(msg('second-history','Another waiting task'))!;f.store.update(task.id,'waiting');
  f.store.replaceSessionBinding(task.route,otherBinding,binding);
  f.store.watchApprovals(task,otherBinding,0,'Another waiting task',[structuredClone(approval)]);
  await f.coordinator.receive(msg('shortcut','/ok'));
  assert.equal(f.desktop.submissions.length,0);assert.match(f.qq.calls.at(-1)!.text,/多项待审批/);
});

test('the unique pending approval can be decided by shortcut after restarting the bridge',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'agy-shortcut-restart-')),path=join(dir,'bridge.sqlite'),desktop=new Desktop();let f=fixture(path,desktop);
  try{
    const saved=await f.start();await f.close();f=fixture(path,desktop);f.store.recover();
    await f.coordinator.receive(msg('shortcut-after-restart','/ok'));
    assert.equal(desktop.submissions.length,1);assert.deepEqual(desktop.submissions[0].decision,{allow:true,scope:'once'});
    assert.equal(f.store.approvalAudit(saved.taskId)[0].outcome,'submitted');
  }finally{await f.close();rmSync(dir,{recursive:true,force:true});}
});

for(const action of ['read_file','write_file','read_url','execute_url','download_url','mcp'] as ApprovalAction[])test(`${action} presents a typed QQ approval card, accepts /appr once and continues the same task`,async t=>{
  const f=fixture();t.after(()=>f.close());
  const target=action.endsWith('file')?'E:\\QQ shared\\报告.csv':action==='mcp'?'database/query':'https://example.com/path';
  const request=approvalFromSpec(approval.trajectoryId,2,{resource:{action,target},actionDescription:'Native public description',reason:'Native reason'},{},'native_tool')!;
  f.desktop.snapshot.approvals=[request];const saved=await f.start();
  const card=f.qq.calls.find(c=>c.text.includes(`[A${saved.id}]`))!.text;
  assert.match(card,/Antigravity 权限审批/);assert.ok(card.includes(approvalLabels[action].name));assert.ok(card.includes(target));
  assert.match(card,/Native public description/);assert.doesNotMatch(card,/完整命令|执行环境|工作目录/);
  assert.ok(card.includes(request.rule));
  const input=msg('allow',`/appr A${saved.id} once`);await f.coordinator.receive(input);await f.coordinator.receive(input);
  assert.deepEqual(f.desktop.submissions,[{approval:request,decision:{allow:true,scope:'once'}}]);assert.equal(f.desktop.calls,1);
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'completed');assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].outcome,'submitted');
});

test('QQ cards suppress unavailable once and persistence options instead of creating a broader grant',async t=>{
  const f=fixture();t.after(()=>f.close());
  f.desktop.snapshot.approvals=[approvalFromSpec(approval.trajectoryId,2,{resource:{action:'read_file',target:'E:\\example.txt'},approvalScopeFilter:['PERMISSION_SCOPE_CONVERSATION']},{},'ask_permission')!];
  const saved=await f.start(),card=f.qq.calls.find(c=>c.text.includes(`[A${saved.id}]`))!.text;
  assert.ok(card.includes(`/appr A${saved.id} conversation`));assert.ok(card.includes('read_file(E:\\example.txt)'));
  assert.ok(!card.includes(`/appr A${saved.id} once`));assert.ok(!card.includes(`/appr A${saved.id} global`));
  await f.coordinator.receive(msg('invalid-shortcut','/ok'));assert.equal(f.desktop.submissions.length,0);
  await f.coordinator.receive(msg('invalid',`/appr A${saved.id} once`));assert.equal(f.desktop.submissions.length,0);
  await f.coordinator.receive(msg('allow','/okc'));assert.equal(f.desktop.submissions.length,1);
});

test('QQ /appr bypasses waiting queue, records exact scope and controller, and delivers final response once',async t=>{
  const f=fixture();t.after(()=>f.close());const a=await f.start();
  const card=f.qq.calls.find(c=>c.text.includes(`[A${a.id}]`))!.text;assert.match(card,/Get-Date\nWrite-Output done/);assert.match(card,/C:\\test/);assert.match(card,/command\(Get-Date\)/);assert.match(card,/\/appr/);
  const input=msg('decision',`/appr A${a.id} once`);await f.coordinator.receive(input);await f.coordinator.receive(input);
  assert.equal(f.desktop.submissions.length,1);assert.equal(f.desktop.calls,1);assert.equal(f.store.list().length,1);
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'completed');assert.equal(f.qq.calls.filter(c=>c.text.includes('命令审批后的最终回复。')).length,1);
  const audit=f.store.approvalAudit(f.store.list()[0].id)[0];assert.equal(audit.status,'closed');assert.equal(audit.actorId,'67890');assert.equal(audit.outcome,'submitted');assert.deepEqual(audit.decision,{allow:true,scope:'once'});assert.ok(audit.decidedAt);
  await f.coordinator.receive(msg('repeat',`/appr A${a.id} global`));assert.equal(f.desktop.submissions.length,1);
});
for(const scope of ['conversation','global'] as const)test(`explicit persistent ${scope} scope is retained in the approval audit`,async t=>{
  const f=fixture();t.after(()=>f.close());const a=await f.start();await f.coordinator.receive(msg('decision',`/appr A${a.id} ${scope}`));
  assert.deepEqual(f.desktop.submissions[0].decision,{allow:true,scope});assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].outcome,'submitted');
});
test('group permission requests are denied by policy and no member or controller can approve from a group or another source',async t=>{
  const f=fixture();t.after(()=>f.close());const group={kind:'group' as const,groupId:'55555',mentioned:true};const a=await f.start({...group,userId:'88888'});
  await f.coordinator.receive(msg('member',`/appr A${a.id} once`,{...group,userId:'88888'}));
  await f.coordinator.receive(msg('silent',`/appr A${a.id} once`,{...group,mentioned:false}));
  await f.coordinator.receive(msg('private',`/appr A${a.id} once`));
  await f.coordinator.receive(msg('bot',`/appr A${a.id} once`,{...group,selfId:'77777'}));
  assert.equal(f.desktop.submissions.length,1);assert.equal(f.desktop.submissions[0].decision.allow,false);
  await f.coordinator.receive(msg('controller',`/appr A${a.id} once`,group));
  await f.coordinator.receive(msg('global',`/appr A${a.id} global`,group));
  await f.coordinator.receive(msg('show','/approval',group));
  await f.coordinator.receive(msg('deny',`/deny A${a.id}`,group));
  assert.equal(f.desktop.submissions.length,1);assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].actorId,'12345');
  assert.equal(f.qq.calls.some(c=>c.text.includes('Antigravity 权限审批')),false);
  assert.ok(f.qq.calls.some(c=>c.text.includes('群聊不支持权限审批')));
});
test('denial sends the alternative instruction and never becomes a persistent deny grant',async t=>{
  const f=fixture();t.after(()=>f.close());const a=await f.start();await f.coordinator.receive(msg('deny',`/deny A${a.id} 不执行，请换一种方法`));
  assert.deepEqual(f.desktop.submissions[0].decision,{allow:false,reason:'不执行，请换一种方法'});assert.equal(f.store.list().length,1);
});
test('multiple pending commands retain independent approval identities and wait until all interactions finish',async t=>{
  const f=fixture();t.after(()=>f.close());f.desktop.snapshot.approvals!.push({...structuredClone(approval),stepIndex:3,command:'Get-Location'});f.desktop.snapshot.lastInteractionStep=3;
  const a=await f.start();const list=f.store.approvalAudit(f.store.list()[0].id);
  await f.coordinator.receive(msg('one',`/appr A${a.id} once`));f.desktop.snapshot.approvals!.shift();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'waiting');assert.equal(f.store.approvalAudit(f.store.list()[0].id)[1].status,'pending');
  await f.coordinator.receive(msg('two',`/deny A${list[1].id}`));assert.equal(f.desktop.submissions.length,2);
});
test('native command or scope change invalidates the old A number and publishes a fresh approval',async t=>{
  const f=fixture();t.after(()=>f.close());const old=await f.start();f.desktop.snapshot.approvals![0]={...approval,command:'New command',scopes:['once']};
  await f.coordinator.receive(msg('old',`/appr A${old.id} global`));assert.equal(f.desktop.submissions.length,0);
  const list=f.store.approvalAudit(f.store.list()[0].id);assert.equal(list[0].status,'closed');assert.ok(list[1].id>old.id);
  await f.coordinator.receive(msg('wide',`/appr A${list[1].id} global`));assert.equal(f.desktop.submissions.length,0);
  await f.coordinator.receive(msg('once',`/appr A${list[1].id} once`));assert.equal(f.desktop.submissions.length,1);
});
test('paused, malformed, cross-number and image approvals never enter the model queue',async t=>{
  const f=fixture();t.after(()=>f.close());const a=await f.start();
  for(const text of ['/appr once','/appr A1','/appr A1 1','/approve A1 once','/deny','/approval invalid','/appr A999 once'])await f.coordinator.receive(msg(text,text));
  await f.coordinator.receive(msg('image',`/appr A${a.id} once`,{images:[{file:'test.png'}]}));
  f.config.enabled=false;await f.coordinator.receive(msg('paused',`/appr A${a.id} once`));await f.coordinator.receive(msg('query','/approval'));
  assert.match(f.qq.calls.at(-1)!.text,/完整命令/);assert.equal(f.desktop.submissions.length,0);assert.equal(f.store.list().length,1);
});
test('controller revoked during preflight cannot submit an approval',async t=>{
  const f=fixture();t.after(()=>f.close());const a=await f.start();const read=f.desktop.readQuestions.bind(f.desktop);
  f.desktop.readQuestions=async()=>{const result=await read();f.config.allowedUserIds=[];return result;};
  await f.coordinator.receive(msg('decision',`/appr A${a.id} once`));assert.equal(f.desktop.submissions.length,0);assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].decision,null);
});
test('ambiguous native receipt is audited and never resubmitted, while desktop completion still returns',async t=>{
  const f=fixture();t.after(()=>f.close());const a=await f.start();f.desktop.onDecide=async()=>{throw Error('lost native receipt');};
  await f.coordinator.receive(msg('decision',`/appr A${a.id} once`));await f.coordinator.receive(msg('repeat',`/appr A${a.id} once`));
  assert.equal(f.desktop.submissions.length,1);assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].outcome,'uncertain');
  f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();assert.equal(f.store.list()[0].status,'completed');
});
test('pending approval and in-flight uncertainty survive restart without an automatic approval or duplicate notice',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'agy-approvals-')),path=join(dir,'bridge.sqlite'),desktop=new Desktop();let f=fixture(path,desktop);
  try{
    const a=await f.start();await f.close();f=fixture(path,desktop);assert.equal(f.store.recover(),0);await f.coordinator.flushReplies();assert.equal(f.qq.calls.length,0);assert.equal(desktop.submissions.length,0);
    assert.ok(f.store.claimApprovalSubmit(a.id,'67890',{allow:true,scope:'once'}));await f.close();f=fixture(path,desktop);f.store.recover();await f.coordinator.flushReplies();
    await f.coordinator.receive(msg('decision',`/appr A${a.id} once`));assert.equal(desktop.submissions.length,0);assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].outcome,'uncertain');
  }finally{await f.close();rmSync(dir,{recursive:true,force:true});}
});
test('question and command approval can alternate within the same original task',async t=>{
  const f=fixture();t.after(()=>f.close());delete f.desktop.snapshot.approvals;
  f.desktop.snapshot.question={trajectoryId:approval.trajectoryId,stepIndex:1,questions:[{question:'继续吗？',options:[{id:'1',text:'继续'}],isMultiSelect:false}]};f.desktop.snapshot.lastQuestionStep=1;
  await f.start();await f.coordinator.receive(msg('answer','/answer 1'));await f.coordinator.flushReplies();const a=f.store.approvalAudit(f.store.list()[0].id)[0];assert.ok(a);
  await f.coordinator.receive(msg('permit',`/appr A${a.id} once`));f.desktop.complete();await f.coordinator.flushReplies();f.advance();await f.coordinator.flushReplies();
  assert.equal(f.store.list()[0].status,'completed');assert.equal(f.desktop.calls,1);
});
test('waiting for a controller does not consume generation timeout and stop retires the pending approval',async t=>{
  const f=fixture();t.after(()=>f.close());await f.start();for(let n=0;n<6;n++)f.advance();await f.coordinator.flushReplies();assert.equal(f.store.list()[0].status,'waiting');
  await f.coordinator.receive(msg('stop','/stop'));assert.equal(f.desktop.stops,1);assert.equal(f.store.list()[0].status,'cancelled');assert.equal(f.store.approvalAudit(f.store.list()[0].id)[0].status,'closed');
});
