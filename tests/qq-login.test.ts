import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { runLogoutProcess, SnowCatLoginControl, type SnowCatLoginIO } from '../src/qq-login.js';
import { normalizeQQAdapter } from '../src/runtime-config.js';
import { installRuntimeConfigHelper } from './runtime-config-fixture.js';

const ready = {
  isLogin: false, isOffline: false, qrLoginAccepted: false, coreReady: false,
  loginPhase: 'waiting_qrcode', qrcodeurl: 'https://qq.invalid/test-only-qrcode',
};

test('launcher resolves on parent exit while a short-lived descendant still holds its stderr pipe', async () => {
  const prefix = 'agy-qq-launcher-test-';
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const pidPath = join(directory, 'fixture-child.pid');
  const stopPath = join(directory, 'fixture-child.stop');
  let childPid: number | undefined;
  try {
    const holder = "const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(process.argv[1]))process.exit(0)},25);setTimeout(()=>process.exit(0),5000)";
    const parent = "const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['--input-type=commonjs','-e',process.argv[3],process.argv[2]],{stdio:['ignore','ignore',process.stderr],windowsHide:true,detached:true});fs.writeFileSync(process.argv[1],String(child.pid));child.unref();process.exit(0)";
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    await runLogoutProcess(process.execPath, ['--input-type=commonjs', '-e', parent, pidPath, stopPath, holder], { cwd: directory, timeoutMs: 2500, env });
    childPid = Number(await readFile(pidPath, 'utf8'));
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
    assert.doesNotThrow(() => process.kill(childPid!, 0), 'The descendant must still be alive when its parent launcher resolves');
    assert.ok(Date.now() - started < 2000, 'Inherited stderr must not postpone completion until timeout/pipe close');
  } finally {
    await writeFile(stopPath, 'stop');
    if (!childPid) childPid = Number(await readFile(pidPath, 'utf8').catch(() => '0')) || undefined;
    const deadline = Date.now() + 5500;
    while (childPid && Date.now() < deadline) {
      try { process.kill(childPid, 0); } catch { break; }
      await delay(25);
    }
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    // Windows can release a stopped descendant's working-directory handle just
    // after it disappears from the process table. Retry only this verified temp path.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('launcher rejects nonzero exit with bounded stderr, timeout, and spawn failure without hanging', async () => {
  await assert.rejects(runLogoutProcess(process.execPath, ['--input-type=commonjs', '-e', "process.stderr.write('known helper failure '+ 'x'.repeat(20000),()=>process.exit(7))"], { cwd: process.cwd(), timeoutMs: 2000 }), error => {
    const failure = error as Error & { code: number; stderr: string };
    assert.equal(failure.code, 7);
    assert.match(failure.stderr, /^known helper failure /);
    assert.equal(Buffer.byteLength(failure.stderr), 10_000);
    return true;
  });
  const started = Date.now();
  await assert.rejects(runLogoutProcess(process.execPath, ['--input-type=commonjs', '-e', 'setTimeout(()=>{},5000)'], { cwd: process.cwd(), timeoutMs: 100 }), error => (error as { code?: string }).code === 'ETIMEDOUT');
  assert.ok(Date.now() - started < 2000);
  await assert.rejects(runLogoutProcess(process.execPath + '.does-not-exist', [], { cwd: process.cwd(), timeoutMs: 200 }), error => (error as { code?: string }).code === 'ENOENT');
  await delay(250); // A stale timer/error listener must not cause an unhandled exception.
});

function fixture(options: {
  states?: unknown[]; account?: unknown; restart?: () => Promise<void>; failure?: string;
  imageTimes?: number[]; missing?: string;
  beforeRestartFetch?: (context: { path: string; call: number }) => Promise<Response | undefined>;
  afterRestartFetch?: (context: { restarts: number; now: number; path: string; call: number }) => Promise<Response | undefined>;
  imageTime?: (context: { restarts: number; now: number }) => number | undefined;
  startupProbe?: (context: { restarts: number; now: number; call: number }) => Promise<{ identity: string; injected: boolean | undefined }>;
  root?: string; useDefaultProbe?: boolean; webuiPort?: number;
  webuiConfig?: unknown; webuiConfigText?: string; webuiReadError?: Error;
} = {}) {
  let clock = 10_000;
  let loginCount = 0;
  let reads = 0;
  let webuiReads = 0;
  let restarts = 0;
  let probeCalls = 0;
  let waitCalls = 0;
  const restartTimes: number[] = [];
  const calls: { path: string; body: unknown; authorization: string | null }[] = [];
  const states = [...(options.states ?? [ready])];
  const imageTimes = [...(options.imageTimes ?? [clock + 1])];
  const root = options.root ?? resolve('test-fixture-qq-root');
  const password = 'private-local-password';
  const io: SnowCatLoginIO = {
    exists: path => !options.missing || !path.endsWith(options.missing),
    readText: async path => {
      reads++;
      if (path === resolve(root, 'runtime/snowcat/data/webui-token.txt')) return password;
      assert.equal(path, resolve(root, 'runtime/snowcat/data/config/webui.json'));
      webuiReads++;
      if (options.webuiReadError) throw options.webuiReadError;
      return options.webuiConfigText ?? (JSON.stringify(Object.hasOwn(options, 'webuiConfig') ? options.webuiConfig : { autoLoginAccount: '' }) ?? '');
    },
    fileInfo: async path => {
      assert.equal(path, resolve(root, 'runtime/snowcat/data/cache/qrcode.png'));
      const mtimeMs = options.imageTime ? options.imageTime({ restarts, now: clock }) : imageTimes.length > 1 ? imageTimes.shift()! : imageTimes[0];
      return mtimeMs === undefined ? undefined : { size: 100, mtimeMs };
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, `http://127.0.0.1:${options.webuiPort ?? 18304}`);
      assert.equal(init?.redirect, 'error');
      const body = JSON.parse(String(init?.body));
      const authorization = new Headers(init?.headers).get('Authorization');
      calls.push({ path: url.pathname, body, authorization });
      if (!restarts && options.beforeRestartFetch) {
        const response = await options.beforeRestartFetch({ path: url.pathname, call: calls.length });
        if (response) return response;
      }
      if (restarts && options.afterRestartFetch) {
        const response = await options.afterRestartFetch({ restarts, now: clock, path: url.pathname, call: ++waitCalls });
        if (response) return response;
      }
      if (options.failure === url.pathname) throw new Error(`secret leak: ${password} temporary-credential`);
      let data: unknown = null;
      if (url.pathname === '/api/auth/login') {
        assert.equal(authorization, null);
        assert.deepEqual(body, { hash: createHash('sha256').update(password + '.napcat').digest('hex') });
        data = { Credential: `temporary-credential-${++loginCount}` };
      } else {
        assert.match(authorization || '', /^Bearer temporary-credential-/);
        if (url.pathname === '/api/QQLogin/GetQuickLoginQQ') data = options.account ?? '';
        if (url.pathname === '/api/QQLogin/CheckLoginStatus') data = states.length > 1 ? states.shift() : states[0];
      }
      return new Response(JSON.stringify({ code: 0, data }), { headers: { 'Content-Type': 'application/json' } });
    },
    restart: async suppliedRoot => { assert.equal(suppliedRoot, root); restarts++; restartTimes.push(clock); await options.restart?.(); },
    startupProbe: async () => options.startupProbe ? options.startupProbe({ restarts, now: clock, call: ++probeCalls }) : { identity: `process-${restarts}`, injected: false },
    now: () => clock,
    sleep: async milliseconds => { clock += milliseconds; },
  };
  const { startupProbe: _probe, ...withoutProbe } = io;
  return { control: new SnowCatLoginControl(root, options.useDefaultProbe ? withoutProbe : io, normalizeQQAdapter({webuiPort:options.webuiPort})), calls, reads: () => reads, webuiReads: () => webuiReads, restarts: () => restarts, restartTimes, now: () => clock, password };
}

test('logout authentication and status checks use the configured local WebUI port',async()=>{
  const f=fixture({webuiPort:19404});await f.control.logout();assert.equal(f.restarts(),1);
});

test('availability only checks local deployment files and never reads a credential or contacts QQ', () => {
  const installed = fixture();
  assert.equal(installed.control.available(), true);
  assert.equal(installed.reads(), 0);
  assert.equal(installed.calls.length, 0);
  assert.equal(fixture({ missing: 'winmm.dll' }).control.available(), false);
});

test('logout disables automatic account before restart and waits for a fresh explicitly logged-out QR', async () => {
  const f = fixture({
    states: [{ ...ready, qrLoginAccepted: true }, { ...ready, coreReady: true }, { ...ready, loginPhase: 'initializing' }, ready, ready],
    imageTimes: [9_999, 9_999, 9_999, 9_999, 10_001],
  });
  await f.control.logout();
  assert.equal(f.restarts(), 1);
  assert.deepEqual(f.calls.slice(0, 4).map(call => call.path), [
    '/api/auth/login', '/api/QQLogin/SetQuickLoginQQ', '/api/QQLogin/GetQuickLoginQQ', '/api/auth/logout',
  ]);
  assert.deepEqual(f.calls[1].body, { uin: '' });
  assert.equal(f.calls.filter(call => call.path === '/api/QQLogin/CheckLoginStatus').length, 5);
  assert.equal(f.calls.at(-1)?.path, '/api/auth/logout', 'Temporary management credentials are revoked, not mistaken for QQ logout');
});

test('failed account clearing verification never stops QQ and errors never expose credentials', async () => {
  for (const options of [{ account: '123456789' }, { failure: '/api/QQLogin/SetQuickLoginQQ' }]) {
    const f = fixture(options);
    await assert.rejects(f.control.logout(), error => {
      assert.match(String(error), /尚未执行退出/);
      assert.ok(!String(error).includes(f.password));
      assert.ok(!String(error).includes('temporary-credential'));
      return true;
    });
    assert.equal(f.restarts(), 0);
    assert.equal(f.calls.at(-1)?.path, '/api/auth/logout');
  }
});

test('known process identity errors are translated without exposing raw helper output', async () => {
  const f=fixture({restart:async()=>{
    throw Object.assign(new Error('private-local-password'),{stderr:'private-local-password Another instance of the isolated QQ executable is running; refusing to stop it. temporary-credential'});
  }});
  await assert.rejects(f.control.logout(),/^Error: 检测到另一个桥接专用 QQ 实例，请先处理重复实例后重试。$/);
});

test('process failure is redacted and does not claim successful logout', async () => {
  const f = fixture({ restart: async () => { throw new Error('private-local-password temporary-credential from stderr'); } });
  await assert.rejects(f.control.logout(), /^Error: 未能重新启动本机隔离 QQ 接入端，请检查本地进程和日志。$/);
  assert.equal(f.calls.filter(call => call.path === '/api/QQLogin/CheckLoginStatus').length, 0);
});

test('a disconnected socket, offline status, or remembered QR alone cannot count as logged out', async () => {
  for (const state of [{}, { ...ready, isLogin: true }, { ...ready, isOffline: true }, { ...ready, qrcodeurl: '' }, { ...ready, qrLoginAccepted: undefined }]) {
    const f = fixture({ states: [state] });
    await assert.rejects(f.control.logout(), /未能确认已退出并生成新二维码/);
    assert.equal(f.restarts(), 1);
  }
  const stale = fixture({ imageTimes: [1] });
  await assert.rejects(stale.control.logout(), /未能确认已退出并生成新二维码/);
});

test('simultaneous requests cannot restart QQ twice, and failure releases the operation guard', async () => {
  let resolveRestart!: () => void;
  let started!: () => void;
  const atRestart = new Promise<void>(resolve => { started = resolve; });
  const restart = new Promise<void>(resolve => { resolveRestart = resolve; });
  const f = fixture({ restart: async () => { started(); await restart; } });
  const first = f.control.logout();
  await atRestart;
  await assert.rejects(f.control.logout(), /正在退出登录/);
  assert.equal(f.restarts(), 1);
  resolveRestart();
  await first;
  await f.control.logout();
  assert.equal(f.restarts(), 2);
});

const refused = () => new TypeError('fetch failed', { cause: Object.assign(new Error('loopback refused'), { code: 'ECONNREFUSED' }) });

test('explicit logout may restart after initial connection refusal only with a verified empty local auto-login account', async () => {
  for (const local of [{ webuiConfig: { autoLoginAccount: '' } }, { webuiConfigText: '\uFEFF{"autoLoginAccount":""}' }]) {
    const f = fixture({ ...local, beforeRestartFetch: async () => { throw refused(); } });
    await f.control.logout();
    assert.equal(f.webuiReads(), 1);
    assert.equal(f.restarts(), 1);
    assert.equal(f.calls.filter(call => /SetQuickLoginQQ|GetQuickLoginQQ/.test(call.path)).length, 0, 'Offline fallback must only read local configuration, never claim an unavailable API verified it');
    assert.equal(f.calls.filter(call => call.path === '/api/QQLogin/CheckLoginStatus').length, 1, 'A restart still needs an explicit logged-out state and fresh QR');
    assert.equal(f.calls.at(-1)?.path, '/api/auth/logout');
  }
});

test('offline logout refuses absent, malformed, non-string or non-empty auto-login settings without restarting', async () => {
  const settings = [null, [], {}, { autoLoginAccount: null }, { autoLoginAccount: false }, { autoLoginAccount: 0 },
    { autoLoginAccount: [] }, { autoLoginAccount: {} }, { autoLoginAccount: ' ' }, { autoLoginAccount: '123456789' }];
  const cases = [...settings.map(webuiConfig => ({ webuiConfig })),
    { webuiConfigText: 'malformed private-local-password' },
    { webuiReadError: Object.assign(new Error('missing private-local-password'), { code: 'ENOENT' }) },
    { webuiReadError: Object.assign(new Error('denied temporary-credential'), { code: 'EACCES' }) }];
  for (const local of cases) {
    const f = fixture({ ...local, beforeRestartFetch: async () => { throw refused(); } });
    await assert.rejects(f.control.logout(), error => {
      assert.match(String(error), /本地管理服务未启动.*尚未执行退出.*autoLoginAccount/);
      assert.ok(!String(error).includes(f.password)); assert.ok(!String(error).includes('temporary-credential'));
      return true;
    });
    assert.equal(f.webuiReads(), 1); assert.equal(f.restarts(), 0);
    assert.deepEqual(f.calls.map(call => call.path), ['/api/auth/login']);
  }
});

test('initial authentication HTTP responses and non-refused failures never authorize offline logout fallback', async () => {
  const attempts: (() => Promise<Response>)[] = [
    async () => new Response('not JSON', { status: 500 }),
    async () => new Response(JSON.stringify({ code: -1, message: 'private-local-password' }), { status: 401 }),
    async () => new Response(JSON.stringify({ code: 0, data: {} })),
    async () => Object.assign(new Response('body unavailable'), { json: async () => { throw refused(); } }),
    async () => { throw new DOMException('temporary-credential timeout', 'TimeoutError'); },
    async () => { throw Object.assign(new Error('private-local-password reset'), { code: 'ECONNRESET' }); },
    async () => { throw new Error('other authentication failure'); },
  ];
  for (const attempt of attempts) {
    const f = fixture({ beforeRestartFetch: attempt });
    await assert.rejects(f.control.logout(), /^Error: 未能关闭并确认 QQ 自动登录，尚未执行退出。$/);
    assert.equal(f.webuiReads(), 0, 'Any HTTP response, including a later body failure, disqualifies offline fallback');
    assert.equal(f.restarts(), 0);
  }
});

test('connection refusal after successful authentication cannot enter offline fallback', async () => {
  for (const refusedPath of ['/api/QQLogin/SetQuickLoginQQ', '/api/QQLogin/GetQuickLoginQQ']) {
    const f = fixture({ beforeRestartFetch: async ({ path }) => { if (path === refusedPath) throw refused(); return undefined; } });
    await assert.rejects(f.control.logout(), /^Error: 未能关闭并确认 QQ 自动登录，尚未执行退出。$/);
    assert.equal(f.webuiReads(), 0); assert.equal(f.restarts(), 0);
    assert.equal(f.calls.at(-1)?.path, '/api/auth/logout');
  }
});

test('offline fallback preserves identity failures and does not replace fresh-QR verification or the single recovery limit', async () => {
  const identity = fixture({
    beforeRestartFetch: async () => { throw refused(); },
    restart: async () => { throw Object.assign(new Error('private-local-password'), { stderr: 'Cannot verify the recorded isolated QQ process identity.' }); },
  });
  await assert.rejects(identity.control.logout(), /进程记录已失效/); assert.equal(identity.restarts(), 1);
  const stale = fixture({ beforeRestartFetch: async () => { throw refused(); }, imageTime: () => 1 });
  await assert.rejects(stale.control.logout(), /未能确认已退出并生成新二维码/); assert.equal(stale.restarts(), 1);
  const unavailable = fixture({ beforeRestartFetch: async () => { throw refused(); }, afterRestartFetch: async () => { throw refused(); }, imageTime: () => undefined });
  await assert.rejects(unavailable.control.logout(), /本地管理服务未启动/);
  assert.equal(unavailable.restarts(), 2); assert.equal(unavailable.now(), 70_000);
});

test('one missed injection is retried only after fifteen seconds of refused connections and reaches a fresh QR', async () => {
  const f = fixture({
    afterRestartFetch: async ({ restarts }) => { if (restarts === 1) throw refused(); return undefined; },
    imageTime: ({ restarts, now }) => restarts === 1 ? undefined : now,
  });
  await f.control.logout();
  assert.equal(f.restarts(), 2);
  assert.ok(f.restartTimes[1] - f.restartTimes[0] >= 15_000);
  assert.ok(f.now() < 70_000);
});

test('pending CFG evidence can become complete for the same process before the one recovery restart', async () => {
  const f = fixture({
    startupProbe: async ({ call }) => ({ identity: 'same-process', injected: call === 1 ? undefined : false }),
    afterRestartFetch: async ({ restarts }) => { if (restarts === 1) throw refused(); return undefined; },
    imageTime: ({ restarts, now }) => restarts === 1 ? undefined : now,
  });
  await f.control.logout();
  assert.equal(f.restarts(), 2);
  assert.ok(f.restartTimes[1] - f.restartTimes[0] >= 15_000);
});

test('a valid identity with continuously pending CFG never permits a recovery restart', async () => {
  const f = fixture({
    startupProbe: async () => ({ identity: 'same-process', injected: undefined }),
    afterRestartFetch: async () => { throw refused(); }, imageTime: () => undefined,
  });
  await assert.rejects(f.control.logout(), /本地管理服务未启动/);
  assert.equal(f.restarts(), 1); assert.equal(f.now(), 70_000);
});

test('pending startup evidence becoming PATCHED, a different identity or an error permanently forbids recovery', async () => {
  for (const transition of ['patched', 'identity', 'error']) {
    let calls = 0;
    const f = fixture({
      startupProbe: async () => {
        calls++;
        if (calls === 1) return { identity: 'same-process', injected: undefined };
        if (calls === 2 && transition === 'error') throw new Error('unreadable startup evidence');
        return { identity: transition === 'identity' && calls === 2 ? 'different-process' : 'same-process', injected: transition === 'patched' && calls === 2 };
      },
      afterRestartFetch: async () => { throw refused(); }, imageTime: () => undefined,
    });
    await assert.rejects(f.control.logout(), /本地管理服务未启动/);
    assert.equal(f.restarts(), 1, transition); assert.equal(calls, 2, 'A disqualifying transition must remain latched');
  }
});

test('two unavailable startups fail within the original deadline without a third restart', async () => {
  const f = fixture({ afterRestartFetch: async () => { throw refused(); }, imageTime: () => undefined });
  await assert.rejects(f.control.logout(), /本地管理服务未启动/);
  assert.equal(f.restarts(), 2);
  assert.equal(f.now(), 70_000, 'The second attempt must not extend the original 60-second deadline');
});

test('a failed recovery restart escapes the polling loop immediately with a redacted process error', async () => {
  let restartCalls = 0;
  const f = fixture({
    restart: async () => { if (++restartCalls === 2) throw new Error('private-local-password temporary-credential'); },
    afterRestartFetch: async () => { throw refused(); },
    imageTime: () => undefined,
  });
  await assert.rejects(f.control.logout(), /^Error: 未能重新启动本机隔离 QQ 接入端，请检查本地进程和日志。$/);
  assert.equal(f.restarts(), 2);
  assert.equal(f.now(), f.restartTimes[1], 'The failed second restart must not be swallowed and polled until timeout');
});

test('a QR newer than the original start but older than the recovery start cannot satisfy logout', async () => {
  const f = fixture({
    afterRestartFetch: async ({ restarts }) => { if (restarts === 1) throw refused(); return undefined; },
    imageTime: ({ restarts }) => restarts === 1 ? undefined : 10_001,
  });
  await assert.rejects(f.control.logout(), /已响应，但未能确认已退出并生成新二维码/);
  assert.equal(f.restarts(), 2);
  assert.ok(10_001 >= f.restartTimes[0] && 10_001 < f.restartTimes[1]);
  assert.equal(f.now(), 70_000);
});

test('any HTTP response permanently forbids automatic recovery, including JSON parsing and authentication failures', async () => {
  for (const response of [
    () => new Response('not JSON', { status: 500 }),
    () => new Response(JSON.stringify({ code: -1, message: 'private-local-password' }), { status: 401 }),
    () => new Response(JSON.stringify({ code: 0, data: null }), { status: 200 }),
  ]) {
    const f = fixture({
      afterRestartFetch: async ({ call }) => { if (call === 1) return response(); throw refused(); },
      imageTime: () => undefined,
    });
    await assert.rejects(f.control.logout(), error => {
      assert.match(String(error), /已响应/);
      assert.ok(!String(error).includes(f.password));
      return true;
    });
    assert.equal(f.restarts(), 1);
  }
});

test('timeouts and other network errors permanently forbid recovery even when later attempts are refused', async () => {
  for (const error of [new DOMException('timed out', 'TimeoutError'), Object.assign(new Error('reset'), { code: 'ECONNRESET' })]) {
    const f = fixture({
      afterRestartFetch: async ({ call }) => { if (call === 1) throw error; throw refused(); },
      imageTime: () => undefined,
    });
    await assert.rejects(f.control.logout(), /本地管理服务未启动/);
    assert.equal(f.restarts(), 1);
  }
});

test('a new QR permanently forbids recovery even when the WebUI is still unreachable', async () => {
  let seen = false;
  const f = fixture({
    afterRestartFetch: async () => { throw refused(); },
    imageTime: ({ now }) => { if (!seen) { seen = true; return now; } return undefined; },
  });
  await assert.rejects(f.control.logout(), /本地管理服务未启动/);
  assert.equal(f.restarts(), 1, 'Removing the QR after it was observed must not re-enable recovery');
});

test('missing startup evidence, a changed identity or PATCHED evidence forbids automatic recovery', async () => {
  for (const probe of [
    async () => { throw new Error('missing startup log'); },
    async () => ({ identity: '', injected: false }),
    async () => ({ identity: 'original', injected: true }),
    async ({ call }: { call: number }) => ({ identity: call === 1 ? 'original' : 'changed', injected: false }),
    async ({ call }: { call: number }) => ({ identity: 'original', injected: call > 1 }),
  ]) {
    const f = fixture({ afterRestartFetch: async () => { throw refused(); }, imageTime: () => undefined, startupProbe: probe });
    await assert.rejects(f.control.logout(), /本地管理服务未启动/);
    assert.equal(f.restarts(), 1);
  }
});

test('the last HTTP, QR and identity checks can each veto a previously eligible recovery', async () => {
  for (const veto of ['http', 'qr', 'identity']) {
    let checkedIdentity = false;
    const f = fixture({
      afterRestartFetch: async () => {
        if (veto === 'http' && checkedIdentity) return new Response('starting', { status: 503 });
        throw refused();
      },
      imageTime: ({ now }) => veto === 'qr' && checkedIdentity ? now : undefined,
      startupProbe: async ({ call }) => {
        if (call > 1) checkedIdentity = true;
        return { identity: veto === 'identity' && call > 2 ? 'new-process' : 'original', injected: false };
      },
    });
    await assert.rejects(f.control.logout(), /未能确认已退出并生成新二维码/);
    assert.equal(checkedIdentity, true, 'The scenario must reach the last pre-recovery checks');
    assert.equal(f.restarts(), 1, veto);
  }
});

test('default startup evidence handles pending CFG, PowerShell BOM and PATCHED only after the latest same-PID CFG', async () => {
  const prefix = 'agy-qq-injection-test-';
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const runtime = join(directory, 'runtime/snowcat');
  try {
    await mkdir(join(runtime, 'logs'), { recursive: true });
    await writeFile(join(runtime, 'process.json'), '\uFEFF' + JSON.stringify({ pid: 100, exe: join(runtime, 'qq/QQ.exe'), started: '2026-11-16T01:00:00.1234567Z' }));
    for (const injected of [undefined, false, true]) {
      await writeFile(join(runtime, 'logs/_index.txt'), injected === undefined ? '200\tCFG\tother-process\n' : '100\tCFG\told\n100\tPATCHED\told\n100\tCFG\tcurrent\n200\tPATCHED\tother-process\n' + (injected ? '100\tPATCHED\tcurrent\n' : ''));
      const f = fixture({
        root: directory, useDefaultProbe: true,
        afterRestartFetch: async ({ restarts, call }) => {
          // The default probe runs before this first request, while the current
          // PID still has no CFG. Its valid identity must survive until logging catches up.
          if (injected === undefined && call === 1) await writeFile(join(runtime, 'logs/_index.txt'), '100\tCFG\tcurrent\n', { flag: 'a' });
          if (restarts === 1) throw refused(); return undefined;
        },
        imageTime: ({ restarts, now }) => restarts === 1 ? undefined : now,
      });
      if (injected) {
        await assert.rejects(f.control.logout(), /本地管理服务未启动/);
        assert.equal(f.restarts(), 1);
      } else {
        await f.control.logout();
        assert.equal(f.restarts(), 2);
      }
    }
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    await rm(directory, { recursive: true, force: true });
  }
});

test('PowerShell helper validates immutable process identities and never targets another QQ installation', { skip: process.platform !== 'win32' }, async () => {
  const prefix = 'agy-qq-logout-test-';
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const runtime = join(directory, 'runtime/snowcat');
  const runner = join(directory, 'mock-processes.ps1');
  try {
    await installRuntimeConfigHelper(directory);
    await mkdir(runtime, { recursive: true });
    await mkdir(join(runtime, 'data/config'), { recursive: true });
    const configFixture = join(runtime, 'data/config/webui.json');
    await writeFile(configFixture, 'user configuration fixture must remain unchanged');
    await writeFile(runner, String.raw`
param([string]$ProjectRoot, [string]$HelperPath, [string]$Scenario)
$ErrorActionPreference = 'Stop'
$target = [IO.Path]::GetFullPath((Join-Path $ProjectRoot 'runtime\snowcat\qq\QQ.exe'))
$global:testExe = $target
$stamp = [DateTime]::Parse('2026-11-16T01:00:00.1234567Z', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
$global:testStarted = $false
$global:quickAccountPresent = $false
$global:localImageFlagAtStart = $null
$global:stopped = @()
$global:fakeProcesses = @{
    100 = [pscustomobject]@{ Id = 100; Path = $target; StartTime = $stamp }
    101 = [pscustomobject]@{ Id = 101; Path = $target; StartTime = $stamp.AddSeconds(1) }
}
$global:cimProcesses = @(
    [pscustomobject]@{ ProcessId = 100; ParentProcessId = 10; ExecutablePath = $target; CreationDate = $stamp }
    [pscustomobject]@{ ProcessId = 101; ParentProcessId = 100; ExecutablePath = $target; CreationDate = $stamp.AddSeconds(1) }
)
$checkOnly = $Scenario.StartsWith('check-only-')
$case = $Scenario -replace '^check-only-', ''
if ($case -eq 'root-reused') { $global:fakeProcesses[100].StartTime = $stamp.AddSeconds(3) }
if ($case -eq 'child-reused') { $global:fakeProcesses[101].StartTime = $stamp.AddSeconds(4) }
if ($case -eq 'other-installation') {
    $global:cimProcesses += [pscustomobject]@{ ProcessId = 200; ParentProcessId = 10; ExecutablePath = 'C:\OtherQQ\QQ.exe'; CreationDate = $stamp }
    $global:fakeProcesses[200] = [pscustomobject]@{ Id = 200; Path = 'C:\OtherQQ\QQ.exe'; StartTime = $stamp }
}
if ($case -eq 'other-isolated-instance') {
    $global:cimProcesses += [pscustomobject]@{ ProcessId = 201; ParentProcessId = 10; ExecutablePath = $target; CreationDate = $stamp }
}
# Every process command the production helper uses is overridden locally.
# No real process enumeration, stop, wait or application launch takes place.
function Get-Process {
    [CmdletBinding()] param([Parameter(Position=0)][string]$Name, [int]$Id)
    if ($PSBoundParameters.ContainsKey('Id')) { return $global:fakeProcesses[$Id] }
    return @($global:fakeProcesses.Values)
}
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return $global:cimProcesses }
function Stop-Process { [CmdletBinding()] param([int]$Id) $global:stopped += $Id; $global:fakeProcesses.Remove($Id) }
function Wait-Process { [CmdletBinding()] param([int]$Id, [int]$Timeout) }
function Start-Process {
    [CmdletBinding()] param([string]$FilePath, [string[]]$ArgumentList, [string]$WorkingDirectory, [string]$WindowStyle, [switch]$PassThru, [string]$RedirectStandardOutput, [string]$RedirectStandardError)
    if ($FilePath -ne $global:testExe -or $WindowStyle -ne 'Hidden' -or $WorkingDirectory -ne (Split-Path $global:testExe)) { throw 'Wrong isolated executable or window settings.' }
    $expectedProfile = '--user-data-dir="' + (Join-Path $ProjectRoot 'runtime\snowcat\qq-profile') + '"'
    if ($ArgumentList.Count -ne 2 -or $ArgumentList[1] -ne $expectedProfile) { throw 'Unexpected launch arguments.' }
    $global:testStarted = $true
    $global:quickAccountPresent = [bool]$env:NAPCAT_QUICK_ACCOUNT
    $global:localImageFlagAtStart = $env:AGY_QQ_EVENT_LOCAL_IMAGES
    return [pscustomobject]@{ Id = 102; StartTime = $stamp.AddSeconds(2) }
}
$env:NAPCAT_QUICK_ACCOUNT = 'fixture-account'
$env:AGY_QQ_EVENT_LOCAL_IMAGES = '0'
$ok = $true
$failure = ''
try { & $HelperPath -ProjectRoot $ProjectRoot -CheckOnly:$checkOnly | Out-Null } catch { $ok = $false; $failure = $_.Exception.Message }
@{ ok = $ok; failure = $failure; stopped = @($global:stopped); started = $global:testStarted; quickAccountPresent = $global:quickAccountPresent; inheritedAccount = $env:NAPCAT_QUICK_ACCOUNT; localImageFlagAtStart = $global:localImageFlagAtStart; localImageFlagAfter = $env:AGY_QQ_EVENT_LOCAL_IMAGES; remaining = @($global:fakeProcesses.Keys) } | ConvertTo-Json -Compress
`);
    for (const scenario of ['success', 'root-reused', 'child-reused', 'other-installation', 'other-isolated-instance', 'check-only-other-installation', 'check-only-root-reused', 'check-only-child-reused', 'check-only-other-isolated-instance']) {
      // A successful restart writes a new PID. Reset the fixture before every
      // scenario so later cases reach their intended identity guard.
      const processRecord = JSON.stringify({ pid: 100, started: '2026-11-16T01:00:00.1234567Z', exe: join(runtime, 'qq/QQ.exe') });
      await writeFile(join(runtime, 'process.json'), processRecord);
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner, '-ProjectRoot', directory, '-HelperPath', resolve('scripts/qq-logout.ps1'), '-Scenario', scenario], { windowsHide: true, timeout: 15_000, env:{...process.env,AGY_QQ_DATA_DIR:''} });
      const result = JSON.parse(stdout.trim());
      assert.equal(await readFile(configFixture, 'utf8'), 'user configuration fixture must remain unchanged');
      const checkOnly = scenario.startsWith('check-only-');
      const scenarioCase = scenario.replace(/^check-only-/, '');
      if (checkOnly) {
        assert.deepEqual(result.stopped, [], scenario);
        assert.equal(result.started, false, scenario);
        assert.equal(result.inheritedAccount, 'fixture-account', scenario);
        assert.equal(result.localImageFlagAfter, '0', 'CheckOnly must not mutate the inherited image-event flag');
        assert.equal(await readFile(join(runtime, 'process.json'), 'utf8'), processRecord);
      }
      if (scenarioCase === 'success' || scenarioCase === 'other-installation') {
        assert.equal(result.ok, true, `${scenario}: ${result.failure}`);
        if (!checkOnly) {
          assert.deepEqual(result.stopped, [100, 101]);
          assert.equal(result.started, true);
          assert.equal(result.quickAccountPresent, false);
          assert.equal(result.localImageFlagAtStart, '1', 'Every isolated logout restart must preserve the local image-event opt-in');
        }
        if (scenarioCase === 'other-installation') assert.ok(result.remaining.includes(200), 'Ordinary QQ must remain running');
      } else {
        assert.equal(result.ok, false, scenario);
        assert.deepEqual(result.stopped, [], scenario);
        assert.equal(result.started, false, scenario);
        const errors: Record<string, RegExp> = {
          'root-reused': /Cannot verify the recorded isolated QQ process identity/,
          'child-reused': /A QQ child process changed during identity verification/,
          'other-isolated-instance': /Another instance of the isolated QQ executable is running/,
        };
        assert.match(result.failure, errors[scenarioCase], scenario);
      }
    }
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    await rm(directory, { recursive: true, force: true });
  }
});
