import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { Coordinator } from '../src/coordinator.js';
import { MissingConversationError } from '../src/desktop.js';
import type { DesktopBridge } from '../src/desktop.js';
import type { OneBotServer } from '../src/onebot.js';
import { Store, sessionKey } from '../src/store.js';
import { managementServer } from '../src/server.js';
import type { ConversationReplies } from '../src/desktop-replies.js';
import type { DesktopBinding, DesktopImage, DesktopProject, DesktopResult, IncomingMessage, Route } from '../src/types.js';

const route: Route = { selfId: '12345', kind: 'private', userId: '67890' };
const other: Route = { ...route, selfId: '54321' };
const success: DesktopResult = { status: 'completed', text: 'Model initialization reply' };
const newBinding = (): DesktopBinding => ({ endpoint: 'http://127.0.0.1:9222', targetId: 'window', targetTitle: 'Window', conversationKey: 'id:' + randomUUID(), conversationTitle: 'Conversation ' + randomUUID() });
const message = (id: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage => ({ ...route, messageId: id, text: '/new_session', segments: [], ...overrides });
type Options = { signal: AbortSignal; onBinding: (binding: DesktopBinding) => unknown; nativeCommand?: string; project?:DesktopProject; persona?:{name:string;content:string} };
type Call = { saved?: DesktopBinding; binding: DesktopBinding; prompt: string; options: Options; bind: () => unknown };
class FakeDesktop {
  calls: Call[] = [];
  opened: DesktopBinding[] = [];
  titles = new Map<string,string>();
  projects: DesktopProject[] = [];
  recent: DesktopBinding[] = [];
  async listRecentConversations() { return this.recent; }
  replies?:ConversationReplies;
  replyConversation?:string;
  async resolveWindow(_endpoints:string[],preferred?:DesktopBinding) {return preferred??newBinding();}
  async readConversationReplies(_base:unknown,key:string) {if(!this.replies || this.replyConversation && this.replyConversation!==key)throw new Error('No reply fixture');return this.replies;}
  renamed: Array<[string,string]> = [];
  renameError?: Error;
  openError?: Error;
  stops: DesktopBinding[] = [];
  active = 0; maxActive = 0;
  handler: (call: Call) => Promise<DesktopResult> = async call => { await call.bind(); return success; };
  async runConversation(_base: DesktopBinding, saved: DesktopBinding | undefined, _label: string, prompt: string, options: Options) {
    const binding = saved ?? {...newBinding(),...(options.project?{project:options.project}:{})}, call = { saved, binding, prompt, options, bind: () => options.onBinding(binding) };
    this.calls.push(call); this.active++; this.maxActive = Math.max(this.maxActive, this.active);
    try { return await this.handler(call); } finally { this.active--; }
  }
  async stop(binding: DesktopBinding) { this.stops.push(binding); }
  async listProjects() { return this.projects; }
  async openConversation(_base: DesktopBinding, saved: DesktopBinding) {
    this.opened.push(saved);
    if (this.openError) throw this.openError;
    return saved;
  }
  async readConversationTitles(_base: DesktopBinding, keys: string[]) {
    return new Map(keys.flatMap(key => this.titles.has(key) ? [[key,this.titles.get(key)!] as const] : []));
  }
  async renameConversation(_base: DesktopBinding, key: string, name: string) {
    if (this.renameError) throw this.renameError;
    this.renamed.push([key,name]);
    this.titles.set(key,name);
  }
}
class FakeQQ extends EventEmitter {
  calls: Array<{ route: Route; text: string }> = [];
  async send(route: Route, text: string) { this.calls.push({ route, text }); return 'receipt-' + this.calls.length; }
}
class FakeMedia {
  created: string[] = []; collected: string[] = [];
  async cacheIncoming(): Promise<DesktopImage[]> { return []; }
  async createOutputDirectory(id: string) { this.created.push(id); return 'E:\\test-only\\' + id + '\\generated'; }
  async collectOutputs(id: string): Promise<DesktopImage[]> { this.collected.push(id); return []; }
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) { if (Date.now() > deadline) assert.fail('Expected new-session state did not arrive'); await delay(2); }
}
async function fixture(legacy = false) {
  const prefix = 'agy-new-session-', directory = await mkdtemp(join(tmpdir(), prefix)), path = join(directory, 'bridge.sqlite');
  if (legacy) {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY,dedupe_key TEXT NOT NULL UNIQUE,source TEXT NOT NULL,route TEXT NOT NULL,prompt TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)');
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?)').run('old-task', 'old-message', 'qq', JSON.stringify(route), 'Historical message', 'completed', 'Historical reply', null, 1, 1); db.close();
  }
  const config: Config = { port: 0, onebotPort: 18301, adminToken: 'test', onebotToken: 'test', allowedUserIds: ['67890'], allowedGroupIds: ['55555'], enabled: true, endpoints: ['http://127.0.0.1:9222'], timeoutMs: 10000, persona: '', replyOnReceipt: false, desktop: newBinding() };
  let store = new Store(path), desktop = new FakeDesktop(), qq = new FakeQQ();
  const media = new FakeMedia();
  const clock={now:1700000000000};
  const build = () => new Coordinator(config, store, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge, { media,now:()=>clock.now });
  let coordinator = build();
  return { config, directory, media, clock,get store() { return store; }, get desktop() { return desktop; }, get qq() { return qq; }, get coordinator() { return coordinator; },
    idle: () => until(() => !coordinator.getStatus().activeTaskId && !store.next()),
    async restart() { await coordinator.shutdown(); store.close(); store = new Store(path); const recovered = store.recover(); desktop = new FakeDesktop(); qq = new FakeQQ(); coordinator = build(); return recovered; },
    async close() {
      await coordinator.shutdown(); store.close(); assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } };
}

test('/recent imports a manual project conversation without a model call and reuses its history and overrides', async () => {
  const f = await fixture();
  try {
    const old = newBinding(), manual = {...newBinding(),conversationTitle:'Desktop work',project:{id:'project-1',name:'My project'}}, secret = {...newBinding(),conversationTitle:'Other QQ secret'};
    f.store.bindSession(route,old); f.store.bindSession(other,secret);
    f.desktop.recent = [secret,manual,old];
    const recent = message('recent',{text:'/recent'});
    await f.coordinator.receive(recent); await f.coordinator.receive(recent); await f.idle();
    assert.equal(f.store.list().filter(t => t.operation === 'recent').length,1);
    assert.match(f.qq.calls.at(-1)!.text,/1\. Desktop work【项目：My project】/);
    assert.doesNotMatch(f.qq.calls.at(-1)!.text,/Other QQ secret/);
    assert.equal(f.desktop.opened.length,0); assert.equal(f.desktop.calls.length,0);
    const attach = message('attach',{text:'/attach 1'});
    await f.coordinator.receive(attach); await f.coordinator.receive(attach); await f.idle();
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,manual);
    assert.equal(f.store.listPrivateConversations(route).length,2);
    assert.match(f.qq.calls.at(-1)!.text,/已接管并切换到对话 2/);
    assert.equal(f.desktop.calls.length,0);
    const persona=f.store.createPersona('Custom','Special instructions');
    f.store.setConversationPersona(sessionKey(route),2,persona.id);
    f.store.setConversationGeneration(sessionKey(route),2,{model:'Fast',thinkingLevel:'low'});
    await f.coordinator.receive(message('show',{text:'/show'}));
    assert.match(f.qq.calls.at(-1)!.text,/2\. Desktop work【项目：My project】（当前）/);
    assert.equal(await f.restart(),0);
    f.desktop.recent=[old,manual];
    await f.coordinator.receive(message('recent-again',{text:'/recent'})); await f.idle();
    assert.match(f.qq.calls.at(-1)!.text,/1\. Desktop work/);
    await f.coordinator.receive(message('again',{text:'/attach 1'})); await f.idle();
    assert.equal(f.store.listPrivateConversations(route).length,2);
    assert.equal(f.store.listConversationPersonas()[0].personaId,persona.id);
    assert.deepEqual(f.store.listConversationGenerations()[0].generation,{model:'Fast',thinkingLevel:'low'});
    await f.coordinator.receive(message('continue',{text:'Continue from desktop'})); await f.idle();
    assert.equal(f.desktop.calls[0].saved?.conversationKey,manual.conversationKey);
    assert.deepEqual(f.desktop.calls[0].saved?.project,manual.project);
    assert.deepEqual(f.store.getSession(sessionKey(other))?.binding,secret);
  } finally { await f.close(); }
});

test('/attach captures the selected UUID durably and follows normal message queue order', async () => {
  const f=await fixture(), earlier=deferred<DesktopResult>();
  try {
    const old=newBinding(), manual=newBinding(), another=newBinding();
    f.store.bindSession(route,old); f.store.saveRecentChoices(route,[manual]);
    f.desktop.recent=[another,manual];
    f.desktop.handler=async call => {await call.bind();return call.prompt.endsWith('\nBefore')?earlier.promise:success;};
    await f.coordinator.receive(message('before',{text:'Before'}));
    await until(()=>f.desktop.calls.length===1);
    await f.coordinator.receive(message('attach',{text:'/attach 1'}));
    f.store.saveRecentChoices(route,[another]);
    await f.coordinator.receive(message('after',{text:'After'}));
    assert.equal(f.desktop.opened.length,0);
    earlier.resolve(success); await f.idle();
    assert.deepEqual(f.desktop.opened,[manual]);
    assert.deepEqual(f.desktop.calls.map(c=>c.saved?.conversationKey),[old.conversationKey,manual.conversationKey]);
    assert.equal(f.store.list().find(t=>t.operation==='attach')?.attach_binding?.conversationKey,manual.conversationKey);
  } finally {earlier.resolve(success);await f.close();}
});

test('/recent and /attach support an unbound private chat and keep choice ownership account-scoped', async () => {
  const f=await fixture();
  try {
    f.config.desktop=undefined;
    const manual=newBinding(); f.desktop.recent=[manual];
    await f.coordinator.receive(message('recent',{text:'/recent'})); await f.idle();
    assert.equal(f.store.getSession(sessionKey(route)),undefined);
    await f.coordinator.receive(message('wrong-account',{...other,text:'/attach 1'}));
    assert.equal(f.desktop.opened.length,0);
    await f.coordinator.receive(message('attach',{text:'/attach 1'})); await f.idle();
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,manual);
    assert.equal(f.desktop.calls.length,0);
  } finally {await f.close();}
});

test('queued /attach persists its original choice across restart even if /recent is refreshed', async () => {
  const f=await fixture();
  try {
    const old=newBinding(),manual=newBinding(),another=newBinding();
    f.store.bindSession(route,old);f.store.saveRecentChoices(route,[manual]);
    const task=f.store.enqueue(message('queued',{text:'/attach 1'}),'qq','attach')!;
    f.store.saveRecentChoices(route,[another]);
    assert.equal(await f.restart(),0);
    assert.equal(f.store.get(task.id)?.attach_binding?.conversationKey,manual.conversationKey);
    f.desktop.recent=[another,manual];await f.coordinator.pump();await f.idle();
    assert.equal(f.store.get(task.id)?.status,'completed');
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,manual);
    assert.equal(f.desktop.calls.length,0);
  } finally {await f.close();}
});

test('/attach rechecks deletion, foreign ownership and navigation failure while retaining the original binding', async () => {
  for (const scenario of ['deleted','foreign','navigation','wrong-id','wrong-project']) {
    const f=await fixture();
    try {
      const old=newBinding(),manual=newBinding();f.store.bindSession(route,old);f.store.saveRecentChoices(route,[manual]);
      f.desktop.recent=scenario==='deleted'?[]:[manual];
      if(scenario==='foreign')f.store.bindSession(other,manual);
      if(scenario==='navigation')f.desktop.openError=new MissingConversationError();
      if(scenario==='wrong-id')f.desktop.openConversation=async()=>newBinding();
      if(scenario==='wrong-project')f.desktop.openConversation=async()=>({...manual,project:{id:'wrong',name:'Wrong'}});
      await f.coordinator.receive(message(scenario,{text:'/attach 1'}));await f.idle();
      assert.equal(f.store.list()[0].status,'failed',scenario);
      assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,old,scenario);
      assert.equal(f.store.listPrivateConversations(route).length,1,scenario);
      assert.equal(f.desktop.calls.length,0,scenario);
      assert.deepEqual(f.store.blockers(),[],scenario);
      assert.match(f.qq.calls.at(-1)!.text,/接管对话失败/);
      if(scenario==='deleted'||scenario==='foreign')assert.equal(f.desktop.opened.length,0);
    } finally {await f.close();}
  }
});

test('/attach commit refuses ownership or binding changes that occur during desktop navigation', async () => {
  for(const changed of ['owner','binding']) {
    const f=await fixture();
    try {
      const old=newBinding(),manual=newBinding(),replacement=newBinding();f.store.bindSession(route,old);f.store.saveRecentChoices(route,[manual]);f.desktop.recent=[manual];
      f.desktop.openConversation=async()=>{
        if(changed==='owner')f.store.bindSession(other,manual);
        else f.store.replaceSessionBinding(route,replacement,old);
        return manual;
      };
      await f.coordinator.receive(message(changed,{text:'/attach 1'}));await f.idle();
      assert.equal(f.store.list()[0].status,'failed');
      assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,changed==='owner'?old:replacement);
      assert.ok(!f.store.listPrivateConversations(route).some(row=>row.binding.conversationKey===manual.conversationKey));
    } finally {await f.close();}
  }
});

test('/attach cancellation and interrupted management tasks never change a saved binding or submit prompts', async () => {
  const f=await fixture(),opened=deferred<DesktopBinding>();
  try {
    const old=newBinding(),manual=newBinding();f.store.bindSession(route,old);f.store.saveRecentChoices(route,[manual]);f.desktop.recent=[manual];
    let navigating=false;f.desktop.openConversation=async()=>{navigating=true;return opened.promise;};
    await f.coordinator.receive(message('cancelled',{text:'/attach 1'}));await until(()=>navigating);
    const cancelling=f.coordinator.cancel(f.store.list()[0].id);opened.resolve(manual);await cancelling;await f.idle();
    assert.equal(f.store.list()[0].status,'cancelled');assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,old);
    assert.equal(f.desktop.stops.length,0);assert.equal(f.desktop.calls.length,0);
    for(const operation of ['recent','attach'] as const) {
      const task=f.store.enqueue(message(operation,{text:operation==='recent'?'/recent':'/attach 1'}),'qq',operation)!;
      f.store.update(task.id,'running');
    }
    assert.equal(await f.restart(),0);
    assert.ok(f.store.list().every(t=>t.status==='failed'||t.status==='cancelled'));
    assert.deepEqual(f.store.blockers(),[]);assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,old);
  } finally {opened.resolve(newBinding());await f.close();}
});

test('invalid, group, unlisted and attachment handoff commands are intercepted without model input', async () => {
  const f=await fixture();
  try {
    for(const text of ['/recent extra','/attach','/attach 0','/attach -1','/attach 1x','/attach 9007199254740992','/attach 1'])
      await f.coordinator.receive(message(text,{text}));
    for(const text of ['/recent','/attach 1']) {
      const incoming=message('group'+text,{kind:'group',groupId:'55555',text,mentioned:true});
      await f.coordinator.receive(incoming);await f.coordinator.receive(incoming);
    }
    await f.coordinator.receive(message('image',{text:'/recent',images:[{file:'image'}]}));
    await f.coordinator.receive(message('not-allowed',{text:'/recent',userId:'99999'}));
    await f.idle();
    assert.equal(f.store.list().length,0);assert.equal(f.desktop.calls.length,0);assert.equal(f.desktop.opened.length,0);
    assert.equal(f.qq.calls.filter(row=>row.text.includes('仅支持私聊')).length,2);
  } finally {await f.close();}
});

test('/recent keeps the newest ten eligible conversations and stable identifiers across refreshes', async () => {
  const f=await fixture();
  try {
    const rows=Array.from({length:13},(_,i)=>({...newBinding(),conversationTitle:'Manual '+i}));
    f.store.bindSession(other,rows[0]); f.desktop.recent=rows;
    await f.coordinator.receive(message('recent',{text:'/recent'}));await f.idle();
    assert.equal(f.store.listRecentChoices(route).length,10);
    assert.deepEqual(f.store.listRecentChoices(route).map(row=>row.binding.conversationKey),rows.slice(1,11).map(row=>row.conversationKey));
    f.desktop.recent=[...rows].reverse();
    await f.coordinator.receive(message('reverse',{text:'/recent'}));await f.idle();
    assert.equal(f.store.listRecentChoices(route).find(row=>row.binding.conversationKey===rows[5].conversationKey)?.number,5);
    assert.ok(!f.store.listRecentChoices(route).some(row=>row.binding.conversationKey===rows[1].conversationKey));
  } finally {await f.close();}
});

test('/show and /switch keep stable private history and restore prior dialogue in queue order after restart', async () => {
  const f = await fixture(), earlier = deferred<DesktopResult>();
  try {
    const original = {...newBinding(),conversationTitle:'Original dialogue'}, foreign = {...newBinding(),conversationTitle:'Foreign dialogue'};
    f.store.bindSession(route,original);
    f.store.bindSession(other,foreign);
    const persona = f.store.createPersona('Shared preference','Same persona');
    f.store.setSessionPersona(sessionKey(route),persona.id);
    await f.coordinator.receive(message('new')); await f.idle();
    const newest = f.store.getSession(sessionKey(route))!.binding!;
    assert.equal(await f.restart(),0);
    f.config.enabled = false;
    await f.coordinator.receive(message('show',{text:'/show'}));
    const listing = f.qq.calls.at(-1)!.text;
    assert.match(listing,/1\. Original dialogue/);
    assert.ok(listing.includes(`2. ${newest.conversationTitle}（当前）`));
    assert.doesNotMatch(listing,/Foreign dialogue|id:/);
    f.config.enabled = true;
    f.desktop.handler = async call => { await call.bind(); return call.prompt.endsWith('\nBefore') ? earlier.promise : success; };
    await f.coordinator.receive(message('before',{text:'Before'}));
    await until(()=>f.desktop.calls.length === 1);
    const command = message('switch',{text:'/switch 1'});
    await f.coordinator.receive(command); await f.coordinator.receive(command);
    await f.coordinator.receive(message('after',{text:'After'}));
    assert.equal(f.desktop.opened.length,0);
    earlier.resolve(success); await f.idle();
    assert.deepEqual(f.desktop.opened,[original]);
    assert.deepEqual(f.desktop.calls.map(c=>c.saved?.conversationKey),[newest.conversationKey,original.conversationKey]);
    assert.equal(f.store.getSession(sessionKey(route))?.personaId,persona.id);
    assert.deepEqual(f.store.getSession(sessionKey(other))?.binding,foreign);
    assert.equal(f.store.list().filter(t=>t.operation === 'switch_session' && t.status === 'completed').length,1);
    await f.coordinator.receive(message('back',{text:'/switch 2'})); await f.idle();
    assert.equal(f.store.getSession(sessionKey(route))?.binding?.conversationKey,newest.conversationKey);
    assert.deepEqual(f.store.listPrivateConversations(route).map(c=>c.number),[1,2]);
  } finally { earlier.resolve(success); await f.close(); }
});

test('a late timer reply is backfilled once, follows its historical QQ chat and stays deduplicated after restart',async()=>{
  const f=await fixture();
  try {
    const binding=newBinding();f.store.bindSession(route,binding);
    const task=f.store.enqueue(message('timer',{text:'/schedule 两分钟后回复OK'}),'qq','schedule')!;
    f.store.setSubmittedPrompt(task.id,task.prompt);f.store.update(task.id,'completed','已设置提醒。');
    f.store.deliveryDone(f.store.beginDelivery(task.id,0,'已设置提醒。')!,'initial');
    f.store.replaceSessionBinding(route,newBinding(),binding);
    const replies:ConversationReplies={turn:0,prompt:task.prompt,ended:false,replies:[{id:'1:initial',text:'已设置提醒。',done:true},{id:'3:timer',text:'OK',done:true}]};
    f.desktop.replies=replies;f.desktop.replyConversation=binding.conversationKey;
    await f.coordinator.flushReplies();f.clock.now+=2000;await f.coordinator.flushReplies();
    assert.deepEqual(f.qq.calls.map(call=>call.text),['OK']);
    assert.deepEqual(f.qq.calls[0].route,route);
    assert.equal(f.store.get(task.id)?.result,'已设置提醒。\n\nOK');
    await f.coordinator.flushReplies();assert.equal(f.qq.calls.length,1);
    await f.restart();f.desktop.replies=replies;f.desktop.replyConversation=binding.conversationKey;
    await f.coordinator.flushReplies();assert.equal(f.qq.calls.length,0);
    replies.replies.push({id:'5:second-timer',text:'OK',done:true});
    await f.coordinator.flushReplies();f.clock.now+=2000;await f.coordinator.flushReplies();
    assert.deepEqual(f.qq.calls.map(call=>call.text),['OK'],'The same text from a distinct later event is a new reply');
    assert.equal(f.store.deliveries(task.id).length,3);
  } finally {await f.close();}
});

test('follow-up text waits for completion and pause, and an uncertain QQ send is never retried',async()=>{
  const f=await fixture();
  try {
    const binding=newBinding();f.store.bindSession(route,binding);
    const task=f.store.enqueue(message('ordinary',{text:'question'}))!;
    f.store.update(task.id,'completed','Initial');
    f.store.watchReplies(task,binding,{turn:0,prompt:'question',replies:1});
    f.desktop.replies={turn:0,prompt:'question',ended:false,replies:[{id:'a',text:'Initial',done:true},{id:'b',text:'long '.repeat(500),done:false}]};
    await f.coordinator.flushReplies();assert.equal(f.qq.calls.length,0);
    f.desktop.replies.replies[1].done=true;
    f.config.enabled=false;await f.coordinator.flushReplies();assert.equal(f.qq.calls.length,0);
    f.config.enabled=true;await f.coordinator.flushReplies();f.clock.now+=2000;
    f.qq.send=async(route,text)=>{f.qq.calls.push({route,text});throw new Error('QQ receipt lost');};
    await f.coordinator.flushReplies();await f.coordinator.flushReplies();
    assert.equal(f.qq.calls.length,1);
    assert.ok(f.store.deliveries(task.id).every((d:any)=>d.status==='uncertain'));
    assert.equal(f.store.hasUnfinishedTasks(),false);
    await f.restart();f.desktop.replies={turn:0,prompt:'question',ended:false,replies:[{id:'a',text:'Initial',done:true},{id:'b',text:'long '.repeat(500),done:true}]};
    await f.coordinator.flushReplies();assert.equal(f.qq.calls.length,0);
  } finally {await f.close();}
});

test('/project numbers persist across catalog reorder and restart, then create and display a private project conversation',async()=>{
  const f = await fixture();
  try {
    const first = {id:'project-one',name:'毕业论文'}, second = {id:'project-two',name:'Notes'};
    const original = newBinding();f.store.bindSession(route,original);
    f.desktop.projects=[first,second];
    await f.coordinator.receive(message('projects',{text:'/project'}));
    assert.match(f.qq.calls.at(-1)!.text,/1\. 毕业论文\n2\. Notes/);
    assert.equal(f.store.list().length,0);
    f.config.enabled=false;
    await f.coordinator.receive(message('paused-project',{text:'/project 1'}));
    assert.equal(f.store.list().length,0);
    const queued = f.store.enqueue(message('queued-project',{text:'/project 1'}),'qq','project_session',first)!;
    assert.deepEqual(queued.project,first);
    f.store.saveProjectChoices(route,[second,first]);
    assert.equal(await f.restart(),0);
    f.desktop.projects=[second,first];f.config.enabled=true;
    await f.coordinator.pump();await f.idle();
    assert.equal(f.desktop.calls.length,1);
    assert.deepEqual(f.desktop.calls[0].options.project,first);
    assert.doesNotMatch(f.desktop.calls[0].prompt,/\[当前聊天\]|\[本轮消息\]|回传约定/);
    assert.equal(f.desktop.calls[0].saved,undefined);
    assert.equal(f.store.get(queued.id)?.status,'completed');
    assert.equal(f.store.getSession(sessionKey(route))?.binding?.project?.id,first.id);
    const created = f.store.getSession(sessionKey(route))!.binding!;
    await f.coordinator.receive(message('show-project',{text:'/show'}));
    assert.match(f.qq.calls.at(-1)!.text,/【项目：毕业论文】（当前）/);
    await f.coordinator.receive(message('switch-original',{text:'/switch 1'}));await f.idle();
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,original);
    await f.coordinator.receive(message('switch-project',{text:'/switch 2'}));await f.idle();
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,created);
    await f.coordinator.receive(message('ordinary-new'));await f.idle();
    assert.equal(f.desktop.calls[1].options.project,undefined);
    assert.equal(f.store.getSession(sessionKey(route))?.binding?.project,undefined);
    assert.deepEqual(f.store.listProjectChoices(route).map(item=>[item.number,item.project.id]),[[1,first.id],[2,second.id]]);
    assert.deepEqual(f.store.listProjectChoices(other),[]);
  } finally { await f.close(); }
});

test('project messages keep only their body and persona after switches, while new ordinary sessions retain bridge context',async()=>{
  const f=await fixture();
  try {
    const original=newBinding(), project={id:'private-project',name:'写作项目'};
    const binding={...newBinding(),project};
    f.store.bindSession(route,original);f.store.replaceSessionBinding(route,binding,original);
    const persona=f.store.createPersona('项目助手','请帮助用户维护项目。');
    f.store.setConversationPersona(sessionKey(route),2,persona.id);
    const body='你好\n\n请保留我的 **原文**。';
    await f.coordinator.receive(message('project-body',{text:body,senderName:'QQ 昵称'}));await f.idle();
    assert.equal(f.desktop.calls[0].prompt,body);
    assert.deepEqual(f.desktop.calls[0].options.persona,{name:persona.name,content:persona.content});
    assert.equal(f.store.list()[0].submitted_prompt,body);
    await f.coordinator.receive(message('switch-out',{text:'/switch 1'}));await f.idle();
    await f.coordinator.receive(message('ordinary-body',{text:'普通会话'}));await f.idle();
    assert.match(f.desktop.calls[1].prompt,/\[当前聊天\][\s\S]*\[图片回传约定\][\s\S]*\[本轮消息\]\n普通会话$/);
    await f.coordinator.receive(message('switch-back',{text:'/switch 2'}));await f.idle();
    await f.coordinator.receive(message('project-again',{text:'继续项目'}));await f.idle();
    assert.equal(f.desktop.calls[2].prompt,'继续项目');
    assert.deepEqual(f.desktop.calls[2].options.persona,{name:persona.name,content:persona.content});
    await f.coordinator.receive(message('new-ordinary'));await f.idle();
    assert.match(f.desktop.calls[3].prompt,/\[当前聊天\][\s\S]*\[本轮消息\]\n这是新对话的初始化消息/);
    await f.coordinator.receive(message('new-ordinary-body',{text:'新普通对话'}));await f.idle();
    assert.match(f.desktop.calls[4].prompt,/\[图片回传约定\][\s\S]*\[本轮消息\]\n新普通对话$/);
  } finally {await f.close();}
});

test('a project selected for local testing does not make an unbound QQ private chat a project conversation',async()=>{
  const f=await fixture();
  try {
    f.config.desktop={...f.config.desktop!,project:{id:'debug-project',name:'调试项目'}};
    await f.coordinator.receive(message('unbound-ordinary',{text:'新私聊'}));await f.idle();
    assert.match(f.desktop.calls[0].prompt,/\[当前聊天\][\s\S]*\[本轮消息\]\n新私聊$/);
    const local=f.coordinator.local('项目内本地测试');await f.idle();
    assert.equal(f.desktop.calls[1].prompt,local.prompt);
    assert.equal(f.store.get(local.id)?.submitted_prompt,local.prompt);
  } finally {await f.close();}
});

test('project commands reject groups, missing choices and unavailable projects while preserving the active binding',async()=>{
  const f=await fixture();
  try {
    const original=newBinding();f.store.bindSession(route,original);
    await f.coordinator.receive(message('unlisted',{text:'/project 1'}));
    await f.coordinator.receive(message('invalid',{text:'/project nope'}));
    await f.coordinator.receive(message('group',{text:'/project',kind:'group',groupId:'55555',mentioned:true}));
    assert.equal(f.store.list().length,0);
    const project={id:'old-project',name:'Old'};
    f.store.saveProjectChoices(route,[project]);
    const input=message('removed',{text:'/project 1'});
    await f.coordinator.receive(input);await f.coordinator.receive(input);await f.idle();
    assert.equal(f.store.list().length,1);
    assert.equal(f.store.list()[0].status,'failed');assert.equal(f.desktop.calls.length,0);
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,original);
  } finally { await f.close(); }
});

test('the authenticated dashboard history keeps records scoped to each private chat with current, missing and live title data', async () => {
  const f = await fixture();
  const server = managementServer(f.config,f.coordinator);
  try {
    const original = {...newBinding(),conversationTitle:'Stored old title'}, current = {...newBinding(),conversationTitle:'Cached title'};
    const group = {...route,kind:'group' as const,groupId:'55555'};
    f.store.bindSession(route,original); f.store.replaceSessionBinding(route,current,original);
    f.store.markPrivateConversationMissing(route,original);
    f.store.bindSession(other,newBinding());
    f.store.bindSession(group,newBinding());
    f.desktop.titles.set(current.conversationKey,'Desktop title');
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    f.config.port = (server.address() as {port:number}).port;
    const url = `http://127.0.0.1:${f.config.port}/api/sessions/conversations`;
    assert.equal((await fetch(url)).status,401);
    const response = await fetch(url,{headers:{Authorization:`Bearer ${f.config.adminToken}`}});
    assert.equal(response.status,200);
    const {histories} = await response.json() as {histories:{sessionKey:string;conversations:unknown[]}[]};
    assert.deepEqual(new Set(histories.map(item=>item.sessionKey)),new Set([sessionKey(route),sessionKey(other)]));
    assert.deepEqual(histories.find(item=>item.sessionKey === sessionKey(route))?.conversations,[
      {number:1,title:'Stored old title',current:false,missing:true,live:false},
      {number:2,title:'Desktop title',current:true,missing:false,live:true},
    ]);
    assert.equal(f.desktop.calls.length,0);
    assert.equal(f.qq.calls.length,0);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve()));
    await f.close();
  }
});

test('invalid, foreign, unavailable and failed switch targets cannot change the private binding or submit a prompt', async () => {
  const f = await fixture();
  try {
    const original = newBinding(), current = newBinding(), third = newBinding(), group = {...route,kind:'group' as const,groupId:'55555'};
    f.store.bindSession(route,original);
    f.store.replaceSessionBinding(route,current,original);
    f.store.bindSession(other,newBinding());
    f.store.replaceSessionBinding(other,newBinding(),f.store.getSession(sessionKey(other))!.binding);
    f.store.replaceSessionBinding(other,third,f.store.getSession(sessionKey(other))!.binding);
    assert.throws(()=>f.store.bindSession(group,{...original,endpoint:'http://127.0.0.1:9223'}),/串线/);
    await f.coordinator.receive(message('group-switch',{...group,mentioned:true,text:'/switch 1'}));
    await f.coordinator.receive(message('invalid',{text:'/switch'}));
    await f.coordinator.receive(message('foreign',{text:'/switch 3'})); await f.idle();
    assert.equal(f.desktop.opened.length,0);
    f.desktop.openError = new Error('CDP timeout');
    await f.coordinator.receive(message('timeout',{text:'/switch 1'})); await f.idle();
    assert.equal(f.store.listPrivateConversations(route)[0].missing,false);
    f.desktop.openError = new MissingConversationError();
    await f.coordinator.receive(message('deleted',{text:'/switch 1'})); await f.idle();
    assert.equal(f.store.listPrivateConversations(route)[0].missing,true);
    await f.coordinator.receive(message('deleted-again',{text:'/switch 1'})); await f.idle();
    assert.equal(f.desktop.opened.length,2);
    assert.equal(f.desktop.calls.length,0);
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,current);
    assert.equal(f.store.blockers().length,0);
    await f.coordinator.receive(message('show-deleted',{text:'/show'}));
    assert.match(f.qq.calls.at(-1)!.text,/已不存在/);
  } finally { await f.close(); }
});

test('/show reads each saved UUID and /rename changes its title without switching or calling the model', async () => {
  const f = await fixture();
  try {
    const placeholder = '【QQ 会话：QQ 私聊 67890】';
    const original = {...newBinding(),conversationTitle:placeholder}, current = {...newBinding(),conversationTitle:placeholder};
    const foreign = {...newBinding(),conversationTitle:'Another account'};
    f.store.bindSession(route,original);
    f.store.replaceSessionBinding(route,current,original);
    f.store.bindSession(other,foreign);
    f.desktop.titles.set(original.conversationKey,'第一次聊天');
    f.desktop.titles.set(current.conversationKey,'第二次聊天');
    f.desktop.titles.set(foreign.conversationKey,foreign.conversationTitle);
    await f.coordinator.receive(message('show-live',{text:'/show'}));
    assert.match(f.qq.calls.at(-1)!.text,/1\. 第一次聊天\n2\. 第二次聊天（当前）/);
    assert.doesNotMatch(f.qq.calls.at(-1)!.text,/Another account|QQ 私聊 67890/);
    await f.coordinator.receive(message('rename-invalid',{text:'/rename 1'}));
    assert.match(f.qq.calls.at(-1)!.text,/用法/);
    const rename = message('rename-valid',{text:'/rename 1 周末 计划'});
    await f.coordinator.receive(rename); await f.coordinator.receive(rename); await f.idle();
    assert.deepEqual(f.desktop.renamed,[[original.conversationKey,'周末 计划']]);
    assert.match(f.qq.calls.at(-1)!.text,/重命名为：周末 计划/);
    assert.deepEqual(f.store.getSession(sessionKey(route))?.binding,current);
    f.desktop.renameError = new Error('Desktop refused');
    await f.coordinator.receive(message('rename-error',{text:'/rename 2 不应保存'})); await f.idle();
    assert.equal(f.store.getSession(sessionKey(route))?.binding?.conversationTitle,placeholder);
    assert.equal(f.desktop.opened.length + f.desktop.calls.length,0);
    await f.restart();
    await f.coordinator.receive(message('show-cached',{text:'/show'}));
    assert.match(f.qq.calls.at(-1)!.text,/1\. 周末 计划/);
    assert.match(f.qq.calls.at(-1)!.text,/部分实时标题未能读取/);
  } finally { await f.close(); }
});

test('native commands retain private syntax and durable dedupe while group commands are rejected',async()=>{
  const f = await fixture();
  try {
    const original = newBinding();f.store.bindSession(route,original);
    f.config.persona = 'Do not prefix native commands';
    const compact = message('compact',{text:'/compact'});
    await f.coordinator.receive(compact);await f.coordinator.receive(compact);
    const scheduled = message('schedule',{text:'/schedule\n明天九点提醒我喝水'});
    await f.coordinator.receive(scheduled);await f.coordinator.receive(scheduled);
    await f.idle();
    assert.deepEqual(f.desktop.calls.map(c=>[c.options.nativeCommand,c.prompt,c.saved?.conversationKey]),[
      ['compact','/compact',original.conversationKey],['schedule','/schedule 明天九点提醒我喝水',original.conversationKey],
    ]);
    assert.deepEqual(f.store.list().map(t=>t.operation).sort(),['compact','schedule']);
    const group = {...route,kind:'group' as const,groupId:'55555'};
    const binding = newBinding();f.store.bindSession(group,binding);
    await f.coordinator.receive(message('silent',{...group,text:'/compact'}));
    const groupCommand = message('group-native',{...group,text:'/compact',mentioned:true});
    await f.coordinator.receive(groupCommand);await f.coordinator.receive(groupCommand);await f.idle();
    assert.equal(f.desktop.calls.length,2);
    assert.ok(f.qq.calls.some(call=>call.text.includes('群聊仅支持普通聊天')));
    assert.deepEqual(f.media.created,[]);
    assert.deepEqual(f.media.collected,[]);
    await f.coordinator.receive(message('wrong',{text:'/compact extra'}));
    await f.coordinator.receive(message('empty',{text:'/schedule'}));
    await f.coordinator.receive(message('image',{text:'/compact',images:[{file:'image.png'}]}));
    assert.equal(f.store.list().length,2);
  } finally { await f.close(); }
});

test('new-session commands require authorized standalone private text; groups, pause and QQ maintenance never create a reset task', async () => {
  const f = await fixture();
  try {
    await f.coordinator.receive(message('unauthorized', { userId: '99999' }));
    await f.coordinator.receive(message('group-silent', { kind: 'group', groupId: '55555' }));
    assert.equal(f.qq.calls.length, 0);
    const group = message('group-mentioned', { kind: 'group', groupId: '55555', mentioned: true });
    await f.coordinator.receive(group); await f.coordinator.receive(group);
    assert.equal(f.qq.calls.length, 1); assert.match(f.qq.calls[0].text, /仅支持私聊/);
    f.config.enabled = false; await f.coordinator.receive(message('paused')); assert.match(f.qq.calls.at(-1)!.text, /连接未启用/);
    f.config.enabled = true; f.coordinator.setQqLoginMaintenance(true); const notices = f.qq.calls.length;
    await f.coordinator.receive(message('maintenance')); assert.equal(f.qq.calls.length, notices); f.coordinator.setQqLoginMaintenance(false);
    assert.equal(f.store.list().length, 0); assert.equal(f.desktop.calls.length, 0);
    const initial = newBinding(); f.store.bindSession(route, initial);
    await f.coordinator.receive(message('invalid-title', { text: '/new_session First\nSecond' })); await f.idle();
    assert.match(f.qq.calls.at(-1)!.text, /名称限 1–70/);
    await f.coordinator.receive(message('with-image', { images: [{ file: 'fixture.png' }] })); await f.idle();
    assert.match(f.qq.calls.at(-1)!.text, /单独发送纯文字命令/);
    assert.equal(f.store.list().length, 0); assert.equal(f.desktop.calls.length, 0);
    const local = f.coordinator.local('/new_session'); await f.idle(); assert.equal(f.store.get(local.id)?.operation, 'message');
    assert.equal(f.desktop.calls.at(-1)!.saved?.conversationKey, f.config.desktop!.conversationKey);
    await f.coordinator.receive(message('allowed', { text: '  /new_session  ' })); await f.idle();
    const reset = f.store.list().find(task => task.operation === 'new_session')!;
    assert.equal(reset.status, 'completed'); assert.equal(f.desktop.calls.at(-1)!.saved, undefined);
    assert.ok(f.desktop.calls.at(-1)!.prompt.includes(reset.id)); assert.doesNotMatch(f.desktop.calls.at(-1)!.prompt, /\[本轮消息\]\n\/new_session/);
    assert.ok(!f.media.created.includes(reset.id)); assert.ok(!f.media.collected.includes(reset.id));
  } finally { await f.close(); }
});

test('private dialogue selections follow the queued switch, persist across restart and new dialogues start with the private default', async () => {
  const f=await fixture();
  try {
    const key=sessionKey(route), profile=f.store.createPersona('Reader','Read carefully');
    const first=newBinding(); f.store.bindSession(route,first);
    f.store.setSessionPersona(key,'');
    f.store.setConversationPersona(key,1,profile.id);
    f.config.persona='Shared global';
    const send=async(id:string,text:string)=>{await f.coordinator.receive(message(id,{text}));await f.idle();};
    await send('new','/new_session');
    assert.equal(f.desktop.calls.at(-1)?.options.persona?.name,'普通助手');
    f.store.setConversationPersona(key,2,'global');
    await send('second','Hello');assert.equal(f.desktop.calls.at(-1)?.options.persona?.content,'Shared global');
    await f.restart();
    await f.coordinator.receive(message('switch',{text:'/switch 1'}));
    await send('first','Hello');assert.equal(f.desktop.calls.at(-1)?.options.persona?.content,'Read carefully');
    assert.equal(f.desktop.calls.at(-1)?.binding.conversationKey,first.conversationKey);
    await send('rename','/rename 1 Different title');
    await send('after-rename','Hello');assert.equal(f.desktop.calls.at(-1)?.options.persona?.content,'Read carefully');
    f.store.setSessionPersona(key,profile.id);f.store.setConversationPersona(key,1,'');
    await send('ordinary','Hello');assert.equal(f.desktop.calls.at(-1)?.options.persona?.name,'普通助手');
    f.store.setConversationPersona(key,1,null);
    await send('inherit','Hello');assert.equal(f.desktop.calls.at(-1)?.options.persona?.content,'Read carefully');
  } finally {await f.close();}
});

test('named creation renames only the new UUID, survives restart and consumes duplicate QQ events only once', async () => {
  const f = await fixture();
  try {
    const old = newBinding(); f.store.bindSession(route,old);
    const request = message('named', {text:' /new_session  周末  Weekend 计划 '});
    await f.coordinator.receive(request); await f.idle();
    const created = f.store.getSession(sessionKey(route))!.binding!;
    assert.notEqual(created.conversationKey,old.conversationKey);
    assert.deepEqual(f.desktop.renamed,[[created.conversationKey,'周末 Weekend 计划']]);
    assert.equal(created.conversationTitle,'周末 Weekend 计划');
    assert.ok(!f.desktop.calls[0].prompt.includes('Weekend'));
    assert.match(f.qq.calls.at(-1)!.text,/已创建并绑定对话 2「周末 Weekend 计划」/);
    await f.restart(); await f.coordinator.receive(request); await f.idle();
    assert.equal(f.desktop.calls.length,0); assert.equal(f.store.list().length,1);
    await f.coordinator.receive(message('show-name',{text:'/show'}));
    assert.match(f.qq.calls.at(-1)!.text,/2\. 周末 Weekend 计划（当前）/);
    assert.deepEqual(f.store.listPrivateConversations(route)[0].binding,old);
  } finally { await f.close(); }
});

test('a title failure reports the bound conversation number and lets the next queued message continue there', async () => {
  const f=await fixture();
  try {
    f.desktop.renameError=new Error('标题未能确认');
    await f.coordinator.receive(message('name-fails',{text:'/new_session 我的会话'}));
    await f.coordinator.receive(message('next',{text:'继续'})); await f.idle();
    const creation=f.store.list().find(t=>t.operation==='new_session')!;
    assert.equal(creation.status,'failed');
    assert.match(creation.result!,/新对话已创建并绑定.*\/rename 1 我的会话/);
    const rows=f.store.listPrivateConversations(route);assert.equal(rows.length,1);
    assert.notEqual(rows[0].binding.conversationTitle,'我的会话');
    assert.equal(f.desktop.calls[1].saved!.conversationKey,rows[0].binding.conversationKey);
    assert.equal(f.store.blockers().length,0);
  } finally { await f.close(); }
});

test('a first-ever private command creates its session and a distinct later command creates another UUID while inheriting the global persona', async () => {
  const f = await fixture();
  try {
    f.config.persona = 'Inherited global persona';
    assert.equal(f.store.getSession(sessionKey(route)), undefined); assert.equal(f.store.listSessions().length, 0);
    await f.coordinator.receive(message('first-ever')); await f.idle();
    const first = f.store.getSession(sessionKey(route))!;
    assert.equal(first.personaId, null); assert.equal(first.binding!.conversationKey, f.desktop.calls[0].binding.conversationKey);
    assert.match(first.binding!.conversationKey, /^id:[a-f0-9-]{36}$/); assert.equal(f.desktop.calls[0].saved, undefined);
    assert.equal(f.desktop.calls[0].options.persona.content,'Inherited global persona');
    await f.coordinator.receive(message('another-explicit-new-session')); await f.idle();
    const second = f.store.getSession(sessionKey(route))!;
    assert.equal(f.desktop.calls.length, 2); assert.equal(f.desktop.calls[1].saved, undefined);
    assert.notEqual(second.binding!.conversationKey, first.binding!.conversationKey);
    assert.equal(second.binding!.conversationKey, f.desktop.calls[1].binding.conversationKey);
    assert.equal(second.personaId, null); assert.equal(second.key, first.key); assert.equal(second.createdAt, first.createdAt);
    assert.equal(f.desktop.calls[1].options.persona.content,'Inherited global persona'); assert.equal(f.store.listSessions().length, 1);
    const tasks = f.store.list(); assert.equal(tasks.length, 2); assert.ok(tasks.every(task => task.operation === 'new_session' && task.status === 'completed'));
    assert.notEqual(tasks[0].submitted_prompt, tasks[1].submitted_prompt, 'Each explicitly requested initialization retains its own task identifier');
    assert.equal(f.qq.calls.filter(call => call.text.includes('已创建并绑定')).length, 2);
  } finally { await f.close(); }
});

test('FIFO switches only after earlier work, preserves live persona selection and other sources, and deduplicates reset replays', async () => {
  const f = await fixture(), previous = deferred<DesktopResult>(), creation = deferred<void>();
  try {
    const old = newBinding(), unrelated = newBinding(); f.store.bindSession(route, old); f.store.bindSession(other, unrelated);
    const persona = f.store.createPersona('Selected', 'Persona content'); f.store.setSessionPersona(sessionKey(route), persona.id);
    const originalSession = f.store.getSession(sessionKey(route))!;
    f.desktop.handler = async call => {
      if (call.prompt.endsWith('[本轮消息]\nBefore')) { await call.bind(); return previous.promise; }
      if (!call.saved) await creation.promise;
      await call.bind(); return success;
    };
    await f.coordinator.receive(message('before', { text: 'Before' })); await until(() => f.desktop.calls.length === 1);
    const resetMessage = message('reset'); await f.coordinator.receive(resetMessage); await f.coordinator.receive(resetMessage);
    await f.coordinator.receive(message('unrelated', { ...other, text: 'Other source' }));
    await f.coordinator.receive(message('after', { text: 'After' }));
    assert.equal(f.store.list().length, 4); assert.equal(f.desktop.calls.length, 1); assert.deepEqual(f.store.getSession(sessionKey(route))!.binding, old);
    previous.resolve(success); await until(() => f.desktop.calls.length === 2);
    assert.deepEqual(f.store.getSession(sessionKey(route))!.binding, old, 'Keep the old binding until the new UUID is confirmed');
    f.store.setSessionPersona(sessionKey(route), ''); creation.resolve(); await f.idle();
    const resetBinding = f.desktop.calls[1].binding;
    assert.notEqual(resetBinding.conversationKey, old.conversationKey); assert.equal(f.desktop.maxActive, 1);
    assert.equal(f.desktop.calls[0].saved?.conversationKey, old.conversationKey); assert.equal(f.desktop.calls[1].saved, undefined);
    assert.equal(f.desktop.calls[2].saved?.conversationKey, unrelated.conversationKey); assert.equal(f.desktop.calls[3].saved?.conversationKey, resetBinding.conversationKey);
    assert.equal(f.store.getSession(sessionKey(route))!.personaId, ''); assert.equal(f.store.getSession(sessionKey(route))!.createdAt, originalSession.createdAt);
    assert.deepEqual(f.store.getSession(sessionKey(other))!.binding, unrelated);
    assert.equal(f.desktop.calls[3].options.persona.content, ""); assert.doesNotMatch(f.desktop.calls[3].prompt, /Persona content/);
    const reset = f.store.list().find(task => task.operation === 'new_session')!;
    assert.equal(reset.submitted_prompt, f.desktop.calls[1].prompt); assert.match(reset.result || '', /旧对话已保留/);
    await f.coordinator.receive(resetMessage); await f.coordinator.pump(); assert.equal(f.desktop.calls.length, 4); assert.equal(f.store.list().length, 4);
    assert.equal(f.qq.calls.filter(call => call.text.includes('已创建并绑定')).length, 1);
  } finally { previous.resolve(success); creation.resolve(); await f.close(); }
});

test('failed and uncertain initialization preserve the binding actually confirmed, with uncertain blocking subsequent work', async () => {
  for (const status of ['failed', 'uncertain'] as const) for (const captured of [false, true]) {
    const f = await fixture();
    try {
      const old = newBinding(); f.store.bindSession(route, old); f.store.setSessionPersona(sessionKey(route), '');
      const reset = f.store.enqueue(message('reset'), 'qq', 'new_session')!, next = f.store.enqueue(message('next', { text: 'Next normal message' }))!;
      f.desktop.handler = async call => {
        if (!call.saved) { if (captured) await call.bind(); return { status, text: '', error: 'Initialization fixture failure' }; }
        await call.bind(); return success;
      };
      await f.coordinator.pump();
      const resetBinding = f.desktop.calls[0].binding;
      assert.equal(f.store.get(reset.id)!.status, status);
      assert.equal(f.store.getSession(sessionKey(route))!.binding!.conversationKey, captured ? resetBinding.conversationKey : old.conversationKey);
      assert.equal(f.store.getSession(sessionKey(route))!.personaId, '');
      assert.match(f.store.get(reset.id)!.result || '', captured ? /已创建并绑定/ : /原绑定未更改/);
      if (status === 'uncertain') {
        assert.equal(f.store.get(next.id)!.status, 'queued'); assert.equal(f.desktop.calls.length, 1); assert.equal(f.store.blockers()[0].id, reset.id);
        await f.coordinator.pump(); await f.coordinator.receive(message('reset')); assert.equal(f.desktop.calls.length, 1);
      } else {
        assert.equal(f.store.get(next.id)!.status, 'completed'); assert.equal(f.desktop.calls[1].saved!.conversationKey, captured ? resetBinding.conversationKey : old.conversationKey);
      }
    } finally { await f.close(); }
  }
});

test('missing UUID confirmation and a competing binding change become uncertain without overwriting the current session', async () => {
  for (const conflict of [false, true]) {
    const f = await fixture();
    try {
      const old = newBinding(), competing = newBinding(); f.store.bindSession(route, old);
      const reset = f.store.enqueue(message('reset'), 'qq', 'new_session')!, next = f.store.enqueue(message('next', { text: 'Next' }))!;
      f.desktop.handler = async call => {
        if (conflict) { f.store.replaceSessionBinding(route, competing, old); await call.bind(); }
        return success;
      };
      await f.coordinator.pump(); assert.equal(f.store.get(reset.id)!.status, 'uncertain'); assert.equal(f.store.get(next.id)!.status, 'queued');
      assert.equal(f.store.getSession(sessionKey(route))!.binding!.conversationKey, conflict ? competing.conversationKey : old.conversationKey);
      assert.equal(f.desktop.calls.length, 1); assert.match(f.store.get(reset.id)!.error || '', conflict ? /发生变化/ : /UUID/);
    } finally { await f.close(); }
  }
});

test('cancelling a queued reset leaves the old conversation and persona in place for following messages', async () => {
  const f = await fixture(), hold = deferred<DesktopResult>();
  try {
    const old = newBinding(); f.store.bindSession(route, old); const persona = f.store.createPersona('Keep', 'Keep persona'); f.store.setSessionPersona(sessionKey(route), persona.id);
    f.desktop.handler = async call => { await call.bind(); return call.prompt.endsWith('[本轮消息]\nBefore') ? hold.promise : success; };
    await f.coordinator.receive(message('before', { text: 'Before' })); await until(() => f.desktop.calls.length === 1);
    await f.coordinator.receive(message('reset')); await f.coordinator.receive(message('after', { text: 'After' }));
    const reset = f.store.list().find(task => task.operation === 'new_session')!; await f.coordinator.cancel(reset.id);
    assert.equal(f.store.get(reset.id)!.status, 'cancelled'); hold.resolve(success); await f.idle();
    assert.equal(f.desktop.calls.length, 2); assert.ok(f.desktop.calls.every(call => call.saved?.conversationKey === old.conversationKey));
    assert.deepEqual(f.store.getSession(sessionKey(route))!.binding, old); assert.equal(f.store.getSession(sessionKey(route))!.personaId, persona.id);
    await f.coordinator.receive(message('reset')); await f.coordinator.pump(); assert.equal(f.desktop.calls.length, 2);
  } finally { hold.resolve(success); await f.close(); }
});

test('operation migration and interrupted reset recovery persist dedupe and never recreate a conversation automatically', async () => {
  for (const captured of [false, true]) {
    const f = await fixture(true);
    try {
      assert.equal(f.store.get('old-task')!.operation, 'message'); assert.equal(f.store.get('old-task')!.result, 'Historical reply');
      const old = newBinding(), created = newBinding(); f.store.bindSession(route, old);
      const persona = f.store.createPersona('Keep after restart', 'Persistent persona'); f.store.setSessionPersona(sessionKey(route), persona.id);
      const reset = f.store.enqueue(message('interrupted'), 'qq', 'new_session')!, later = f.store.enqueue(message('later', { text: 'After restart' }))!;
      f.store.update(reset.id, 'running'); if (captured) f.store.replaceSessionBinding(route, created, old);
      assert.equal(await f.restart(), 1); assert.equal(f.store.get(reset.id)!.operation, 'new_session'); assert.equal(f.store.get(reset.id)!.status, 'uncertain');
      assert.equal(f.store.getSession(sessionKey(route))!.binding!.conversationKey, captured ? created.conversationKey : old.conversationKey);
      assert.equal(f.store.getSession(sessionKey(route))!.personaId, persona.id);
      await f.coordinator.pump(); await f.coordinator.receive(message('interrupted'));
      assert.equal(f.desktop.calls.length, 0); assert.equal(f.store.get(later.id)!.status, 'queued'); assert.equal(f.store.list().filter(task => task.operation === 'new_session').length, 1);
      await f.coordinator.cancel(reset.id); await f.idle();
      assert.equal(f.desktop.calls.length, 1); assert.equal(f.desktop.calls[0].saved!.conversationKey, captured ? created.conversationKey : old.conversationKey);
      assert.equal(f.store.get(later.id)!.status, 'completed');
    } finally { await f.close(); }
  }
});

test('Store reset admission and binding CAS reject invalid, old or cross-source destinations without altering persona or existing bindings', async () => {
  const f = await fixture();
  try {
    for (const input of [message('group', { kind: 'group', groupId: '55555' }), message('image', { images: [{ file: 'image.png' }] }), message('too-long', { text: '/new_session ' + 'x'.repeat(71) })])
      assert.throws(() => f.store.enqueue(input, 'qq', 'new_session'), /仅支持/);
    assert.throws(() => f.store.enqueue(message('local'), 'local', 'new_session'), /仅支持/); assert.equal(f.store.list().length, 0);
    const old = newBinding(), used = newBinding(), destination = newBinding(); f.store.bindSession(route, old); f.store.bindSession(other, used);
    const persona = f.store.createPersona('Selected', 'Content'); f.store.setSessionPersona(sessionKey(route), persona.id);
    const original = f.store.getSession(sessionKey(route))!;
    assert.throws(() => f.store.replaceSessionBinding(route, old, old), /原会话/);
    assert.throws(() => f.store.replaceSessionBinding(route, used, old), /串线/);
    assert.throws(() => f.store.replaceSessionBinding(route, { ...destination, conversationKey: 'id:invalid' }, old), /UUID/);
    assert.throws(() => f.store.replaceSessionBinding(route, destination, undefined), /发生变化/);
    assert.throws(() => f.store.replaceSessionBinding({ ...route, kind: 'group', groupId: '55555' }, destination, old), /仅私聊/);
    assert.deepEqual(f.store.getSession(sessionKey(route)), original);
    f.store.replaceSessionBinding(route, destination, old);
    const current = f.store.getSession(sessionKey(route))!; assert.equal(current.personaId, persona.id); assert.equal(current.createdAt, original.createdAt); assert.deepEqual(current.binding, destination);
    assert.throws(() => f.store.replaceSessionBinding(route, newBinding(), old), /发生变化/);
    assert.deepEqual(f.store.getSession(sessionKey(other))!.binding, used);
    assert.throws(() => f.store.bindSession(route, old), /拒绝覆盖/, 'Ordinary binding must retain its original no-replacement guard');
  } finally { await f.close(); }
});

test('/new, /rn and /proj retain queue order, command dedupe and durable private history', async () => {
  const f = await fixture(), earlier = deferred<DesktopResult>();
  try {
    const original = newBinding(), project = {id:'alias-project',name:'Alias project'};
    f.store.bindSession(route,original);f.desktop.projects=[project];
    const list=message('alias-projects',{text:'/proj'});
    await f.coordinator.receive(list);await f.coordinator.receive(list);
    assert.match(f.qq.calls.at(-1)!.text,/1\. Alias project/);
    assert.equal(f.store.list().length,0);
    f.desktop.handler=async call=>{await call.bind();return call.prompt.endsWith('[本轮消息]\n先处理原对话')?earlier.promise:success;};
    await f.coordinator.receive(message('alias-before',{text:'先处理原对话'}));
    await until(()=>f.desktop.calls.length===1);
    for(const [id,text] of [['alias-new','/new 快速会话'],['alias-rename','/rn 2 改名后的会话'],['alias-project','/proj 1']]){
      const command=message(id,{text});await f.coordinator.receive(command);await f.coordinator.receive(command);
    }
    assert.equal(f.desktop.calls.length,1);assert.equal(f.desktop.renamed.length,0);
    assert.equal(f.store.getSession(sessionKey(route))?.binding?.conversationKey,original.conversationKey);
    earlier.resolve(success);await f.idle();
    const history=f.store.listPrivateConversations(route);
    assert.equal(history.length,3);assert.equal(history[1].binding.conversationTitle,'改名后的会话');
    assert.equal(history[2].binding.project?.id,project.id);
    assert.equal(f.store.getSession(sessionKey(route))?.binding?.conversationKey,history[2].binding.conversationKey);
    assert.deepEqual(f.desktop.renamed.map(([,name])=>name),['快速会话','改名后的会话']);
    for(const operation of ['new_session','rename_session','project_session']){
      const tasks=f.store.list().filter(task=>task.operation===operation);
      assert.equal(tasks.length,1);assert.equal(tasks[0].status,'completed');
    }
    assert.equal(f.desktop.calls.length,3);
    assert.equal(await f.restart(),0);
    await f.coordinator.receive(message('alias-after-restart',{text:'/rn 2 重启后改名'}));await f.idle();
    assert.equal(f.store.listPrivateConversations(route)[1].binding.conversationTitle,'重启后改名');
    assert.equal(f.desktop.calls.length,0);
    await f.coordinator.receive(message('alias-help',{text:'/help'}));
    for(const alias of ['/new','/proj','/rn','/ques','/ans'])assert.ok(f.qq.calls.at(-1)!.text.includes(alias));
  } finally { earlier.resolve(success);await f.close(); }
});

test('session aliases preserve standalone private syntax, source authorization and pause checks', async () => {
  const f=await fixture();
  try {
    f.store.saveProjectChoices(route,[{id:'alias-project',name:'Alias project'}]);
    for(const [i,text] of ['/new '+ 'x'.repeat(71),'/new first\nsecond','/newer','/rn','/rn 0 title','/rn 1','/rn 1 first\nsecond','/proj 0','/proj invalid','/proj1'].entries())
      await f.coordinator.receive(message('invalid-alias-'+i,{text}));
    for(const [i,text] of ['/new title','/proj 1','/rn 1 title'].entries()){
      await f.coordinator.receive(message('image-alias-'+i,{text,images:[{file:'ignored'}]}));
      await f.coordinator.receive(message('group-alias-'+i,{text,kind:'group',groupId:'55555',mentioned:true}));
      assert.match(f.qq.calls.at(-1)!.text,/仅支持私聊/);
      const notices=f.qq.calls.length;
      await f.coordinator.receive(message('foreign-alias-'+i,{text,userId:'88888'}));
      assert.equal(f.qq.calls.length,notices);
    }
    f.config.enabled=false;
    for(const [i,text] of ['/new','/proj 1','/rn 1 title'].entries()){
      await f.coordinator.receive(message('paused-alias-'+i,{text}));assert.match(f.qq.calls.at(-1)!.text,/连接未启用/);
    }
    assert.equal(f.store.list().length,0);assert.equal(f.desktop.calls.length,0);
    assert.equal(f.desktop.opened.length,0);assert.equal(f.desktop.renamed.length,0);
  } finally { await f.close(); }
});
