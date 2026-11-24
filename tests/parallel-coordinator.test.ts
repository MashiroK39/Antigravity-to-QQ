import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {resolve,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Coordinator} from '../src/coordinator.js';
import {DesktopWindowPool} from '../src/desktop-pool.js';
import {Store,sessionKey,type Task} from '../src/store.js';
import type {DesktopBridge,Locator,RunOptions} from '../src/desktop.js';
import type {Config} from '../src/config.js';
import type {DesktopBinding,DesktopResult,IncomingMessage,Route} from '../src/types.js';
import type {DomSnapshot} from '../src/desktop-dom.js';
import type {OneBotServer} from '../src/onebot.js';

async function until(predicate:()=>boolean,message='Parallel scheduler did not settle'){
  const deadline=Date.now()+2000;while(!predicate()){if(Date.now()>deadline)assert.fail(message);await delay(2);}
}
const endpoint='http://127.0.0.1:9222';
const message=(userId:string,text:string,extra:Partial<IncomingMessage>={}):IncomingMessage=>({selfId:'12345',kind:'private',userId,messageId:randomUUID(),text,segments:[],...extra});
function idle():DomSnapshot{return {supported:true,conversationKey:'home:app',conversationTitle:'Home',draft:'',busy:false,waiting:false,ready:true,submitReady:false,attachments:[],untrackedAttachments:false,messages:[]};}
async function fixture(t:any){
  const prefix='agy-qq-parallel-',directory=mkdtempSync(resolve(tmpdir(),prefix)),store=new Store(':memory:');
  const config:Config={port:18300,onebotPort:18301,adminToken:'admin',onebotToken:'onebot',allowedUserIds:['11111','22222','33333','55555','66666'],allowedGroupIds:['44444','77777'],enabled:true,endpoints:[endpoint],timeoutMs:10000,replyOnReceipt:false};
  const windows=new Map<string,{marker:string;dom:DomSnapshot}>(),stops:DesktopBinding[]=[],sent:Array<{route:Route;text:string}>=[];
  const calls:Array<{task:Task;base:Locator;binding:DesktopBinding;options:RunOptions;finish:(result:DesktopResult)=>void}>=[];
  let create=0,inspectGate:Promise<void>|undefined;
  const desktop={
    async resolveAdminWindow(_endpoints:string[],preferred?:Locator){return preferred??{endpoint,targetId:'personal'};},
    async resolveWindow(_endpoints:string[],preferred?:Locator){return preferred??{endpoint,targetId:'personal'};},
    async openConversation(base:Locator,saved:DesktopBinding){return {...saved,...base};},
    async recoveryState(base:Locator){const dom=windows.get(base.targetId)!.dom;return {...dom,targetId:base.targetId,targetTitle:base.targetId,nativeIdle:!dom.busy&&!dom.waiting,rules:dom.rules??[]};},
    async openWorkerWindow(_base:Locator,marker:string){const targetId='worker-'+(++create);windows.set(targetId,{marker,dom:idle()});return {endpoint,targetId};},
    async hasWorkerWindow(base:Locator){return windows.has(base.targetId);},
    async inspectWorkerWindow(base:Locator,marker:string){if(inspectGate)await inspectGate;const value=windows.get(base.targetId);if(!value||value.marker!==marker)throw Error('Missing or changed window');return value.dom;},
    async runConversation(base:Locator,saved:DesktopBinding|undefined,_label:string,_prompt:string,options:RunOptions){
      const task=store.list().find(task=>task.status==='running'&&store.taskWorker(task.id)?.targetId===base.targetId)!;
      const binding:DesktopBinding={...base,targetTitle:base.targetId,conversationKey:saved?.conversationKey??'id:'+randomUUID(),conversationTitle:'Chat '+task.route.userId,...(saved?.project?{project:saved.project}:{})};
      const window=windows.get(base.targetId)!;window.dom={...idle(),conversationKey:binding.conversationKey,busy:true};
      await options.onBinding?.(binding);
      options.onSubmitAttempt?.();
      return new Promise<DesktopResult>(done=>{
        const finish=(result:DesktopResult)=>{window.dom.busy=false;window.dom.waiting=result.status==='waiting';done(result);};
        calls.push({task,base,binding,options,finish});
        options.signal?.addEventListener('abort',()=>finish({status:'uncertain',text:'late result'}),{once:true});
      });
    },
    async stop(binding:DesktopBinding){stops.push(binding);const window=windows.get(binding.targetId);if(window)window.dom={...idle(),conversationKey:binding.conversationKey};},
  };
  const qq=new EventEmitter() as EventEmitter&{send:(route:Route,text:string)=>Promise<string>;setInputStatus:()=>Promise<void>};
  qq.send=async(route,text)=>{sent.push({route,text});return 'sent-'+sent.length;};qq.setInputStatus=async()=>{};
  const pool=new DesktopWindowPool(desktop,store,resolve(directory,'workers.json'));
  const coordinator=new Coordinator(config,store,qq as unknown as OneBotServer,desktop as unknown as DesktopBridge,{windowPool:pool});
  t.after(async()=>{for(const call of calls)call.finish({status:'completed',text:'cleanup'});await coordinator.shutdown();store.close();assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(basename(directory).startsWith(prefix));rmSync(directory,{recursive:true,force:true});});
  const enqueue=(user:string,text:string,extra:Partial<IncomingMessage>={})=>store.enqueue(message(user,text,extra))!;
  const complete=(index:number,text='result '+index)=>calls[index].finish({status:'completed',text});
  return {store,config,coordinator,pool,windows,calls,stops,sent,enqueue,complete,gateInspection:(gate:Promise<void>)=>{inspectGate=gate;}};
}

test('two QQ sources execute in distinct native windows while each source stays FIFO and returns to its own peer',async t=>{
  const f=await fixture(t),a=f.enqueue('11111','A1'),a2=f.enqueue('11111','A2'),b=f.enqueue('22222','B1');
  await f.coordinator.pump();await until(()=>f.calls.length===2);
  assert.deepEqual(new Set(f.calls.map(call=>call.task.id)),new Set([a.id,b.id]));assert.notEqual(f.calls[0].base.targetId,f.calls[1].base.targetId);
  assert.equal(f.store.get(a2.id)!.status,'queued');assert.equal(f.coordinator.getStatus().activeTaskIds.length,2);
  f.complete(1,'B done');await until(()=>f.store.get(b.id)?.status==='completed');assert.equal(f.calls.length,2,'A2 cannot overtake A1');
  f.complete(0,'A done');await until(()=>f.calls.length===3);assert.equal(f.calls[2].task.id,a2.id);assert.equal(f.calls[2].binding.conversationKey,f.calls[0].binding.conversationKey);
  f.complete(2,'A2 done');await until(()=>!f.store.hasUnfinishedTasks());
  assert.equal(f.sent.find(row=>row.text==='B done')!.route.userId,'22222');assert.equal(f.sent.find(row=>row.text==='A2 done')!.route.userId,'11111');
});

for(const status of ['waiting','uncertain'] as const)test(`${status} quarantines only its source and window, allowing unrelated QQ tasks to continue`,async t=>{
  const f=await fixture(t),a=f.enqueue('11111','A1');f.enqueue('11111','A2');f.enqueue('22222','B1');await f.coordinator.pump();await until(()=>f.calls.length===2);
  f.calls[0].finish({status,text:'',error:'Review required'});await until(()=>f.store.get(a.id)?.status===status);f.complete(1);
  const c=f.enqueue('33333','C1');await f.coordinator.pump();await until(()=>f.calls.length===3);
  assert.equal(f.calls[2].task.id,c.id);assert.notEqual(f.calls[2].base.targetId,f.calls[0].base.targetId);assert.equal(f.store.list().find(task=>task.prompt==='A2')!.status,'queued');f.complete(2);
});

test('/stop and cancellation target the matching active source without aborting a sibling window',async t=>{
  const f=await fixture(t),a=f.enqueue('11111','A'),b=f.enqueue('22222','B');await f.coordinator.pump();await until(()=>f.calls.length===2);
  await f.coordinator.receive(message('22222','/stop'));await until(()=>f.store.get(b.id)?.status==='cancelled');
  assert.equal(f.stops.length,1);assert.equal(f.stops[0].conversationKey,f.calls[1].binding.conversationKey);assert.equal(f.store.get(a.id)!.status,'running');
  assert.equal(f.calls[0].options.signal!.aborted,false);f.complete(0,'A independent');await until(()=>f.sent.some(row=>row.text==='A independent'));
  assert.ok(!f.sent.some(row=>row.text==='late result'));
});

test('round-robin admission lets a new source run before the busy source takes another worker turn',async t=>{
  const f=await fixture(t);f.enqueue('11111','A1');f.enqueue('11111','A2');for(const user of ['22222','33333','55555'])f.enqueue(user,'Other');await f.coordinator.pump();await until(()=>f.calls.length===4);
  const next=f.enqueue('66666','New source');f.complete(0);await until(()=>f.calls.length===5);assert.equal(f.calls[4].task.id,next.id);f.complete(1);await until(()=>f.calls.length===6);assert.equal(f.calls[5].task.prompt,'A2');for(const index of [2,3,4,5])f.complete(index);
});

test('private chats and groups share four total slots, with a fifth source queued and same-source messages ordered',async t=>{
  const f=await fixture(t),a=f.enqueue('11111','A1'),a2=f.enqueue('11111','A2'),b=f.enqueue('22222','B');
  const g1=f.enqueue('11111','G1',{kind:'group',groupId:'44444',mentioned:true}),g2=f.enqueue('22222','G2',{kind:'group',groupId:'77777',mentioned:true}),fifth=f.enqueue('33333','Fifth');
  await f.coordinator.pump();await until(()=>f.calls.length===4);
  assert.equal(f.coordinator.getStatus().parallelLimit,4);assert.equal(new Set(f.calls.map(call=>call.base.targetId)).size,4);
  assert.deepEqual(new Set(f.calls.map(call=>call.task.id)),new Set([a.id,b.id,g1.id,g2.id]));assert.equal(f.store.get(fifth.id)!.status,'queued');assert.equal(f.store.get(a2.id)!.status,'queued');
  f.complete(1);await until(()=>f.calls.length===5);assert.equal(f.calls[4].task.id,fifth.id);assert.equal(f.store.get(a2.id)!.status,'queued');
  f.complete(0);await until(()=>f.calls.length===6);assert.equal(f.calls[5].task.id,a2.id);assert.equal(f.calls[5].binding.conversationKey,f.calls[0].binding.conversationKey);
  for(const index of [2,3,4,5])f.complete(index);await until(()=>!f.store.hasUnfinishedTasks());
});

test('a resumed native question run retains its source, project and worker until the interaction tracker closes',async t=>{
  const f=await fixture(t),a=f.enqueue('11111','A');await f.coordinator.pump();await until(()=>f.calls.length===1);
  const call=f.calls[0];f.store.watchQuestion(a,call.binding,0,'A',{trajectoryId:randomUUID(),stepIndex:2,questions:[{question:'Choose',options:[{id:'a',text:'One'}],isMultiSelect:false}]});
  call.finish({status:'waiting',text:''});await until(()=>f.coordinator.getStatus().activeTaskIds.length===0);
  f.store.update(a.id,'running'); // The native agent resumed after /answer, outside executeTask.
  const a2=f.enqueue('11111','A2'),b=f.enqueue('22222','B');await f.coordinator.pump();await until(()=>f.calls.length===2);
  assert.equal(f.calls[1].task.id,b.id);assert.notEqual(f.calls[1].base.targetId,call.base.targetId);assert.equal(f.store.get(a2.id)!.status,'queued');assert.ok(f.coordinator.getStatus().activeTaskIds.includes(a.id));
  f.store.update(a.id,'completed','Native resumed result');f.store.closeQuestionRun(a.id);f.windows.get(call.base.targetId)!.dom.waiting=false;f.complete(1);await until(()=>f.calls.length===3);assert.equal(f.calls[2].task.id,a2.id);f.complete(2);
});

test('distinct sources writing the same project stay serialized while other projects can use a second window',async t=>{
  const f=await fixture(t),project={id:randomUUID(),name:'Shared project'};
  for(const userId of ['11111','22222'])f.store.bindSession(message(userId,''),{endpoint,targetId:'old',targetTitle:'Old',conversationKey:'id:'+randomUUID(),conversationTitle:userId,project});
  const a=f.enqueue('11111','A'),b=f.enqueue('22222','B'),c=f.enqueue('33333','C');await f.coordinator.pump();await until(()=>f.calls.length===2);
  assert.deepEqual(new Set(f.calls.map(call=>call.task.id)),new Set([a.id,c.id]));assert.equal(f.store.get(b.id)!.status,'queued');f.complete(0);await until(()=>f.calls.length===3);assert.equal(f.calls[2].task.id,b.id);f.complete(1);f.complete(2);
});

test('private batching keeps its own older-message barrier without holding another source',async t=>{
  const f=await fixture(t),a=f.store.enqueuePrivate(message('11111','A pending'), 'message',2000,Date.now())!,b=f.enqueue('22222','B');await f.coordinator.pump();await until(()=>f.calls.length===1);
  assert.equal(f.calls[0].task.id,b.id);assert.equal(f.store.get(a.id)!.status,'queued');f.complete(0);
  f.store.closePrivateWindows(message('11111',''));await f.coordinator.pump();await until(()=>f.calls.length===2);assert.equal(f.calls[1].task.id,a.id);f.complete(1);
});

test('successive debounce deadlines automatically wake independent sources without a stale timer',async t=>{
  const f=await fixture(t),now=Date.now();
  const a=f.store.enqueuePrivate(message('11111','A'), 'message',30,now)!,b=f.store.enqueuePrivate(message('22222','B'), 'message',100,now)!;
  await f.coordinator.pump();await until(()=>f.calls.length===2);
  assert.deepEqual(new Set(f.calls.map(call=>call.task.id)),new Set([a.id,b.id]));f.complete(0);f.complete(1);
});

test('pause during asynchronous worker admission does not submit a task and releases its reservation',async t=>{
  const f=await fixture(t);f.enqueue('11111','A');await f.coordinator.pump();await until(()=>f.calls.length===1);f.complete(0);await until(()=>!f.coordinator.getStatus().activeTaskIds.length);
  let release!:()=>void;f.gateInspection(new Promise<void>(done=>{release=done;}));
  f.enqueue('22222','B');const admission=f.coordinator.pump();await delay(2);f.config.enabled=false;release();await admission;
  assert.equal(f.calls.length,1);assert.ok(f.pool.getStatus().every(worker=>!worker.taskId));
  f.config.enabled=true;await f.coordinator.pump();await until(()=>f.calls.length===2);f.complete(1);
});

test('revoking a sender during asynchronous worker admission cancels it before any desktop submission',async t=>{
  const f=await fixture(t);f.enqueue('11111','A');await f.coordinator.pump();await until(()=>f.calls.length===1);f.complete(0);await until(()=>!f.coordinator.getStatus().activeTaskIds.length);
  let release!:()=>void;f.gateInspection(new Promise<void>(done=>{release=done;}));
  const b=f.enqueue('22222','B'),admission=f.coordinator.pump();await delay(2);f.config.allowedUserIds=['11111'];release();await admission;
  assert.equal(f.store.get(b.id)!.status,'cancelled');assert.equal(f.calls.length,1);assert.ok(f.pool.getStatus().every(worker=>!worker.taskId));
});

test('switching into a historical project waits for another source using that project',async t=>{
  const f=await fixture(t),project={id:randomUUID(),name:'Shared project'};
  const binding=(project?:{id:string;name:string}):DesktopBinding=>({endpoint,targetId:'old',targetTitle:'Old',conversationKey:'id:'+randomUUID(),conversationTitle:'History',...(project?{project}:{})});
  const previous=binding(project);f.store.bindSession(message('11111',''),binding(project));f.store.bindSession(message('22222',''),previous);f.store.replaceSessionBinding(message('22222',''),binding(),previous);
  f.enqueue('11111','Project task');const switching=f.store.enqueue(message('22222','/switch 1'),'qq','switch_session')!;f.enqueue('33333','Unrelated');
  await f.coordinator.pump();await until(()=>f.calls.length===2);assert.equal(f.store.get(switching.id)!.status,'queued');
  f.complete(0);await until(()=>f.store.get(switching.id)?.status==='completed');assert.equal(f.store.getSession(sessionKey(message('22222','')))!.binding!.project!.id,project.id);f.complete(1);
});

test('an administrator can resolve an idle quarantined source while an unrelated worker keeps running',async t=>{
  const f=await fixture(t);f.config.adminUserIds=['11111'];const a=f.enqueue('11111','A');f.enqueue('22222','B');await f.coordinator.pump();await until(()=>f.calls.length===2);
  f.calls[0].finish({status:'uncertain',text:'',error:'Lost response'});await until(()=>!f.coordinator.getStatus().activeTaskIds.includes(a.id));
  await f.coordinator.receive(message('11111','/admin resolve '+a.id));const preview=f.sent.at(-1)!.text,code=preview.match(/(C[A-F0-9]{10})/)?.[1];assert.ok(code,preview);
  await f.coordinator.receive(message('11111',`/admin resolve ${a.id} ${code}`));assert.equal(f.store.get(a.id)!.status,'cancelled');
  assert.equal(f.calls[1].options.signal!.aborted,false);assert.equal(f.store.get(f.calls[1].task.id)!.status,'running');
  f.enqueue('11111','After recovery');await f.coordinator.pump();await until(()=>f.calls.length===3);f.complete(1);f.complete(2);
});

test('a QQ group has one ordered lane across its members and keeps the chat-only tool policy in a parallel worker',async t=>{
  const f=await fixture(t),g=f.enqueue('11111','Group one',{kind:'group',groupId:'44444',mentioned:true});
  const g2=f.enqueue('22222','Group two',{kind:'group',groupId:'44444',mentioned:true}),p=f.enqueue('33333','Private');
  await f.coordinator.pump();await until(()=>f.calls.length===2);assert.deepEqual(new Set(f.calls.map(call=>call.task.id)),new Set([g.id,p.id]));
  assert.equal(f.calls[0].options.groupChatOnly,true);assert.equal(f.calls[1].options.groupChatOnly,false);assert.equal(f.store.get(g2.id)!.status,'queued');
  f.complete(0);await until(()=>f.calls.length===3);assert.equal(f.calls[2].task.id,g2.id);assert.equal(f.calls[2].binding.conversationKey,f.calls[0].binding.conversationKey);f.complete(1);f.complete(2);
});

test('/new_session remains a barrier between the private chat old and new dialogue even while another QQ runs',async t=>{
  const f=await fixture(t),a=f.enqueue('11111','A');const reset=f.store.enqueue(message('11111','/new_session'),'qq','new_session')!,later=f.enqueue('11111','After reset');f.enqueue('22222','B');
  await f.coordinator.pump();await until(()=>f.calls.length===2);assert.equal(f.store.get(reset.id)!.status,'queued');f.complete(0);await until(()=>f.calls.length===3);
  assert.equal(f.calls[2].task.id,reset.id);assert.notEqual(f.calls[2].binding.conversationKey,f.calls[0].binding.conversationKey);f.complete(2,'Initialized');await until(()=>f.calls.length===4);
  assert.equal(f.calls[3].task.id,later.id);assert.equal(f.calls[3].binding.conversationKey,f.calls[2].binding.conversationKey);assert.equal(f.store.get(a.id)!.status,'completed');f.complete(1);f.complete(3);
});
