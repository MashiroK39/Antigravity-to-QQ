import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { request as httpRequest } from 'node:http';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';
import type { DesktopSnapshot } from '../src/types.js';
import { taskHistoryFixture } from './task-history-fixture.js';

// A binding regression must never overwrite the user's real data/config.json,
// including when the production guard itself is broken.
const temporaryPrefix = 'agy-qq-server-test-';
const temporaryData = mkdtempSync(join(tmpdir(), temporaryPrefix));
const previousDataDir = process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR = temporaryData;
const { managementServer } = await import('../src/server.js');
const { configPath } = await import('../src/config.js');
const { Store } = await import('../src/store.js');
assert.equal(resolve(configPath), resolve(temporaryData, 'config.json'));
after(() => {
  if (previousDataDir === undefined) delete process.env.AGY_QQ_DATA_DIR;
  else process.env.AGY_QQ_DATA_DIR = previousDataDir;
  assert.equal(dirname(resolve(temporaryData)), resolve(tmpdir()));
  assert.ok(basename(temporaryData).startsWith(temporaryPrefix));
  rmSync(temporaryData, { recursive: true, force: true });
});

test('management API requires a Bearer or browser session, local Host and same Origin, and never exposes tokens',async()=>{
  const config:Config={port:0,onebotPort:18301,adminToken:'a'.repeat(64),onebotToken:'b'.repeat(64),allowedUserIds:['123456789'],allowedGroupIds:[],enabled:false,endpoints:['http://127.0.0.1:9222'],timeoutMs:10000,persona:'',groupReply:{probability:0,cooldownSeconds:60},groupOverrides:{}};
  const fake={config,store:{list:()=>[],listSessions:()=>[],listConversationPersonas:()=>[],listPersonas:()=>[],blockers:()=>[],next:()=>undefined,hasUnfinishedTasks:()=>false},qq:{getStatus:()=>({connectionCount:0})},desktop:{discover:async()=>[]},getStatus:()=>({blockers:[]}),pump:async()=>{}} as unknown as Coordinator;
  const server=managementServer(config,fake);server.listen(0,'127.0.0.1');await once(server,'listening');
  config.port=(server.address() as {port:number}).port;
  const base=`http://127.0.0.1:${config.port}`;
  const auth={Authorization:`Bearer ${config.adminToken}`};
  try{
    assert.equal((await fetch(base+'/api/status')).status,401);
    const wrongHost=await new Promise<number|undefined>((resolve,reject)=>{const req=httpRequest(base+'/api/status',{headers:{...auth,Host:'attacker.invalid'}},res=>{res.resume();resolve(res.statusCode)});req.on('error',reject);req.end();});
    assert.equal(wrongHost,403);
    assert.equal((await fetch(base+'/api/status',{headers:{...auth,Origin:'https://attacker.invalid'}})).status,403);
    const status=await fetch(base+'/api/status',{headers:auth});assert.equal(status.status,200);
    const text=await status.text();assert.ok(!text.includes(config.adminToken));assert.ok(!text.includes(config.onebotToken));
    assert.equal(JSON.parse(text).config.replyOnReceipt,false,'Missing receipt settings default to disabled');
    assert.deepEqual(JSON.parse(text).config.adminUserIds,[],'Missing admin settings must not inherit chat permissions');
    const invalid=await fetch(base+'/api/settings',{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({endpoints:['https://attacker.invalid']})});
    assert.equal(invalid.status,400);assert.deepEqual(config.endpoints,['http://127.0.0.1:9222']);
    const enable=await fetch(base+'/api/settings',{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:'{"enabled":true}'});
    assert.equal(enable.status,200);assert.equal(config.enabled,true,'QQ bridging can be enabled without a manually selected local-test conversation');
    const root=await fetch(base);assert.equal(root.status,200);
    const csp = root.headers.get('content-security-policy') || '';
    assert.match(csp,/frame-ancestors 'none'/);
    const directives = new Map(csp.split(';').map(part => part.trim().split(/\s+/)).filter(parts => parts[0]).map(([name, ...sources]) => [name, sources]));
    assert.deepEqual(directives.get('default-src'), ["'self'"]);
    assert.ok(directives.get('img-src')?.includes('blob:'), 'QR blob URLs must be explicitly allowed by img-src');
    assert.ok(directives.get('img-src')?.includes("'self'"));
    assert.ok(!directives.get('img-src')?.includes('*'));
  }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});

test('dashboard renders user messages as text and clears bootstrap token from the URL',async()=>{
  const status={config:{enabled:false,allowedUserIds:['123456789'],allowedGroupIds:[],endpoints:['http://127.0.0.1:9222']},qq:{connectionCount:0},bridge:{blockers:[]},tasks:[{id:'test-123456789',created_at:Date.now(),source:'local',status:'completed',prompt:'<img src=x onerror="window.pwned=true">',result:'hello <script>bad()</script>',deliveries:[]}]};
  const dom=new JSDOM(readFileSync('public/index.html','utf8'),{url:'http://127.0.0.1:18300/#token=test-token',runScripts:'dangerously',beforeParse(window){(window as any).fetch=async(url:string)=>({ok:true,json:async()=>url.startsWith('/api/tasks?')?taskHistoryFixture(url,status.tasks):status});}});
  try{
    await new Promise(r=>setTimeout(r,30));
    assert.equal(dom.window.location.hash,'');assert.equal(dom.window.sessionStorage.getItem('agyQQToken'),'test-token');
    assert.equal(dom.window.document.querySelector('#tasks img'),null);assert.equal((dom.window as any).pwned,undefined);
    assert.match(dom.window.document.querySelector('#tasks')!.textContent || '',/<img src=x/);
    assert.equal((dom.window.document.querySelector('#owners') as HTMLInputElement).value,'123456789');
    assert.equal((dom.window.document.querySelector('#reply-on-receipt') as HTMLInputElement).checked,false,'Missing receipt settings default the checkbox to disabled');
  }finally{dom.window.close();}
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function eventually(predicate: () => boolean, description: string) {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(description);
    await delay(2);
  }
}
function qrDashboard(decode: () => Promise<void>) {
  const status = { config: { enabled: false, allowedUserIds: [], allowedGroupIds: [], endpoints: [] }, qq: { connectionCount: 0 }, bridge: { blockers: [] }, tasks: [] };
  const requests: string[] = [];
  const objectUrls: string[] = [];
  const revokedUrls: string[] = [];
  const dom = new JSDOM(readFileSync('public/index.html', 'utf8'), {
    url: 'http://127.0.0.1:18300/#token=qr-test-token', runScripts: 'dangerously',
    beforeParse(window) {
      (window as any).fetch = async (url: string) => {
        requests.push(String(url));
        if (url === '/api/status') return { ok: true, json: async () => status };
        if (url.startsWith('/api/tasks?')) return { ok: true, json: async () => taskHistoryFixture(url,status.tasks) };
        if (url === '/api/qq/qr') return { ok: true, blob: async () => new window.Blob(['test PNG bytes'], { type: 'image/png' }) };
        if (url === '/api/qq/refresh') return { ok: true, json: async () => ({ ok: true }) };
        throw new Error(`Unexpected request: ${url}`);
      };
      window.URL.createObjectURL = (blob: Blob) => {
        assert.equal(blob.type, 'image/png');
        const url = `blob:http://127.0.0.1:18300/fixture-${objectUrls.length + 1}`;
        objectUrls.push(url); return url;
      };
      window.URL.revokeObjectURL = (url: string) => { revokedUrls.push(url); };
      window.HTMLImageElement.prototype.decode = decode;
    },
  });
  return { dom, requests, objectUrls, revokedUrls,
    setConnectionCount(count: number) { status.qq.connectionCount = count; },
    get qr() { return dom.window.document.getElementById('qr') as HTMLImageElement; },
    get qrState() { return dom.window.document.getElementById('qr-state')!; },
    get showButton() { return dom.window.document.getElementById('show-qr') as HTMLButtonElement; },
    get refreshButton() { return dom.window.document.getElementById('refresh-qr') as HTMLButtonElement; },
  };
}

test('dashboard waits for QR image decoding before asking to scan and prevents concurrent QR actions', async () => {
  const decoding = deferred<void>();
  let decodeCalls = 0;
  const page = qrDashboard(() => { decodeCalls++; return decoding.promise; });
  try {
    await eventually(() => decodeCalls === 1, 'QR loading did not wait for image.decode()');
    assert.doesNotMatch(page.qrState.textContent || '', /请用手机 QQ 扫描/);
    assert.equal(page.showButton.disabled, true);
    assert.equal(page.refreshButton.disabled, true);
    page.showButton.click(); page.refreshButton.click();
    await delay(10);
    assert.equal(page.requests.filter(url => url === '/api/qq/qr').length, 1);
    assert.equal(page.requests.filter(url => url === '/api/qq/refresh').length, 0);
    decoding.resolve();
    await eventually(() => !page.showButton.disabled && !page.refreshButton.disabled && /请用手机 QQ 扫描/.test(page.qrState.textContent || ''), 'Decoded QR did not become ready to scan');
    assert.equal(page.qr.style.display, 'block');
    assert.equal(page.qr.src, page.objectUrls[0]);
  } finally { decoding.resolve(); page.dom.window.close(); }
});

test('QR decoding failure after refresh hides the stale image, displays failure, and restores both buttons', async () => {
  const first = deferred<void>(), second = deferred<void>();
  let decodeCalls = 0;
  const page = qrDashboard(() => (++decodeCalls === 1 ? first.promise : second.promise));
  try {
    await eventually(() => decodeCalls === 1, 'Initial QR did not reach decoding');
    first.resolve();
    await eventually(() => !page.refreshButton.disabled && page.qr.style.display === 'block', 'Initial QR did not finish loading');
    page.refreshButton.click();
    await eventually(() => decodeCalls === 2, 'Refreshed QR did not reach decoding');
    assert.equal(page.showButton.disabled, true);
    assert.equal(page.refreshButton.disabled, true);
    assert.doesNotMatch(page.qrState.textContent || '', /请用手机 QQ 扫描/);
    second.reject(new Error('invalid QR image'));
    await eventually(() => !page.showButton.disabled && !page.refreshButton.disabled, 'QR buttons remained disabled after decode failure');
    assert.equal(page.qr.style.display, 'none');
    assert.match(page.qrState.textContent || '', /失败/);
    assert.doesNotMatch(page.qrState.textContent || '', /请用手机 QQ 扫描/);
    assert.equal(page.requests.filter(url => url === '/api/qq/refresh').length, 1);
    assert.ok(page.revokedUrls.includes(page.objectUrls[0]), 'Refreshing should release the previous object URL');
  } finally { first.resolve(); second.resolve(); page.dom.window.close(); }
});

test('QQ connection hides and revokes the QR and keeps QR controls disabled after an in-flight decode finishes', async () => {
  const decoding = deferred<void>();
  let decodeCalls = 0;
  const page = qrDashboard(() => { decodeCalls++; return decoding.promise; });
  const refreshStatus = () => page.dom.window.document.getElementById('refresh')!.click();
  try {
    await eventually(() => decodeCalls === 1, 'QR did not start decoding');
    assert.equal(page.objectUrls.length, 1);
    page.setConnectionCount(1); refreshStatus();
    await eventually(() => /QQ 已连接/.test(page.qrState.textContent || ''), 'Login did not replace the QR instructions');
    assert.equal(page.qr.style.display, 'none');
    assert.equal(page.qr.hasAttribute('src'), false);
    assert.ok(page.revokedUrls.includes(page.objectUrls[0]));
    assert.equal(page.showButton.disabled, true); assert.equal(page.refreshButton.disabled, true);
    decoding.resolve(); await delay(10);
    assert.match(page.qrState.textContent || '', /QQ 已连接/);
    assert.doesNotMatch(page.qrState.textContent || '', /请用手机 QQ 扫描/);
    assert.equal(page.qr.style.display, 'none');
    assert.equal(page.showButton.disabled, true); assert.equal(page.refreshButton.disabled, true);
    page.showButton.click(); page.refreshButton.click(); await delay(10);
    assert.equal(page.requests.filter(url => url === '/api/qq/qr').length, 1);
    assert.equal(page.requests.filter(url => url === '/api/qq/refresh').length, 0);
    page.setConnectionCount(0); refreshStatus();
    await eventually(() => !page.showButton.disabled && !page.refreshButton.disabled, 'QR controls did not recover after disconnect');
    assert.match(page.qrState.textContent || '', /QQ 未连接/);
    assert.equal(page.qr.style.display, 'none');
  } finally { decoding.resolve(); page.dom.window.close(); }
});

test('binding rejects a task arriving during the asynchronous snapshot and preserves persisted settings', async () => {
  const endpoint = 'http://127.0.0.1:9222';
  const config: Config = {
    port: 0, onebotPort: 18301, adminToken: 'a'.repeat(64), onebotToken: 'b'.repeat(64),
    allowedUserIds: ['123456789'], allowedGroupIds: [], enabled: true, endpoints: [endpoint], timeoutMs: 10000,
    persona: '', groupReply: { probability: 0, cooldownSeconds: 60 }, groupOverrides: {},
    desktop: { endpoint, targetId: 'old-target', targetTitle: 'Old window', conversationKey: 'id:old', conversationTitle: 'Old conversation' },
  };
  const store = new Store(':memory:');
  let snapshotEntered!: () => void;
  const entered = new Promise<void>(resolve => { snapshotEntered = resolve; });
  let resolveSnapshot!: (snapshot: DesktopSnapshot) => void;
  const snapshotGate = new Promise<DesktopSnapshot>(resolve => { resolveSnapshot = resolve; });
  const fake = {
    config, store, qq: { getStatus: () => ({ connectionCount: 0 }) },
    desktop: {
      discover: async () => [{ endpoint, id: 'new-target', title: 'New window', url: 'https://127.0.0.1/c/new' }],
      snapshot: async () => { snapshotEntered(); return snapshotGate; },
    },
    getStatus: () => ({ blockers: [] }), pump: async () => {},
  } as unknown as Coordinator;
  const server = managementServer(config, fake);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  config.port = (server.address() as { port: number }).port;
  const original = structuredClone(config);
  const originalFile = JSON.stringify(config, null, 2) + '\n';
  writeFileSync(configPath, originalFile);
  const controller = new AbortController();
  let responsePromise: Promise<Response> | undefined;
  try {
    responsePromise = fetch(`http://127.0.0.1:${config.port}/api/bind`, {
      method: 'POST', signal: controller.signal,
      headers: { Authorization: `Bearer ${config.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint, targetId: 'new-target' }),
    });
    await Promise.race([entered, delay(1000).then(() => { throw new Error('Binding did not reach the snapshot gate'); })]);
    const catalogDuringBind = await fetch(`http://127.0.0.1:${config.port}/api/generation-options`, {
      method: 'POST', headers: { Authorization: `Bearer ${config.adminToken}`, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(catalogDuringBind.status, 400, 'Reading a menu must not race with an in-flight binding');
    assert.match((await catalogDuringBind.json() as { error: string }).error, /选择窗口/);
    const queued = store.enqueue({ selfId: '55555', kind: 'private', userId: '123456789', messageId: '1', text: 'Arrived while binding', segments: [] });
    assert.ok(queued);
    resolveSnapshot({ targetId: 'new-target', targetTitle: 'New window', conversationKey: 'id:new', conversationTitle: 'New conversation', draft: '', busy: false, waiting: false, messages: [] });
    const response = await responsePromise;
    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: string }).error, /检查期间有新任务/);
    assert.deepEqual(config, original);
    assert.equal(readFileSync(configPath, 'utf8'), originalFile);
    assert.equal(store.get(queued.id)?.status, 'queued');
  } finally {
    controller.abort();
    if (responsePromise) await responsePromise.catch(() => {});
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test('settings persist persona and group policies atomically, expose independent sessions, and support group-only access', async () => {
  const endpoint = 'http://127.0.0.1:9222';
  const config: Config = {
    port: 0, onebotPort: 18301, adminToken: 'c'.repeat(64), onebotToken: 'd'.repeat(64),
    allowedUserIds: [], allowedGroupIds: ['123456'], enabled: false, endpoints: [endpoint], timeoutMs: 10000,
    persona: '', groupReply: { probability: 0, cooldownSeconds: 60 }, groupOverrides: {},
    desktop: { endpoint, targetId: 'window', targetTitle: 'Desktop', conversationKey: 'id:local', conversationTitle: 'Local test' },
  };
  const sessions = [
    { key: '55555:private:11111', selfId: '55555', kind: 'private', peerId: '11111', createdAt: 1, updatedAt: 2 },
    { key: '55555:group:123456', selfId: '55555', kind: 'group', peerId: '123456', createdAt: 3, updatedAt: 4, binding: { ...config.desktop, conversationKey: 'id:group', conversationTitle: 'QQ group' } },
  ];
  let pumpCalls = 0;
  const fake = {
    config, store: { list: () => [], listSessions: () => sessions, listConversationPersonas: () => [], listPersonas: () => [], hasUnfinishedTasks: () => false, closePrivateWindows: () => {} }, qq: { getStatus: () => ({ connectionCount: 1 }) },
    desktop: {}, getStatus: () => ({ blockers: [] }), pump: async () => { pumpCalls++; },
  } as unknown as Coordinator;
  const server = managementServer(config, fake);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  config.port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${config.port}`;
  const headers = { Authorization: `Bearer ${config.adminToken}`, 'Content-Type': 'application/json' };
  const settings = (value: unknown) => fetch(base + '/api/settings', { method: 'POST', headers, body: JSON.stringify(value) });
  try {
    const input = { persona: '请用中文回答。\n保持简洁。', adminUserIds: ['123456789','234567890','123456789'], groupReply: { probability: 0.25, cooldownSeconds: 30 }, groupOverrides: { '123456': { probability: 1, cooldownSeconds: 0 }, '234567': { probability: 0, cooldownSeconds: 86400 } }, generation: { model: 'Observed Model', thinkingLevel: 'observed-level' }, replyOnReceipt: false, enabled: true, adminToken: 'do-not-replace' };
    assert.equal((await settings({...input,privateDebounceMs:2000,typingIndicator:false})).status, 200);
    assert.equal(config.enabled, true);
    assert.equal(config.persona, input.persona);
    assert.deepEqual(config.groupReply, input.groupReply);
    assert.deepEqual(config.groupOverrides, input.groupOverrides);
    assert.deepEqual(config.generation, input.generation);
    assert.equal(config.replyOnReceipt,false);
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(persisted.persona, input.persona);
    assert.deepEqual(persisted.groupOverrides, input.groupOverrides);
    assert.deepEqual(persisted.generation, input.generation);
    assert.equal(persisted.replyOnReceipt,false);
    assert.equal(persisted.privateDebounceMs,2000);
    assert.equal(persisted.typingIndicator,false);
    assert.equal(persisted.adminToken, 'c'.repeat(64));
    assert.deepEqual(persisted.adminUserIds,['123456789','234567890']);
    assert.equal(pumpCalls, 1);
    const statusResponse = await fetch(base + '/api/status', { headers });
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json() as any;
    assert.deepEqual(status.sessions, sessions);
    assert.equal(status.config.persona, input.persona);
    assert.deepEqual(status.config.groupReply, input.groupReply);
    assert.deepEqual(status.config.groupOverrides, input.groupOverrides);
    assert.deepEqual(status.config.generation, input.generation);
    assert.equal(status.config.replyOnReceipt,false);
    assert.equal(status.config.privateDebounceMs,2000);
    assert.equal(status.config.typingIndicator,false);
    assert.equal(status.config.adminToken, undefined);
    assert.equal(status.config.onebotToken, undefined);
    assert.deepEqual(status.config.adminUserIds,['123456789','234567890']);
    for(const privateDebounceMs of [3500,4000,4500,5000,5500,6000]){
      assert.equal((await settings({privateDebounceMs})).status,200);
      assert.equal(config.privateDebounceMs,privateDebounceMs);
      assert.equal(JSON.parse(readFileSync(configPath,'utf8')).privateDebounceMs,privateDebounceMs);
      const updated=await (await fetch(base+'/api/status',{headers})).json() as any;
      assert.equal(updated.config.privateDebounceMs,privateDebounceMs);
    }
    const savedConfig = structuredClone(config), savedFile = readFileSync(configPath, 'utf8'), savedPumpCalls = pumpCalls;
    for (const invalid of [
      { persona: '字'.repeat(20001) }, { persona: { text: 'wrong type' } },
      { groupReply: { probability: -0.01, cooldownSeconds: 60 } },
      { groupReply: { probability: 1.01, cooldownSeconds: 60 } },
      { groupReply: { probability: '0.5', cooldownSeconds: 60 } },
      { groupReply: { probability: 0.5, cooldownSeconds: -1 } },
      { groupReply: { probability: 0.5, cooldownSeconds: 86401 } },
      { groupOverrides: { invalid: { probability: 1, cooldownSeconds: 1 } } },
      { groupOverrides: { '123456': { probability: 2, cooldownSeconds: 1 } } },
      { persona: 'should not save', groupOverrides: [] },
      ...['123456789',null,[123456789],['invalid'],['1234']].map(adminUserIds=>({persona:'should not save',adminUserIds})),
      { persona: 'should not save', generation: { thinkingLevel: 'high' } },
      { generation: { model: '' } }, { generation: { model: 'model\nnewline' } },
      { generation: { model: 'valid', unknown: 'field' } }, { generation: [] },
      ...[0,1,'false',null,{},[]].map(replyOnReceipt=>({persona:'should not save',replyOnReceipt})),
      ...[-1,1000,3001,6001,6500,'2000',null].map(privateDebounceMs=>({privateDebounceMs})),
      ...[0,1,'false',null,{},[]].map(typingIndicator=>({typingIndicator})),
      JSON.parse('{"groupOverrides":{"__proto__":{"probability":1,"cooldownSeconds":0}}}'),
    ]) {
      assert.equal((await settings(invalid)).status, 400, JSON.stringify(invalid).slice(0, 120));
      assert.deepEqual(config, savedConfig, 'Rejected settings must not partially update memory');
      assert.equal(readFileSync(configPath, 'utf8'), savedFile, 'Rejected settings must not overwrite the configuration');
    }
    assert.equal(pumpCalls, savedPumpCalls, 'Rejected settings must not restart the queue');
    assert.equal((await settings({ persona: '', groupOverrides: {} })).status, 200);
    assert.equal(config.persona, ''); assert.deepEqual(config.groupOverrides, {});
    assert.deepEqual(config.generation, input.generation, 'Saving other settings must preserve model defaults');
    assert.equal(config.replyOnReceipt,false,'Saving other settings must preserve disabled receipt notices');
    assert.equal((await settings({ generation: {} })).status, 200);
    assert.deepEqual(config.generation, {});
    assert.equal((await settings({replyOnReceipt:true})).status,200);
    assert.equal(config.replyOnReceipt,true);
    assert.equal(JSON.parse(readFileSync(configPath,'utf8')).replyOnReceipt,true);
    const chatAllowlist=[...config.allowedUserIds];
    assert.equal((await settings({adminUserIds:[]})).status,200);
    const cleared=await (await fetch(base+'/api/status',{headers})).json() as any;
    assert.deepEqual(cleared.config.adminUserIds,[]);
    assert.deepEqual(JSON.parse(readFileSync(configPath,'utf8')).adminUserIds,[]);
    assert.deepEqual(config.allowedUserIds,chatAllowlist,'Removing admin permissions must preserve ordinary chat access');
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});

test('access settings restore and edit admin QQ IDs, retain drafts across polling and language changes, and allow clearing admins',async()=>{
  const status={config:{enabled:true,allowedUserIds:['12345','23456','34567'],adminUserIds:['12345'],allowedGroupIds:['45678'],endpoints:['http://127.0.0.1:9222']},qq:{connectionCount:1},bridge:{blockers:[]},tasks:[],sessions:[]};
  const saves:Record<string,unknown>[]=[];
  let poll!:()=>Promise<void>;
  const dom=new JSDOM(readFileSync('public/index.html','utf8'),{url:'http://127.0.0.1:18300/#token=admin-ui-test',runScripts:'dangerously',beforeParse(window){
    window.setInterval=((callback:()=>Promise<void>)=>{poll=callback;return 1;}) as any;
    (window as any).fetch=async(url:string,options:RequestInit={})=>{
      assert.equal((options.headers as Record<string,string>).Authorization,'Bearer admin-ui-test');
      if(url==='/api/status')return {ok:true,json:async()=>structuredClone(status)};
      if(url.startsWith('/api/tasks?'))return {ok:true,json:async()=>taskHistoryFixture(url,[])};
      if(url==='/api/settings'){
        const value=JSON.parse(String(options.body));saves.push(value);Object.assign(status.config,value,{adminUserIds:[...new Set(value.adminUserIds)]});
        return {ok:true,json:async()=>({ok:true})};
      }
      throw Error('Unexpected request: '+url);
    };
  }});
  const byId=(id:string)=>dom.window.document.getElementById(id)!;
  const admins=byId('admins') as HTMLInputElement;
  const label=()=>dom.window.document.querySelector('label[for="admins"]')!.textContent;
  const language=(value:string)=>{const select=byId('ui-language') as HTMLSelectElement;select.value=value;select.dispatchEvent(new dom.window.Event('change'));};
  const save=async(count:number)=>{byId('notice').textContent='';byId('save').click();await eventually(()=>saves.length===count&&byId('notice').textContent==='操作完成','Access settings did not finish saving');};
  try{
    await eventually(()=>admins.value==='12345','Saved admins must load from status');
    assert.equal(label(),'管理员QQ');assert.match(byId('admins-help').textContent!,/必须同时在私聊白名单/);
    admins.value='12345，23456 34567,12345';
    await poll();assert.equal(admins.value,'12345，23456 34567,12345','Polling must preserve unsaved admin edits');
    language('en');await eventually(()=>label()==='Administrator QQ IDs','Admin label must translate');
    assert.match(byId('admins-help').textContent!,/must also be in the private chat allowlist/);
    assert.equal(admins.value,'12345，23456 34567,12345');
    language('zh-CN');await eventually(()=>label()==='管理员QQ','Chinese label must restore');
    await save(1);
    assert.deepEqual(saves[0],{allowedUserIds:['12345','23456','34567'],adminUserIds:['12345','23456','34567','12345'],allowedGroupIds:['45678'],endpoints:['http://127.0.0.1:9222']});
    admins.value='';await poll();assert.equal(admins.value,'');await save(2);
    assert.deepEqual(saves[1].adminUserIds,[]);assert.deepEqual(status.config.adminUserIds,[]);
    assert.deepEqual(status.config.allowedUserIds,['12345','23456','34567']);
  }finally{dom.window.close();}
});

test('dashboard edits human-readable group policies, preserves drafts during refresh, and renders persona and sessions safely', async () => {
  const attack = '<img src=x onerror="window.pwned=true">';
  const status = {
    config: { enabled: false, allowedUserIds: ['11111'], allowedGroupIds: ['123456'], endpoints: ['http://127.0.0.1:9222'], persona: '</textarea>' + attack, groupReply: { probability: 0.25, cooldownSeconds: 60 }, groupOverrides: { '123456': { probability: 0.5, cooldownSeconds: 10 } } },
    qq: { connectionCount: 1 }, bridge: { blockers: [] }, tasks: [],
    sessions: [{ key: 'self:group:123456', selfId: '55555', kind: 'group', peerId: '123456', binding: { conversationTitle: attack, conversationKey: 'id:group' } }, { key: 'self:private:11111', selfId: '55555', kind: 'private', peerId: '11111' }],
  };
  const saves: Record<string, any>[] = [];
  const dom = new JSDOM(readFileSync('public/index.html', 'utf8'), {
    url: 'http://127.0.0.1:18300/#token=policy-token', runScripts: 'dangerously',
    beforeParse(window) {
      (window as any).fetch = async (url: string, options: any) => {
        assert.equal(options.headers.Authorization, 'Bearer policy-token');
        if (url === '/api/status') return { ok: true, json: async () => status };
        if (url.startsWith('/api/tasks?')) return { ok: true, json: async () => taskHistoryFixture(url,status.tasks) };
        if (url === '/api/settings') { saves.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ ok: true }) }; }
        throw new Error('Unexpected request: ' + url);
      };
    },
  });
  const byId = (id: string) => dom.window.document.getElementById(id)!;
  const input = (id: string) => byId(id) as HTMLInputElement;
  try {
    await eventually(() => !!dom.window.document.querySelector('.override'), 'Group override editor did not initialize');
    assert.equal(input('group-probability').value, '25');
    assert.equal(input('persona').value, status.config.persona);
    assert.equal(dom.window.document.querySelector('#sessions img'), null);
    assert.equal((dom.window as any).pwned, undefined);
    assert.match(byId('sessions').textContent || '', /<img src=x/);
    assert.match(byId('sessions').textContent || '', /群聊 · 123456/);
    assert.match(byId('sessions').textContent || '', /私聊 · 11111/);
    assert.equal(dom.window.location.hash, '');
    input('persona').value = '新的人设';
    input('group-probability').value = '12.5';
    input('group-cooldown').value = '120';
    (dom.window.document.querySelector('.override .probability') as HTMLInputElement).value = '75';
    byId('refresh').click();
    await delay(10);
    assert.equal(input('persona').value, '新的人设');
    assert.equal(input('group-probability').value, '12.5');
    byId('notice').textContent = '';
    byId('save-group-settings').click();
    await eventually(() => saves.length === 1 && byId('notice').textContent === '操作完成', 'Group settings did not finish saving');
    assert.deepEqual(saves[0], { groupReply: { probability: 0.125, cooldownSeconds: 120 }, groupOverrides: { '123456': { probability: 0.75, cooldownSeconds: 10 } } });
    assert.equal(input('persona').value, '新的人设', 'Saving group policies must not discard the independent persona draft');
    byId('add-group-override').click();
    const rows = dom.window.document.querySelectorAll('.override');
    assert.equal(rows.length, 2);
    (rows[1].querySelector('.group-id') as HTMLInputElement).value = '123456';
    byId('save-group-settings').click(); await delay(10);
    assert.equal(saves.length, 1, 'Duplicate group policies should not overwrite each other');
    assert.match(byId('notice').textContent || '', /只能设置一次/);
    (rows[1].querySelector('button') as HTMLButtonElement).click();
    input('group-probability').value = '';
    byId('save-group-settings').click(); await delay(10);
    assert.equal(saves.length, 1, 'Blank probability should not silently become zero');
  } finally { dom.window.close(); }
});

test('model catalogue uses an authenticated paused idle explicit window and excludes competing desktop operations', async () => {
  const endpoint = 'http://127.0.0.1:9222';
  const config: Config = {
    port: 0, onebotPort: 18301, adminToken: 'e'.repeat(64), onebotToken: 'f'.repeat(64),
    allowedUserIds: ['123456'], allowedGroupIds: [], enabled: false, endpoints: [endpoint], timeoutMs: 10000,
    generation: { model: 'saved model' },
    desktop: { endpoint, targetId: 'bound-window', targetTitle: 'Desktop', conversationKey: 'id:local', conversationTitle: 'Local test' },
  };
  const bound = { ...config.desktop! };
  const catalogue = { current: { model: 'observed', label: 'Observed' }, models: [{ id: 'observed', label: 'Observed', available: true, thinkingLevels: [] }] };
  let activeTaskId: string | undefined, blocked = false, queued = false, calls = 0, failRead = false;
  let readGate: ReturnType<typeof deferred<void>> | undefined;
  const fake = {
    config, store: { blockers: () => blocked ? [{}] : [], next: () => queued ? {} : undefined },
    qq: { getStatus: () => ({ connectionCount: 1 }) },
    desktop: { resolveWindow: async () => { throw new Error('Fixture has no automatically resolvable chat window'); }, getGenerationOptions: async (locator: unknown) => { calls++; assert.deepEqual(locator, bound); if (readGate) await readGate.promise; if (failRead) throw new Error('Desktop menu unavailable'); return catalogue; } },
    getStatus: () => ({ activeTaskId, blockers: blocked ? ['blocked'] : [] }), pump: async () => {},
  } as unknown as Coordinator;
  const server = managementServer(config, fake); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  config.port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${config.port}`, headers = { Authorization: `Bearer ${config.adminToken}`, 'Content-Type': 'application/json' };
  const post = (path: string, value: unknown = {}) => fetch(base + '/api/' + path, { method: 'POST', headers, body: JSON.stringify(value) });
  let pendingRead: Promise<Response> | undefined;
  try {
    assert.equal((await fetch(base + '/api/generation-options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(base + '/api/generation-options', { headers })).status, 404, 'Menu reads must use the explicit POST action');
    assert.equal((await fetch(base + '/api/generation-options', { method: 'POST', headers: { ...headers, Origin: 'https://attacker.invalid' }, body: '{}' })).status, 403);
    assert.equal((await post('generation-options', { endpoint: 'http://127.0.0.1:9000', targetId: 'other' })).status, 400);
    config.enabled = true; assert.equal((await post('generation-options')).status, 400); config.enabled = false;
    activeTaskId = 'active'; assert.equal((await post('generation-options')).status, 400); activeTaskId = undefined;
    blocked = true; assert.equal((await post('generation-options')).status, 400); blocked = false;
    queued = true; assert.equal((await post('generation-options')).status, 400); queued = false;
    delete config.desktop;
    const unresolved = await post('generation-options'); assert.equal(unresolved.status, 400);
    assert.match((await unresolved.json() as {error:string}).error, /Fixture has no automatically resolvable chat window/);
    config.desktop = { ...bound };
    assert.equal(calls, 0, 'Invalid conditions and unresolved windows must not open the model menu');
    const success = await post('generation-options'); assert.equal(success.status, 200); assert.deepEqual(await success.json(), catalogue);
    assert.deepEqual(config.generation, { model: 'saved model' }, 'Reading options must not save or apply model preferences');
    readGate = deferred<void>(); pendingRead = post('generation-options');
    await eventually(() => calls === 2, 'Catalogue read did not reach its async gate');
    for (const [path, value] of [
      ['generation-options', {}], ['settings', { enabled: true }],
      ['bind', { endpoint, targetId: bound.targetId }], ['unbind', {}], ['test', { prompt: 'must not submit' }],
    ] as const) assert.equal((await post(path, value)).status, 400, path + ' must not race with a menu read');
    assert.equal(config.enabled, false); assert.deepEqual(config.desktop, bound); assert.equal(calls, 2);
    readGate.resolve(); assert.equal((await pendingRead).status, 200); pendingRead = undefined; readGate = undefined;
    failRead = true; const failed = await post('generation-options'); assert.equal(failed.status, 400);
    assert.match((await failed.json() as { error: string }).error, /Desktop menu unavailable/);
    failRead = false;
    assert.equal((await post('generation-options')).status, 200, 'The menu lock must be released after errors');
    assert.equal((await post('settings', { enabled: true })).status, 200, 'Bridge can be enabled after reading finishes');
  } finally {
    readGate?.resolve(); await pendingRead?.catch(() => {});
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  }
});

test('generation editor loads actual options, preserves unknown and unsaved values, and clears defaults only explicitly', async () => {
  const attack = '<img src=x onerror="window.generationPwned=true">';
  const status = {
    config: { enabled: false, allowedUserIds: ['11111'], allowedGroupIds: [], endpoints: ['http://127.0.0.1:9222'],
      desktop: { endpoint: 'http://127.0.0.1:9222', targetId: 'window', targetTitle: 'Desktop', conversationKey: 'id:base', conversationTitle: 'Base' },
      generation: { model: 'Historical ' + attack, thinkingLevel: 'old-level' } as { model?: string; thinkingLevel?: string } },
    qq: { connectionCount: 1 }, bridge: { blockers: [] }, tasks: [], sessions: [],
  };
  const catalogue = {
    current: { model: 'model-a', thinkingLevel: 'low', label: attack },
    models: [{ id: 'model-a', label: 'Model ' + attack, available: true, defaultThinkingLevel: 'low', thinkingLevels: [{ id: 'low', label: 'Low', available: true }, { id: 'high', label: 'High', available: true }] },
      { id: 'unavailable', label: 'Unavailable', available: false, thinkingLevels: [] }],
  };
  let failRead = true, readCalls = 0;
  const saves: Record<string, any>[] = [];
  const dom = new JSDOM(readFileSync('public/index.html', 'utf8'), {
    url: 'http://127.0.0.1:18300/#token=generation-token', runScripts: 'dangerously',
    beforeParse(window) {
      (window as any).fetch = async (url: string, options: any) => {
        assert.equal(options.headers.Authorization, 'Bearer generation-token');
        if (url === '/api/status') return { ok: true, json: async () => status };
        if (url.startsWith('/api/tasks?')) return { ok: true, json: async () => taskHistoryFixture(url,status.tasks) };
        if (url === '/api/generation-options') {
          assert.equal(options.method, 'POST'); assert.equal(options.body, '{}'); readCalls++;
          if (failRead) throw new Error('Menu unavailable');
          return { ok: true, json: async () => catalogue };
        }
        if (url === '/api/settings') { const value = JSON.parse(options.body); saves.push(value); status.config.generation = value.generation; return { ok: true, json: async () => ({ ok: true }) }; }
        throw new Error('Unexpected request: ' + url);
      };
    },
  });
  const byId = (id: string) => dom.window.document.getElementById(id)!;
  const model = byId('generation-model') as HTMLSelectElement, thinking = byId('generation-thinking') as HTMLSelectElement;
  const change = (input: HTMLSelectElement, value: string) => { input.value = value; input.dispatchEvent(new dom.window.Event('change')); };
  const read = async () => {
    const before = readCalls; byId('load-generation').click();
    await eventually(() => readCalls > before && !(byId('load-generation') as HTMLButtonElement).disabled, 'Reading options did not finish');
  };
  const save = async (count: number) => {
    byId('notice').textContent = ''; byId('save-generation').click();
    await eventually(() => saves.length === count && byId('notice').textContent === '操作完成', 'Generation settings did not finish saving');
  };
  try {
    await eventually(() => model.value === status.config.generation.model, 'Saved model was not retained during initialization');
    assert.equal(thinking.value, 'old-level'); assert.match(model.selectedOptions[0].textContent || '', /尚未验证/);
    await read(); assert.match(byId('generation-load-state').textContent || '', /读取失败.*Menu unavailable/);
    assert.equal(model.value, status.config.generation.model); assert.equal(thinking.value, 'old-level'); assert.equal(saves.length, 0);
    failRead = false; await read();
    assert.equal(model.value, status.config.generation.model, 'A missing historical model must not become an empty default');
    assert.equal(thinking.value, 'old-level');
    assert.equal(dom.window.document.querySelector('#generation-model img'), null);
    assert.equal(dom.window.document.querySelector('#generation-current img'), null);
    assert.equal((dom.window as any).generationPwned, undefined);
    assert.match(byId('generation-current').textContent || '', /<img src=x/);
    assert.equal(Array.from(model.options).find(option => option.value === 'unavailable')?.disabled, true);
    change(model, 'model-a'); assert.equal(thinking.value, 'old-level', 'Incompatible old effort must require an explicit choice');
    byId('save-generation').click(); await delay(5); assert.equal(saves.length, 0);
    assert.match(byId('notice').textContent || '', /可用的思考等级/);
    change(thinking, 'high'); byId('refresh').click(); await delay(5);
    assert.equal(model.value, 'model-a'); assert.equal(thinking.value, 'high', 'Polling must preserve unsaved selections');
    await save(1); assert.deepEqual(saves[0], { generation: { model: 'model-a', thinkingLevel: 'high' } });
    change(thinking, ''); await save(2); assert.deepEqual(saves[1], { generation: { model: 'model-a' } });
    change(thinking, 'high'); failRead = true; await read();
    assert.equal(model.value, 'model-a'); assert.equal(thinking.value, 'high', 'Failed reload must preserve edits');
    change(model, ''); assert.equal(thinking.value, ''); await save(3);
    assert.deepEqual(saves[2], { generation: {} }); assert.match(byId('generation-saved').textContent || '', /跟随桌面/);
  } finally { dom.window.close(); }
});

test('receipt checkbox restores false, preserves unsaved changes during polling, and saves boolean values', async () => {
  const status = { config: { enabled: false, allowedUserIds: [], allowedGroupIds: [], endpoints: [], replyOnReceipt: false }, qq: { connectionCount: 1 }, bridge: { blockers: [] }, tasks: [], sessions: [] };
  const saves: Record<string, unknown>[] = [];
  const dom = new JSDOM(readFileSync('public/index.html','utf8'), {
    url:'http://127.0.0.1:18300/#token=receipt-token',runScripts:'dangerously',
    beforeParse(window) {
      (window as any).fetch = async (url: string, options: any) => {
        assert.equal(options.headers.Authorization,'Bearer receipt-token');
        if(url==='/api/status')return {ok:true,json:async()=>status};
        if(url.startsWith('/api/tasks?'))return {ok:true,json:async()=>taskHistoryFixture(url,status.tasks)};
        if(url==='/api/settings'){
          const value=JSON.parse(options.body);saves.push(value);Object.assign(status.config,value);
          return {ok:true,json:async()=>({ok:true})};
        }
        throw new Error('Unexpected request: '+url);
      };
    },
  });
  const byId=(id:string)=>dom.window.document.getElementById(id)!;
  const checkbox=byId('reply-on-receipt') as HTMLInputElement;
  const save=async(count:number)=>{
    byId('notice').textContent='';byId('save-receipt').click();
    await eventually(()=>saves.length===count&&byId('notice').textContent==='操作完成','Receipt setting did not finish saving');
  };
  try {
    await eventually(()=>byId('receipt-saved').textContent?.includes('不发送私聊排队提示')===true,'Disabled receipt preference did not initialize');
    assert.equal(checkbox.type,'checkbox');
    assert.equal(dom.window.getComputedStyle(checkbox).width,'18px','Checkbox must not inherit full input width');
    assert.match(byId('receipt-help').textContent||'',/正常回复结果和异常提示仍保留/);
    checkbox.click();assert.equal(checkbox.checked,true);
    byId('refresh').click();await delay(5);
    assert.equal(checkbox.checked,true,'Polling must not overwrite an unsaved enabled checkbox');
    await save(1);assert.deepEqual(saves[0],{replyOnReceipt:true});
    assert.equal(status.config.replyOnReceipt,true);
    checkbox.click();byId('refresh').click();await delay(5);
    assert.equal(checkbox.checked,false,'Polling must not overwrite an unsaved disabled checkbox');
    await save(2);assert.deepEqual(saves[1],{replyOnReceipt:false});
    assert.equal(status.config.replyOnReceipt,false);
    assert.match(byId('receipt-saved').textContent||'',/不发送私聊排队提示/);
    const select=byId('private-debounce') as HTMLSelectElement;
    assert.equal(select.value,'0');
    assert.deepEqual([...select.options].map(option=>Number(option.value)),[0,1500,2000,2500,3000,3500,4000,4500,5000,5500,6000]);
    select.value='6000';select.dispatchEvent(new dom.window.Event('change'));
    byId('refresh').click();await delay(10);
    assert.equal(select.value,'6000');
    byId('save-debounce').click();
    await eventually(()=>byId('debounce-saved').textContent?.includes('6 秒')===true,'Merge preference did not save');
    assert.deepEqual(saves[2],{privateDebounceMs:6000});
    const typing=byId('typing-indicator') as HTMLInputElement;
    assert.equal(typing.checked,true);
    typing.click();byId('refresh').click();await delay(5);
    assert.equal(typing.checked,false);
    byId('save-typing').click();
    await eventually(()=>byId('typing-saved').textContent?.includes('不显示私聊输入状态')===true,'Typing preference did not save');
    assert.deepEqual(saves[3],{typingIndicator:false});
  } finally {dom.window.close();}
});
