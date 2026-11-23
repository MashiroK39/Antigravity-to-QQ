import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';
import type { MediaMaintenance } from '../src/media-maintenance.js';
import type { DesktopImage } from '../src/types.js';

// Settings regressions must never write the user's actual configuration.
const prefix = 'agy-media-cleanup-server-';
const temporaryData = mkdtempSync(join(tmpdir(), prefix));
const previousDataDir = process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR = temporaryData;
const { managementServer } = await import('../src/server.js');
const { configPath, saveConfig } = await import('../src/config.js');
const { Store } = await import('../src/store.js');
assert.equal(resolve(configPath), resolve(temporaryData, 'config.json'));
after(() => {
  if (previousDataDir === undefined) delete process.env.AGY_QQ_DATA_DIR;
  else process.env.AGY_QQ_DATA_DIR = previousDataDir;
  assert.equal(dirname(resolve(temporaryData)), resolve(tmpdir()));
  assert.ok(basename(temporaryData).startsWith(prefix));
  rmSync(temporaryData, { recursive: true, force: true });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const planId = '12345678-1234-1234-1234-123456789abc';
const imageBytes = Buffer.from('anonymous fixture image');
const image: DesktopImage = { path: join(temporaryData, 'never-read.png'), name: 'fixture.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: imageBytes.length };

async function fixture() {
  const config: Config = { port: 0, onebotPort: 18301, adminToken: 'a'.repeat(64), onebotToken: 'b'.repeat(64), allowedUserIds: ['12345'], allowedGroupIds: [], enabled: false, endpoints: [], timeoutMs: 10000 };
  const store = new Store(':memory:');
  const task = store.enqueue({ selfId: '12345', kind: 'private', userId: '54321', messageId: 'fixture-message', text: 'Anonymous image fixture', segments: [], images: [{ file: 'fixture-cache-key' }] })!;
  store.setAttachments(task.id, [image]); store.setResultImages(task.id, [{ ...image, name: 'output.png' }]); store.update(task.id, 'completed', 'Fixture reply');
  const calls = { status: 0, preview: [] as string[], cleanup: [] as string[], locks: [] as string[], reads: [] as DesktopImage[], settings: [] as unknown[], maintenance: [] as boolean[] };
  const state = { running: false, withReadLock: undefined as undefined | (() => Promise<void>) };
  const plan = { planId, taskCount: 1, fileCount: 3, bridgeFileCount: 2, qqFileCount: 1, bytes: 1024, protectedTaskCount: 1, days: 30, expiresAt: Date.now() + 120000 };
  const run = { at: Date.now(), automatic: false, deletedTasks: 1, deletedFiles: 3, freedBytes: 1024, skippedTasks: 1, deletedQqFiles: 1, skippedQqFiles: 1, errors: 0 };
  let previewed = false;
  const cache = {
    get running() { return state.running; },
    async status() { calls.status++; return { bytes: 1024, fileCount: 3, taskCount: 1, bridgeBytes: 700, qqBytes: 324, qqFileCount: 1, protectedQqFiles: 1, protectedTaskCount: 1, unmanagedDirectories: 2, skippedDirectories: 1, lastRun: undefined, running: state.running }; },
    async preview(mode: string) { calls.preview.push(mode); previewed = true; return plan; },
    async cleanup(id: string) { calls.cleanup.push(id); if (!previewed || id !== planId) throw Error('清理预览已失效，请重新预览并确认'); previewed = false; return run; },
    async withReadLock<T>(id: string, read: () => Promise<T>) { calls.locks.push(id); await state.withReadLock?.(); return read(); },
    settingsChanged() { calls.settings.push(structuredClone(config.mediaRetention)); },
    setQqMaintenance(value: boolean) { calls.maintenance.push(value); },
  };
  const coordinator = { config, store, qq: { getStatus: () => ({ connectionCount: 1, pendingRequests: 0 }) }, desktop: {}, getStatus: () => ({ blockers: [] }), pump: async () => {}, setQqLoginMaintenance: () => {} } as unknown as Coordinator;
  const server = managementServer(config, coordinator, { available: () => false, logout: async () => {} }, { available: () => false, refresh: async () => {} }, { readStoredImage: async metadata => { calls.reads.push(metadata); return imageBytes; } }, cache as unknown as MediaMaintenance);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  config.port = (server.address() as { port: number }).port;
  saveConfig(config);
  const base = `http://127.0.0.1:${config.port}`;
  const headers = { Authorization: `Bearer ${config.adminToken}`, 'Content-Type': 'application/json' };
  const post = (path: string, body: unknown = {}) => fetch(base + '/api/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { config, store, task, calls, state, plan, run, base, headers, post,
    async close() { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); store.close(); },
  };
}

test('cache endpoints retain Bearer, local Host and same-Origin requirements before invoking maintenance', async t => {
  const f = await fixture(); t.after(() => f.close());
  for (const [path, method, body] of [
    ['/api/media-cache', 'GET', undefined],
    ['/api/media-cache/preview', 'POST', { mode: 'all' }],
    ['/api/media-cache/cleanup', 'POST', { planId }],
  ] as const) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    assert.equal((await fetch(f.base + path, { method, headers: { 'Content-Type': 'application/json' }, body: payload })).status, 401, path);
    assert.equal((await fetch(f.base + path, { method, headers: { ...f.headers, Origin: 'https://untrusted.invalid' }, body: payload })).status, 403, path);
    const invalidHost = await new Promise<number | undefined>((done, reject) => {
      const request = httpRequest(f.base + path, { method, headers: { ...f.headers, Host: 'untrusted.invalid' } }, response => { response.resume(); done(response.statusCode); });
      request.on('error', reject); request.end(payload);
    });
    assert.equal(invalidHost, 403, path);
  }
  assert.equal(f.calls.status, 0); assert.deepEqual(f.calls.preview, []); assert.deepEqual(f.calls.cleanup, []);
});

test('cache API exposes statistics and separates read-only preview from explicit reviewed cleanup', async t => {
  const f = await fixture(); t.after(() => f.close());
  const status = await fetch(f.base + '/api/media-cache', { headers: f.headers });
  assert.equal(status.status, 200); assert.equal(status.headers.get('cache-control'), 'no-store');
  const stats = await status.json() as any;
  assert.equal(stats.bytes, 1024); assert.equal(stats.qqFileCount, 1); assert.equal(stats.protectedTaskCount, 1);
  assert.equal((await f.post('media-cache/preview', { mode: 'expired' })).status, 200);
  assert.deepEqual(f.calls.preview, ['expired']); assert.deepEqual(f.calls.cleanup, [], 'preview must not delete');
  assert.equal(f.store.get(f.task.id)?.media_cleaned_at, null);
  const cleanup = await f.post('media-cache/cleanup', { planId });
  assert.equal(cleanup.status, 200); assert.deepEqual(await cleanup.json(), f.run);
  assert.deepEqual(f.calls.cleanup, [planId]); assert.equal(f.calls.reads.length, 0);
  assert.equal((await f.post('media-cache/cleanup', { planId })).status, 400, 'consumed plan error must be returned without automatic re-preview');
  assert.deepEqual(f.calls.preview, ['expired']);
});

test('cache routes reject query parameters, extra fields, arbitrary paths and non-string modes before service calls', async t => {
  const f = await fixture(); t.after(() => f.close());
  assert.equal((await fetch(f.base + '/api/media-cache?path=C%3A%5Cprivate', { headers: f.headers })).status, 400);
  for (const [path, input] of [
    ['media-cache/preview?mode=all', { mode: 'all' }],
    ['media-cache/cleanup?planId=' + planId, { planId }],
    ['media-cache/preview', { mode: 'all', path: 'C:\\private' }],
    ['media-cache/preview', { mode: 'expired', rootDir: temporaryData }],
    ['media-cache/preview', { mode: ['all'] }],
    ['media-cache/preview', { mode: { toString: 'all' } }],
    ['media-cache/preview', { mode: true }],
    ['media-cache/preview', { mode: null }],
    ['media-cache/preview', {}],
    ['media-cache/cleanup', { planId, path: temporaryData }],
    ['media-cache/cleanup', { planId, taskIds: [f.task.id] }],
    ['media-cache/cleanup', { planId: temporaryData }],
    ['media-cache/cleanup', { planId: ['12345678-1234-1234-1234-123456789abc'] }],
    ['media-cache/cleanup', { planId: '-'.repeat(36) }],
    ['media-cache/cleanup', {}],
    ['media-cache/preview', []],
    ['media-cache/cleanup', null],
  ] as const) assert.equal((await f.post(path, input)).status, 400, path + ' ' + JSON.stringify(input));
  for (const path of ['media-cache/preview/extra', 'media-cache/cleanup/../../private', 'media-cache/arbitrary-file']) {
    assert.equal((await f.post(path, { path: temporaryData })).status, 404, path);
  }
  assert.equal((await fetch(f.base + '/api/media-cache/preview', { headers: f.headers })).status, 404);
  assert.equal((await fetch(f.base + '/api/media-cache/cleanup', { method: 'DELETE', headers: f.headers })).status, 404);
  assert.equal((await fetch(f.base + '/api/media-cache/preview', { method: 'POST', headers: { ...f.headers, 'Content-Type': 'text/plain' }, body: '{"mode":"all"}' })).status, 400);
  assert.equal(f.calls.status, 0); assert.deepEqual(f.calls.preview, []); assert.deepEqual(f.calls.cleanup, []);
});

test('retention settings are strict, persisted atomically, and notify maintenance only after a successful save', async t => {
  const f = await fixture(); t.after(() => f.close());
  const initialStatus = await (await fetch(f.base + '/api/status', { headers: f.headers })).json() as any;
  assert.deepEqual(initialStatus.config.mediaRetention, { enabled: false, days: 30 });
  const before = readFileSync(configPath, 'utf8');
  for (const invalid of [null, [], true, {}, { enabled: true }, { days: 30 }, { enabled: 'true', days: 30 }, { enabled: 1, days: 30 }, { enabled: false, days: '30' }, { enabled: false, days: null }, { enabled: true, days: 0 }, { enabled: true, days: 3651 }, { enabled: true, days: 1.5 }, { enabled: false, days: 30, path: temporaryData }]) {
    const response = await f.post('settings', { persona: 'must not partially save', mediaRetention: invalid });
    assert.equal(response.status, 400, JSON.stringify(invalid));
    assert.equal(readFileSync(configPath, 'utf8'), before, 'invalid settings must not alter persisted config');
    assert.equal(f.config.persona, undefined); assert.equal(f.config.mediaRetention, undefined);
  }
  assert.deepEqual(f.calls.settings, []);
  for (const settings of [{ enabled: true, days: 1 }, { enabled: false, days: 3650 }]) {
    assert.equal((await f.post('settings', { mediaRetention: settings })).status, 200);
    assert.deepEqual(f.config.mediaRetention, settings);
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).mediaRetention, settings);
    assert.deepEqual(f.calls.settings.at(-1), settings, 'notification must observe the saved setting');
  }
  assert.equal(f.calls.settings.length, 2);
  assert.equal((await f.post('settings', { replyOnReceipt: false })).status, 200);
  assert.equal(f.calls.settings.length, 2, 'unrelated changes should not invalidate cleanup plans');
});

test('already cleaned task images return 410 without acquiring a read lock or reading files', async t => {
  const f = await fixture(); t.after(() => f.close());
  assert.equal(f.store.markMediaCleaned(f.task.id, 1700000000000), true);
  for (const kind of ['input', 'output']) {
    const response = await fetch(f.base + `/api/tasks/${f.task.id}/images/${kind}/0`, { headers: f.headers });
    assert.equal(response.status, 410);
    const text = await response.text(); assert.match(text, /图片缓存已清理/); assert.doesNotMatch(text, /never-read|agy-media-cleanup-server/);
  }
  assert.deepEqual(f.calls.locks, []); assert.deepEqual(f.calls.reads, []);
  const status = await (await fetch(f.base + '/api/status', { headers: f.headers })).json() as any;
  assert.equal(status.tasks[0].media_cleaned_at, 1700000000000);
  assert.equal(status.tasks[0].prompt, 'Anonymous image fixture'); assert.equal(status.tasks[0].result, 'Fixture reply');
});

test('task image rechecks cleanup status after waiting for the media read lock', async t => {
  const f = await fixture(); t.after(() => f.close());
  const entered = deferred(), release = deferred();
  f.state.withReadLock = async () => { entered.resolve(); await release.promise; };
  const request = fetch(f.base + `/api/tasks/${f.task.id}/images/input/0`, { headers: f.headers });
  try {
    await entered.promise;
    assert.deepEqual(f.calls.locks, [f.task.id]); assert.equal(f.calls.reads.length, 0);
    assert.equal(f.store.markMediaCleaned(f.task.id, 1700000000001), true);
    release.resolve();
    const response = await request;
    assert.equal(response.status, 410); assert.match(await response.text(), /图片缓存已清理/);
    assert.equal(f.calls.reads.length, 0, 'a task deleted while waiting must not reach the file reader');
  } finally { release.resolve(); }
});

test('uncleaned task images still use the read lock and return only the registered task image', async t => {
  const f = await fixture(); t.after(() => f.close());
  const response = await fetch(f.base + `/api/tasks/${f.task.id}/images/input/0`, { headers: f.headers });
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), imageBytes);
  assert.deepEqual(f.calls.locks, [f.task.id]); assert.deepEqual(f.calls.reads, [image]);
});
