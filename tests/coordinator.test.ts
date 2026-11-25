import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { Config } from '../src/config.js';
import { Coordinator, splitText } from '../src/coordinator.js';
import type { DesktopBridge } from '../src/desktop.js';
import type { OneBotServer } from '../src/onebot.js';
import { Store, messageKey } from '../src/store.js';
import type { DesktopBinding, DesktopResult, GenerationSettings, IncomingMessage, Route } from '../src/types.js';

type Options = { signal?: AbortSignal; generation?: GenerationSettings; onState?: (state: 'running' | 'waiting') => unknown; onBinding?: (binding:DesktopBinding)=>unknown };
type Run = (binding: DesktopBinding, prompt: string, options: Options) => Promise<DesktopResult>;
class FakeDesktop {
  calls: Array<{ binding: DesktopBinding; prompt: string; submittedPrompt:string; options: Options }> = [];
  sequence = 0;
  stopCalls: DesktopBinding[] = [];
  active = 0;
  maxActive = 0;
  handler: Run = async (_binding, prompt) => ({ status: 'completed', text: `answer:${prompt}` });
  stopHandler = async (_binding: DesktopBinding): Promise<void> => {};
  async runConversation(base: DesktopBinding, saved: DesktopBinding | undefined, label:string, prompt:string, options:Options) {
    const binding = saved ?? {...base,conversationKey:`id:fake-${++this.sequence}`,conversationTitle:label};
    await options.onBinding?.(binding);
    if (options.signal?.aborted) return {status:'uncertain' as const,text:'',error:'aborted'};
    return this.run(binding,prompt,options);
  }
  async run(binding: DesktopBinding, prompt: string, options: Options) {
    // These legacy queue tests operate on the user body; retain the full submitted envelope for assertions.
    const submittedPrompt=prompt;
    prompt=prompt.split('[本轮消息]\n').at(-1)!;
    this.calls.push({ binding, prompt, submittedPrompt, options });
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try { return await this.handler(binding, prompt, options); }
    finally { this.active--; }
  }
  async stop(binding: DesktopBinding) { this.stopCalls.push(binding); await this.stopHandler(binding); }
}
class FakeQQ extends EventEmitter {
  calls: Array<{ route: Route; text: string }> = [];
  typing:Array<{route:Route;enabled:boolean}>=[];
  typingError?:Error;
  async setInputStatus(route:Route,enabled:boolean){this.typing.push({route,enabled});if(this.typingError)throw this.typingError;}
  handler = async (_route: Route, _text: string): Promise<string> => `sent-${this.calls.length}`;
  async send(route: Route, text: string) { this.calls.push({ route, text }); return this.handler(route, text); }
}
function message(id: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { selfId: '12345', kind: 'private', userId: '67890', messageId: id, text: `prompt ${id}`, segments: [], ...overrides };
}
function fixture() {
  const config: Config = {
    port: 18300, onebotPort: 18301, adminToken: 'admin', onebotToken: 'onebot',
    allowedUserIds: ['67890'], allowedGroupIds: ['55555'], enabled: true,
    endpoints: ['http://127.0.0.1:9222'], timeoutMs: 10000,
    desktop: { endpoint: 'http://127.0.0.1:9222', targetId: 'target', targetTitle: 'Antigravity', conversationKey: 'id:conversation', conversationTitle: 'Project' },
  };
  const store = new Store(':memory:');
  const qq = new FakeQQ();
  const desktop = new FakeDesktop();
  const coordinator = new Coordinator(config, store, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge);
  return { config, store, qq, desktop, coordinator, async close() { await coordinator.shutdown(); store.close(); } };
}
async function until(predicate: () => boolean, message = 'condition did not become true') {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await delay(2);
  }
}
function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('private and group allowlists apply, default unmentioned groups lurk, and replays run once', async t => {
  const f = fixture(); t.after(() => f.close());
  await f.coordinator.receive(message('1', { userId: '99999' }));
  await f.coordinator.receive(message('2', { kind: 'group', groupId: '11111' }));
  await f.coordinator.receive(message('3', { kind: 'group', groupId: '55555', userId: '99999' }));
  assert.equal(f.desktop.calls.length, 0);
  assert.equal(f.qq.calls.length, 0);
  assert.equal(f.store.list().length, 0);
  const accepted = message('4', { kind: 'group', groupId: '55555', mentioned:true });
  await f.coordinator.receive(accepted);
  await f.coordinator.receive(accepted);
  await until(() => f.store.list()[0]?.status === 'completed');
  assert.equal(f.desktop.calls.length, 1);
  assert.equal(f.store.list().length, 1);
  const reply = f.qq.calls.find(call => call.text === 'answer:prompt 4');
  assert.deepEqual(reply?.route, { selfId: '12345', kind: 'group', userId: '67890', groupId: '55555' });
});

test('QQ login maintenance suppresses new tasks and all notice paths until released', async t => {
  const f=fixture();t.after(()=>f.close());
  f.coordinator.setQqLoginMaintenance(true);
  for(const text of ['/status','/help','/stop','normal'])await f.coordinator.receive(message('maintenance-'+text,{text}));
  f.qq.emit('unsupported',{...message('attachment'),reason:'image'});
  f.config.enabled=false;
  await f.coordinator.receive(message('paused'));
  assert.equal(f.qq.calls.length,0);assert.equal(f.desktop.calls.length,0);assert.equal(f.store.list().length,0);
  f.coordinator.setQqLoginMaintenance(false);
  await f.coordinator.receive(message('resumed-status',{text:'/status'}));
  assert.equal(f.qq.calls.length,1);assert.match(f.qq.calls[0].text,/桥接：已暂停/);
});

test('receipt notice can be toggled live without suppressing results, errors or controls, and stays private-only', async t => {
  const f = fixture(); t.after(() => f.close());
  const receipts = () => f.qq.calls.filter(call => /^已收到，任务 .+ 已排队。$/.test(call.text));
  f.config.replyOnReceipt = false;
  const quiet = message('quiet');
  await f.coordinator.receive(quiet);
  await f.coordinator.receive(quiet);
  await until(() => f.qq.calls.some(call => call.text === 'answer:prompt quiet'));
  assert.equal(receipts().length, 0);
  assert.equal(f.desktop.calls.length, 1);
  await f.coordinator.receive(message('status', {text:'/status'}));
  assert.ok(f.qq.calls.some(call => call.text.includes('桥接：已启用')));
  f.desktop.handler = async () => ({status:'failed',text:'',error:'test failure'});
  await f.coordinator.receive(message('failed'));
  await until(() => f.qq.calls.some(call => call.text.includes('执行失败\ntest failure')));
  assert.equal(receipts().length, 0);

  f.config.replyOnReceipt = true;
  f.desktop.handler = async (_binding, prompt) => ({status:'completed',text:`answer:${prompt}`});
  const loud = message('loud');
  await f.coordinator.receive(loud);
  await f.coordinator.receive(loud);
  await until(() => f.qq.calls.some(call => call.text === 'answer:prompt loud'));
  assert.equal(receipts().length, 1, 'A replay must not send another receipt');
  await f.coordinator.receive(message('group', {kind:'group',groupId:'55555',mentioned:true}));
  await until(() => f.qq.calls.some(call => call.text === 'answer:prompt group'));
  assert.equal(receipts().length, 1, 'Group messages must keep their existing silent receipt behavior');

  delete f.config.replyOnReceipt;
  await f.coordinator.receive(message('legacy'));
  await until(() => f.qq.calls.some(call => call.text === 'answer:prompt legacy'));
  assert.equal(receipts().length, 1, 'Missing receipt settings default to disabled');
});

test('private processing uses native typing with no default receipt, and waiting and running states toggle it',async t=>{
  const f=fixture();t.after(()=>f.close());
  const hold=deferred<DesktopResult>();
  f.desktop.handler=async()=>hold.promise;
  await f.coordinator.receive(message('typing'));
  await until(()=>f.desktop.calls.length===1);
  assert.equal(f.qq.typing[0].enabled,true);
  assert.equal(f.qq.calls.some(c=>c.text.includes('已排队')),false);
  f.desktop.calls[0].options.onState?.('waiting');
  await until(()=>f.qq.typing.at(-1)?.enabled===false);
  f.desktop.calls[0].options.onState?.('running');
  await until(()=>f.qq.typing.at(-1)?.enabled===true);
  hold.resolve({status:'completed',text:'done'});
  await until(()=>f.qq.calls.some(c=>c.text==='done')&&f.qq.typing.at(-1)?.enabled===false);
  f.config.typingIndicator=false;f.coordinator.syncTyping();
  const count=f.qq.typing.length;
  await f.coordinator.receive(message('typing-disabled'));
  await until(()=>f.store.list()[0]?.status==='completed');
  assert.equal(f.qq.typing.length,count);
});
test('a rejected optional input status cannot fail a task or add a fallback chat notice',async t=>{
  const f=fixture();t.after(()=>f.close());f.qq.typingError=new Error('Not supported');
  await f.coordinator.receive(message('typing-failure'));
  await until(()=>f.qq.calls.some(c=>c.text==='answer:prompt typing-failure'));
  assert.equal(f.store.list()[0].status,'completed');
  assert.equal(f.store.list()[0].error,null);
  assert.equal(f.coordinator.lastError,undefined);
  assert.deepEqual(f.qq.calls.map(c=>c.text),['answer:prompt typing-failure']);
});

test('one desktop conversation executes serially and keeps each reply on its original route', async t => {
  const f = fixture(); t.after(() => f.close());
  const first = deferred<DesktopResult>();
  f.desktop.handler = async (_binding, prompt) => prompt === 'first' ? first.promise : { status: 'completed', text: 'second result' };
  await f.coordinator.receive(message('1', { text: 'first' }));
  await until(() => f.desktop.calls.length === 1);
  await f.coordinator.receive(message('2', { text: 'second', kind: 'group', groupId: '55555', mentioned:true }));
  assert.equal(f.desktop.calls.length, 1);
  first.resolve({ status: 'completed', text: 'first result' });
  await until(() => f.store.list().every(task => task.status === 'completed') && f.qq.calls.some(call => call.text === 'second result'));
  assert.equal(f.desktop.maxActive, 1);
  assert.deepEqual(f.desktop.calls.map(call => call.prompt), ['first', 'second']);
  assert.equal(f.qq.calls.find(call => call.text === 'first result')?.route.kind, 'private');
  assert.equal(f.qq.calls.find(call => call.text === 'second result')?.route.groupId, '55555');
});

test('generation settings are copied per run and queued routes use the latest defaults', async t => {
  const f = fixture(); t.after(() => f.close());
  const first = deferred<DesktopResult>();
  f.config.generation = {model:'First model',thinkingLevel:'Medium'};
  f.desktop.handler = async (_binding, prompt) => prompt === 'first' ? first.promise : {status:'completed',text:prompt};
  await f.coordinator.receive(message('settings-1',{text:'first'}));
  await until(() => f.desktop.calls.length === 1);
  await f.coordinator.receive(message('settings-2',{text:'group',kind:'group',groupId:'55555',mentioned:true}));
  f.config.generation.model = 'Next model';
  f.config.generation.thinkingLevel = 'High';
  assert.deepEqual(f.desktop.calls[0].options.generation, {model:'First model',thinkingLevel:'Medium'});
  first.resolve({status:'completed',text:'done'});
  await until(() => f.desktop.calls.length === 2 && !f.coordinator.getStatus().activeTaskId);
  assert.deepEqual(f.desktop.calls[1].options.generation, {model:'Next model',thinkingLevel:'High'});
  f.config.generation = {};
  f.coordinator.local('local');
  await until(() => f.desktop.calls.length === 3 && !f.coordinator.getStatus().activeTaskId);
  assert.deepEqual(f.desktop.calls[2].options.generation, {});
  assert.equal(f.desktop.calls[2].binding.conversationKey, f.config.desktop!.conversationKey);
});

for (const status of ['uncertain', 'waiting'] as const) {
  test(`${status} result blocks the next task and never resubmits the original`, async t => {
    const f = fixture(); t.after(() => f.close());
    f.desktop.handler = async () => ({ status, text: '', error: 'desktop needs review' });
    await f.coordinator.receive(message('1'));
    await until(() => f.store.blockers().length === 1);
    await f.coordinator.receive(message('2'));
    await f.coordinator.pump();
    await f.coordinator.receive(message('1'));
    assert.equal(f.desktop.calls.length, 1);
    assert.equal(f.store.list().filter(task => task.status === 'queued').length, 1);
    assert.equal(f.store.list().find(task => task.prompt === 'prompt 1')?.status, status);
  });
}

test('approval waiting retains the current run and resumes it without starting a second run', async t => {
  const f = fixture(); t.after(() => f.close());
  const first = deferred<DesktopResult>();
  f.desktop.handler = async (_binding, prompt, options) => {
    if (prompt === 'prompt 1') { options.onState?.('waiting'); return first.promise; }
    return { status: 'completed', text: 'second' };
  };
  await f.coordinator.receive(message('1'));
  await until(() => f.store.blockers().length === 1);
  await f.coordinator.receive(message('2'));
  assert.equal(f.desktop.calls.length, 1);
  f.desktop.calls[0].options.onState?.('running');
  first.resolve({ status: 'completed', text: 'first' });
  await until(() => f.desktop.calls.length === 2 && !f.coordinator.getStatus().activeTaskId);
  assert.equal(f.desktop.maxActive, 1);
  assert.equal(f.qq.calls.filter(call => call.text.includes('正在等待你确认')).length, 1);
});

test('recovered in-flight task blocks restart without resending the desktop prompt', async t => {
  const f = fixture(); t.after(() => f.close());
  const interrupted = f.store.enqueue(message('1'))!;
  f.store.update(interrupted.id, 'running');
  f.store.enqueue(message('2'));
  f.store.recover();
  await f.coordinator.pump();
  assert.equal(f.desktop.calls.length, 0);
  assert.equal(f.store.get(interrupted.id)?.status, 'uncertain');
  await f.coordinator.receive(message('1'));
  assert.equal(f.desktop.calls.length, 0);
});

test('queue rechecks authorization before execution, and queued cancellation does not stop desktop', async t => {
  const f = fixture(); t.after(() => f.close());
  const removed = f.store.enqueue(message('1'))!;
  const cancelled = f.store.enqueue(message('2'))!;
  f.config.enabled = false;
  await f.coordinator.cancel(cancelled.id);
  f.config.allowedUserIds = [];
  f.config.enabled = true;
  await f.coordinator.pump();
  assert.equal(f.store.get(removed.id)?.status, 'cancelled');
  assert.equal(f.store.get(cancelled.id)?.status, 'cancelled');
  assert.equal(f.desktop.calls.length, 0);
  assert.equal(f.desktop.stopCalls.length, 0);
});

test('successful stop aborts the active task without returning its late result to QQ', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async (_binding, _prompt, options) => new Promise(resolve => {
    options.signal?.addEventListener('abort', () => resolve({ status: 'uncertain', text: '', error: 'aborted' }), { once: true });
  });
  await f.coordinator.receive(message('1'));
  await until(() => !!f.coordinator.getStatus().activeTaskId);
  const id = f.coordinator.getStatus().activeTaskId!;
  await f.coordinator.receive(message('2', { text: '/stop' }));
  await until(() => !f.coordinator.getStatus().activeTaskId);
  assert.equal(f.store.get(id)?.status, 'cancelled');
  assert.equal(f.desktop.stopCalls.length, 1);
  assert.equal(f.desktop.calls[0].options.signal?.aborted, true);
  assert.equal(f.qq.calls.some(call => call.text.includes('执行状态待核对')), false);
  assert.equal(f.qq.calls.some(call => call.text.includes('已请求停止')), true);
});

test('cancellation keeps the original task binding even if the shared config binding changes', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async (_binding, _prompt, options) => new Promise(resolve => {
    options.signal?.addEventListener('abort', () => resolve({ status: 'uncertain', text: '', error: 'aborted' }), { once: true });
  });
  await f.coordinator.receive(message('original-binding'));
  await until(() => f.desktop.calls.length===1);
  const original = structuredClone(f.desktop.calls[0].binding);
  const id = f.coordinator.getStatus().activeTaskId!;
  // Mutate the existing config object as well as its values, so a shared reference fails this test.
  Object.assign(f.config.desktop!, { endpoint: 'http://127.0.0.1:9000', targetId: 'other-target', conversationKey: 'id:other', conversationTitle: 'Other conversation' });
  await f.coordinator.cancel(id);
  await until(() => !f.coordinator.getStatus().activeTaskId);
  assert.deepEqual(f.desktop.calls[0].binding, original);
  assert.deepEqual(f.desktop.stopCalls, [original]);
  assert.notEqual(f.desktop.stopCalls[0].targetId, f.config.desktop!.targetId);
  assert.equal(f.store.get(id)?.status, 'cancelled');
});

test('normal task intake recovers an old inbound-only record and still deduplicates the durable task', async t => {
  const f = fixture(); t.after(() => f.close());
  const incoming = message('previously-seen');
  // Simulate the former crash window: an inbound mark exists, but no durable task was inserted.
  assert.equal(f.store.seen(messageKey(incoming)), false);
  assert.equal(f.store.seen(messageKey(incoming)), true);
  assert.equal(f.store.list().length, 0);
  await f.coordinator.receive(incoming);
  await until(() => f.store.list()[0]?.status === 'completed' && !f.coordinator.getStatus().activeTaskId);
  await f.coordinator.receive(incoming);
  await f.coordinator.pump();
  assert.equal(f.store.list().length, 1);
  assert.equal(f.desktop.calls.length, 1);
  assert.equal(f.qq.calls.filter(call => call.text === `answer:${incoming.text}`).length, 1);
});

test('failed desktop stop keeps an uncertainty blocker and does not launch queued prompts', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async (_binding, prompt, options) => {
    if (prompt !== 'prompt 1') return { status: 'completed', text: 'must not run' };
    return new Promise(resolve => {
      options.signal?.addEventListener('abort', () => resolve({ status: 'uncertain', text: '', error: 'observation aborted; desktop may continue' }), { once: true });
    });
  };
  f.desktop.stopHandler = async () => { throw new Error('cannot confirm desktop stopped'); };
  await f.coordinator.receive(message('1'));
  await until(() => !!f.coordinator.getStatus().activeTaskId);
  const id = f.coordinator.getStatus().activeTaskId!;
  await f.coordinator.receive(message('2'));
  await f.coordinator.cancel(id);
  await until(() => !f.coordinator.getStatus().activeTaskId);
  await f.coordinator.pump();
  assert.equal(f.store.get(id)?.status, 'uncertain');
  assert.equal(f.desktop.calls.length, 1);
  assert.equal(f.store.blockers().length, 1);
});

test('ambiguous QQ send persists outbox state, stops remaining chunks and never reruns the agent', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async () => ({ status: 'completed', text: '😀'.repeat(6001) });
  f.qq.handler = async (_route, text) => {
    if (text.startsWith('(2/3)')) throw new Error('delivery is unknown');
    return 'sent';
  };
  await f.coordinator.receive(message('1'));
  await until(() => !f.coordinator.getStatus().activeTaskId && f.store.list().length > 0);
  const task = f.store.list()[0];
  assert.equal(task.status, 'completed');
  assert.deepEqual((f.store.deliveries(task.id) as Array<{ status: string }>).map(row => row.status), ['sent', 'uncertain']);
  assert.equal(f.qq.calls.some(call => call.text.startsWith('(3/3)')), false);
  const sentCount = f.qq.calls.length;
  f.store.recover();
  await f.coordinator.pump();
  await f.coordinator.receive(message('1'));
  assert.equal(f.desktop.calls.length, 1);
  assert.equal(f.qq.calls.length, sentCount);
});

test('shutdown preserves uncertain execution and does not start the next queued task', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async (_binding, _prompt, options) => new Promise(resolve => {
    options.signal?.addEventListener('abort', () => resolve({ status: 'uncertain', text: '', error: 'shutdown interrupted observation' }), { once: true });
  });
  await f.coordinator.receive(message('1'));
  await until(() => !!f.coordinator.getStatus().activeTaskId);
  await f.coordinator.receive(message('2'));
  await f.coordinator.shutdown();
  assert.equal(f.desktop.calls.length, 1);
  assert.equal(f.store.blockers().length, 1);
  assert.equal(f.store.list().filter(task => task.status === 'queued').length, 1);
  await f.coordinator.pump();
  assert.equal(f.desktop.calls.length, 1);
});

test('splitText preserves Unicode code points and complete content', () => {
  const input = 'A😀𠮷中e\u0301'.repeat(600);
  const parts = splitText(input);
  assert.equal(parts.join(''), input);
  assert.ok(parts.every(part => Array.from(part).length <= 3000));
  assert.equal(parts.length, 2);
  assert.deepEqual(splitText('中'.repeat(3000)), ['中'.repeat(3000)]);
  assert.deepEqual(splitText('中'.repeat(3001)), ['中'.repeat(3000), '中']);
  assert.ok(parts.every(part => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(part)));
  assert.deepEqual(splitText(''), ['（本轮没有文本回复）']);
});
