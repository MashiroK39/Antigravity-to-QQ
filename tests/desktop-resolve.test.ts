import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { WebSocketServer } from 'ws';
import { DesktopBridge } from '../src/desktop.js';

type WindowSpec = { id: string; schema: 'home' | 'ide' | 'unknown'; title?: string; draft?: string; busy?: boolean; waiting?: boolean; contexts?: number };
function windowHtml(spec: WindowSpec): string {
  if (spec.schema === 'unknown') return '<body><h1>Antigravity</h1><textarea aria-label="Message input"></textarea></body>';
  const composer = '<div role="combobox" contenteditable="true" data-lexical-editor="true" aria-label="Message input"></div>' +
    (spec.busy ? '<button aria-label="Stop generating">Stop</button>' : '<button data-testid="voice-start-button" aria-label="Start Voice mode"></button>') +
    (spec.waiting ? '<button>Allow once</button><button>Deny</button>' : '');
  return spec.schema === 'home'
    ? `<body class="theme-standalone"><div class="agy-shell"><div class="agy-home"><div data-testid="agent-input-box">${composer}</div></div></div></body>`
    : `<body><section class="antigravity-agent-side-panel" data-conversation-id="fixture-conversation"><h2 data-conversation-title="Existing fixture">Existing fixture</h2><div data-message-author-role="user" data-message-id="old-user">Earlier question</div><div data-message-author-role="assistant" data-message-id="old-assistant">Earlier response</div>${composer}</section></body>`;
}

async function fixture(specs: WindowSpec[], options: { duplicate?: boolean; onRequest?: () => boolean | void; onEvaluate?: () => boolean | void; advertise?: (endpoint: string) => unknown[] } = {}) {
  const windows = new Map(specs.map(spec => {
    const dom = new JSDOM(windowHtml(spec), { url: spec.schema === 'home' ? 'https://127.0.0.1/' : 'https://127.0.0.1/c/fixture-conversation', runScripts: 'outside-only' });
    if (spec.draft) dom.window.document.querySelector('[contenteditable]')!.textContent = spec.draft;
    return [spec.id, { spec, dom, clicks: 0 }];
  }));
  for (const entry of windows.values()) entry.dom.window.document.addEventListener('click', () => entry.clicks++);
  let requests = 0;
  const calls: Array<{ target: string; method: string }> = [];
  const server = createServer((_request, response) => {
    requests++;
    if (options.onRequest?.() === false) return;
    const entries = options.advertise?.(endpoint) ?? [...windows].map(([id, entry]) => ({
      id, type: 'page', title: entry.spec.title ?? 'Unlabelled window', url: entry.dom.window.location.href,
      webSocketDebuggerUrl: endpoint.replace('http:', 'ws:') + '/devtools/page/' + id,
    }));
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(options.duplicate ? [...entries, ...entries] : entries));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, request) => {
    const target = request.url!.split('/').at(-1)!, entry = windows.get(target);
    socket.on('message', raw => {
      const call = JSON.parse(raw.toString());
      calls.push({ target, method: call.method });
      let result: unknown = {};
      if (call.method === 'Runtime.enable') {
        for (let id = 1; id <= (entry?.spec.contexts ?? 1); id++) socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id, auxData: { isDefault: true } } } }));
      } else if (call.method === 'Runtime.evaluate') {
        if (options.onEvaluate?.() === false) return;
        try { result = { result: { value: entry?.dom.window.eval(call.params.expression) } }; }
        catch (error) { result = { exceptionDetails: { text: String(error) } }; }
      }
      socket.send(JSON.stringify({ id: call.id, result }));
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const bridge = new DesktopBridge({ pollMs: 25, timeoutMs: 300 });
  return { endpoint, bridge, calls, windows, sockets, get requests() { return requests; }, async close() {
    await bridge.close(); sockets.clients.forEach(socket => socket.terminate()); sockets.close(); server.close(); server.closeAllConnections();
    await once(server, 'close'); windows.forEach(entry => entry.dom.window.close());
  } };
}

test('resolver validates real home DOM without relying on titles, changing the composer, or clicking', async () => {
  const app = await fixture([{ id: 'wrong', schema: 'unknown', title: 'Antigravity' }, { id: 'home', schema: 'home', title: 'Untitled' }]);
  try {
    const before = [...app.windows.values()].map(entry => entry.dom.serialize());
    assert.deepEqual(await app.bridge.resolveWindow([app.endpoint]), { endpoint: app.endpoint, targetId: 'home' });
    assert.deepEqual([...app.windows.values()].map(entry => entry.dom.serialize()), before);
    assert.ok(app.calls.every(call => ['Runtime.enable', 'Runtime.evaluate'].includes(call.method)));
    assert.ok([...app.windows.values()].every(entry => entry.clicks === 0));
  } finally { await app.close(); }
});

test('configured preferred target is validated first and wins over other supported windows', async () => {
  const app = await fixture([{ id: 'first', schema: 'home' }, { id: 'preferred', schema: 'ide' }]);
  try {
    assert.deepEqual(await app.bridge.resolveWindow([app.endpoint], { endpoint: app.endpoint + '/', targetId: 'preferred' }), { endpoint: app.endpoint, targetId: 'preferred' });
    assert.ok(app.calls.length > 0); assert.ok(app.calls.every(call => call.target === 'preferred'));
    assert.equal(app.requests, 1);
  } finally { await app.close(); }
});

test('an out-of-scope preference is never contacted and cannot override configured discovery', async () => {
  const app = await fixture([{ id: 'configured', schema: 'home' }]);
  const outside = await fixture([{ id: 'outside', schema: 'home' }]);
  try {
    assert.deepEqual(await app.bridge.resolveWindow([app.endpoint], { endpoint: outside.endpoint, targetId: 'outside' }), { endpoint: app.endpoint, targetId: 'configured' });
    assert.equal(outside.requests, 0); assert.deepEqual(outside.calls, []);
  } finally { await Promise.all([app.close(), outside.close()]); }
});

test('a missing or unsupported preference falls back only to a unique supported target', async () => {
  const app = await fixture([{ id: 'unsupported', schema: 'unknown' }, { id: 'valid', schema: 'home' }]);
  try {
    for (const targetId of ['missing', 'unsupported']) {
      assert.deepEqual(await app.bridge.resolveWindow([app.endpoint], { endpoint: app.endpoint, targetId }), { endpoint: app.endpoint, targetId: 'valid' });
    }
  } finally { await app.close(); }
});

test('duplicate endpoint origins, list entries, and advertised aliases count as one window', async () => {
  const app = await fixture([{ id: 'only', schema: 'home' }], { duplicate: true });
  const alias = await fixture([], { advertise: () => [{ id: 'only', type: 'page', title: 'Alias', url: 'https://127.0.0.1/', webSocketDebuggerUrl: app.endpoint.replace('http:', 'ws:') + '/devtools/page/only' }] });
  try {
    const locator = await app.bridge.resolveWindow([app.endpoint, app.endpoint + '/', app.endpoint + '/ignored-path', alias.endpoint]);
    assert.equal(locator.targetId, 'only'); assert.ok([app.endpoint, alias.endpoint].includes(locator.endpoint));
    assert.equal(app.requests, 1); assert.equal(alias.requests, 1);
    assert.equal(app.calls.filter(call => call.method === 'Runtime.enable').length, 1);
  } finally { await Promise.all([app.close(), alias.close()]); }
});

test('zero supported windows and ambiguous windows fail clearly instead of choosing the first', async () => {
  const unknown = await fixture([{ id: 'unrelated', schema: 'unknown' }, { id: 'ambiguous-contexts', schema: 'ide', contexts: 2 }]);
  const multiple = await fixture([{ id: 'one', schema: 'home' }, { id: 'two', schema: 'ide' }]);
  try {
    await assert.rejects(unknown.bridge.resolveWindow([unknown.endpoint]), /未找到受支持.*start-antigravity/);
    await assert.rejects(unknown.bridge.resolveWindow([]), /未找到受支持/);
    await assert.rejects(multiple.bridge.resolveWindow([multiple.endpoint]), /多个受支持.*首选运行窗口/);
    assert.ok([...unknown.windows.values(), ...multiple.windows.values()].every(entry => entry.clicks === 0));
  } finally { await Promise.all([unknown.close(), multiple.close()]); }
});

for (const state of ['draft', 'busy', 'waiting'] as const) test(`resolution does not bypass ${state} protection before runConversation`, async () => {
  const app = await fixture([{ id: 'home', schema: 'home', ...(state === 'draft' ? { draft: 'Human draft' } : { [state]: true }) }]);
  try {
    const locator = await app.bridge.resolveWindow([app.endpoint]);
    const result = await app.bridge.runConversation(locator, undefined, 'Fixture', 'Must not submit');
    assert.equal(result.status, 'failed'); assert.match(result.error!, /草稿|忙碌|等待确认/);
    assert.ok(app.calls.every(call => ['Runtime.enable', 'Runtime.evaluate'].includes(call.method)));
    assert.equal(app.windows.get('home')!.clicks, 0);
    if (state === 'draft') assert.equal(app.windows.get('home')!.dom.window.document.querySelector('[contenteditable]')!.textContent, 'Human draft');
  } finally { await app.close(); }
});

test('already-aborted resolution performs no discovery', async () => {
  const app = await fixture([{ id: 'home', schema: 'home' }]);
  try {
    const reason = new Error('fixture cancelled');
    await assert.rejects(app.bridge.resolveWindow([app.endpoint], undefined, { signal: AbortSignal.abort(reason) }), error => error === reason);
    assert.equal(app.requests, 0); assert.deepEqual(app.calls, []);
  } finally { await app.close(); }
});

for (const stage of ['discovery', 'snapshot'] as const) test(`cancellation during ${stage} is not swallowed as an unsupported window`, async () => {
  const controller = new AbortController(), reason = new Error('fixture cancellation');
  let reached!: () => void;
  const pending = new Promise<void>(resolve => { reached = resolve; });
  const pause = () => { reached(); return false; };
  const app = await fixture([{ id: 'home', schema: 'home' }], stage === 'discovery' ? { onRequest: pause } : { onEvaluate: pause });
  try {
    const result = app.bridge.resolveWindow([app.endpoint], undefined, { signal: controller.signal });
    const checked = assert.rejects(result, error => error === reason);
    await pending; controller.abort(reason); await checked;
    assert.ok(app.calls.every(call => ['Runtime.enable', 'Runtime.evaluate'].includes(call.method)));
    assert.equal(app.windows.get('home')!.clicks, 0);
  } finally { await app.close(); }
});
