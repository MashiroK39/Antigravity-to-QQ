import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';
import type { DesktopBinding, DesktopSnapshot } from '../src/types.js';
import { Store } from '../src/store.js';

const prefix = 'agy-optional-desktop-', directory = mkdtempSync(join(tmpdir(), prefix)), previous = process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR = directory;
const { managementServer } = await import('../src/server.js');
const { configPath } = await import('../src/config.js');
assert.equal(resolve(configPath), resolve(directory, 'config.json'));
after(() => {
  if (previous === undefined) delete process.env.AGY_QQ_DATA_DIR; else process.env.AGY_QQ_DATA_DIR = previous;
  assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
  rmSync(directory, { recursive: true, force: true });
});

const endpoint = 'http://127.0.0.1:9222', alternate = 'http://127.0.0.1:9223';
const binding: DesktopBinding = { endpoint, targetId: 'manual-window', targetTitle: 'Manual window', conversationKey: 'id:11111111-1111-4111-8111-111111111111', conversationTitle: 'Local debug conversation' };
const snapshot: DesktopSnapshot = { ...binding, draft: '', busy: false, waiting: false, messages: [] };
const catalogue = { current: { model: 'observed', label: 'Observed model' }, models: [{ id: 'observed', label: 'Observed model', available: true, thinkingLevels: [] }] };
type Locator = { endpoint: string; targetId: string };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function until(predicate: () => boolean) { const end = Date.now() + 1500; while (!predicate()) { if (Date.now() > end) assert.fail('Expected optional-desktop API state did not arrive'); await delay(2); } }

async function fixture() {
  const config: Config = { port: 0, onebotPort: 18301, adminToken: 'a'.repeat(64), onebotToken: 'b'.repeat(64), enabled: false, allowedUserIds: ['67890'], allowedGroupIds: [], endpoints: [endpoint], timeoutMs: 10000 };
  const store = new Store(':memory:');
  const state = { activeTaskId: undefined as string | undefined, pumpCalls: 0, localCalls: 0, resolves: [] as string[][], menus: [] as Locator[], snapshots: [] as unknown[], discovers: [] as string[][] };
  const handlers = {
    resolve: async (endpoints: string[]): Promise<Locator> => ({ endpoint: endpoints[0], targetId: 'auto-window' }),
    menu: async (_locator: Locator) => catalogue,
  };
  const fake = { config, store, qq: { getStatus: () => ({ connectionCount: 0, pendingRequests: 0, selfIds: [] }) },
    desktop: {
      resolveWindow: async (endpoints: string[]) => { state.resolves.push([...endpoints]); return handlers.resolve(endpoints); },
      getGenerationOptions: async (locator: Locator) => { state.menus.push(locator); return handlers.menu(locator); },
      discover: async (endpoints: string[]) => { state.discovers.push([...endpoints]); return [{ endpoint, id: binding.targetId, title: binding.targetTitle }]; },
      snapshot: async (locator: unknown) => { state.snapshots.push(locator); return snapshot; },
    },
    getStatus: () => ({ activeTaskId: state.activeTaskId, blockers: store.blockers().map(task => task.id) }),
    pump: async () => { state.pumpCalls++; }, local: () => { state.localCalls++; return { id: 'fixture-local-task' }; },
  } as unknown as Coordinator;
  const server = managementServer(config, fake, { available: () => false, logout: async () => {} }, { available: () => false, refresh: async () => {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); config.port = (server.address() as { port: number }).port;
  writeFileSync(configPath, JSON.stringify(config));
  const base = `http://127.0.0.1:${config.port}`, headers = { Authorization: 'Bearer ' + config.adminToken, 'Content-Type': 'application/json' };
  const post = (path: string, input: unknown = {}) => fetch(base + '/api/' + path, { method: 'POST', headers, body: JSON.stringify(input) });
  const get = (path: string) => fetch(base + '/api/' + path, { headers });
  const enqueue = (id: string) => store.enqueue({ selfId: '12345', kind: 'private', userId: '67890', messageId: id, text: 'Fixture pending task', segments: [] })!;
  return { config, store, state, handlers, post, get, enqueue, persisted: () => JSON.parse(readFileSync(configPath, 'utf8')), close: async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); store.close(); } };
}

test('QQ bridge enables without a manual conversation for either private or group access and does not inspect the desktop', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.post('settings', { enabled: true })).status, 200); assert.equal(f.config.enabled, true); assert.equal(f.config.desktop, undefined);
    assert.equal(f.persisted().enabled, true); assert.equal(f.persisted().desktop, undefined); assert.equal(f.state.pumpCalls, 1);
    assert.deepEqual(f.state.resolves, []); assert.deepEqual(f.state.menus, []); assert.deepEqual(f.state.snapshots, []); assert.deepEqual(f.state.discovers, []);
    assert.equal((await f.post('settings', { allowedUserIds: [], allowedGroupIds: ['55555'], enabled: true })).status, 200);
    assert.deepEqual(f.config.allowedGroupIds, ['55555']); assert.equal(f.config.desktop, undefined); assert.deepEqual(f.state.resolves, []);
  } finally { await f.close(); }
});

test('enabled configuration atomically requires a whitelist and valid nonempty local endpoints, including later settings edits', async () => {
  const f = await fixture();
  try {
    const original = structuredClone(f.config), originalFile = readFileSync(configPath, 'utf8');
    for (const input of [
      { enabled: true, allowedUserIds: [], allowedGroupIds: [] }, { enabled: true, endpoints: [] },
      { enabled: true, endpoints: ['http://remote.invalid:9222'] }, { enabled: true, endpoints: ['https://127.0.0.1:9222'] },
      { enabled: true, endpoints: [endpoint, 'http://localhost:9222/not-root'] }, { enabled: true, endpoints: 'invalid' },
    ]) {
      assert.equal((await f.post('settings', { persona: 'Must not partially persist', ...input })).status, 400);
      assert.deepEqual(f.config, original); assert.equal(readFileSync(configPath, 'utf8'), originalFile);
    }
    assert.equal(f.state.pumpCalls, 0); assert.deepEqual(f.state.resolves, []);
    assert.equal((await f.post('settings', { enabled: true })).status, 200);
    const enabled = structuredClone(f.config), enabledFile = readFileSync(configPath, 'utf8');
    for (const input of [{ endpoints: [] }, { allowedUserIds: [], allowedGroupIds: [] }]) {
      assert.equal((await f.post('settings', input)).status, 400); assert.deepEqual(f.config, enabled); assert.equal(readFileSync(configPath, 'utf8'), enabledFile);
    }
    assert.equal((await f.post('settings', { enabled: false, endpoints: [], allowedUserIds: [], allowedGroupIds: [] })).status, 200);
    assert.equal(f.config.enabled, false); assert.deepEqual(f.config.endpoints, []); assert.deepEqual(f.state.resolves, []);
  } finally { await f.close(); }
});

test('removing the debug conversation preserves enabled state and QQ session bindings but rejects unfinished work', async () => {
  const f = await fixture();
  try {
    f.config.desktop = { ...binding }; f.config.enabled = true;
    const route = { selfId: '12345', kind: 'private' as const, userId: '67890' };
    const qqBinding = { ...binding, conversationKey: 'id:22222222-2222-4222-8222-222222222222' }; f.store.bindSession(route, qqBinding);
    for (const status of ['queued', 'running', 'waiting', 'uncertain'] as const) {
      const task = f.enqueue(status); f.store.update(task.id, status); f.state.activeTaskId = status === 'running' ? task.id : undefined;
      assert.equal((await f.post('unbind')).status, 400, status); assert.deepEqual(f.config.desktop, binding); assert.equal(f.config.enabled, true);
      f.store.update(task.id, 'cancelled'); f.state.activeTaskId = undefined;
    }
    assert.equal((await f.post('unbind')).status, 200); assert.equal(f.config.desktop, undefined); assert.equal(f.config.enabled, true);
    assert.equal(f.persisted().desktop, undefined); assert.equal(f.persisted().enabled, true); assert.deepEqual(f.store.ensureSession(route).binding, qqBinding);
    assert.equal(f.state.pumpCalls, 0); assert.deepEqual(f.state.resolves, []);
    f.config.desktop = { ...binding }; f.config.enabled = false; assert.equal((await f.post('unbind')).status, 200); assert.equal(f.persisted().enabled, false);
  } finally { await f.close(); }
});

test('paused idle model reading resolves an unbound window without saving it and surfaces absent or ambiguous targets', async () => {
  const f = await fixture();
  try {
    const original = structuredClone(f.config), originalFile = readFileSync(configPath, 'utf8');
    const response = await f.post('generation-options'); assert.equal(response.status, 200); assert.deepEqual(await response.json(), catalogue);
    assert.deepEqual(f.state.resolves, [[endpoint]]); assert.deepEqual(f.state.menus, [{ endpoint, targetId: 'auto-window' }]);
    assert.deepEqual(f.config, original); assert.equal(readFileSync(configPath, 'utf8'), originalFile); assert.equal(f.config.desktop, undefined);
    for (const error of ['未找到可用的聊天窗口', '发现多个聊天窗口，无法唯一选择']) {
      f.handlers.resolve = async () => { throw new Error(error); };
      const failed = await f.post('generation-options'); assert.equal(failed.status, 400); assert.equal((await failed.json()).error, error);
      assert.equal(f.state.menus.length, 1); assert.deepEqual(f.config, original);
    }
    f.handlers.resolve = async () => ({ endpoint, targetId: 'recovered' }); assert.equal((await f.post('generation-options')).status, 200, 'Resolution errors must release the operation lock');
    const before = f.state.resolves.length; assert.equal((await f.post('generation-options', { endpoint, targetId: 'injected' })).status, 400); assert.equal(f.state.resolves.length, before);
  } finally { await f.close(); }
});

test('the model operation lock covers automatic resolution and rejects stale endpoint selection before opening a menu', async () => {
  const f = await fixture(), gate = deferred<Locator>(); let pending: Promise<Response> | undefined;
  try {
    f.handlers.resolve = () => gate.promise; pending = f.post('generation-options'); await until(() => f.state.resolves.length === 1);
    for (const [path, input] of [['settings', { enabled: true }], ['generation-options', {}], ['unbind', {}], ['bind', { endpoint, targetId: binding.targetId }], ['test', { prompt: 'Do not submit' }]] as const)
      assert.equal((await f.post(path, input)).status, 400, path);
    assert.equal((await f.get('snapshot')).status, 400); assert.equal(f.state.localCalls, 0); assert.equal(f.state.menus.length, 0); assert.equal(f.config.enabled, false);
    assert.equal((await f.post('settings', { endpoints: [alternate] })).status, 200);
    gate.resolve({ endpoint, targetId: 'old-endpoint-window' });
    const stale = await pending; pending = undefined; assert.equal(stale.status, 400); assert.match((await stale.json()).error, /CDP 地址.*改变/); assert.equal(f.state.menus.length, 0);
    f.handlers.resolve = async endpoints => ({ endpoint: endpoints[0], targetId: 'new-endpoint-window' });
    assert.equal((await f.post('generation-options')).status, 200); assert.deepEqual(f.state.resolves.at(-1), [alternate]); assert.equal(f.config.desktop, undefined);
  } finally { gate.resolve({ endpoint, targetId: 'fixture' }); await pending?.catch(() => {}); await f.close(); }
});

test('automatic model reads recheck unfinished work after resolution and configuration after menu reading', async () => {
  const f = await fixture(), resolveGate = deferred<Locator>(), menuGate = deferred<typeof catalogue>(); let pending: Promise<Response> | undefined;
  try {
    f.handlers.resolve = () => resolveGate.promise; pending = f.post('generation-options'); await until(() => f.state.resolves.length === 1);
    const task = f.enqueue('arrived-during-resolution'); resolveGate.resolve({ endpoint, targetId: 'auto-window' });
    const blocked = await pending; pending = undefined; assert.equal(blocked.status, 400); assert.equal(f.state.menus.length, 0); f.store.update(task.id, 'cancelled');
    f.handlers.resolve = async () => ({ endpoint, targetId: 'auto-window' }); f.handlers.menu = () => menuGate.promise;
    pending = f.post('generation-options'); await until(() => f.state.menus.length === 1);
    assert.equal((await f.post('settings', { endpoints: [alternate] })).status, 200); menuGate.resolve(catalogue);
    const stale = await pending; pending = undefined; assert.equal(stale.status, 400); assert.match((await stale.json()).error, /CDP 地址.*改变/);
    assert.equal(f.config.desktop, undefined); assert.equal((await f.post('settings', { enabled: true })).status, 200, 'Final recheck failures must also release the lock');
  } finally { resolveGate.resolve({ endpoint, targetId: 'fixture' }); menuGate.resolve(catalogue); await pending?.catch(() => {}); await f.close(); }
});

test('snapshot and local testing still require an explicit debug conversation while binding it retains the pause behavior', async () => {
  const f = await fixture();
  try {
    f.config.enabled = true;
    const snapshotResponse = await f.get('snapshot'); assert.equal(snapshotResponse.status, 400); assert.match((await snapshotResponse.json()).error, /本地联调.*手动选择/);
    const localResponse = await f.post('test', { prompt: 'Fixture local prompt' }); assert.equal(localResponse.status, 400); assert.match((await localResponse.json()).error, /本地联调.*手动选择/);
    assert.equal(f.state.localCalls, 0); assert.deepEqual(f.state.resolves, []); assert.deepEqual(f.state.snapshots, []);
    assert.equal((await f.post('bind', { endpoint, targetId: binding.targetId })).status, 200); assert.equal(f.config.enabled, false); assert.deepEqual(f.config.desktop, binding);
    assert.equal(f.persisted().enabled, false); assert.deepEqual(f.persisted().desktop, binding);
    assert.equal((await f.post('settings', { enabled: true })).status, 200); assert.equal((await f.post('test', { prompt: 'Fixture local prompt' })).status, 200); assert.equal(f.state.localCalls, 1);
    assert.equal((await f.get('snapshot')).status, 200); assert.deepEqual(f.state.resolves, []);
  } finally { await f.close(); }
});
