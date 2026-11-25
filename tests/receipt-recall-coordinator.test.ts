import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Coordinator } from '../src/coordinator.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { DesktopBridge, RunOptions } from '../src/desktop.js';
import type { OneBotServer } from '../src/onebot.js';
import type { MediaStore } from '../src/media.js';
import type { FileStore } from '../src/files.js';
import type { DesktopBinding, DesktopResult, IncomingMessage, Route } from '../src/types.js';
import type { RecallOptions } from '../src/receipt-notices.js';

const binding:DesktopBinding={endpoint:'http://127.0.0.1:9222',targetId:'target',targetTitle:'AGY',conversationKey:'id:aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',conversationTitle:'Recall test'};
const route:Route={selfId:'12345',kind:'private',userId:'67890'};
const incoming=(id:string,text='Hello'):IncomingMessage=>({...route,messageId:id,text,segments:[]});
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
async function until(test:()=>boolean){const deadline=Date.now()+2500;while(!test()){assert.ok(Date.now()<deadline,'Expected recall state did not arrive');await delay(2);}}
function fixture(attachments=false){
  const config:Config={port:0,onebotPort:0,adminToken:'test',onebotToken:'test',enabled:true,allowedUserIds:['67890'],allowedGroupIds:[],endpoints:[binding.endpoint],timeoutMs:10000,replyOnReceipt:true,desktop:binding};
  const store=new Store(':memory:');
  const events:Array<{kind:string;id?:string;text?:string}>=[];
  let send=async(kind:string,_text:string)=>kind==='receipt'?'101':'202';
  let recall=async()=>{};
  class QQ extends EventEmitter {
    async send(_route:Route,text:string,options?:{onDispatch?:(id:string)=>void}){const kind=text.includes('已排队')?'receipt':'text';events.push({kind,text});options?.onDispatch?.('original');return send(kind,text);}
    async sendImage(){events.push({kind:'image'});return send('image','');}
    async sendFile(){events.push({kind:'file'});return send('file','');}
    async deleteMessage(actual:Route,id:string,options:RecallOptions){assert.deepEqual(actual,route);assert.equal(options.connectionId,'original');assert.equal(options.valid(),true);events.push({kind:'recall',id});await recall();}
  }
  let result:DesktopResult={status:'completed',text:'Final response'};let calls=0;
  const desktop={resolveWindow:async()=>binding,runConversation:async(_base:unknown,_saved:unknown,_label:string,_prompt:string,options:RunOptions)=>{calls++;await options.onBinding?.(binding);return result;}};
  const media={cacheIncoming:async()=>[],createOutputDirectory:async()=> 'E:\\test-only\\generated',collectOutputs:async()=>attachments?[{path:'E:\\test-only\\out.png',name:'out.png',mimeType:'image/png',sha256:'a'.repeat(64),size:1}]:[],readStoredImage:async()=>Buffer.from('image')};
  const files={createOutputDirectory:async()=> 'E:\\test-only\\generated\\files',collectOutputs:async()=>attachments?[{path:'E:\\test-only\\report.txt',name:'report.txt',sha256:'b'.repeat(64),size:1}]:[],readStored:async()=>Buffer.from('file')};
  const qq=new QQ(),coordinator=new Coordinator(config,store,qq as unknown as OneBotServer,desktop as unknown as DesktopBridge,
    attachments?{media:media as unknown as MediaStore,files:files as unknown as FileStore}:{});
  return {config,store,coordinator,events,get calls(){return calls;},setSend(value:typeof send){send=value;},setResult(value:DesktopResult){result=value;},setRecall(value:typeof recall){recall=value;},
    idle:()=>until(()=>!coordinator.getStatus().activeTaskId&&!store.next()),async close(){await coordinator.shutdown();store.close();}};
}

test('a multipart final reply recalls only its queue notice after the last part is acknowledged',async t=>{
  const f=fixture(),last=deferred<string>();t.after(()=>f.close());
  f.setResult({status:'completed',text:'A'.repeat(6001)});
  let replies=0;f.setSend(async(kind)=>kind==='receipt'?'101':++replies===3?last.promise:String(200+replies));
  const message=incoming('1');await f.coordinator.receive(message);await until(()=>replies===3);
  assert.equal(f.store.list()[0].status,'completed','Model completion alone must not recall the notice');
  assert.equal(f.events.filter(e=>e.kind==='recall').length,0);
  last.resolve('203');await until(()=>f.events.some(e=>e.kind==='recall'));await f.idle();
  assert.deepEqual(f.events.map(e=>e.kind),['receipt','text','text','text','recall']);assert.equal(f.events.at(-1)!.id,'101');
  const count=f.events.length;await f.coordinator.receive(message);await f.idle();assert.equal(f.events.length,count);assert.equal(f.calls,1);
});

test('text, generated image and file must all finish before the queue notice is recalled',async t=>{
  const f=fixture(true),file=deferred<string>();t.after(()=>f.close());
  f.setSend(async(kind)=>kind==='file'?file.promise:kind==='receipt'?'101':'202');
  await f.coordinator.receive(incoming('1'));await until(()=>f.events.some(e=>e.kind==='file'));
  assert.deepEqual(f.events.map(e=>e.kind),['receipt','text','image','file']);
  file.resolve('file-id');await until(()=>f.events.some(e=>e.kind==='recall'));await f.idle();
  assert.deepEqual(f.events.map(e=>e.kind),['receipt','text','image','file','recall']);
  assert.ok((f.store.deliveries(f.store.list()[0].id) as Array<{status:string}>).every(part=>part.status==='sent'));
});

for(const mode of ['model-failed','delivery-failed','media-failed','default-off','recall-failed'])test(`receipt cleanup preserves task and reply behavior: ${mode}`,async t=>{
  const f=fixture();t.after(()=>f.close());
  if(mode==='model-failed')f.setResult({status:'failed',text:'',error:'Model failed'});
  if(mode==='delivery-failed')f.setSend(async(kind)=>{if(kind==='text')throw new Error('Reply receipt lost');return '101';});
  if(mode==='media-failed'){
    // A completed task with a recorded output error must retain its acknowledgment.
    f.setSend(async(kind)=>{if(kind==='text')f.store.update(f.store.list()[0].id,'completed','Partial result','Image output failed');return kind==='receipt'?'101':'202';});
  }
  if(mode==='default-off')delete f.config.replyOnReceipt;
  if(mode==='recall-failed')f.setRecall(async()=>{throw new Error('Recall receipt lost');});
  await f.coordinator.receive(incoming('1'));await f.idle();await delay(5);
  assert.equal(f.events.filter(e=>e.kind==='recall').length,mode==='recall-failed'?1:0);
  if(mode==='default-off')assert.deepEqual(f.events.map(e=>e.kind),['text']);
  if(mode==='recall-failed'){assert.equal(f.store.list()[0].status,'completed');assert.equal(f.coordinator.lastError,undefined);assert.equal(f.calls,1);}
  if(mode==='delivery-failed')assert.equal((f.store.deliveries(f.store.list()[0].id)[0] as {status:string}).status,'uncertain');
});
