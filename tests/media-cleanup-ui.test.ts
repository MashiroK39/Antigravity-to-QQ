import {dashboardHtml} from './dashboard-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { taskHistoryFixture } from './task-history-fixture.js';

const html = dashboardHtml();
type Request = { url: string; method: string; body?: any; signal?: AbortSignal };
type Reply = { ok: boolean; json?: () => Promise<any>; blob?: () => Promise<Blob> };
function json(value: unknown, ok = true): Reply { return { ok, json: async () => structuredClone(value) }; }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function eventually(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 1500;
  while (!predicate()) { if (Date.now() >= deadline) assert.fail(message); await delay(2); }
}
const imageTask = () => ({
  id: 'cleanup-fixture', created_at: 1700000000000, source: 'local', status: 'completed',
  prompt: 'Anonymous image fixture', result: 'A green square.', deliveries: [], media_cleaned_at: null,
  inputImageCount: 1, attachments: [{ name: 'fixture.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: 3 }],
});
function dashboard(options: { handle?: (request: Request) => Reply | Promise<Reply> | undefined; tasks?: any[]; retention?: { enabled: boolean; days: number }; running?: boolean; confirm?: boolean } = {}) {
  const status: any = { config: { enabled: false, allowedUserIds: [], allowedGroupIds: [], endpoints: [], ...(options.retention ? { mediaRetention: options.retention } : {}) }, qq: { connectionCount: 1 }, bridge: { blockers: [] }, tasks: options.tasks || [] };
  const stats: any = { bytes: 2 * 1024 * 1024, bridgeBytes: 1024 * 1024, qqBytes: 1024 * 1024, fileCount: 5, qqFileCount: 2, protectedQqFiles: 1, taskCount: 2, protectedTaskCount: 1, unmanagedDirectories: 3, skippedDirectories: 1, running: options.running || false };
  const plan = { planId: 'fixture-plan', taskCount: 2, fileCount: 5, bridgeFileCount: 3, qqFileCount: 2, bytes: 2 * 1024 * 1024, protectedTaskCount: 1, days: 30, expiresAt: Date.now() + 60000 };
  const result = { at: 1700000000100, automatic: false, deletedTasks: 2, deletedFiles: 5, deletedQqFiles: 2, skippedQqFiles: 1, freedBytes: 2 * 1024 * 1024, skippedTasks: 1, errors: [] };
  const requests: Request[] = [], confirms: string[] = [], revoked: string[] = [];
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:18300/#token=fixture-token', runScripts: 'dangerously',
    beforeParse(window) {
      window.confirm = message => { confirms.push(String(message)); return options.confirm ?? true; };
      window.URL.createObjectURL = () => 'blob:http://127.0.0.1:18300/fixture-image';
      window.URL.revokeObjectURL = url => { revoked.push(url); };
      (window as any).fetch = async (url: string, init: RequestInit = {}) => {
        const request = { url: String(url), method: init.method || 'GET', body: init.body === undefined ? undefined : JSON.parse(String(init.body)), signal: init.signal || undefined };
        requests.push(request);
        const override = options.handle?.(request); if (override !== undefined) return await override;
        if (url === '/api/status/summary') return json(status);
        if (url.startsWith('/api/tasks?')) return json(taskHistoryFixture(url,status.tasks));
        if (url === '/api/media-cache') return json(stats);
        if (url === '/api/settings') { status.config.mediaRetention = request.body.mediaRetention; return json({ ok: true }); }
        if (url === '/api/media-cache/preview') return json(plan);
        if (url === '/api/media-cache/cleanup') {
          stats.lastRun = result; stats.bytes = 0; stats.bridgeBytes = 0; stats.qqBytes = 0; stats.taskCount = 0; stats.fileCount = 0; stats.qqFileCount = 0;
          for (const task of status.tasks) task.media_cleaned_at = result.at;
          return json(result);
        }
        if (url.startsWith('/api/tasks/') && url.includes('/images/')) return { ok: true, blob: async () => new window.Blob(['abc'], { type: 'image/png' }) };
        throw Error('Unexpected fixture request: ' + url);
      };
    },
  });
  const element = <T extends HTMLElement = HTMLElement>(id: string) => dom.window.document.getElementById(id) as T;
  const input = (id: string) => element<HTMLInputElement>(id);
  const button = (id: string) => element<HTMLButtonElement>(id);
  const calls = (path: string) => requests.filter(request => request.url === '/api/' + path);
  const ready = () => eventually(() => element('media-cache-summary').textContent!.includes('总占用'), 'initial cache statistics should load');
  return { dom, status, stats, plan, result, requests, confirms, revoked, element, input, button, calls, ready };
}

test('cache settings default off for 30 days and preserve unsaved changes across status polling', async () => {
  const h = dashboard();
  try {
    await h.ready();
    assert.equal(h.input('media-retention-enabled').checked, false);
    assert.equal(h.input('media-retention-days').value, '30');
    assert.match(h.element('media-cache').textContent!, /data\/media\//);
    assert.match(h.element('media-cache').textContent!, /本项目隔离 QQ 的原始图片缓存.*不涉及日常 QQ、数据库、登录数据或二维码/);
    assert.match(h.element('media-cache-summary').textContent!, /2\.0 MiB.*5 个文件.*桥接归档 1\.0 MiB.*隔离 QQ 原始图片 1\.0 MiB.*保护 1 个.*2 个有缓存的桥接任务.*1 个受保护任务.*3 个其他目录.*1 个跳过目录/);
    h.input('media-retention-enabled').checked = true;
    h.input('media-retention-enabled').dispatchEvent(new h.dom.window.Event('change'));
    h.input('media-retention-days').value = '45';
    h.input('media-retention-days').dispatchEvent(new h.dom.window.Event('input'));
    h.status.config.mediaRetention = { enabled: false, days: 60 };
    await h.dom.window.eval('__dashboard.refresh()');
    assert.equal(h.input('media-retention-enabled').checked, true);
    assert.equal(h.input('media-retention-days').value, '45');
    assert.match(h.element('media-retention-saved').textContent!, /尚未保存/);
    h.button('save-media-retention').click();
    await eventually(() => h.calls('settings').length === 1 && !h.button('save-media-retention').disabled, 'settings save should finish');
    assert.deepEqual(h.calls('settings')[0].body, { mediaRetention: { enabled: true, days: 45 } });
    assert.doesNotMatch(h.element('media-retention-saved').textContent!, /尚未保存/);
    h.status.config.mediaRetention = { enabled: false, days: 90 };
    await h.dom.window.eval('__dashboard.refresh()');
    assert.equal(h.input('media-retention-days').value, '90', 'saved controls can track later server changes');
  } finally { h.dom.window.close(); }
});

test('cache retention rejects noninteger or out-of-range days before posting settings', async () => {
  const h = dashboard();
  try {
    await h.ready();
    for (const value of ['', '0', '-1', '1.5', '3651']) {
      h.input('media-retention-days').value = value;
      h.button('save-media-retention').click();
      assert.match(h.element('notice').textContent!, /1–3650 的整数/);
    }
    assert.equal(h.calls('settings').length, 0);
    h.input('media-retention-days').value = '3650';
    h.button('save-media-retention').click();
    await eventually(() => h.calls('settings').length === 1, 'upper bound should be accepted');
    assert.equal(h.calls('settings')[0].body.mediaRetention.days, 3650);
  } finally { h.dom.window.close(); }
});

test('failed cache settings save preserves the draft and restores the controls', async () => {
  const h = dashboard({ handle: request => request.url === '/api/settings' ? json({ error: 'fixture save refused' }, false) : undefined });
  try {
    await h.ready();
    h.input('media-retention-days').value = '120';
    h.input('media-retention-days').dispatchEvent(new h.dom.window.Event('input'));
    h.button('save-media-retention').click();
    await eventually(() => h.element('notice').textContent!.includes('fixture save refused'), 'failure should be visible');
    assert.equal(h.button('save-media-retention').disabled, false);
    await h.dom.window.eval('__dashboard.refresh()');
    assert.equal(h.input('media-retention-days').value, '120');
    assert.match(h.element('media-retention-saved').textContent!, /尚未保存/);
  } finally { h.dom.window.close(); }
});

test('cancelled cleanup previews counts and scope without submitting a deletion', async () => {
  const h = dashboard({ confirm: false });
  try {
    await h.ready();
    h.button('cleanup-media-all').click();
    await eventually(() => h.element('media-cache-state').textContent!.includes('已取消'), 'cancel should be shown');
    assert.deepEqual(h.calls('media-cache/preview')[0].body, { mode: 'all' });
    assert.equal(h.calls('media-cache/cleanup').length, 0);
    assert.equal(h.confirms.length, 1);
    assert.match(h.confirms[0], /清空可清理缓存.*\n桥接图片归档：2 个任务，3 个文件。\n隔离 QQ 原始图片：2 个文件。\n共删除 5 个文件，占用 2\.0 MiB/);
    assert.match(h.confirms[0], /受保护任务 1 个.*跳过/);
    assert.match(h.confirms[0], /最近 1 小时及未结束任务引用的 QQ 原始图片也会保留/);
    assert.match(h.confirms[0], /无法再预览.*日常 QQ、数据库、登录数据与二维码保留/);
    assert.equal(h.button('cleanup-media-all').disabled, false);
  } finally { h.dom.window.close(); }
});

test('expired cleanup uses preview retention days and serializes preview and cleanup requests', async () => {
  const pendingPreview = deferred<Reply>(), pendingCleanup = deferred<Reply>();
  const h = dashboard({ handle: request => request.url === '/api/media-cache/preview' ? pendingPreview.promise : request.url === '/api/media-cache/cleanup' ? pendingCleanup.promise : undefined });
  try {
    await h.ready();
    h.input('media-retention-days').value = '7';
    h.input('media-retention-days').dispatchEvent(new h.dom.window.Event('input'));
    h.button('cleanup-media-expired').click();
    await h.dom.window.eval("__dashboard.media.cleanupMedia('all')");
    assert.equal(h.calls('media-cache/preview').length, 1);
    assert.equal(h.button('cleanup-media-all').disabled, true);
    assert.equal(h.button('save-media-retention').disabled, true);
    pendingPreview.resolve(json(h.plan));
    await eventually(() => h.calls('media-cache/cleanup').length === 1, 'confirmed preview should submit once');
    assert.match(h.confirms[0], /保留天数：30 天/);
    assert.deepEqual(h.calls('media-cache/preview')[0].body, { mode: 'expired' });
    assert.deepEqual(h.calls('media-cache/cleanup')[0].body, { planId: 'fixture-plan' });
    await h.dom.window.eval("__dashboard.media.cleanupMedia('expired')");
    assert.equal(h.calls('media-cache/cleanup').length, 1);
    assert.equal(h.button('refresh-media-cache').disabled, true);
    pendingCleanup.resolve(json(h.result));
    await eventually(() => !h.button('cleanup-media-all').disabled, 'cleanup should restore buttons');
    assert.ok(h.calls('status/summary').length >= 2, 'cleanup must refresh global controls');
    assert.ok(h.requests.filter(request=>request.url.startsWith('/api/tasks?')).length>=2, 'cleanup must refresh task records');
    assert.ok(h.calls('media-cache').length >= 2, 'cleanup must refresh storage statistics');
    assert.equal(h.input('media-retention-days').value, '7', 'manual cleanup must preserve an unsaved retention draft');
  } finally { pendingPreview.resolve(json(h.plan)); pendingCleanup.resolve(json(h.result)); h.dom.window.close(); }
});

test('successful cleanup revokes displayed images and marks task previews unavailable', async () => {
  const h = dashboard({ tasks: [imageTask()] });
  try {
    await h.ready();
    await h.dom.window.eval("__dashboard.history.loadTaskImages('cleanup-fixture','input')");
    assert.equal(h.dom.window.document.querySelectorAll('#tasks img').length, 1);
    h.button('cleanup-media-all').click();
    await eventually(() => h.element('media-cache-last-run').textContent!.includes('释放 2.0 MiB') && !h.button('cleanup-media-all').disabled, 'completed result should render');
    assert.deepEqual(h.revoked, ['blob:http://127.0.0.1:18300/fixture-image']);
    assert.match(h.element('tasks').textContent!, /图片缓存已清理/);
    assert.equal(h.dom.window.document.querySelectorAll('#tasks img, #tasks .task-images button').length, 0);
    assert.match(h.element('tasks').textContent!, /Anonymous image fixture.*A green square/s, 'text history stays visible');
    assert.match(h.element('media-cache-summary').textContent!, /总占用 0 B/);
    const before = h.requests.length;
    await h.dom.window.eval("__dashboard.history.loadTaskImages('cleanup-fixture','input')");
    assert.equal(h.requests.length, before, 'marked tasks must not request old images');
  } finally { h.dom.window.close(); }
});

test('cleanup marker arriving during image download aborts it and never exposes a stale blob', async () => {
  const pendingImage = deferred<Reply>();
  const h = dashboard({ tasks: [imageTask()], handle: request => request.url.includes('/images/') ? pendingImage.promise : undefined });
  try {
    await h.ready();
    const loading = h.dom.window.eval("__dashboard.history.loadTaskImages('cleanup-fixture','input')");
    await eventually(() => h.requests.some(request => request.url.includes('/images/')), 'preview should start');
    const request = h.requests.find(request => request.url.includes('/images/'))!;
    h.status.tasks[0].media_cleaned_at = 1700000000100;
    await h.dom.window.eval('__dashboard.refresh()');
    assert.equal(request.signal?.aborted, true);
    pendingImage.resolve({ ok: true, blob: async () => new h.dom.window.Blob(['abc'], { type: 'image/png' }) as unknown as Blob });
    await loading;
    assert.equal(h.dom.window.document.querySelectorAll('#tasks img').length, 0);
    assert.match(h.element('tasks').textContent!, /图片缓存已清理/);
  } finally { h.dom.window.close(); }
});

test('empty preview does not confirm or clean and a failed preview restores action buttons', async () => {
  let fail = false;
  const h = dashboard({ handle: request => request.url === '/api/media-cache/preview' ? (fail ? json({ error: 'fixture preview refused' }, false) : json({ planId: 'empty', taskCount: 0, fileCount: 0, bytes: 0, protectedTaskCount: 3, days: 30 })) : undefined });
  try {
    await h.ready();
    h.button('cleanup-media-expired').click();
    await eventually(() => h.element('media-cache-state').textContent!.includes('没有符合条件'), 'empty plan should be explained');
    assert.equal(h.confirms.length, 0);
    assert.equal(h.calls('media-cache/cleanup').length, 0);
    fail = true;
    h.button('cleanup-media-all').click();
    await eventually(() => h.element('media-cache-state').textContent!.includes('fixture preview refused'), 'preview error should be shown');
    assert.equal(h.button('cleanup-media-all').disabled, false);
    assert.equal(h.calls('media-cache/cleanup').length, 0);
  } finally { h.dom.window.close(); }
});

test('failed cleanup is not retried and leaves controls available for a new reviewed plan', async () => {
  const h = dashboard({ handle: request => request.url === '/api/media-cache/cleanup' ? json({ error: 'Plan expired; preview again' }, false) : undefined });
  try {
    await h.ready();
    h.button('cleanup-media-all').click();
    await eventually(() => h.element('media-cache-state').textContent!.includes('Plan expired'), 'cleanup failure should be shown');
    assert.equal(h.calls('media-cache/cleanup').length, 1);
    assert.equal(h.calls('media-cache/preview').length, 1);
    assert.equal(h.button('cleanup-media-all').disabled, false);
    assert.doesNotMatch(h.element('media-cache-state').textContent!, /清理完成/);
  } finally { h.dom.window.close(); }
});

test('QQ-only cache preview can be confirmed when no bridge tasks are eligible', async () => {
  const h = dashboard();
  try {
    await h.ready();
    h.plan.taskCount = 0; h.plan.bridgeFileCount = 0; h.plan.qqFileCount = 2; h.plan.fileCount = 2;
    h.result.deletedTasks = 0; h.result.deletedFiles = 2;
    h.button('cleanup-media-all').click();
    await eventually(() => h.calls('media-cache/cleanup').length === 1 && !h.button('cleanup-media-all').disabled, 'QQ-only plan should be cleaned');
    assert.match(h.confirms[0], /桥接图片归档：0 个任务，0 个文件/);
    assert.match(h.confirms[0], /隔离 QQ 原始图片：2 个文件/);
    assert.match(h.element('media-cache-state').textContent!, /0 个桥接任务及 2 个隔离 QQ 原始图片文件/);
  } finally { h.dom.window.close(); }
});

test('automatic cleanup running state blocks mutation until refreshed, and shows the last automatic result', async () => {
  const h = dashboard({ running: true, retention: { enabled: true, days: 14 } });
  try {
    await h.ready();
    assert.equal(h.input('media-retention-enabled').checked, true);
    assert.equal(h.input('media-retention-days').value, '14');
    assert.equal(h.button('cleanup-media-expired').disabled, true);
    assert.equal(h.button('save-media-retention').disabled, true);
    assert.equal(h.button('refresh-media-cache').disabled, false);
    await h.dom.window.eval("__dashboard.media.cleanupMedia('all')");
    assert.equal(h.calls('media-cache/preview').length, 0);
    h.stats.running = false;
    h.stats.lastRun = { ...h.result, automatic: true, errors: ['fixture task was skipped'] };
    h.button('refresh-media-cache').click();
    await eventually(() => !h.button('cleanup-media-all').disabled, 'refresh should release controls after automatic cleanup');
    assert.match(h.element('media-cache-last-run').textContent!, /上次自动清理.*错误 1 项/);
  } finally { h.dom.window.close(); }
});
