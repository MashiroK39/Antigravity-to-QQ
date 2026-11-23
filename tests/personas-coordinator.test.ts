import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { Coordinator, desktopPrompt } from '../src/coordinator.js';
import type { RunOptions as DesktopRunOptions, DesktopBridge } from '../src/desktop.js';
import type { OneBotServer } from '../src/onebot.js';
import { Store, sessionKey } from '../src/store.js';
import type { DesktopBinding, DesktopImage, DesktopResult, IncomingImage, Route } from '../src/types.js';

const privateRoute: Route = { selfId: '12345', kind: 'private', userId: '67890' };
const completed: DesktopResult = { status: 'completed', text: 'Reply' };
type RunOptions = DesktopRunOptions & { signal: AbortSignal; onBinding: (binding: DesktopBinding) => unknown };
type Call = { base: DesktopBinding; saved?: DesktopBinding; binding: DesktopBinding; prompt: string; options: RunOptions };
class FakeQQ extends EventEmitter {
  calls: Array<{ route: Route; text: string }> = [];
  async send(route: Route, text: string) { this.calls.push({ route, text }); return String(this.calls.length); }
}
class FakeDesktop {
  calls: Call[] = [];
  handler: (call: Call) => Promise<DesktopResult> = async () => completed;
  async runConversation(base: DesktopBinding, saved: DesktopBinding | undefined, label: string, prompt: string, options: RunOptions) {
    const binding = saved ?? { ...base, conversationKey: 'id:' + randomUUID(), conversationTitle: label };
    const call = { base, saved, binding, prompt, options }; this.calls.push(call);
    await options.onBinding(binding); return this.handler(call);
  }
  async stop() {}
}
class FakeMedia {
  created: string[] = [];
  cached = 0;
  create: (id: string) => Promise<string> = async id => this.output(id);
  output(id: string) { return 'E:\\fixture-only\\' + id + '\\generated'; }
  async cacheIncoming(): Promise<DesktopImage[]> { this.cached++; return []; }
  async createOutputDirectory(id: string) { this.created.push(id); return this.create(id); }
  async collectOutputs(): Promise<DesktopImage[]> { return []; }
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 1500;
  while (!predicate()) { if (Date.now() > deadline) assert.fail('Expected coordinator state did not arrive'); await delay(2); }
}
function fixture(media?: FakeMedia) {
  const config: Config = { port: 0, onebotPort: 18301, adminToken: 'test', onebotToken: 'test', allowedUserIds: ['67890', '67891'], allowedGroupIds: ['67890', '55555'], enabled: true, endpoints: ['http://127.0.0.1:9222'], timeoutMs: 10000, persona: 'Global persona', replyOnReceipt: false,
    desktop: { endpoint: 'http://127.0.0.1:9222', targetId: 'window', targetTitle: 'Window', conversationKey: 'id:local-original', conversationTitle: 'Local original' } };
  const store = new Store(':memory:'), qq = new FakeQQ(), desktop = new FakeDesktop();
  const coordinator = new Coordinator(config, store, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge, { media });
  function enqueue(text: string, route = privateRoute, images: IncomingImage[] = []) {
    return store.enqueue({ ...route, messageId: randomUUID(), text, segments: [], images })!;
  }
  return { config, store, qq, desktop, coordinator, enqueue,
    idle: () => until(() => !coordinator.getStatus().activeTaskId && !store.next()),
    close: async () => { await coordinator.shutdown(); store.close(); } };
}

test('QQ account, private peer and group selections stay isolated while each original desktop conversation is retained', async () => {
  const f = fixture();
  try {
    const profiles = ['Private A', 'Private B', 'Group A'].map(name => f.store.createPersona(name, name + ' content'));
    const routes: Route[] = [privateRoute, { ...privateRoute, selfId: '54321' }, { ...privateRoute, kind: 'group', groupId: '67890' }, { ...privateRoute, selfId: '54321', kind: 'group', groupId: '67890' }];
    const bindings = routes.map((route, index) => {
      const binding = { ...f.config.desktop!, conversationKey: 'id:existing-' + index };
      f.store.bindSession(route, binding);
      if (profiles[index]) f.store.setSessionPersona(sessionKey(route), profiles[index].id);
      return binding;
    });
    for (let index = 0; index < routes.length; index++) {
      const task = f.enqueue('First round ' + index, routes[index]); await f.coordinator.pump();
      const call = f.desktop.calls[index]; assertPersona(call, task, profiles[index]?.name ?? "全局人设", profiles[index]?.content ?? f.config.persona);
      assert.deepEqual(call.saved, bindings[index]); assert.deepEqual(f.store.getSession(sessionKey(routes[index]))?.binding, bindings[index]);
    }
    const member = { ...routes[2], userId: '11111' }, task = f.enqueue('Another group member', member); await f.coordinator.pump();
    assertPersona(f.desktop.calls[4],task,profiles[2].name,profiles[2].content);
    assert.deepEqual(f.desktop.calls[4].saved, bindings[2]); assert.equal(f.store.listSessions().length, 4);
  } finally { await f.close(); }
});

test('profile content and session selection are snapshotted before preparation awaits; edits affect the next queued task only', async () => {
  const media = new FakeMedia(), preparation = deferred<string>(), running = deferred<DesktopResult>(), f = fixture(media);
  try {
    const profile = f.store.createPersona('Selected', 'Original profile');
    f.store.ensureSession(privateRoute); f.store.setSessionPersona(sessionKey(privateRoute), profile.id);
    const first = f.enqueue('First'), second = f.enqueue('Second');
    media.create = id => id === first.id ? preparation.promise : Promise.resolve(media.output(id));
    f.desktop.handler = call => call.prompt.endsWith('[本轮消息]\nFirst') ? running.promise : Promise.resolve(completed);
    const pumping = f.coordinator.pump(); assert.deepEqual(media.created, [first.id]);
    f.store.updatePersona(profile.id, 'Selected', 'Edited during preparation'); f.store.setSessionPersona(sessionKey(privateRoute), ''); f.config.persona = 'Edited global';
    preparation.resolve(media.output(first.id)); await until(() => f.desktop.calls.length === 1);
    assertPersona(f.desktop.calls[0],first,'Selected','Original profile',media.output(first.id));
    f.store.updatePersona(profile.id, 'Selected', 'Edited while running'); f.store.setSessionPersona(sessionKey(privateRoute), profile.id);
    running.resolve(completed); await pumping;
    assertPersona(f.desktop.calls[1],second,'Selected','Edited while running',media.output(second.id));
    assert.equal(f.store.get(first.id)?.submitted_prompt, f.desktop.calls[0].prompt); assert.equal(f.store.get(second.id)?.submitted_prompt, f.desktop.calls[1].prompt);
    assert.equal(f.desktop.calls[1].binding.conversationKey, f.desktop.calls[0].binding.conversationKey);
  } finally { preparation.resolve('fixture'); running.resolve(completed); await f.close(); }
});

test('global inheritance, explicit normal assistant and local testing keep their distinct semantics', async () => {
  const f = fixture();
  try {
    const profile = f.store.createPersona('Override', 'Profile content');
    const session = f.store.ensureSession(privateRoute);
    const inherited = f.enqueue('Inherited'); await f.coordinator.pump();
    assertPersona(f.desktop.calls[0],inherited,'全局人设','Global persona');
    f.store.setSessionPersona(session.key, '');
    const none = f.enqueue('Explicit normal'); await f.coordinator.pump();
    assertPersona(f.desktop.calls[1],none,'普通助手',''); assert.doesNotMatch(f.desktop.calls[1].prompt, /Global persona|不要继续沿用/);
    f.store.setSessionPersona(session.key, profile.id);
    const selected = f.enqueue('Profile'); await f.coordinator.pump(); assertPersona(f.desktop.calls[2],selected,profile.name,profile.content);
    const localSession = f.store.ensureSession({ selfId: 'local', kind: 'private', userId: 'local' }); f.store.setSessionPersona(localSession.key, profile.id);
    const local = f.coordinator.local('Local'); await f.idle();
    assertPersona(f.desktop.calls[3],local,'全局人设','Global persona'); assert.deepEqual(f.desktop.calls[3].saved, f.config.desktop);
    f.store.setSessionPersona(session.key, null); f.config.persona = '';
    const empty = f.enqueue('Global empty'); await f.coordinator.pump(); assertPersona(f.desktop.calls[4],empty,'普通助手','');
    assert.equal(f.store.getSession(session.key)?.binding?.conversationKey, f.desktop.calls[0].binding.conversationKey);
  } finally { await f.close(); }
});

test('global fallback is also snapshotted before the first await rather than reread during image preparation', async () => {
  const media = new FakeMedia(), preparation = deferred<string>(), f = fixture(media);
  try {
    const first = f.enqueue('First global'), second = f.enqueue('Second global');
    media.create = id => id === first.id ? preparation.promise : Promise.resolve(media.output(id));
    const pumping = f.coordinator.pump(); assert.deepEqual(media.created, [first.id]);
    f.config.persona = 'New global'; preparation.resolve(media.output(first.id)); await pumping;
    assertPersona(f.desktop.calls[0],first,'全局人设','Global persona',media.output(first.id));
    assertPersona(f.desktop.calls[1],second,'全局人设','New global',media.output(second.id));
  } finally { preparation.resolve('fixture'); await f.close(); }
});

test('a missing referenced profile fails before attachments or desktop submission instead of silently choosing a different persona', async () => {
  const media = new FakeMedia(), f = fixture(media);
  try {
    const profile = f.store.createPersona('Missing later', 'Never submit this');
    f.store.ensureSession(privateRoute); f.store.setSessionPersona(sessionKey(privateRoute), profile.id);
    const read = f.store.getPersona.bind(f.store); f.store.getPersona = id => id === profile.id ? undefined : read(id);
    const bad = f.enqueue('Bad reference', privateRoute, [{ file: 'not-downloaded.png' }]);
    const good = f.enqueue('Unrelated session', { ...privateRoute, userId: '67891' });
    await f.coordinator.pump();
    const failed = f.store.get(bad.id)!; assert.equal(failed.status, 'failed'); assert.match(failed.error || '', /人设已不存在/); assert.equal(failed.submitted_prompt, null);
    assert.equal(media.cached, 0); assert.deepEqual(media.created, [good.id]); assert.equal(f.desktop.calls.length, 1);
    assertPersona(f.desktop.calls[0],good,'全局人设',f.config.persona,media.output(good.id));
    assert.equal(f.store.get(good.id)?.status, 'completed'); assert.ok(f.qq.calls.some(call => /重新选择/.test(call.text)));
  } finally { await f.close(); }
});

function assertPersona(call:Call,task:import('../src/store.js').Task,name:string,content:string,output?:string){
  if(task.route.kind==='group'){assert.ok(call.prompt.endsWith(desktopPrompt(task)));assert.match(call.prompt,/QQ_GROUP_CHAT_ONLY/);}
  else assert.equal(call.prompt,desktopPrompt(task,output));
  assert.deepEqual(call.options.persona,{name,content});
  assert.doesNotMatch(call.prompt,/\[本轮有效人设\]/);
  if(content)assert.ok(!call.prompt.includes(content));
}
