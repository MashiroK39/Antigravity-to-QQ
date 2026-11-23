import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { Coordinator } from '../src/coordinator.js';
import type { DesktopBridge } from '../src/desktop.js';
import type { OneBotServer } from '../src/onebot.js';
import { Store, sessionKey } from '../src/store.js';
import type { DesktopBinding, DesktopImage, DesktopResult, IncomingImage, IncomingMessage, Route } from '../src/types.js';

const privateRoute: Route = { selfId: '12345', kind: 'private', userId: '67890' };
const groupRoute: Route = { ...privateRoute, kind: 'group', groupId: '55555' };
const binding = (): DesktopBinding => ({ endpoint: 'http://127.0.0.1:9222', targetId: 'window', targetTitle: 'Window', conversationKey: 'id:' + randomUUID(), conversationTitle: 'Conversation ' + randomUUID() });
const success: DesktopResult = { status: 'completed', text: 'Recovered reply' };
type Transition = { reason: 'missing'; previousConversationKey: string };
type Options = { signal: AbortSignal; recoverMissingConversation?: boolean; images?: DesktopImage[]; onBinding: (binding: DesktopBinding, transition?: Transition) => unknown };
type Call = { saved?: DesktopBinding; prompt: string; options: Options };
class FakeDesktop {
  calls: Call[] = [];
  handler: (call: Call) => Promise<DesktopResult> = async call => { await call.options.onBinding(call.saved ?? binding()); return success; };
  async runConversation(_base: unknown, saved: DesktopBinding | undefined, _label: string, prompt: string, options: Options) {
    const call = { saved, prompt, options }; this.calls.push(call); return this.handler(call);
  }
  async stop() {}
}
class FakeQQ extends EventEmitter {
  calls: Array<{ route: Route; text: string }> = [];
  imageLookups: Array<{ route: Route; file: string }> = [];
  async send(route: Route, text: string) { this.calls.push({ route, text }); return 'receipt-' + this.calls.length; }
  async getImage(route: Route, file: string) { this.imageLookups.push({ route, file }); return { file: 'E:\\fixture-qq-cache\\image.png' }; }
}
class FakeMedia {
  cached: string[] = []; created: string[] = []; collected: string[] = [];
  image(id: string): DesktopImage { return { path: 'E:\\fixture-media\\' + id + '\\incoming-1.png', name: 'incoming-1.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: 3 }; }
  output(id: string) { return 'E:\\fixture-media\\' + id + '\\generated'; }
  async cacheIncoming(id: string, route: Route, images: IncomingImage[], getImage: (route: Route, file: string) => Promise<unknown>) {
    this.cached.push(id); for (const image of images) await getImage(route, image.file); return [this.image(id)];
  }
  async createOutputDirectory(id: string) { this.created.push(id); return this.output(id); }
  async collectOutputs(id: string): Promise<DesktopImage[]> { this.collected.push(id); return []; }
}
const message = (id: string, route: Route = privateRoute, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({ ...route, messageId: id, text: 'Question ' + id, segments: [], mentioned: route.kind === 'group', ...extra });
async function until(predicate: () => boolean) { const deadline = Date.now() + 2000; while (!predicate()) { if (Date.now() > deadline) assert.fail('Expected missing-session state did not arrive'); await delay(2); } }
async function fixture() {
  const prefix = 'agy-missing-coordinator-', directory = await mkdtemp(join(tmpdir(), prefix)), path = join(directory, 'bridge.sqlite');
  const config: Config = { port: 0, onebotPort: 18301, adminToken: 'test', onebotToken: 'test', allowedUserIds: ['67890'], allowedGroupIds: ['55555'], enabled: true, endpoints: ['http://127.0.0.1:9222'], timeoutMs: 10000, replyOnReceipt: false, persona: 'Global persona', desktop: binding() };
  let store = new Store(path), desktop = new FakeDesktop(), qq = new FakeQQ(); const media = new FakeMedia();
  const build = () => new Coordinator(config, store, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge, { media });
  let coordinator = build();
  return { config, media, get store() { return store; }, get desktop() { return desktop; }, get qq() { return qq; }, get coordinator() { return coordinator; },
    idle: () => until(() => !coordinator.getStatus().activeTaskId && !store.next()),
    async restart() { await coordinator.shutdown(); store.close(); store = new Store(path); const recovered = store.recover(); desktop = new FakeDesktop(); qq = new FakeQQ(); coordinator = build(); return recovered; },
    async close() { await coordinator.shutdown(); store.close(); assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); },
  };
}

test('private and group recovery remain one task and one desktop run, preserve persona edits, reuse image preparation and bind following messages to the new UUID', async () => {
  for (const route of [privateRoute, groupRoute]) {
    const f = await fixture();
    try {
      const old = binding(), fresh = binding(), unrelated = { ...privateRoute, selfId: '54321' }, other = binding();
      f.store.bindSession(route, old); f.store.bindSession(unrelated, other);
      const persona = f.store.createPersona('Selected', 'Selected persona content'); f.store.setSessionPersona(sessionKey(route), persona.id);
      const before = f.store.getSession(sessionKey(route))!;
      f.desktop.handler = async call => {
        assert.equal(call.options.recoverMissingConversation, true); assert.deepEqual(call.saved, old);
        f.store.setSessionPersona(sessionKey(route), '');
        await call.options.onBinding(fresh, { reason: 'missing', previousConversationKey: old.conversationKey }); return success;
      };
      const incoming = message('recover', route, { images: [{ file: 'qq-image-id' }] });
      await f.coordinator.receive(incoming); await f.coordinator.receive(incoming); await f.idle();
      const task = f.store.list()[0], call = f.desktop.calls[0];
      assert.equal(f.store.list().length, 1); assert.equal(task.operation, 'message'); assert.equal(task.status, 'completed'); assert.equal(f.desktop.calls.length, 1);
      assert.deepEqual(f.media.cached, [task.id]); assert.deepEqual(f.media.created, route.kind==='group'?[]:[task.id]); assert.deepEqual(f.media.collected,route.kind==='group'?[]:[task.id]); assert.equal(f.qq.imageLookups.length, 1);
      assert.deepEqual(call.options.images, [f.media.image(task.id)]); assert.deepEqual(task.attachments, [f.media.image(task.id)]);
      assert.equal(call.prompt.includes(JSON.stringify(f.media.output(task.id))),route.kind!=='group'); assert.equal(task.submitted_prompt, call.prompt); assert.equal(call.options.persona.content,'Selected persona content');
      const after = f.store.getSession(before.key)!; assert.deepEqual(after.binding, fresh); assert.equal(after.personaId, ''); assert.equal(after.createdAt, before.createdAt);
      assert.deepEqual(f.store.getSession(sessionKey(unrelated))!.binding, other); assert.equal(f.qq.calls.filter(item => item.text === success.text).length, 1);
      await f.coordinator.receive(incoming); await f.coordinator.pump(); assert.equal(f.desktop.calls.length, 1);
      f.desktop.handler = async next => { assert.deepEqual(next.saved, fresh); await next.options.onBinding(fresh); return success; };
      await f.coordinator.receive(message('following', route)); await f.idle();
      assert.equal(f.desktop.calls.length, 2); assert.equal(f.store.list().length, 2); assert.equal(f.desktop.calls[1].options.persona.content,''); assert.doesNotMatch(f.desktop.calls[1].prompt, /Selected persona content/);
    } finally { await f.close(); }
  }
});

test('generic navigation failure or uncertain results never cause a coordinator retry or binding replacement', async () => {
  for (const status of ['failed', 'uncertain'] as const) {
    const f = await fixture();
    try {
      const old = binding(); f.store.bindSession(privateRoute, old);
      f.desktop.handler = async () => ({ status, text: '', error: '导航 UUID 未确认；conversation missing text alone is not proof' });
      const incoming = message('ordinary-failure'); await f.coordinator.receive(incoming); await until(() => !f.coordinator.getStatus().activeTaskId);
      assert.equal(f.desktop.calls.length, 1); assert.equal(f.store.list().length, 1); assert.equal(f.store.list()[0].status, status); assert.deepEqual(f.store.getSession(sessionKey(privateRoute))!.binding, old);
      await f.coordinator.receive(incoming); await f.coordinator.pump(); assert.equal(f.desktop.calls.length, 1);
      assert.equal(f.store.blockers().length, status === 'uncertain' ? 1 : 0);
    } finally { await f.close(); }
  }
});

test('wrong previous UUID, invalid reason, local tests, explicit reset tasks and unbound sessions cannot authorize a missing-session replacement', async () => {
  for (const scenario of ['wrong-previous', 'wrong-reason', 'local', 'new-session', 'no-saved-binding'] as const) {
    const f = await fixture();
    try {
      const old = binding(), fresh = binding();
      if (scenario !== 'no-saved-binding') f.store.bindSession(privateRoute, old);
      const originalDebug = structuredClone(f.config.desktop);
      const task = scenario === 'local'
        ? f.store.enqueue(message('invalid', { selfId: 'local', kind: 'private', userId: 'local' }), 'local')!
        : f.store.enqueue(message('invalid', privateRoute, { text: scenario === 'new-session' ? '/new_session' : 'Question' }), 'qq', scenario === 'new-session' ? 'new_session' : 'message')!;
      f.desktop.handler = async call => {
        assert.equal(call.options.recoverMissingConversation, scenario !== 'local' && scenario !== 'new-session');
        await call.options.onBinding(fresh, { reason: scenario === 'wrong-reason' ? 'manual' : 'missing', previousConversationKey: scenario === 'wrong-previous' ? binding().conversationKey : old.conversationKey } as Transition);
        return success;
      };
      await f.coordinator.pump(); assert.equal(f.store.get(task.id)!.status, 'uncertain'); assert.match(f.store.get(task.id)!.error || '', /恢复信息.*不一致/);
      assert.deepEqual(f.store.getSession(sessionKey(privateRoute))?.binding, scenario === 'no-saved-binding' ? undefined : old);
      assert.deepEqual(f.config.desktop, originalDebug); assert.equal(f.desktop.calls.length, 1); assert.equal(f.store.list().length, 1);
    } finally { await f.close(); }
  }
});

test('a competing binding change wins CAS and failed recovery blocks the queued follower instead of overwriting or resending', async () => {
  const f = await fixture();
  try {
    const old = binding(), competing = binding(), attempted = binding(); f.store.bindSession(groupRoute, old);
    const persona = f.store.createPersona('Keep', 'Keep selection'); f.store.setSessionPersona(sessionKey(groupRoute), persona.id);
    const task = f.store.enqueue(message('racing', groupRoute))!, follower = f.store.enqueue(message('follower', groupRoute))!;
    f.desktop.handler = async call => {
      f.store.recoverMissingSessionBinding(groupRoute, competing, old);
      await call.options.onBinding(attempted, { reason: 'missing', previousConversationKey: old.conversationKey }); return success;
    };
    await f.coordinator.pump(); assert.equal(f.store.get(task.id)!.status, 'uncertain'); assert.equal(f.store.get(follower.id)!.status, 'queued');
    assert.deepEqual(f.store.getSession(sessionKey(groupRoute))!.binding, competing); assert.equal(f.store.getSession(sessionKey(groupRoute))!.personaId, persona.id);
    assert.match(f.store.get(task.id)!.error || '', /绑定已发生变化/); await f.coordinator.pump(); assert.equal(f.desktop.calls.length, 1);
  } finally { await f.close(); }
});

test('failure or uncertain completion after a confirmed new UUID retains that UUID rather than rolling back to the deleted conversation', async () => {
  for (const status of ['failed', 'uncertain'] as const) {
    const f = await fixture();
    try {
      const old = binding(), fresh = binding(); f.store.bindSession(privateRoute, old); f.store.setSessionPersona(sessionKey(privateRoute), '');
      const task = f.store.enqueue(message('recovered-failure'))!;
      f.desktop.handler = async call => { await call.options.onBinding(fresh, { reason: 'missing', previousConversationKey: old.conversationKey }); return { status, text: '', error: 'Failure after the new UUID was confirmed' }; };
      await f.coordinator.pump(); assert.equal(f.store.get(task.id)!.status, status); assert.deepEqual(f.store.getSession(sessionKey(privateRoute))!.binding, fresh); assert.equal(f.store.getSession(sessionKey(privateRoute))!.personaId, '');
      const next = f.store.enqueue(message('after-failure'))!;
      f.desktop.handler = async call => { assert.deepEqual(call.saved, fresh); await call.options.onBinding(fresh); return success; };
      await f.coordinator.pump();
      assert.equal(f.store.get(next.id)!.status, status === 'uncertain' ? 'queued' : 'completed'); assert.equal(f.desktop.calls.length, status === 'uncertain' ? 1 : 2);
      assert.deepEqual(f.store.getSession(sessionKey(privateRoute))!.binding, fresh);
    } finally { await f.close(); }
  }
});

test('an interrupted ordinary recovery stays uncertain after reopening and never automatically recreates or resubmits its task', async () => {
  for (const captured of [false, true]) {
    const f = await fixture();
    try {
      const old = binding(), fresh = binding(); f.store.bindSession(groupRoute, old);
      const persona = f.store.createPersona('Persistent', 'Persistent persona'); f.store.setSessionPersona(sessionKey(groupRoute), persona.id);
      const incoming = message('interrupted-recovery', groupRoute), task = f.store.enqueue(incoming)!, follower = f.store.enqueue(message('later', groupRoute))!;
      f.store.update(task.id, 'running'); f.store.setSubmittedPrompt(task.id, 'Persisted original prompt');
      if (captured) f.store.recoverMissingSessionBinding(groupRoute, fresh, old);
      assert.equal(await f.restart(), 1); assert.equal(f.store.get(task.id)!.status, 'uncertain'); assert.equal(f.store.get(task.id)!.operation, 'message'); assert.equal(f.store.get(task.id)!.submitted_prompt, 'Persisted original prompt');
      assert.deepEqual(f.store.getSession(sessionKey(groupRoute))!.binding, captured ? fresh : old); assert.equal(f.store.getSession(sessionKey(groupRoute))!.personaId, persona.id);
      await f.coordinator.receive(incoming); await f.coordinator.pump(); assert.equal(f.desktop.calls.length, 0); assert.equal(f.store.list().length, 2); assert.equal(f.store.get(follower.id)!.status, 'queued');
    } finally { await f.close(); }
  }
});
