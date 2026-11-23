import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Coordinator } from '../src/coordinator.js';
import { Store, sessionKey } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { DesktopBridge } from '../src/desktop.js';
import type { OneBotServer } from '../src/onebot.js';
import type { DesktopBinding, DesktopResult, IncomingMessage, Route } from '../src/types.js';

type Locator = Pick<DesktopBinding, 'endpoint' | 'targetId'>;
type Options = { signal: AbortSignal; onBinding: (binding: DesktopBinding) => void };
const endpoint = 'http://127.0.0.1:9222';
const message = (id: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage => ({ selfId: '12345', kind: 'private', userId: '67890', messageId: id, text: 'Message ' + id, segments: [], ...overrides });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
async function until(predicate: () => boolean) { const end = Date.now() + 2000; while (!predicate()) { assert.ok(Date.now() < end, 'Automatic desktop operation should settle'); await delay(2); } }
class FakeQQ extends EventEmitter {
  calls: Array<{ route: Route; text: string }> = [];
  async send(route: Route, text: string) { this.calls.push({ route, text }); return 'sent-' + this.calls.length; }
}
class FakeDesktop {
  resolutions: Array<{ endpoints: string[]; preferred?: Locator; signal: AbortSignal }> = [];
  runs: Array<{ base: Locator; saved?: DesktopBinding; prompt: string;options: Options }> = [];
  stops = 0;
  resolve: (signal: AbortSignal) => Promise<Locator> = async () => ({ endpoint, targetId: 'auto-window' });
  async resolveWindow(endpoints: string[], preferred: Locator | undefined, options: { signal: AbortSignal }) {
    this.resolutions.push({ endpoints, preferred, signal: options.signal }); return this.resolve(options.signal);
  }
  async runConversation(base: Locator, saved: DesktopBinding | undefined, label: string, prompt: string, options: Options): Promise<DesktopResult> {
    this.runs.push({ base, saved, prompt,options });
    options.onBinding({ ...base, targetTitle: 'Automatic window', conversationKey: saved?.conversationKey ?? 'id:' + randomUUID(), conversationTitle: saved?.conversationTitle ?? label });
    return { status: 'completed', text: 'Reply' };
  }
  async stop() { this.stops++; }
}
function fixture() {
  const config: Config = { port: 18300, onebotPort: 18301, adminToken: 'test', onebotToken: 'test', endpoints: [endpoint], allowedUserIds: ['67890'], allowedGroupIds: ['55555'], enabled: true, replyOnReceipt: false, timeoutMs: 3000 };
  const store = new Store(':memory:'), qq = new FakeQQ(), desktop = new FakeDesktop();
  const coordinator = new Coordinator(config, store, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge);
  return { config, store, qq, desktop, coordinator, idle: () => until(() => !coordinator.getStatus().activeTaskId && !store.next()), async close() { await coordinator.shutdown(); store.close(); } };
}

test('private, group and new-session tasks run without a debug binding and retain per-chat UUIDs across window changes', async t => {
  const f = fixture(); t.after(() => f.close());
  await f.coordinator.receive(message('first')); await f.idle();
  const first = f.store.getSession(sessionKey(message('first')))!;
  assert.ok(first.binding); assert.equal(f.config.desktop, undefined);
  assert.equal(f.desktop.runs[0].saved, undefined);
  assert.deepEqual(f.desktop.resolutions[0].endpoints, [endpoint]);
  const persona = f.store.createPersona('Selected', 'Retain my persona'); f.store.setSessionPersona(first.key, persona.id);
  f.desktop.resolve = async () => ({ endpoint, targetId: 'restarted-window' });
  await f.coordinator.receive(message('next')); await f.idle();
  assert.equal(f.desktop.resolutions[1].preferred?.targetId, 'auto-window');
  assert.equal(f.desktop.runs[1].saved?.conversationKey, first.binding!.conversationKey);
  assert.equal(f.store.getSession(first.key)!.binding!.targetId, 'restarted-window');
  assert.equal(f.store.getSession(first.key)!.personaId, persona.id);
  assert.equal(f.desktop.runs[1].options.persona.content,'Retain my persona');
  const group = message('group', { kind: 'group', groupId: '55555', mentioned: true });
  await f.coordinator.receive(group); await f.idle();
  assert.notEqual(f.store.getSession(sessionKey(group))!.binding!.conversationKey, first.binding!.conversationKey);
  assert.equal(f.desktop.resolutions[2].preferred, undefined);
  await f.coordinator.receive(message('reset', { text: '/new_session' })); await f.idle();
  assert.equal(f.desktop.runs[3].saved, undefined);
  assert.notEqual(f.store.getSession(first.key)!.binding!.conversationKey, first.binding!.conversationKey);
  assert.equal(f.store.getSession(first.key)!.personaId, persona.id);
  assert.ok(f.store.list().every(task => task.status === 'completed'));
  assert.equal(f.config.desktop, undefined, 'automatic runtime selection must not become a local debug binding');
});

test('discovery failures happen before submission and another message can discover a window later', async t => {
  const f = fixture(); t.after(() => f.close());
  for (const [id, reason] of [['offline', '未找到可用的 Antigravity 运行窗口'], ['ambiguous', '发现多个 Antigravity 运行窗口，无法自动确定']]) {
    f.desktop.resolve = async () => { throw Error(reason); };
    await f.coordinator.receive(message(id)); await f.idle();
    const task = f.store.list().find(item => item.prompt === 'Message ' + id)!;
    assert.equal(task.status, 'failed'); assert.equal(task.error, reason);
    assert.ok(f.qq.calls.some(call => call.text.includes('未提交给 Antigravity') && call.text.includes(reason)));
  }
  assert.equal(f.desktop.runs.length, 0); assert.equal(f.store.blockers().length, 0);
  assert.equal(f.store.listSessions()[0].binding, undefined);
  f.desktop.resolve = async () => ({ endpoint, targetId: 'available' });
  await f.coordinator.receive(message('available')); await f.idle();
  assert.equal(f.desktop.runs.length, 1); assert.ok(f.store.listSessions()[0].binding);
});

test('cancellation during window discovery cannot submit later and keeps subsequent tasks in FIFO order', async t => {
  const f = fixture(); t.after(() => f.close()); const first = deferred<Locator>();
  f.desktop.resolve = async () => f.desktop.resolutions.length === 1 ? first.promise : { endpoint, targetId: 'next-window' };
  await f.coordinator.receive(message('cancel-discovery'));
  await until(() => f.desktop.resolutions.length === 1);
  await f.coordinator.receive(message('after-cancel'));
  assert.equal(f.desktop.resolutions.length, 1);
  const activeId = f.coordinator.getStatus().activeTaskId!;
  const cancelled = f.coordinator.cancel(activeId);
  assert.equal(f.desktop.resolutions[0].signal.aborted, true);
  first.resolve({ endpoint, targetId: 'late-window' });
  await cancelled; await f.idle();
  assert.equal(f.store.get(activeId)!.status, 'cancelled');
  assert.equal(f.desktop.runs.length, 1); assert.match(f.desktop.runs[0].prompt, /Message after-cancel/);
  assert.equal(f.desktop.runs[0].base.targetId, 'next-window'); assert.equal(f.desktop.stops, 0);
});

test('debug testing still requires an explicit conversation while manual window selection remains supported', async t => {
  const f = fixture(); t.after(() => f.close());
  assert.throws(() => f.coordinator.local('Local debug'), /本地联调/);
  assert.equal(f.store.list().length, 0); assert.equal(f.desktop.resolutions.length, 0);
  f.config.desktop = { endpoint, targetId: 'manual-window', targetTitle: 'Manual', conversationKey: 'id:' + randomUUID(), conversationTitle: 'Debug conversation' };
  f.coordinator.local('Local debug'); await f.idle();
  assert.equal(f.desktop.resolutions.length, 0);
  assert.equal(f.desktop.runs[0].saved?.conversationKey, f.config.desktop.conversationKey);
  await f.coordinator.receive(message('manual-qq')); await f.idle();
  assert.equal(f.desktop.resolutions.length, 0);
  assert.equal(f.desktop.runs[1].base.targetId, 'manual-window');
  assert.equal(f.desktop.runs[1].saved, undefined);
});
