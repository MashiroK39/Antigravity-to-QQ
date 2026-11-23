import test from 'node:test';
import assert from 'node:assert/strict';
import { ReceiptNotices, RECEIPT_RECALL_WINDOW_MS, type RecallOptions } from '../src/receipt-notices.js';
import type { Route } from '../src/types.js';

const route:Route={selfId:'12345',kind:'private',userId:'67890'};
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
function fixture(){
  let now=1000,successful=true,available=true;
  const calls:Array<{route:Route;id:string;options:RecallOptions}>=[],sendErrors:unknown[]=[],recallErrors:unknown[]=[];
  let send=async(_route:Route,_text:string,options?:{onDispatch?:(id:string)=>void})=>{options?.onDispatch?.('connection-original');return '101';};
  let recall=async(_route:Route,_id:string,_options:RecallOptions)=>{};
  const qq={send:(r:Route,t:string,o?:{onDispatch?:(id:string)=>void})=>send(r,t,o),deleteMessage:async(r:Route,id:string,o:RecallOptions)=>{calls.push({route:r,id,options:o});await recall(r,id,o);}};
  const notices=new ReceiptNotices(qq,{available:()=>available,successful:()=>successful,now:()=>now,sendError:e=>sendErrors.push(e),recallError:e=>recallErrors.push(e)});
  return {notices,calls,sendErrors,recallErrors,qq,set now(value:number){now=value;},set successful(value:boolean){successful=value;},set available(value:boolean){available=value;},
    setSend(value:typeof send){send=value;},setRecall(value:typeof recall){recall=value;}};
}

test('only its own receipt is recalled once after a fully acknowledged successful result',async t=>{
  const f=fixture();t.after(()=>f.notices.close());
  await f.notices.send('task',route,'queued');assert.equal(f.calls.length,0);
  await f.notices.delivered('task',true);await f.notices.delivered('task',true);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].id,'101');assert.deepEqual(f.calls[0].route,route);
  assert.equal(f.calls[0].options.connectionId,'connection-original');assert.equal(f.calls[0].options.deadline,1000+RECEIPT_RECALL_WINDOW_MS);
  await f.notices.delivered('missing-task',true);assert.equal(f.calls.length,1);
});

test('a fast result may finish before the receipt acknowledgment without losing cleanup or duplicating the notice',async t=>{
  const f=fixture(),ack=deferred<string>();t.after(()=>f.notices.close());let sends=0;
  f.setSend(async(_r,_text,options)=>{sends++;options?.onDispatch?.('connection-original');return ack.promise;});
  const sending=f.notices.send('task',route,'queued');await f.notices.send('task',route,'duplicate');
  await f.notices.delivered('task',true);assert.equal(f.calls.length,0);
  ack.resolve('-17');await sending;assert.equal(sends,1);assert.equal(f.calls.length,1);assert.equal(f.calls[0].id,'-17');
});

for(const age of [119999,120000,120001,-1])test(`receipt recall obeys the actual send-time window: ${age}ms`,async t=>{
  const f=fixture();t.after(()=>f.notices.close());await f.notices.send('task',route,'queued');f.now=1000+age;
  await f.notices.delivered('task',true);assert.equal(f.calls.length,age===119999?1:0);
});

test('time spent waiting in the send queue does not consume the two-minute recall window',async t=>{
  const f=fixture(),dispatch=deferred<void>();t.after(()=>f.notices.close());
  f.setSend(async(_r,_t,options)=>{await dispatch.promise;options?.onDispatch?.('connection-original');return '101';});
  const pending=f.notices.send('task',route,'queued');f.now=150000;dispatch.resolve();await pending;
  f.now=150050;await f.notices.delivered('task',true);assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.deadline,270000);
});

for(const reason of ['failed-task','failed-delivery','login-maintenance'])test(`the receipt remains visible when the outcome is not successful: ${reason}`,async t=>{
  const f=fixture();t.after(()=>f.notices.close());await f.notices.send('task',route,'queued');
  if(reason==='failed-task')f.successful=false;if(reason==='login-maintenance')f.available=false;
  await f.notices.delivered('task',reason!=='failed-delivery');assert.equal(f.calls.length,0);
});

test('a failed recall is attempted once and does not turn success into a send error',async t=>{
  const f=fixture();t.after(()=>f.notices.close());f.setRecall(async()=>{throw new Error('Lost recall response');});
  await f.notices.send('task',route,'queued');await f.notices.delivered('task',true);await f.notices.delivered('task',true);
  assert.equal(f.calls.length,1);assert.equal(f.recallErrors.length,1);assert.deepEqual(f.sendErrors,[]);
});

test('shutdown and restart never reuse an old receipt ID, and a lost send acknowledgment never causes a recall',async()=>{
  const f=fixture(),ack=deferred<string>();f.setSend(async()=>ack.promise);
  const pending=f.notices.send('task',route,'queued');await f.notices.delivered('task',true);f.notices.close();ack.resolve('101');await pending;
  assert.equal(f.calls.length,0);
  const next=fixture();await next.notices.delivered('task',true);assert.equal(next.calls.length,0);next.notices.close();
  const lost=fixture();lost.setSend(async()=>{throw new Error('Send acknowledgment lost');});
  await lost.notices.send('task',route,'queued');await lost.notices.delivered('task',true);assert.equal(lost.calls.length,0);assert.equal(lost.sendErrors.length,1);lost.notices.close();
});

test('expiration or shutdown while recall waits in the paced queue invalidates the pending operation',async()=>{
  const f=fixture(),gate=deferred<void>();
  f.setRecall(async(_r,_id,options)=>{await gate.promise;if(!options.valid())throw new Error('Invalidated before dispatch');});
  await f.notices.send('task',route,'queued');const recalling=f.notices.delivered('task',true);
  f.notices.close();gate.resolve();await recalling;assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.valid(),false);assert.deepEqual(f.recallErrors,[]);
});
