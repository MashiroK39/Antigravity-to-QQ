import assert from 'node:assert/strict';
import test from 'node:test';
import { SendPacer, SEND_JITTER_MS } from '../src/send-pacer.js';

function deferred<T>() { let resolve!: (value:T)=>void; const promise=new Promise<T>(done=>{resolve=done;}); return {promise,resolve}; }

test('visible sends keep FIFO order with a new 500–1200ms gap after each completed send', async () => {
  let clock=0;
  const intervals=[500,1200,731],waits:number[]=[],events:string[]=[];
  const first=deferred<string>();
  const pacer=new SendPacer({now:()=>clock,interval:()=>intervals.shift()??500,sleep:async ms=>{waits.push(ms);clock+=ms;}});
  const a=pacer.run('bot',async()=>{events.push('start first');return first.promise;});
  const b=pacer.run('bot',async()=>{events.push('second');return 'b';});
  const c=pacer.run('bot',async()=>{events.push('third');return 'c';});
  assert.equal(pacer.queued,3);
  await Promise.resolve();
  assert.deepEqual(events,['start first']);assert.equal(pacer.queued,2);assert.deepEqual(waits,[]);
  clock=100;first.resolve('a');
  assert.deepEqual(await Promise.all([a,b,c]),['a','b','c']);
  assert.deepEqual(events,['start first','second','third']);assert.deepEqual(waits,[500,1200]);assert.equal(clock,1800);
  assert.equal(pacer.queued,0);
  clock+=2000;await pacer.run('bot',async()=>events.push('after idle'));
  assert.deepEqual(waits,[500,1200],'Idle first reply must not incur extra delay');
  await pacer.close();
});

test('default jitter stays within the requested inclusive bounds without delaying the first send', async()=>{
  let now=0;const waits:number[]=[];
  const pacer=new SendPacer({now:()=>now,sleep:async ms=>{waits.push(ms);now+=ms;}});
  for(let i=0;i<24;i++)await pacer.run('bot',async()=>String(i));
  assert.equal(waits.length,23);
  assert.ok(waits.every(ms=>Number.isInteger(ms)&&ms>=SEND_JITTER_MS.min&&ms<=SEND_JITTER_MS.max));
  await pacer.close();
});

test('one account cannot block a different account and failures never retry or poison the queue',async()=>{
  let clock=0;const waits:number[]=[];const blocked=deferred<string>();let attempts=0;
  const pacer=new SendPacer({now:()=>clock,interval:()=>500,sleep:async ms=>{waits.push(ms);clock+=ms;}});
  const failed=assert.rejects(pacer.run('a',async()=>{attempts++;await blocked.promise;throw new Error('Unknown delivery');}),/Unknown delivery/);
  assert.equal(await pacer.run('b',async()=>'other account'),'other account');
  assert.deepEqual(waits,[]);
  const next=pacer.run('a',async()=>'next');blocked.resolve('go');await failed;
  assert.equal(await next,'next');assert.equal(attempts,1);assert.deepEqual(waits,[500]);
  await pacer.close();
});

test('closing aborts waiting sends and drains their queue without dispatch or retry',async()=>{
  const sleeping=deferred<void>();let attempts=0;
  const pacer=new SendPacer({now:()=>0,interval:()=>500,sleep:async(_ms,signal)=>{sleeping.resolve();await new Promise<void>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}});
  await pacer.run('bot',async()=>{attempts++;});
  const second=pacer.run('bot',async()=>{attempts++;});
  const third=pacer.run('bot',async()=>{attempts++;});
  const results=Promise.allSettled([second,third]);
  await sleeping.promise;assert.equal(pacer.queued,2);
  await pacer.close();
  assert.ok((await results).every(result=>result.status==='rejected'));
  assert.equal(attempts,1);assert.equal(pacer.queued,0);
  await assert.rejects(pacer.run('bot',async()=>{}),/closed/);
});
