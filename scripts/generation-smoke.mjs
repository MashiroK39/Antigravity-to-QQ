// Opt-in live desktop test: node --import tsx scripts/generation-smoke.mjs
// Requires the production bridge to be paused and idle. It never sends a QQ message.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { DesktopBridge } from '../src/desktop.ts';
import { navigationExpression } from '../src/desktop-dom.ts';

import {readRuntimeSettings} from '../src/runtime-config.ts';
const config = JSON.parse(readFileSync(readRuntimeSettings(process.cwd()).configPath, 'utf8').replace(/^\uFEFF/,''));
async function assertPaused() {
  const response = await fetch(`http://127.0.0.1:${config.port}/api/status`, { headers: { Authorization: `Bearer ${config.adminToken}` } });
  const status = await response.json();
  assert(response.ok && status.config.enabled === false && !status.bridge.activeTaskId && status.bridge.blockers.length === 0);
  assert(!status.tasks.some(task => ['queued', 'running', 'waiting'].includes(task.status)));
}
await assertPaused();
const target = (await (await fetch(config.desktop.endpoint + '/json/list')).json()).find(item => item.id === config.desktop.targetId);
assert(target);
const socket = new WebSocket(target.webSocketDebuggerUrl);
await once(socket, 'open');
let sequence = 0;
const pending = new Map();
socket.on('message', raw => {
  const message = JSON.parse(raw.toString());
  const item = pending.get(message.id);
  if (!item) return;
  pending.delete(message.id); clearTimeout(item.timer);
  message.error ? item.reject(Error(message.error.message)) : item.resolve(message.result);
});
async function evaluate(expression) {
  const id = ++sequence;
  const result = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, timer: setTimeout(() => { pending.delete(id); reject(Error('CDP request timeout')); }, 8000) });
    socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  });
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
const bridge = new DesktopBridge({ pollMs: 500, timeoutMs: 120000 });
const receipt = { startedAt: new Date().toISOString(), sends: [], results: [] };
let original;
let testBinding;
try {
  original = await bridge.snapshot(config.desktop);
  assert(!original.busy && !original.waiting && !original.draft);
  const before = await evaluate(`document.querySelector('[data-testid="model-selector-trigger"]').getAttribute('aria-label')`);
  const catalog = await bridge.getGenerationOptions(config.desktop);
  const after = await evaluate(`document.querySelector('[data-testid="model-selector-trigger"]').getAttribute('aria-label')`);
  assert.equal(before, after);
  receipt.catalog = catalog;
  receipt.catalogPreservedSelection = true;
  receipt.originalConversationKey = original.conversationKey;
  const model = catalog.models.find(item => item.id === catalog.current.model);
  assert(model && model.available && catalog.current.thinkingLevel);
  const alternate = model.thinkingLevels.find(item => item.available && item.id === 'high' && item.id !== catalog.current.thinkingLevel)
    || model.thinkingLevels.find(item => item.available && item.id !== catalog.current.thinkingLevel);
  assert(alternate, 'The current model needs an observed alternative thinking level for this smoke test.');
  const firstSettings = { model: model.id, thinkingLevel: alternate.id };
  const originalSettings = { model: model.id, thinkingLevel: catalog.current.thinkingLevel };
  await evaluate(`(() => {
    window.__agyGenerationSmokeSends = [];
    window.__agyGenerationSmokeListener = event => {
      const button = event.target instanceof Element ? event.target.closest('button') : null;
      if (button?.getAttribute('aria-label') !== 'Send message' || !button.closest('[data-testid="agent-input-box"]')) return;
      window.__agyGenerationSmokeSends.push({label: document.querySelector('[data-testid="model-selector-trigger"]').getAttribute('aria-label'), path: location.pathname});
    };
    document.addEventListener('click', window.__agyGenerationSmokeListener, true);
  })()`);
  const marker = `GENERATION_OK_${Date.now().toString(36).toUpperCase()}`;
  const first = await bridge.runConversation(config.desktop, undefined, '模型与思考等级验收', `这是桥接模型设置联调。本轮只回复 ${marker}，不要调用工具或修改文件。`, {
    generation: firstSettings, onBinding: binding => { testBinding = binding; receipt.testBinding = binding; },
  });
  receipt.results.push({ settings: firstSettings, ...first });
  receipt.sends = await evaluate('window.__agyGenerationSmokeSends');
  writeFileSync('data/generation-smoke-result.json', JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify({ round: 1, result: first, send: receipt.sends[0] }));
  assert.equal(first.status, 'completed'); assert.equal(first.text.trim(), marker); assert(testBinding);
  assert.equal(receipt.sends[0]?.label, `Select model, current: ${model.label} ${alternate.label}`);
  await assertPaused();
  const second = await bridge.runConversation(config.desktop, testBinding, '模型与思考等级验收', '请仅重复上一轮你回复的以 GENERATION_OK_ 开头的标记，不要调用工具。', { generation: originalSettings });
  receipt.results.push({ settings: originalSettings, ...second });
  receipt.sends = await evaluate('window.__agyGenerationSmokeSends');
  console.log(JSON.stringify({ round: 2, result: second, send: receipt.sends[1] }));
  assert.equal(second.status, 'completed'); assert.equal(second.text.trim(), marker);
  assert.equal(receipt.sends[1]?.label, `Select model, current: ${catalog.current.label}`);
  const current = await bridge.snapshot(config.desktop);
  assert(!current.busy && !current.waiting && !current.draft);
  await evaluate(navigationExpression(current.conversationKey, original.conversationKey.slice(3)));
  const deadline = Date.now() + 15000;
  let restored;
  while (Date.now() < deadline) {
    try { restored = await bridge.snapshot(config.desktop); if (restored.conversationKey === original.conversationKey) break; } catch {}
    await delay(100);
  }
  assert.equal(restored?.conversationKey, original.conversationKey);
  receipt.restored = { conversationKey: restored.conversationKey, busy: restored.busy, waiting: restored.waiting, draft: restored.draft,
    current: (await bridge.getGenerationOptions(config.desktop)).current };
  assert.equal(receipt.restored.current.label, catalog.current.label);
  receipt.passed = true;
} catch (error) {
  receipt.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
  console.error(receipt.error);
} finally {
  try { await evaluate(`(() => { if (window.__agyGenerationSmokeListener) document.removeEventListener('click', window.__agyGenerationSmokeListener, true); delete window.__agyGenerationSmokeListener; delete window.__agyGenerationSmokeSends; })()`); } catch {}
  receipt.finishedAt = new Date().toISOString();
  writeFileSync('data/generation-smoke-result.json', JSON.stringify(receipt, null, 2));
  await bridge.close(); socket.close();
}
console.log(JSON.stringify({ passed: receipt.passed || false, restored: receipt.restored, receipt: 'data/generation-smoke-result.json' }));
