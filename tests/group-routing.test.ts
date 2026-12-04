import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { Config } from '../src/config.js';
import { Coordinator } from '../src/coordinator.js';
import type { DesktopBridge } from '../src/desktop.js';
import type { OneBotServer, SendOptions } from '../src/onebot.js';
import type { ReplySegment } from '../src/reply-math.js';
import { Store, sessionKey } from '../src/store.js';
import type { DesktopBinding, DesktopResult, IncomingMessage, Route } from '../src/types.js';

type RunOptions = { signal: AbortSignal; onBinding: (binding: DesktopBinding) => unknown; onState: (state: string) => unknown };
type RunCall = { base: DesktopBinding; saved?: DesktopBinding; binding: DesktopBinding; prompt: string; options: RunOptions };
const completed = (text = 'answer'): DesktopResult => ({ status: 'completed', text });
class FakeDesktop {
  calls: RunCall[] = [];
  stops: DesktopBinding[] = [];
  announceBinding = true;
  handler: (call: RunCall) => Promise<DesktopResult> = async () => completed();
  async runConversation(base: DesktopBinding, saved: DesktopBinding | undefined, label: string, prompt: string, options: RunOptions) {
    const binding = saved ?? { ...base, conversationKey: `id:${randomUUID()}`, conversationTitle: label };
    const call = { base, saved, binding, prompt, options };
    this.calls.push(call);
    if (this.announceBinding) await options.onBinding(binding);
    return this.handler(call);
  }
  async stop(binding: DesktopBinding) { this.stops.push(binding); }
}
class FakeQQ extends EventEmitter {
  calls: { route: Route; text: string; options?: SendOptions }[] = [];
  mixed: { route: Route; segments: ReplySegment[]; options?: SendOptions }[] = [];
  handler: (route: Route, text: string) => Promise<string> = async () => 'sent';
  async send(route: Route, text: string, options?: SendOptions) { this.calls.push({ route, text,...(options?{options}:{}) }); return this.handler(route, text); }
  async sendFormulaMessage(route: Route, segments: ReplySegment[], options?: SendOptions) { this.mixed.push({route,segments,options});return 'mixed'; }
}
function incoming(id: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { selfId: '12345', kind: 'group', groupId: '55555', userId: '99999', messageId: id, text: `message ${id}`, segments: [], ...overrides };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate: () => boolean, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) { if (Date.now() > deadline) assert.fail('Expected state was not reached'); await delay(2); }
}
function fixture() {
  const config: Config = {
    port: 18300, onebotPort: 18301, adminToken: 'admin', onebotToken: 'onebot',
    allowedUserIds: ['67890', '67891'], allowedGroupIds: ['55555', '55556'], enabled: true,
    endpoints: ['http://127.0.0.1:9222'], timeoutMs: 10000,
    desktop: { endpoint: 'http://127.0.0.1:9222', targetId: 'target', targetTitle: 'Antigravity', conversationKey: 'id:base', conversationTitle: 'Base' },
    persona: '', groupReply: { probability: 0, cooldownSeconds: 60 }, groupOverrides: {},
  };
  const store = new Store(':memory:'), qq = new FakeQQ(), desktop = new FakeDesktop();
  const clock = { now: 100_000, draw: 0.2, draws: 0 };
  const coordinator = new Coordinator(config, store, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge, {
    now: () => clock.now, random: () => { clock.draws++; return clock.draw; },
  });
  return { config, store, qq, desktop, coordinator, clock,
    idle: (timeoutMs = 1500) => until(() => !coordinator.getStatus().activeTaskId && !store.next(), timeoutMs),
    async close() { await coordinator.shutdown(); store.close(); },
  };
}

test('queued group members and split replies quote their own initiating message, while private replies stay unchanged', async t => {
  const f=fixture();t.after(()=>f.close());const hold=deferred<DesktopResult>();
  f.desktop.handler=async call=>call.prompt.includes('first question')?hold.promise:completed('second answer');
  await f.coordinator.receive(incoming('-101',{mentioned:true,text:'first question'}));
  await until(()=>f.desktop.calls.length===1);
  await f.coordinator.receive(incoming('102',{mentioned:true,userId:'88888',text:'second question'}));
  await f.coordinator.receive(incoming('103',{kind:'private',groupId:undefined,userId:'67890',text:'private question'}));
  hold.resolve(completed('first answer '.repeat(280)));await f.idle();
  const first=f.qq.calls.filter(call=>call.route.kind==='group'&&call.route.userId==='99999');
  assert.ok(first.length>1);assert.ok(first.every(call=>call.options?.quoteMessageId==='-101'));
  const second=f.qq.calls.filter(call=>call.route.kind==='group'&&call.route.userId==='88888');
  assert.equal(second.length,1);assert.equal(second[0].options?.quoteMessageId,'102');
  assert.ok(f.qq.calls.some(call=>call.route.kind==='private'));
  assert.ok(f.qq.calls.filter(call=>call.route.kind==='private').every(call=>!call.options?.quoteMessageId));
});

test('rendered group code images and task failures quote the triggering message', async t => {
  const f=fixture();t.after(()=>f.close());
  f.desktop.handler=async()=>completed('示例：\n```python\nprint("hello")\n```\n结束');
  // A cold local code renderer can take longer under the full suite's parallel load.
  await f.coordinator.receive(incoming('201',{mentioned:true}));await f.idle(10_000);
  assert.equal(f.qq.mixed.length,1);assert.equal(f.qq.mixed[0].options?.quoteMessageId,'201');
  assert.ok(f.qq.mixed[0].segments.some(segment=>'png' in segment));
  f.desktop.handler=async()=>{throw new Error('simulated desktop interruption');};
  await f.coordinator.receive(incoming('202',{mentioned:true}));await f.idle();
  assert.equal(f.qq.calls.at(-1)?.options?.quoteMessageId,'202');
  assert.match(f.qq.calls.at(-1)!.text,/待核对|未提交/);
});

test('allowed groups accept any member while private chats still require the user allowlist', async t => {
  const f = fixture(); t.after(() => f.close());
  await f.coordinator.receive(incoming('group', { mentioned: true }));
  await f.idle();
  await f.coordinator.receive(incoming('private-denied', { kind: 'private', groupId: undefined }));
  await f.coordinator.receive(incoming('group-denied', { groupId: '11111', userId: '67890', mentioned: true }));
  await f.coordinator.receive(incoming('private-allowed', { kind: 'private', groupId: undefined, userId: '67890' }));
  await f.idle();
  assert.equal(f.desktop.calls.length, 2);
  assert.deepEqual(new Set(f.store.list().map(task => task.route.userId)), new Set(['99999', '67890']));
  assert.equal(f.qq.calls.filter(call => call.route.kind === 'group').length, 1, 'Group execution has a final reply without an acknowledgement');
});

test('group requests carry a first-turn guard marker, preserve image understanding and never allow native commands',async t=>{
  const f=fixture();t.after(()=>f.close());
  for(const text of ['/schedule 两分钟后提醒我','/compact','/SCHEDULE test','/appr A1 global','/approval','/deny A1']){
    await f.coordinator.receive(incoming(text,{text,mentioned:true,userId:'67890'}));
  }
  await f.idle();assert.equal(f.desktop.calls.length,0);assert.equal(f.store.list().length,0);
  await f.coordinator.receive(incoming('chat-only',{text:'你好，帮我查公开资料',mentioned:true}));await f.idle();
  const call=f.desktop.calls[0];assert.match(call.prompt,/\[QQ_GROUP_CHAT_ONLY:[a-f0-9]{64}\]/);assert.match(call.prompt,/群聊能力边界/);
  assert.equal((call.options as any).groupChatOnly,true);assert.doesNotMatch(call.prompt,/图片回传约定|文件回传约定/);
  await f.coordinator.receive(incoming('private-normal',{kind:'private',groupId:undefined,userId:'67890',text:'你好'}));await f.idle();
  assert.equal((f.desktop.calls[1].options as any).groupChatOnly,false);assert.doesNotMatch(f.desktop.calls[1].prompt,/QQ_GROUP_CHAT_ONLY/);
});

test('unrecognized slash messages stay out of Antigravity even when mentioned or eligible for a random reply', async t => {
  const f = fixture(); t.after(() => f.close());
  f.config.groupReply = { probability: 0.5, cooldownSeconds: 0 };
  const mistyped = incoming('mention-typo', { text: '  /swich 1', mentioned: true });
  await f.coordinator.receive(mistyped);
  await f.coordinator.receive(mistyped);
  await f.coordinator.receive(incoming('silent-typo', { text: '/swich 1' }));
  await f.coordinator.receive(incoming('private-slash', { text: '/', kind: 'private', groupId: undefined, userId: '67890' }));
  assert.equal(f.store.list().length, 0);
  assert.equal(f.desktop.calls.length, 0);
  assert.equal(f.clock.draws, 0);
  assert.deepEqual(f.qq.calls.map(call => call.route.kind), ['group', 'private']);
  assert.ok(f.qq.calls.every(call => call.text.includes('/help')));
  await f.coordinator.receive(incoming('normal-path', { text: '解释 /example/path' }));
  await f.idle();
  assert.equal(f.desktop.calls.length, 1);
  assert.match(f.desktop.calls[0].prompt, /解释 \/example\/path/);
});

test('mentions bypass probability, cooldown, and an existing group task without ordinary-message acknowledgements', async t => {
  const f = fixture(); t.after(() => f.close());
  const hold = deferred<DesktopResult>();
  f.desktop.handler = async () => hold.promise;
  f.store.recordGroupReply(incoming('previous'), f.clock.now);
  await f.coordinator.receive(incoming('mention-1', { mentioned: true }));
  await until(() => f.desktop.calls.length === 1);
  await f.coordinator.receive(incoming('mention-2', { mentioned: true, userId: '88888' }));
  await f.coordinator.receive(incoming('ordinary'));
  assert.equal(f.store.list().length, 2);
  assert.equal(f.qq.calls.length, 0);
  assert.equal(f.clock.draws, 0);
  hold.resolve(completed());
  await f.idle();
  assert.equal(f.desktop.calls.length, 2);
  assert.equal(f.qq.calls.length, 2);
});

test('ordinary-group decisions persist across replay, obey cooldown, and use per-group overrides', async t => {
  const f = fixture(); t.after(() => f.close());
  f.config.groupReply = { probability: 0.5, cooldownSeconds: 60 };
  f.clock.draw = 0.8;
  const rejected = incoming('rejected');
  await f.coordinator.receive(rejected);
  f.clock.draw = 0.1;
  await f.coordinator.receive(rejected);
  assert.equal(f.clock.draws, 1);
  assert.equal(f.store.list().length, 0);
  assert.equal(f.qq.calls.length, 0);
  const accepted = incoming('accepted');
  await f.coordinator.receive(accepted); await f.idle();
  await f.coordinator.receive(accepted);
  assert.equal(f.clock.draws, 2);
  f.clock.now += 59_999;
  await f.coordinator.receive(incoming('during-cooldown'));
  assert.equal(f.clock.draws, 2);
  f.clock.now++;
  await f.coordinator.receive(incoming('after-cooldown')); await f.idle();
  assert.equal(f.clock.draws, 3);
  f.config.groupOverrides = { '55556': { probability: 1, cooldownSeconds: 0 } };
  await f.coordinator.receive(incoming('other-group', { groupId: '55556' })); await f.idle();
  assert.equal(f.clock.draws, 3, 'Probability one needs no random draw');
  assert.equal(f.desktop.calls.length, 3);
});

test('sampling and enqueue roll back together if durable task creation fails', () => {
  const store = new Store(':memory:');
  try {
    const original = store.enqueue.bind(store);
    store.enqueue = () => { throw new Error('simulated storage failure'); };
    assert.throws(() => store.enqueueGroup(incoming('atomic'), () => true), /storage failure/);
    store.enqueue = original;
    assert.ok(store.enqueueGroup(incoming('atomic'), () => true), 'Rolled-back decision must not lose the message');
    assert.equal(store.enqueueGroup(incoming('atomic'), () => { throw new Error('Replay sampled twice'); }), undefined);
    assert.equal(store.list().length, 1);
  } finally { store.close(); }
});

test('private peers and groups retain separate bindings while group members share their group binding', async t => {
  const f = fixture(); t.after(() => f.close());
  const messages = [
    incoming('a', { kind: 'private', groupId: undefined, userId: '67890' }),
    incoming('b', { kind: 'private', groupId: undefined, userId: '67891' }),
    incoming('c', { mentioned: true }), incoming('d', { mentioned: true, userId: '88888' }),
    incoming('e', { mentioned: true, groupId: '55556' }),
    incoming('f', { kind: 'private', groupId: undefined, userId: '67890' }),
  ];
  for (const message of messages) { await f.coordinator.receive(message); await f.idle(); }
  const ids = f.desktop.calls.map(call => call.binding.conversationKey);
  assert.equal(new Set(ids).size, 4);
  assert.equal(ids[2], ids[3]);
  assert.equal(ids[0], ids[5]);
  assert.equal(f.store.listSessions().length, 4);
  assert.throws(() => f.store.bindSession(incoming('cross', { groupId: '55556' }), f.desktop.calls[0].binding), /变化|串线/);
  assert.ok(f.desktop.calls[3].prompt.includes('发言人 QQ：88888'));
});

test('stop commands cannot stop another source or be issued by a non-controller in an allowed group', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async ({ options }) => new Promise(resolve => {
    options.signal.addEventListener('abort', () => resolve(completed('late answer')), { once: true });
  });
  await f.coordinator.receive(incoming('active', { mentioned: true }));
  await until(() => f.desktop.calls.length === 1);
  await f.coordinator.receive(incoming('other-source-stop', { kind: 'private', groupId: undefined, userId: '67890', text: '/stop' }));
  await f.coordinator.receive(incoming('non-controller-stop', { text: '/stop', mentioned: true }));
  await f.coordinator.receive(incoming('unmentioned-stop', { text: '/stop', userId: '67890' }));
  assert.equal(f.desktop.stops.length, 0);
  assert.ok(f.coordinator.getStatus().activeTaskId);
  await f.coordinator.receive(incoming('controller-stop', { text: '/stop', userId: '67890', mentioned: true }));
  await f.idle();
  assert.deepEqual(f.desktop.stops, [f.desktop.calls[0].binding]);
  assert.equal(f.store.list()[0].status, 'cancelled');
  assert.equal(f.qq.calls.some(call => call.text === 'late answer'), false);
});

test('cancel during creation waits for the new binding and stops that binding, never the configured base', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.announceBinding = false;
  const hold = deferred<DesktopResult>();
  f.desktop.handler = async () => hold.promise;
  await f.coordinator.receive(incoming('creating', { mentioned: true }));
  await until(() => f.desktop.calls.length === 1);
  const taskId = f.coordinator.getStatus().activeTaskId!;
  const cancelling = f.coordinator.cancel(taskId);
  assert.equal(f.desktop.calls[0].options.signal.aborted, true);
  assert.equal(f.desktop.stops.length, 0);
  const created = f.desktop.calls[0].binding;
  await f.desktop.calls[0].options.onBinding(created);
  hold.resolve(completed('late answer'));
  await cancelling;
  await f.idle();
  assert.deepEqual(f.desktop.stops, [created]);
  assert.notEqual(created.conversationKey, f.config.desktop!.conversationKey);
  assert.equal(f.store.get(taskId)?.status, 'cancelled');
  assert.equal(f.qq.calls.length, 0);
});

test('cancelled creation without a confirmed binding becomes uncertain and cannot stop an unrelated window', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.announceBinding = false;
  f.desktop.handler = async ({ options }) => new Promise(resolve => {
    options.signal.addEventListener('abort', () => resolve({ status: 'uncertain', text: '', error: 'creation interrupted' }), { once: true });
  });
  await f.coordinator.receive(incoming('creating', { mentioned: true }));
  await until(() => f.desktop.calls.length === 1);
  const taskId = f.coordinator.getStatus().activeTaskId!;
  await f.coordinator.cancel(taskId);
  await f.idle();
  assert.equal(f.store.get(taskId)?.status, 'uncertain');
  assert.equal(f.desktop.stops.length, 0);
  assert.equal(f.store.getSession(sessionKey(incoming('creating')))?.binding, undefined);
});

test('a group reply awaiting its send receipt still blocks another ordinary reply during cooldown', async t => {
  const f = fixture(); t.after(() => f.close());
  f.config.groupReply = { probability: 1, cooldownSeconds: 60 };
  const receipt = deferred<string>();
  f.qq.handler = async () => receipt.promise;
  await f.coordinator.receive(incoming('first'));
  await until(() => f.qq.calls.length === 1);
  try {
    await f.coordinator.receive(incoming('while-sending'));
    assert.equal(f.store.list().length, 1, 'No extra task may enter while the preceding group reply is in flight');
    assert.equal(f.qq.calls.length, 1, 'Skipped group chatter must not produce an acknowledgement');
    await f.coordinator.receive(incoming('mention-while-sending', { mentioned: true }));
    assert.equal(f.store.list().length, 2, 'A direct mention may queue while the reply receipt is pending');
    assert.equal(f.qq.calls.length, 1, 'A queued group mention also has no acknowledgement');
  } finally {
    receipt.resolve('sent');
    await f.idle();
  }
});

test('unmentioned group controls, attachments, and paused traffic stay silent', async t => {
  const f = fixture(); t.after(() => f.close());
  for (const command of ['/status', '/stop', '/help']) await f.coordinator.receive(incoming(command, { text: command, userId: '67890' }));
  f.qq.emit('unsupported', { ...incoming('image'), reason: 'unsupported', types: ['image'] });
  f.config.enabled = false;
  await f.coordinator.receive(incoming('paused'));
  assert.equal(f.qq.calls.length, 0);
  assert.equal(f.store.list().length, 0);
  assert.equal(f.desktop.calls.length, 0);
  f.qq.emit('unsupported', { ...incoming('mentioned-image', { mentioned: true }), reason: 'unsupported', types: ['image'] });
  assert.equal(f.qq.calls.length, 1, 'A direct mention may receive the unsupported-content notice');
});
