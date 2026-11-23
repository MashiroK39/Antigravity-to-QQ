import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,dirname,resolve,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.js';
import {AdminRelay} from '../src/admin-relay.js';
import type {Config} from '../src/config.js';
import type {IncomingMessage,DesktopBinding} from '../src/types.js';
import type {RecoveryState} from '../src/admin-dom.js';

function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'agy-admin-test-')),path=join(root,'bridge.sqlite'),store=new Store(path);
  const config:Config={port:18300,onebotPort:18301,adminToken:'fixture',onebotToken:'fixture',allowedUserIds:['12345','67890'],adminUserIds:['12345'],allowedGroupIds:['55555'],enabled:false,endpoints:['http://127.0.0.1:9222'],timeoutMs:10000};
  const binding:DesktopBinding={endpoint:config.endpoints[0],targetId:'window',targetTitle:'Probe - Antigravity',conversationKey:'id:'+randomUUID(),conversationTitle:'Probe'};
  const task=store.enqueue({selfId:'99999',kind:'private',userId:'67890',messageId:'task',text:'original',segments:[]})!;
  store.setTaskDesktopBinding(task.id,binding);store.setSubmittedPrompt(task.id,'original');store.update(task.id,'uncertain',undefined,'lost native receipt');
  const state:RecoveryState={targetId:binding.targetId,targetTitle:binding.targetTitle,conversationKey:binding.conversationKey,conversationTitle:binding.conversationTitle,draft:'original',rules:[],attachments:[],untrackedAttachments:false,busy:false,waiting:false,nativeIdle:true};
  const sent:Array<{text:string;png?:Buffer;userId:string}>=[];let now=10000,busy=false,clears=0,models=0,leased=false;
  let onRead:undefined|(()=>void),onClear:undefined|(()=>void);
  const desktop={resolveAdminWindow:async()=>binding,recoveryState:async()=>{onRead?.();return structuredClone(state);},captureAdminPage:async()=>({png:Buffer.from('screenshot'),title:'Probe',restored:false}),clearAdminComposer:async(_base:any,_state:any,check:()=>void)=>{check();assert.equal(leased,true);onClear?.();check();clears++;state.draft='';state.rules=[];state.attachments=[];}};
  const relay=new AdminRelay(config,store,desktop,{available:()=>true,assertIdle:()=>{if(busy)throw Error('busy');},lease:async work=>{leased=true;try{return await work();}finally{leased=false;}},status:()=>({}),now:()=>now,send:async(message,text,png)=>{sent.push({text,png,userId:message.userId});}});
  let sequence=0;const message=(text:string,overrides:Partial<IncomingMessage>={})=>({selfId:'99999',kind:'private' as const,userId:'12345',messageId:String(++sequence),text,segments:[],...overrides});
  const send=async(text:string,overrides:Partial<IncomingMessage>={})=>{const value=relay.handle(message(text,overrides));if(value)await value;return sent.at(-1)?.text??'';};
  const code=()=>sent.at(-1)!.text.match(/\/admin (?:clear|resolve) [a-f0-9]{8} (C[A-F0-9]{10})/)![1];
  t.after(async()=>{await relay.close();store.close();assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith('agy-admin-test-'));rmSync(root,{recursive:true,force:true});});
  return {root,path,store,config,binding,task,state,sent,relay,message,send,code,desktop,get clears(){return clears;},advance:()=>{now+=120001;},busy:()=>{busy=true;},onRead:(fn:()=>void)=>{onRead=fn;},onClear:(fn:()=>void)=>{onClear=fn;}};
}
test('admin commands bypass paused and uncertain queues, require a separate private controller and never create model tasks',async t=>{
  const f=fixture(t);
  await f.send('/admin screenshot',{userId:'67890'});assert.equal(f.sent.length,0);
  await f.send('/admin screenshot',{kind:'group',groupId:'55555',mentioned:true});assert.equal(f.sent.length,1);assert.ok(!f.sent[0].png);
  const status=await f.send('/admin status');assert.match(status,/桥接：暂停/);assert.ok(status.includes(f.task.id.slice(0,8)));assert.match(status,/草稿 8 字/);
  await f.send('/admin screenshot');assert.equal(f.sent.at(-1)?.png?.toString(),'screenshot');assert.equal(f.sent.at(-1)?.userId,'12345');
  await f.send('/admin screenshot');assert.match(f.sent.at(-1)!.text,/间隔 5 秒/);assert.equal(f.store.list().length,1);
  assert.equal(f.relay.handle(f.message('normal chat')),false);
});
test('clear requires a single-use source-bound proof, backs up the exact draft and leaves the task blocked',async t=>{
  const f=fixture(t),id=f.task.id.slice(0,8);await f.send('/admin clear '+id);const code=f.code();assert.equal(f.clears,0);
  await f.send(`/admin clear ${id} ${code}`,{selfId:'88888'});assert.equal(f.clears,0);
  await f.send('/admin clear '+id);const next=f.code();await f.send(`/admin clear ${id} ${next}`);assert.equal(f.clears,1);assert.equal(f.state.draft,'');assert.equal(f.store.get(f.task.id)?.status,'uncertain');
  await f.send(`/admin clear ${id} ${next}`);assert.equal(f.clears,1);
  const db=new DatabaseSync(f.path,{readOnly:true});try{const row=db.prepare("SELECT * FROM admin_audit WHERE action='clear'").get()!;assert.equal(row.status,'completed');assert.equal(JSON.parse(String(row.before_json)).state.draft,'original');}finally{db.close();}
});
test('encoded native persona paths are recognized exactly and another rule cannot be cleared',async t=>{
  const f=fixture(t),name='qq-bridge-普通助手-0123456789abcdef.md';
  f.store.setTaskPersonaRule(f.task.id,{name:'普通助手',version:'0123456789abcdef',fileName:name});
  f.state.rules=['rule:file:///C:/Users/test/.gemini/config/rules/'+encodeURIComponent(name)];
  await f.send('/admin clear '+f.task.id.slice(0,8));assert.ok(f.sent.at(-1)!.text.includes('确认后发送'));
  f.state.rules=['rule:file:///C:/Users/test/.gemini/config/rules/not-'+encodeURIComponent(name)];
  await f.send('/admin clear '+f.task.id.slice(0,8));assert.match(f.sent.at(-1)!.text,/规则标签不属于/);
});
test('changed draft, task revision, expired proof, revoked controller and altered routing cannot authorize clear',async t=>{
  for(const change of ['draft','task','expiry','controller','routing']){
    const f=fixture(t),id=f.task.id.slice(0,8);await f.send('/admin clear '+id);const code=f.code();
    if(change==='draft')f.state.draft='new manual text';
    if(change==='task')f.store.update(f.task.id,'uncertain',undefined,'a different error');
    if(change==='expiry')f.advance();
    if(change==='controller')f.config.adminUserIds=[];
    if(change==='routing')f.config.endpoints=['http://127.0.0.1:9223'];
    await f.send(`/admin clear ${id} ${code}`);assert.equal(f.clears,0,change);
  }
});
test('running, waiting, unknown and uploading attachments, foreign drafts and foreign windows refuse mutation',async t=>{
  for(const change of ['busy','nativebusy','waiting','upload','unknown','manual','window','lease']){
    const f=fixture(t);
    if(change==='busy')f.state.busy=true;
    if(change==='nativebusy')f.state.nativeIdle=false;
    if(change==='waiting')f.state.waiting=true;
    if(change==='upload')f.state.attachments=[{name:'upload.png',key:'one',ready:false}];
    if(change==='unknown')f.state.untrackedAttachments=true;
    if(change==='manual')f.state.draft='unrelated manual draft';
    if(change==='window')f.state.conversationKey='id:'+randomUUID();
    if(change==='lease')f.busy();
    await f.send('/admin clear '+f.task.id.slice(0,8));assert.equal(f.clears,0,change);assert.ok(!f.sent.at(-1)!.text.includes('确认后发送'));
  }
});
test('resolve closes original interaction watchers, explicitly skips ambiguous deliveries and never changes bridge enablement',async t=>{
  const f=fixture(t),id=f.task.id.slice(0,8);f.state.draft='';
  const delivery=f.store.beginDelivery(f.task.id,0,'old reply')!;f.store.deliveryFailed(delivery,'ACK lost');
  await f.send('/admin resolve '+id);const code=f.code();await f.send(`/admin resolve ${id} ${code}`);
  assert.equal(f.store.get(f.task.id)?.status,'cancelled');assert.equal(f.store.blockers().length,0);assert.equal(f.config.enabled,false);
  assert.match(f.sent.at(-1)!.text,/保持暂停/);assert.equal((f.store.deliveries(f.task.id)[0] as any).status,'skipped');
  assert.equal(f.store.beginDelivery(f.task.id,0,'duplicate reply'),undefined);
  const db=new DatabaseSync(f.path,{readOnly:true});try{const audit=db.prepare("SELECT * FROM admin_audit WHERE action='resolve'").get()!;assert.equal(audit.status,'completed');assert.ok(String(audit.before_json).includes('ACK lost'));}finally{db.close();}
});
test('resolve refuses outstanding draft and active send reservations and cannot clear a finished task',async t=>{
  const f=fixture(t),id=f.task.id.slice(0,8);await f.send('/admin resolve '+id);assert.match(f.sent.at(-1)!.text,/仍有草稿/);
  f.state.draft='';f.store.beginDelivery(f.task.id,0,'in flight');await f.send('/admin resolve '+id);const code=f.code();await f.send(`/admin resolve ${id} ${code}`);assert.equal(f.store.get(f.task.id)?.status,'uncertain');
  f.store.update(f.task.id,'completed');await f.send('/admin clear '+id);assert.equal(f.clears,0);
});
test('desktop changes during final resolve inspection cannot commit and clear failures remain auditable',async t=>{
  const f=fixture(t),id=f.task.id.slice(0,8);f.state.draft='';await f.send('/admin resolve '+id);const code=f.code();let reads=0;
  f.onRead(()=>{if(++reads===2)f.state.draft='new manual text';});await f.send(`/admin resolve ${id} ${code}`);assert.equal(f.store.get(f.task.id)?.status,'uncertain');
  f.onRead(()=>{});f.state.draft='original';await f.send('/admin clear '+id);const clear=f.code();f.onClear(()=>{throw Error('connection lost after focus');});await f.send(`/admin clear ${id} ${clear}`);
  assert.equal(f.store.get(f.task.id)?.status,'uncertain');const db=new DatabaseSync(f.path,{readOnly:true});try{assert.equal(db.prepare("SELECT status FROM admin_audit WHERE action='clear'").get()!.status,'uncertain');}finally{db.close();}
});
test('duplicate message delivery and malformed admin commands never repeat an operation or enter the model queue',async t=>{
  const f=fixture(t),request=f.message('/admin screenshot');await f.relay.handle(request);await f.relay.handle(request);assert.equal(f.sent.filter(item=>item.png).length,1);
  for(const text of ['/admin','/admin unknown','/admin status extra','/admin screenshot too many','/admin clear','/admin resolve ../../config'])await f.send(text);
  assert.equal(f.clears,0);assert.equal(f.store.list().length,1);
});
