import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { taskHistoryFixture } from './task-history-fixture.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function eventually(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 2000;
  while (!predicate()) { if (Date.now() >= deadline) assert.fail(message); await delay(2); }
}
type Reply = { status: number; body: unknown };
function dashboard(options: { connected?: boolean; logoutAvailable?: boolean; decode?: () => Promise<void> } = {}) {
  const state = {
    config: { enabled: true, allowedUserIds: [], allowedGroupIds: [], endpoints: [] },
    qq: { connectionCount: options.connected === false ? 0 : 1, logoutAvailable: options.logoutAvailable ?? true, loggingOut: false },
    bridge: { activeTaskId: undefined as string | undefined, blockers: [] as string[] },
    tasks: [] as any[], sessions: [],
  };
  const requests: { url: string; method: string; body?: unknown }[] = [];
  const queuedStatuses: Promise<typeof state>[] = [];
  let poll!: () => Promise<void>;
  let confirmCalls = 0, decodeCalls = 0;
  let logoutHandler: () => Promise<Reply> = async () => ({ status: 200, body: { ok: true } });
  let refreshHandler: () => Promise<Reply> = async () => ({ status: 200, body: { ok: true } });
  const response = (status: number, body: unknown) => ({ ok: status < 400, statusText: String(status), json: async () => structuredClone(body) });
  const dom = new JSDOM(readFileSync('public/index.html', 'utf8'), {
    url: 'http://127.0.0.1:18300/#token=logout-ui-token', runScripts: 'dangerously',
    beforeParse(window) {
      window.setInterval = ((handler: () => Promise<void>) => { poll = handler; return 1; }) as any;
      window.confirm = () => { confirmCalls++; return false; };
      (window as any).fetch = async (url: string, init: any) => {
        assert.equal(init.headers.Authorization, 'Bearer logout-ui-token');
        requests.push({ url, method: init.method || 'GET', ...(init.body ? { body: JSON.parse(init.body) } : {}) });
        if (url === '/api/status') return response(200, queuedStatuses.length ? await queuedStatuses.shift()! : state);
        if (url.startsWith('/api/tasks?')) return response(200,taskHistoryFixture(url,state.tasks));
        if (url === '/api/qq/logout') { const result = await logoutHandler(); return response(result.status, result.body); }
        if (url === '/api/qq/refresh') {const result=await refreshHandler();return response(result.status,result.body);}
        if (url === '/api/qq/qr') return { ok: true, blob: async () => new window.Blob(['fake PNG'], { type: 'image/png' }) };
        throw new Error('Unexpected request: ' + url);
      };
      window.URL.createObjectURL = () => 'blob:http://127.0.0.1:18300/test-qr';
      window.URL.revokeObjectURL = () => {};
      window.HTMLImageElement.prototype.decode = async () => { decodeCalls++; await options.decode?.(); };
    },
  });
  const element = (id: string) => dom.window.document.getElementById(id)!;
  return {
    dom, state, requests, element,
    get logout() { return element('logout-qq') as HTMLButtonElement; },
    get show() { return element('show-qr') as HTMLButtonElement; },
    get renew() { return element('refresh-qr') as HTMLButtonElement; },
    get qrState() { return element('qr-state').textContent || ''; },
    get logoutState() { return element('qq-logout-state').textContent || ''; },
    get confirmCalls() { return confirmCalls; }, get decodeCalls() { return decodeCalls; },
    poll: () => poll(),
    queueStatus: (result: Promise<typeof state>) => queuedStatuses.push(result),
    setLogout: (handler: () => Promise<Reply>) => { logoutHandler = handler; },
    setRefresh: (handler: () => Promise<Reply>) => { refreshHandler = handler; },
  };
}

test('QR refresh failure hides the old image, retains a readable error and allows recovery without a false success', async () => {
  const page=dashboard({connected:false});
  try {
    await eventually(()=>page.element('qr').style.display==='block','Initial QR was not displayed');
    page.setRefresh(async()=>({status:400,body:{error:'QQ 接入端管理服务未启动，无法刷新二维码。'}}));
    page.renew.click();
    await eventually(()=>/管理服务未启动/.test(page.qrState)&&!page.renew.disabled,'Refresh failure did not finish');
    assert.equal(page.element('qr').style.display,'none');
    assert.match(page.element('notice').textContent||'',/管理服务未启动/);
    assert.doesNotMatch(page.element('notice').textContent||'',/操作完成/);
    await page.poll();assert.match(page.qrState,/管理服务未启动/);
    page.setRefresh(async()=>({status:200,body:{}}));page.renew.click();
    await eventually(()=>/未确认成功/.test(page.qrState)&&!page.renew.disabled,'Unconfirmed response was accepted');
    assert.equal(page.element('qr').style.display,'none');
    page.setRefresh(async()=>({status:200,body:{ok:true}}));page.renew.click();
    await eventually(()=>page.element('qr').style.display==='block'&&!page.renew.disabled,'Recovered refresh did not display the new QR');
    assert.equal(page.requests.filter(r=>r.url==='/api/qq/logout').length,0);
  } finally {page.dom.window.close();}
});

test('logout waits for backend confirmation, excludes QR actions, and ignores status responses from before logout', async () => {
  const page = dashboard(), gate = deferred<void>();
  const stale = deferred<typeof page.state>();
  let stalePoll: Promise<void> | undefined;
  page.setLogout(async () => {
    await gate.promise;
    page.state.config.enabled = false; page.state.qq.connectionCount = 0;
    return { status: 200, body: { ok: true } };
  });
  try {
    await eventually(() => !page.logout.disabled, 'Supported logout button did not enable');
    const oldStatus = structuredClone(page.state);
    page.queueStatus(stale.promise); stalePoll = page.poll();
    page.logout.click(); page.logout.click(); page.show.click(); page.renew.click();
    await eventually(() => page.requests.some(request => request.url === '/api/qq/logout'), 'Logout request was not sent');
    assert.equal(page.logout.disabled, true); assert.equal(page.show.disabled, true); assert.equal(page.renew.disabled, true);
    assert.match(page.qrState, /正在退出/); assert.doesNotMatch(page.qrState, /QQ 已退出/);
    assert.deepEqual(page.requests.filter(request => request.url === '/api/qq/logout'), [{ url: '/api/qq/logout', method: 'POST', body: {} }]);
    assert.equal(page.requests.filter(request => request.url === '/api/qq/refresh').length, 0);
    gate.resolve();
    await eventually(() => /QQ 已退出/.test(page.qrState) && !page.show.disabled && !page.renew.disabled, 'Verified logout did not enable QR login');
    assert.match(page.qrState, /桥接已暂停/);
    assert.match(page.element('status').textContent || '', /桥接已暂停/);
    assert.equal(page.requests.filter(request => request.url === '/api/qq/qr').length, 0, 'Logout must not implicitly fetch or refresh a QR');
    stale.resolve(oldStatus); await stalePoll;
    assert.match(page.qrState, /QQ 已退出/, 'An old connected response must not erase confirmed logout');
    assert.doesNotMatch(page.element('status').textContent || '', /QQ 已连接/);
    page.state.qq.connectionCount = 1; await page.poll();
    assert.match(page.qrState, /QQ 已连接/); assert.doesNotMatch(page.qrState, /QQ 已退出/);
    assert.equal(page.show.disabled, true); assert.equal(page.confirmCalls, 0);
  } finally { gate.resolve(); stale.resolve(structuredClone(page.state)); await stalePoll; page.dom.window.close(); }
});

test('failed logout remains an explicit error even if OneBot disconnects and never announces success', async () => {
  const page = dashboard();
  page.setLogout(async () => {
    page.state.config.enabled = false; page.state.qq.connectionCount = 0;
    return { status: 400, body: { error: 'Cannot verify logout <img src=x onerror="window.pwned=true">' } };
  });
  try {
    await eventually(() => !page.logout.disabled, 'Logout was not ready'); page.logout.click();
    await eventually(() => /退出失败/.test(page.logoutState) && !page.logout.disabled, 'Logout failure did not restore controls and explain the error');
    assert.match(page.logoutState, /Cannot verify logout/);
    assert.doesNotMatch(page.qrState, /QQ 已退出|正在退出/);
    assert.match(page.element('notice').textContent || '', /退出失败/);
    assert.doesNotMatch(page.element('notice').textContent || '', /操作完成/);
    assert.equal(page.dom.window.document.querySelector('#qq-logout-state img'), null);
    assert.equal((page.dom.window as any).pwned, undefined);
    assert.equal(page.show.disabled, false); assert.equal(page.renew.disabled, false);
    await page.poll(); assert.match(page.logoutState, /退出失败/, 'Status polling must retain the error');
  } finally { page.dom.window.close(); }
});

test('logout availability follows capability and unfinished work, not merely the OneBot connection count', async () => {
  const page = dashboard({ logoutAvailable: false });
  try {
    await eventually(() => /不支持/.test(page.logoutState), 'Unsupported adapter explanation did not appear');
    page.logout.click(); assert.equal(page.requests.filter(request => request.url === '/api/qq/logout').length, 0);
    page.state.qq.logoutAvailable = true; page.state.qq.loggingOut = true; page.state.qq.connectionCount = 0; await page.poll();
    assert.equal(page.logout.disabled, true); assert.equal(page.show.disabled, true); assert.equal(page.renew.disabled, true);
    page.state.qq.loggingOut = false;
    const reasons = [
      () => { page.state.bridge.activeTaskId = 'active'; },
      () => { page.state.bridge.blockers = ['blocked']; },
      () => { page.state.tasks = [{ id: 'queued-1', created_at: 1, source: 'qq', status: 'queued', prompt: 'pending' }]; },
      () => { page.state.tasks = [{ id: 'delivery-1', created_at: 1, source: 'qq', status: 'completed', prompt: 'pending delivery', deliveries: [{ status: 'sending' }] }]; },
    ];
    for (const reason of reasons) {
      page.state.bridge.activeTaskId = undefined; page.state.bridge.blockers = []; page.state.tasks = []; reason(); await page.poll();
      assert.equal(page.logout.disabled, true); assert.match(page.logoutState, /先处理/);
    }
    page.state.bridge.activeTaskId = undefined; page.state.bridge.blockers = []; page.state.tasks = []; await page.poll();
    assert.equal(page.logout.disabled, false, 'A disconnected WebSocket does not prove QQ is logged out');
    assert.equal(page.show.disabled, false); assert.equal(page.renew.disabled, false);
    page.setLogout(async () => { page.state.config.enabled = false; return { status: 200, body: { ok: true } }; });
    page.logout.click(); await eventually(() => /QQ 已退出/.test(page.qrState), 'Disconnected supported adapter could not be logged out');
    assert.equal(page.requests.filter(request => request.url === '/api/qq/logout').length, 1);
  } finally { page.dom.window.close(); }
});

test('QR decoding blocks logout and its completion cannot unlock a backend logout still in progress', async () => {
  const decode = deferred<void>(), page = dashboard({ connected: false, decode: () => decode.promise });
  try {
    await eventually(() => page.decodeCalls === 1, 'Initial QR did not reach decoding');
    assert.equal(page.logout.disabled, true); page.logout.click();
    assert.equal(page.requests.filter(request => request.url === '/api/qq/logout').length, 0);
    page.state.qq.loggingOut = true; await page.poll(); decode.resolve(); await delay(10);
    assert.equal(page.logout.disabled, true); assert.equal(page.show.disabled, true); assert.equal(page.renew.disabled, true);
    assert.match(page.qrState, /正在退出/);
    assert.equal((page.element('qr') as HTMLImageElement).style.display, 'none');
    page.state.qq.loggingOut = false; await page.poll();
    assert.equal(page.logout.disabled, false); assert.equal(page.show.disabled, false); assert.equal(page.renew.disabled, false);
    assert.doesNotMatch(page.qrState, /正在退出|QQ 已退出/);
  } finally { decode.resolve(); page.dom.window.close(); }
});
