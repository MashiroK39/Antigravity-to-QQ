import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopBridge } from '../src/desktop.js';
import type { DesktopBinding } from '../src/types.js';

const binding: DesktopBinding = { endpoint: 'http://127.0.0.1:19222', targetId: 'old-target',
  targetTitle: 'Antigravity', conversationKey: 'id:aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb', conversationTitle: 'Fixture' };

for (const aggregate of [false, true]) test(`refused CDP discovery is actionable, failed before submission and never retried (${aggregate ? 'dual-stack' : 'single cause'})`, async t => {
  const refused = Object.assign(new Error('internal connection details'), { code: 'ECONNREFUSED' });
  const failure = new TypeError('fetch failed', { cause: aggregate ? new AggregateError([refused, refused]) : refused });
  let requests = 0, bound = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw failure; });
  const bridge = new DesktopBridge();
  try {
    const result = await bridge.runConversation(binding, binding, 'Private', 'Fixture prompt', { onBinding: () => { bound++; } });
    assert.equal(result.status, 'failed'); assert.equal(result.text, '');
    assert.match(result.error!, /未以调试方式启动/); assert.match(result.error!, /scripts\/start-antigravity\.ps1/);
    assert.match(result.error!, /重新发现并绑定/); assert.match(result.error!, /不会自动重发/);
    assert.doesNotMatch(result.error!, /fetch failed|internal connection details/);
    assert.equal(requests, 1); assert.equal(bound, 0);
  } finally { await bridge.close(); }
});

for (const failure of [new DOMException('operation timed out', 'TimeoutError'),
  new TypeError('fetch failed', { cause: Object.assign(new Error('internal details'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })])
  test(`CDP timeout is reported before submission without replay (${failure.name})`, async t => {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => { requests++; throw failure; });
    const bridge = new DesktopBridge();
    try {
      const result = await bridge.run(binding, 'Fixture prompt');
      assert.equal(result.status, 'failed'); assert.match(result.error!, /连接 Antigravity 桌面调试服务超时/);
      assert.match(result.error!, /不会自动重发/); assert.equal(requests, 1);
    } finally { await bridge.close(); }
  });

test('a new target with an identical title never replaces the bound target automatically', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(JSON.stringify([{ id: 'new-target', type: 'page', title: binding.targetTitle,
      url: `https://127.0.0.1/c/${binding.conversationKey.slice(3)}`, webSocketDebuggerUrl: 'ws://127.0.0.1:19222/devtools/page/new-target' }]),
      { headers: { 'content-type': 'application/json' } });
  });
  const bridge = new DesktopBridge();
  try {
    const result = await bridge.runConversation(binding, binding, 'Private', 'Fixture prompt');
    assert.equal(result.status, 'failed'); assert.match(result.error!, /窗口已不存在，请重新发现并绑定/);
    assert.equal(requests, 1);
  } finally { await bridge.close(); }
});

test('a connection reset while reading the discovery body is sanitized and not retried', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return { ok: true, json: async () => { throw new TypeError('private diagnostic URL', { cause: { code: 'ECONNRESET' } }); } } as Response;
  });
  const bridge = new DesktopBridge();
  try {
    const result = await bridge.run(binding, 'Fixture prompt');
    assert.equal(result.status, 'failed'); assert.match(result.error!, /无法读取 Antigravity 桌面调试服务/);
    assert.doesNotMatch(result.error!, /private diagnostic/); assert.equal(requests, 1);
  } finally { await bridge.close(); }
});
