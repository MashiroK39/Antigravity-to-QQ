import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';
import type { DesktopImage, IncomingImage, TaskStatus } from '../src/types.js';
import { Store } from '../src/store.js';
import { managementServer } from '../src/server.js';
import { parseTaskHistoryQuery } from '../src/task-history.js';
import {approvalFromSpec} from '../src/approvals.js';

async function fixture() {
  const config: Config = { port: 0, onebotPort: 18301, adminToken: 'history-admin-secret', onebotToken: 'history-onebot-secret', allowedUserIds: [], allowedGroupIds: [], enabled: false, endpoints: [], timeoutMs: 10000 };
  const store = new Store(':memory:');
  const coordinator = { store, qq: { getStatus: () => ({ connectionCount: 0, pendingRequests: 0, selfIds: [] }) }, desktop: {}, getStatus: () => ({ blockers: [] }) } as unknown as Coordinator;
  const server = managementServer(config, coordinator, { available: () => false, logout: async () => {} }, { available: () => false, refresh: async () => {} }, { readStoredImage: async () => { throw new Error('History must not read image files'); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  config.port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${config.port}`, headers = { Authorization: `Bearer ${config.adminToken}` };
  let sequence = 0;
  function enqueueAt(timestamp: number | string, status: TaskStatus = 'completed', images: IncomingImage[] = []) {
    const previous = Date.now;
    Date.now = () => typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp;
    try {
      const task = store.enqueue({ selfId: '12345', kind: 'private', userId: '54321', messageId: String(++sequence), text: `Task ${sequence}`, segments: [], images })!;
      store.update(task.id, status, status === 'completed' ? `Reply ${sequence}` : undefined);
      return store.get(task.id)!;
    } finally { Date.now = previous; }
  }
  async function query(path = '/api/tasks') {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  return { config, store, base, headers, enqueueAt, query, close: async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); store.close(); } };
}

test('default history day rolls over at Beijing midnight and completed tasks stay on their creation day', async t => {
  const f = await fixture();
  try {
    const before = f.enqueueAt('2026-11-15T15:59:59.999Z');
    const start = f.enqueueAt('2026-11-15T16:00:00.000Z');
    const last = f.enqueueAt('2026-11-16T15:59:59.999Z');
    f.enqueueAt('2026-11-16T16:00:00.000Z');
    let clock = Date.parse('2026-11-15T15:59:59.999Z');
    t.mock.method(Date, 'now', () => clock);
    const previous = await f.query();
    assert.equal(previous.date, '2026-11-15'); assert.deepEqual(previous.tasks.map((task: { id: string }) => task.id), [before.id]);
    clock++;
    f.store.update(before.id, 'completed', 'Finished after Beijing midnight');
    const today = await f.query();
    assert.equal(today.date, '2026-11-16'); assert.equal(today.timeZone, 'Asia/Shanghai');
    assert.equal(today.page, 1); assert.equal(today.pageSize, 50); assert.equal(today.total, 2); assert.equal(today.totalPages, 1);
    assert.deepEqual(today.tasks.map((task: { id: string }) => task.id), [last.id, start.id]);
    const historical = await f.query('/api/tasks?date=2026-11-15');
    assert.equal(historical.tasks[0].id, before.id); assert.equal(historical.tasks[0].result, 'Finished after Beijing midnight');
    assert.ok(historical.tasks[0].updated_at >= start.created_at);
  } finally { await f.close(); }
});

test('leap days use a half-open Beijing day and the supported date endpoints remain valid', async () => {
  const f = await fixture();
  try {
    f.enqueueAt('2024-02-28T15:59:59.999Z');
    const first = f.enqueueAt('2024-02-28T16:00:00.000Z');
    const last = f.enqueueAt('2024-02-29T15:59:59.999Z');
    f.enqueueAt('2024-02-29T16:00:00.000Z');
    const leap = await f.query('/api/tasks?date=2024-02-29');
    assert.deepEqual(leap.tasks.map((task: { id: string }) => task.id), [last.id, first.id]);
    for (const date of ['2000-01-01', '2000-02-29', '2400-02-29', '9999-12-31']) {
      const range = parseTaskHistoryQuery(new URLSearchParams({ date }));
      assert.equal(range.endExclusive - range.startInclusive, 86400000);
      assert.equal(new Date(range.startInclusive + 8 * 3600000).toISOString().slice(0, 10), date);
      const page = await f.query('/api/tasks?date=' + date); assert.equal(page.date, date); assert.equal(page.totalPages, 1);
    }
  } finally { await f.close(); }
});

test('history rejects malformed, impossible, duplicate or unknown date and page parameters', async () => {
  const f = await fixture();
  try {
    const queries = [
      'date=', 'date=1999-12-31', 'date=0000-01-01', 'date=10000-01-01', 'date=2023-02-29', 'date=2100-02-29',
      'date=2024-02-30', 'date=2024-13-01', 'date=2024-00-01', 'date=2024-01-00', 'date=2024-1-01', 'date=2024-01-1',
      'date=2024-01-01T00%3A00%3A00Z', 'date=%202024-01-01', 'date=2024-01-01%20',
      'page=', 'page=0', 'page=-1', 'page=01', 'page=1.0', 'page=1e3', 'page=%2B1', 'page=Infinity', 'page=1000001', 'page=9007199254740993',
      'date=2024-01-01&date=2024-01-01', 'date=2024-01-01&%64ate=2024-01-02', 'page=1&page=1',
      'limit=100', 'pageSize=100', 'Date=2024-01-01', 'date=2024-01-01&unexpected=true', '=value',
    ];
    for (const query of queries) {
      const response = await fetch(f.base + '/api/tasks?' + query, { headers: f.headers });
      assert.equal(response.status, 400, query); assert.equal(typeof (await response.json()).error, 'string', query);
    }
  } finally { await f.close(); }
});

test('history queries every stored task with stable timestamp and rowid pagination beyond the latest fifty', async () => {
  const f = await fixture();
  try {
    const old = Array.from({ length: 125 }, () => f.enqueueAt('2026-10-01T00:00:00.000Z'));
    const later = f.enqueueAt('2026-10-01T00:00:00.001Z');
    for (let i = 0; i < 60; i++) f.enqueueAt('2026-11-01T00:00:00.000Z');
    const expected = [later.id, ...old.map(task => task.id).reverse()];
    for (let page = 1; page <= 4; page++) {
      const history = await f.query('/api/tasks?date=2026-10-01&page=' + page);
      assert.equal(history.page, page); assert.equal(history.total, 126); assert.equal(history.totalPages, 3); assert.equal(history.pageSize, 50);
      assert.deepEqual(history.tasks.map((task: { id: string }) => task.id), expected.slice((page - 1) * 50, page * 50));
    }
    const empty = await f.query('/api/tasks?date=2026-09-30&page=1000000');
    assert.equal(empty.page, 1000000); assert.equal(empty.total, 0); assert.equal(empty.totalPages, 1); assert.deepEqual(empty.tasks, []);
    const legacy = await f.query('/api/status'); assert.equal(legacy.tasks.length, 50);
    assert.ok(legacy.tasks.every((task: { created_at: number }) => task.created_at === Date.parse('2026-11-01T00:00:00.000Z')));
  } finally { await f.close(); }
});

test('history and legacy status share image and delivery metadata without exposing cached paths, signed URLs or internal prompts', async () => {
  const f = await fixture();
  try {
    const task = f.enqueueAt('2026-11-16T00:00:00Z', 'completed', [{ file: 'private-qq-file', url: 'https://qq.invalid/?signed-secret=1' }]);
    const image: DesktopImage = { path: 'C:\\private-cache\\secret-image.png', name: 'incoming-1.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: 100 };
    f.store.setAttachments(task.id, [image]); f.store.setResultImages(task.id, [{ ...image, name: 'outgoing-1.png' }]);
    f.store.setSubmittedPrompt(task.id, 'Private prompt C:\\private-generated-folder');
    const imageDelivery = f.store.beginImageDelivery(task.id, 1, image)!; f.store.deliveryDone(imageDelivery, 'receipt-image');
    const textDelivery = f.store.beginDelivery(task.id, 0, 'Reply')!; f.store.deliveryDone(textDelivery, 'receipt-text');
    const response = await fetch(f.base + '/api/tasks?date=2026-11-16', { headers: f.headers });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    assert.doesNotMatch(text, /private-qq-file|signed-secret|private-cache|private-generated-folder|input_images|submitted_prompt|history-admin-secret|history-onebot-secret/);
    const item = JSON.parse(text).tasks[0], legacy = await f.query('/api/status');
    assert.deepEqual(item, legacy.tasks[0]); assert.equal(item.inputImageCount, 1);
    assert.deepEqual(item.attachments, [{ name: image.name, mimeType: image.mimeType, sha256: image.sha256, size: image.size }]);
    assert.equal(item.deliveries.length, 2); assert.equal(item.deliveries[0].message_id, 'receipt-text');
    assert.deepEqual(item.deliveries[1].image, item.attachments[0]); assert.equal('path' in item.result_images[0], false);
  } finally { await f.close(); }
});

test('global unfinished flag includes old hidden tasks and sending deliveries regardless of the selected date', async () => {
  const f = await fixture();
  try {
    const old = f.enqueueAt('2020-01-01T00:00:00Z', 'queued');
    for (let i = 0; i < 60; i++) f.enqueueAt('2026-11-16T00:00:00Z');
    const selected = await f.query('/api/tasks?date=2026-11-16'); assert.equal(selected.total, 60);
    assert.ok(selected.tasks.every((task: { id: string }) => task.id !== old.id));
    for (const status of ['queued', 'running', 'waiting', 'uncertain'] as TaskStatus[]) {
      f.store.update(old.id, status);
      const global = await f.query('/api/status'); assert.equal(global.bridge.hasUnfinishedTasks, true, status);
      assert.ok(global.tasks.every((task: { id: string }) => task.id !== old.id));
    }
    for (const status of ['completed', 'failed', 'cancelled'] as TaskStatus[]) {
      f.store.update(old.id, status); assert.equal((await f.query('/api/status')).bridge.hasUnfinishedTasks, false, status);
    }
    const delivery = f.store.beginDelivery(old.id, 0, 'Still sending')!;
    assert.equal((await f.query('/api/status')).bridge.hasUnfinishedTasks, true);
    f.store.deliveryDone(delivery, 'receipt'); assert.equal((await f.query('/api/status')).bridge.hasUnfinishedTasks, false);
    const empty = await f.query('/api/tasks?date=2010-01-01'); assert.equal(empty.total, 0);
    f.store.update(old.id, 'queued'); assert.equal((await f.query('/api/status')).bridge.hasUnfinishedTasks, true);
  } finally { await f.close(); }
});

test('history requires the existing Bearer authentication, local Host and same-origin protections', async () => {
  const f = await fixture();
  try {
    assert.equal((await fetch(f.base + '/api/tasks')).status, 401);
    assert.equal((await fetch(f.base + '/api/tasks', { headers: { ...f.headers, Origin: 'https://attacker.invalid' } })).status, 403);
    const wrongHost = await new Promise<number | undefined>((done, reject) => {
      const request = httpRequest(f.base + '/api/tasks', { headers: { ...f.headers, Host: 'attacker.invalid' } }, response => { response.resume(); done(response.statusCode); });
      request.on('error', reject); request.end();
    });
    assert.equal(wrongHost, 403); assert.deepEqual((await f.query()).tasks, []);
  } finally { await f.close(); }
});


test('authenticated task history includes immutable command approval decisions and controller attribution',async()=>{
  const f=await fixture();
  try{
    const task=f.enqueueAt(Date.now(),'running');
    const binding={endpoint:'http://127.0.0.1:9222',targetId:'fixture',targetTitle:'Antigravity',conversationKey:'id:aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',conversationTitle:'Audit fixture'};
    f.store.ensureSession(task.route);f.store.bindSession(task.route,binding);
    const approval=approvalFromSpec('eeeeeeee-1111-2222-3333-ffffffffffff',2,{resource:{action:'command',target:'Get-Date'},persistSuggestionType:'PERSIST_SUGGESTION_TYPE_SUGGESTED',suggestedPersistPattern:'Get-Date',shellName:'powershell'},{})!;
    const saved=f.store.watchApprovals(task,binding,0,'Original prompt',[approval])[0];
    assert.ok(f.store.claimApprovalSubmit(saved.id,'54321',{allow:true,scope:'conversation'}));f.store.approvalOutcome(saved.id,'submitted');f.store.closeQuestionRun(task.id);f.store.update(task.id,'completed','Done');
    const history=await f.query();const entry=history.tasks.find((t:any)=>t.id===task.id);assert.ok(entry);
    assert.equal(entry.approvals[0].actorId,'54321');assert.equal(entry.approvals[0].decision.scope,'conversation');assert.equal(entry.approvals[0].outcome,'submitted');assert.equal(entry.approvals[0].status,'closed');assert.ok(entry.approvals[0].decidedAt);
    assert.equal(entry.approvals[0].approval.command,'Get-Date');assert.doesNotMatch(JSON.stringify(entry.approvals),/history-admin-secret|history-onebot-secret/);
    const denied=await fetch(f.base+'/api/tasks');assert.equal(denied.status,401);assert.doesNotMatch(await denied.text(),/Get-Date/);
  }finally{await f.close();}
});
