import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { QQRefreshError, SnowCatRefreshControl, type SnowCatRefreshIO } from '../src/qq-refresh.js';
import { normalizeQQAdapter } from '../src/runtime-config.js';

const waiting = { isLogin: false, isOffline: false, qrLoginAccepted: false, coreReady: false, loginPhase: 'waiting_qrcode', qrcodeurl: 'local-test-qr' };
function fixture(options: {
  states?: unknown[]; files?: ({ mtimeMs: number; size: number } | undefined)[];
  fail?: string; response?: (route: string) => Response | undefined;
  beforeFetch?: (route: string) => Promise<void>; missing?: boolean; webuiPort?: number;
} = {}) {
  const password = 'fixture-secret-password';
  const credential = 'fixture-management-credential';
  const root = resolve('test-only-qq-refresh');
  let clock = 10_000;
  let reads = 0;
  const calls: { route: string; body: unknown }[] = [];
  const states = [...(options.states ?? [waiting, waiting])];
  const files = [...(options.files ?? [{ mtimeMs: 9000, size: 100 }, { mtimeMs: 10_001, size: 100 }])];
  const io: SnowCatRefreshIO = {
    exists: () => !options.missing,
    readText: async path => { assert.equal(path, resolve(root, 'runtime/snowcat/data/webui-token.txt')); reads++; return password; },
    fileInfo: async path => { assert.equal(path, resolve(root, 'runtime/snowcat/data/cache/qrcode.png')); return files.length > 1 ? files.shift() : files[0]; },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, `http://127.0.0.1:${options.webuiPort ?? 18304}`);
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.method, 'POST');
      assert.ok(init.signal instanceof AbortSignal);
      const route = url.pathname.slice(4);
      const body = JSON.parse(String(init.body));
      calls.push({ route, body });
      await options.beforeFetch?.(route);
      if (options.fail === route) throw new TypeError(`stack leak ${password} ${credential}`, { cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }) });
      const custom = options.response?.(route);
      if (custom) return custom;
      let data: unknown;
      if (route === '/auth/login') {
        assert.equal(new Headers(init.headers).get('Authorization'), null);
        assert.deepEqual(body, { hash: createHash('sha256').update(password + '.napcat').digest('hex') });
        data = { Credential: credential };
      } else {
        assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${credential}`);
        if (route === '/QQLogin/CheckLoginStatus') data = states.length > 1 ? states.shift() : states[0];
        else if (route === '/QQLogin/RefreshQRcode') data = { qrcodeurl: 'fresh-local-test-qr' };
        else if (route === '/auth/logout') data = null;
        else assert.fail(`Unexpected local route ${route}`);
      }
      return new Response(JSON.stringify({ code: 0, data }));
    },
    now: () => clock,
    sleep: async ms => { clock += ms; },
  };
  return { control: new SnowCatRefreshControl(root, io, normalizeQQAdapter({webuiPort:options.webuiPort})), calls, reads: () => reads, now: () => clock, password, credential };
}

test('QR authentication and refresh use the configured local WebUI port',async()=>{
  const f=fixture({webuiPort:19404});await f.control.refresh();
  assert.equal(f.calls.filter(call=>call.route==='/QQLogin/RefreshQRcode').length,1);
});

test('availability only checks deployment files without authentication or reading passwords', () => {
  const f = fixture();
  assert.equal(f.control.available(), true);
  assert.equal(f.reads(), 0);
  assert.equal(f.calls.length, 0);
  assert.equal(fixture({ missing: true }).control.available(), false);
});

test('refresh authenticates, verifies the scan state and fresh PNG, then revokes its temporary credential', async () => {
  const f = fixture({ files: [{ mtimeMs: 9000, size: 100 }, { mtimeMs: 9000, size: 100 }, { mtimeMs: 10_001, size: 100 }] });
  await f.control.refresh();
  assert.deepEqual(f.calls.map(call => call.route), ['/auth/login', '/QQLogin/CheckLoginStatus', '/QQLogin/RefreshQRcode', '/QQLogin/CheckLoginStatus', '/QQLogin/CheckLoginStatus', '/auth/logout']);
  assert.equal(f.now(), 10_250);
});

test('logged-in, offline, accepted, initializing and incomplete states never trigger QR refresh', async () => {
  for (const state of [{}, { ...waiting, isLogin: true }, { ...waiting, isOffline: true }, { ...waiting, qrLoginAccepted: true }, { ...waiting, coreReady: true }, { ...waiting, loginPhase: 'initializing' }]) {
    const f = fixture({ states: [state] });
    await assert.rejects(f.control.refresh(), /未处于可刷新二维码的待扫码状态/);
    assert.ok(!f.calls.some(call => call.route === '/QQLogin/RefreshQRcode'));
    assert.equal(f.calls.at(-1)?.route, '/auth/logout');
  }
});

test('a scan accepted while refreshing stops the operation without another refresh request', async () => {
  const f = fixture({ states: [waiting, { ...waiting, qrLoginAccepted: true, loginPhase: 'initializing' }] });
  await assert.rejects(f.control.refresh(), /未处于可刷新二维码的待扫码状态/);
  assert.equal(f.calls.filter(call => call.route === '/QQLogin/RefreshQRcode').length, 1);
  assert.equal(f.calls.at(-1)?.route, '/auth/logout');
});

test('missing, empty, unchanged or pre-request QR files cannot count as a successful refresh', async () => {
  for (const files of [
    [undefined], [{ mtimeMs: 10_001, size: 0 }], [{ mtimeMs: 10_001, size: 100 }],
    [{ mtimeMs: 8000, size: 100 }, { mtimeMs: 9000, size: 100 }],
  ]) {
    const f = fixture({ files });
    await assert.rejects(f.control.refresh(), /未在规定时间内返回新的待扫码二维码/);
    assert.equal(f.now(), 30_000);
    assert.equal(f.calls.at(-1)?.route, '/auth/logout');
  }
});

test('transport, authentication and refresh failures are fixed Chinese messages without response text or credentials', async () => {
  for (const route of ['/auth/login', '/QQLogin/CheckLoginStatus', '/QQLogin/RefreshQRcode']) {
    const f = fixture({ fail: route });
    await assert.rejects(f.control.refresh(), error => {
      assert.ok(error instanceof QQRefreshError);
      assert.match(String(error), /管理服务未启动/);
      assert.ok(!String(error).includes(f.password));
      assert.ok(!String(error).includes(f.credential));
      assert.ok(!String(error).includes('ECONNREFUSED'));
      return true;
    });
    if (route !== '/auth/login') assert.equal(f.calls.at(-1)?.route, '/auth/logout');
  }
  const auth = fixture({ response: route => route === '/auth/login' ? new Response('private-stack', { status: 401 }) : undefined });
  await assert.rejects(auth.control.refresh(), /无法验证.*管理凭据/);
  const refresh = fixture({ response: route => route === '/QQLogin/RefreshQRcode' ? new Response(JSON.stringify({ code: -1, message: 'fixture-secret-password' })) : undefined });
  await assert.rejects(refresh.control.refresh(), /未能刷新登录二维码/);
  assert.equal(refresh.calls.at(-1)?.route, '/auth/logout');
});

test('credential cleanup is always attempted and its failure does not hide a successful refresh', async () => {
  const f = fixture({ fail: '/auth/logout' });
  await f.control.refresh();
  assert.equal(f.calls.at(-1)?.route, '/auth/logout');
});

test('a timeout is classified without incorrectly claiming that the service is not started', async () => {
  const f = fixture({ beforeFetch: async route => { if (route === '/QQLogin/RefreshQRcode') throw new DOMException('fixture-secret-password', 'TimeoutError'); } });
  await assert.rejects(f.control.refresh(), error => {
    assert.ok(error instanceof QQRefreshError);
    assert.match(error.message, /请求失败或超时/);
    assert.ok(!error.message.includes('未启动'));
    assert.ok(!error.message.includes(f.password));
    return true;
  });
  assert.equal(f.calls.at(-1)?.route, '/auth/logout');
});

test('a just-revoked credential retries authentication and status once after 1100 ms before refreshing', async () => {
  for (const denied of [
    () => new Response('Unauthorized', { status: 401 }),
    () => new Response('Forbidden', { status: 403 }),
    () => new Response(JSON.stringify({ code: -1, message: 'Unauthorized' })),
    () => new Response(JSON.stringify({ code: -1, message: 'Token has been revoked' })),
  ]) {
    let preflights = 0;
    const f = fixture({
      response: route => route === '/QQLogin/CheckLoginStatus' && ++preflights === 1 ? denied() : undefined,
      files: [{ mtimeMs: 9000, size: 100 }, { mtimeMs: 11_101, size: 100 }],
    });
    await f.control.refresh();
    assert.equal(f.now(), 11_100);
    assert.equal(f.calls.filter(call => call.route === '/auth/login').length, 2);
    assert.equal(f.calls.filter(call => call.route === '/QQLogin/RefreshQRcode').length, 1);
    assert.deepEqual(f.calls.slice(0, 6).map(call => call.route), ['/auth/login', '/QQLogin/CheckLoginStatus', '/auth/logout', '/auth/login', '/QQLogin/CheckLoginStatus', '/QQLogin/RefreshQRcode']);
    assert.equal(f.calls.at(-1)?.route, '/auth/logout');
  }
});

test('an authentication endpoint rejection is retried only in preflight and persistent authorization failure remains bounded', async () => {
  let authCalls = 0;
  const recovered = fixture({
    response: route => route === '/auth/login' && ++authCalls === 1 ? new Response('Unauthorized', { status: 401 }) : undefined,
    files: [{ mtimeMs: 9000, size: 100 }, { mtimeMs: 11_101, size: 100 }],
  });
  await recovered.control.refresh();
  assert.equal(recovered.now(), 11_100);
  assert.equal(authCalls, 2);
  const denied = fixture({ response: route => route === '/QQLogin/CheckLoginStatus' ? new Response('Unauthorized', { status: 401 }) : undefined });
  await assert.rejects(denied.control.refresh(), /无法验证.*管理凭据/);
  assert.equal(denied.now(), 11_100);
  assert.equal(denied.calls.filter(call => call.route === '/auth/login').length, 2);
  assert.equal(denied.calls.filter(call => call.route === '/QQLogin/CheckLoginStatus').length, 2);
  assert.ok(!denied.calls.some(call => call.route === '/QQLogin/RefreshQRcode'));
  assert.equal(denied.calls.at(-1)?.route, '/auth/logout');
});

test('authorization failure on RefreshQRcode is never retried or replayed', async () => {
  const f = fixture({ response: route => route === '/QQLogin/RefreshQRcode' ? new Response('Unauthorized', { status: 401 }) : undefined });
  await assert.rejects(f.control.refresh(), /无法验证.*管理凭据/);
  assert.equal(f.now(), 10_000);
  assert.equal(f.calls.filter(call => call.route === '/auth/login').length, 1);
  assert.equal(f.calls.filter(call => call.route === '/QQLogin/RefreshQRcode').length, 1);
  assert.equal(f.calls.at(-1)?.route, '/auth/logout');
});

test('concurrent refreshes are rejected before a second authentication or QR request', async () => {
  let entered!: () => void;
  const atRefresh = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ beforeFetch: async route => { if (route === '/QQLogin/RefreshQRcode') { entered(); await pause; } } });
  const first = f.control.refresh();
  await atRefresh;
  await assert.rejects(f.control.refresh(), /正在刷新/);
  assert.equal(f.calls.filter(call => call.route === '/auth/login').length, 1);
  release();
  await first;
});
