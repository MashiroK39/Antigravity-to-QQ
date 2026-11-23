// Opt-in REAL desktop validation: node --import tsx scripts/images-smoke.mjs
// Creates two model turns and local image files. Uses only a temporary QQ simulator;
// never connects to the production OneBot port or sends a message to a real QQ account.
// Pause the production bridge first. Approval dialogs are never clicked automatically.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { Coordinator } from '../src/coordinator.ts';
import { DesktopBridge } from '../src/desktop.ts';
import { navigationExpression, snapshotExpression } from '../src/desktop-dom.ts';
import { MediaStore } from '../src/media.ts';
import { OneBotServer } from '../src/onebot.ts';
import { Store, messageKey, sessionKey } from '../src/store.ts';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cacheDir = join(rootDir, 'data/image-smoke');
const fixturePath = join(cacheDir, 'visual-input.png');
const receiptPath = join(rootDir, 'data/images-smoke-result.json');
const attachmentEvidencePath = join(cacheDir, 'submitted-attachment.json');
import {readRuntimeSettings} from '../src/runtime-config.ts';
const originalConfig = JSON.parse(readFileSync(readRuntimeSettings(rootDir).configPath, 'utf8').replace(/^\uFEFF/,''));
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const timeoutMs = Number(process.env.IMAGE_SMOKE_TIMEOUT_MS || 300_000);
assert(Number.isInteger(timeoutMs) && timeoutMs >= 30_000 && timeoutMs <= 900_000, 'Invalid IMAGE_SMOKE_TIMEOUT_MS (30000–900000).');
mkdirSync(cacheDir, { recursive: true });
if (!existsSync(fixturePath)) copyFileSync(join(rootDir,'tests/fixtures/visual-input.png'),fixturePath);
const receipt = { startedAt: new Date().toISOString(), runId, passed: false,
  transport: 'isolated loopback OneBot simulator; no production QQ connection', rounds: [], actions: [] };
const route = { selfId: '999990000', kind: 'private', userId: '999990001' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const save = () => writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
const stage = message => console.log(`[images-smoke] ${message}`);
function safeError(error) {
  let value = error instanceof Error ? error.message : String(error);
  for (const secret of [originalConfig.adminToken, originalConfig.onebotToken]) if (secret) value = value.split(secret).join('[redacted]');
  return value.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[URL omitted]').slice(0, 4000);
}
async function assertPaused() {
  const response = await fetch(`http://127.0.0.1:${originalConfig.port}/api/status`, {
    headers: { Authorization: `Bearer ${originalConfig.adminToken}` }, signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  assert(response.ok, 'Production status is unavailable.');
  const status = await response.json();
  assert(status.config.enabled === false, 'Pause the production bridge before this test.');
  assert(!status.bridge.activeTaskId && !status.bridge.blockers.length && !status.qq.pendingRequests && !status.qq.loggingOut, 'Production bridge must be idle.');
  assert(!status.tasks.some(task => ['queued', 'running', 'waiting'].includes(task.status) || task.deliveries?.some(item => item.status === 'sending')), 'Production has outstanding work.');
  assert.equal(status.config.desktop?.targetId, originalConfig.desktop?.targetId, 'Production desktop binding changed.');
  assert.equal(status.config.desktop?.endpoint, originalConfig.desktop?.endpoint, 'Production desktop endpoint changed.');
}
function loopback(value) {
  const url = new URL(value);
  assert(['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && !url.username && !url.password, 'Desktop endpoint must be local.');
  return url;
}
function cleanComposer(dom) {
  return dom.supported && !dom.busy && !dom.waiting && !dom.error && !dom.draft && !dom.attachments.length && !dom.untrackedAttachments;
}

let socket, simulator, onebot, desktop, coordinator, store, original, simulationFailure;
let sequence = 0, stopped = false;
const pending = new Map(), contexts = new Map();
const interrupt = () => { stopped = true; stage('Interrupt requested; retaining desktop evidence without clicking Stop or approval.'); };
process.once('SIGINT', interrupt);
async function rpc(method, params = {}) {
  assert(socket?.readyState === WebSocket.OPEN, 'Desktop evidence connection is closed.');
  const id = ++sequence;
  return new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(Error('Desktop evidence request timed out.')); }, 8000);
    pending.set(id, { resolve: resolveReply, reject, timer });
    socket.send(JSON.stringify({ id, method, params }), error => {
      if (!error) return;
      clearTimeout(timer); pending.delete(id); reject(Error('Desktop evidence request failed.'));
    });
  });
}
async function evaluate(expression, contextId) {
  const response = await rpc('Runtime.evaluate', { expression, returnByValue: true, ...(contextId === undefined ? {} : { contextId }) });
  assert(!response.exceptionDetails, 'Desktop evidence expression failed.');
  return response.result?.value;
}
async function readDom() {
  const candidates = [...contexts.values()].filter(item => item.auxData?.isDefault !== false).map(item => item.id);
  const found = [];
  for (const contextId of candidates.length ? candidates : [undefined]) {
    try {
      const dom = await evaluate(snapshotExpression(true), contextId);
      if (dom?.supported) found.push({ contextId, dom });
    } catch { /* A navigation may destroy the old context. */ }
  }
  assert.equal(found.length, 1, 'Cannot uniquely identify the desktop chat context.');
  return found[0];
}
function captureExpression(key, expectedText) {
  return `(() => {
    const panel = document.querySelector('[data-testid="conversation-view"]');
    if (!panel || 'id:' + panel.getAttribute('data-cascade-id') !== ${JSON.stringify(key)}) return null;
    const expected = ${JSON.stringify(expectedText)};
    const matches = [...panel.querySelectorAll('[data-testid="user-message"]')].filter(node => {
      const body = node.querySelector('[data-testid="user-message-content"] .whitespace-pre-wrap, [data-testid="user-message-content"], .whitespace-pre-wrap');
      return body?.textContent?.trim() === expected.trim();
    });
    if (matches.length !== 1) return null;
    const user = matches[0];
    const parent = user.parentElement;
    const scope = parent && parent !== panel && parent.querySelectorAll('[data-testid="user-message"]').length === 1
      && !parent.querySelector('[data-testid="agent-response"]') ? parent : user;
    const sourceKind = image => {
      const src = image.currentSrc || image.getAttribute('src') || '';
      return src.startsWith('data:') ? src.split(';')[0].slice(0, 40) : (/^[a-z]+:/i.exec(src)?.[0] || (src ? 'relative' : 'empty'));
    };
    const images = [...scope.querySelectorAll('img')].map(image => ({alt:image.alt, sourceKind:sourceKind(image),
      complete:image.complete, naturalWidth:image.naturalWidth, naturalHeight:image.naturalHeight,
      buttonLabel:image.closest('button')?.getAttribute('aria-label') || null}));
    const anonymize = node => {
      const copy = node.cloneNode(true);
      copy.querySelectorAll('script, style, svg, audio, video').forEach(item => item.remove());
      for (const item of [copy, ...copy.querySelectorAll('*')]) {
        for (const attr of [...item.attributes]) {
          if (!['data-testid', 'class', 'role', 'type', 'alt', 'aria-label', 'width', 'height'].includes(attr.name)) item.removeAttribute(attr.name);
          else if (/(?:https?:|file:|blob:|data:)/i.test(attr.value)) item.setAttribute(attr.name, '[omitted]');
        }
      }
      const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
      let text; while ((text = walker.nextNode())) if (text.textContent.trim()) text.textContent = '[text]';
      return copy.outerHTML.slice(0, 80000);
    };
    return {matchedExactUserText:true, imageCount:images.length, images, userHtml:anonymize(user),
      parentHtml:scope === user ? null : anonymize(scope)};
  })()`;
}
async function captureInput(task) {
  if (receipt.submittedAttachment || !task.submitted_prompt) return;
  const binding = store.getSession(sessionKey(route))?.binding;
  if (!binding) return;
  const { contextId, dom } = await readDom();
  if (dom.conversationKey !== binding.conversationKey) return;
  const expected = `【QQ 会话：QQ 私聊 ${route.userId}】\n${task.submitted_prompt}`;
  const evidence = await evaluate(captureExpression(binding.conversationKey, expected), contextId);
  if (!evidence?.imageCount || !evidence.images.some(image => image.complete && image.naturalWidth > 0)) return;
  const saved = { capturedAt: new Date().toISOString(), taskId: task.id, conversationKey: binding.conversationKey,
    expectedAttachmentNames: task.attachments.map(item => item.name), ...evidence };
  writeFileSync(attachmentEvidencePath, JSON.stringify(saved, null, 2) + '\n');
  receipt.submittedAttachment = { path: attachmentEvidencePath, taskId: task.id, imageCount: evidence.imageCount,
    decodedImages: evidence.images.filter(item => item.complete && item.naturalWidth > 0).length };
  save();
}
async function round(number, text, images = []) {
  await assertPaused();
  const messageId = String(number);
  simulator.send(JSON.stringify({ post_type: 'message', message_type: 'private', self_id: Number(route.selfId), user_id: Number(route.userId),
    message_id: Number(messageId), sender: { nickname: '本地图片验收' },
    message: [{ type: 'text', data: { text } }, ...images.map(file => ({ type: 'image', data: { file } }))] }));
  const deadline = Date.now() + timeoutMs + 15_000;
  let previous, lastGuard = Date.now();
  while (Date.now() < deadline) {
    assert(!stopped, 'Validation interrupted; desktop state retained.');
    if (simulationFailure) throw simulationFailure;
    if (Date.now() - lastGuard > 5000) { await assertPaused(); lastGuard = Date.now(); }
    const task = store.list().find(item => item.dedupe_key === messageKey({ ...route, messageId }));
    if (task) {
      if (task.status !== previous) { stage(`Round ${number}: ${task.status}.`); previous = task.status; }
      if (number === 1 && !receipt.submittedAttachment) {
        try { await captureInput(task); } catch { /* Retry after transient DOM changes; required at completion. */ }
      }
      const record = { number, taskId: task.id, status: task.status, text: task.result, error: task.error,
        conversationKey: store.getSession(sessionKey(route))?.binding?.conversationKey,
        inputImages: task.attachments, outputImages: task.result_images, deliveries: store.deliveries(task.id) };
      receipt.rounds[number - 1] = record; save();
      if (task.status === 'waiting') {
        receipt.requiresManualConfirmation = true;
        throw Error('Desktop is waiting for confirmation; no approval was clicked. Evidence retained.');
      }
      if (!['queued', 'running', 'waiting'].includes(task.status) && !coordinator.getStatus().activeTaskId) {
        assert.equal(task.status, 'completed', task.error || 'Desktop round did not complete.');
        assert(!task.error, 'Output collection reported an error.');
        assert(record.deliveries.every(item => item.status === 'sent'), 'A delivery lacks a successful receipt.');
        return { task, record };
      }
    }
    await delay(250);
  }
  receipt.timedOut = true;
  throw Error('Desktop round timed out; no retry, approval, or Stop click was performed. Evidence retained.');
}

try {
  stage('Checking paused production bridge and empty desktop composer.');
  await assertPaused();
  assert(originalConfig.desktop, 'Bind a desktop window before validation.');
  const discovery = await fetch(new URL('/json/list', loopback(originalConfig.desktop.endpoint)), { signal: AbortSignal.timeout(5000), redirect: 'error' });
  assert(discovery.ok, 'Desktop discovery failed.');
  const target = (await discovery.json()).find(item => item.id === originalConfig.desktop.targetId);
  assert(target, 'Bound desktop window is not available.');
  loopback(target.webSocketDebuggerUrl);
  socket = new WebSocket(target.webSocketDebuggerUrl, { handshakeTimeout: 5000 });
  socket.on('message', raw => {
    let message; try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.method === 'Runtime.executionContextCreated') contexts.set(message.params.context.id, message.params.context);
    else if (message.method === 'Runtime.executionContextDestroyed') contexts.delete(message.params.executionContextId);
    else if (message.method === 'Runtime.executionContextsCleared') contexts.clear();
    const item = pending.get(message.id); if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    message.error ? item.reject(Error('Desktop evidence request was rejected.')) : item.resolve(message.result);
  });
  socket.on('error', () => { simulationFailure = Error('Desktop evidence connection failed.'); });
  await once(socket, 'open'); await rpc('Runtime.enable');
  original = (await readDom()).dom;
  assert(cleanComposer(original), 'Desktop must be idle, without a draft, attachments, error, or pending approval.');
  assert(/^id:[a-f0-9-]{36}$/i.test(original.conversationKey), 'Open an existing UUID conversation so it can be restored.');
  receipt.originalConversationKey = original.conversationKey;
  const fixtureBytes = readFileSync(fixturePath);
  receipt.fixture = { path: fixturePath, sha256: hash(fixtureBytes), size: fixtureBytes.length };
  const media = new MediaStore({ rootDir, qqCacheRoots: [cacheDir] });
  const token = randomBytes(32).toString('hex');
  onebot = new OneBotServer({ host: '127.0.0.1', port: 0, token, requestTimeoutMs: 10_000 });
  await onebot.start();
  const databasePath = join(cacheDir, `images-smoke-${runId}.sqlite`);
  store = new Store(databasePath); receipt.databasePath = databasePath;
  desktop = new DesktopBridge({ pollMs: 500, timeoutMs });
  const config = { ...originalConfig, enabled: true, allowedUserIds: [route.userId], allowedGroupIds: [], persona: '', groupOverrides: {},
    replyOnReceipt: false, generation: { ...originalConfig.generation } };
  coordinator = new Coordinator(config, store, onebot, desktop, { media });
  simulator = new WebSocket(`ws://127.0.0.1:${onebot.getStatus().port}/onebot`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Self-ID': route.selfId, 'X-Client-Role': 'Universal' }, handshakeTimeout: 5000,
  });
  simulator.on('error', () => { simulationFailure = Error('Local QQ simulator failed.'); });
  simulator.on('message', raw => {
    void (async () => {
      const request = JSON.parse(raw.toString());
      if (request.action === 'get_image') {
        assert.equal(request.params.file, 'fixture.png');
        receipt.actions.push({ action: request.action, file: 'fixture.png', acknowledged: true });
        simulator.send(JSON.stringify({ status: 'ok', retcode: 0, data: { file: fixturePath, file_name: 'fixture.png', file_size: fixtureBytes.length }, echo: request.echo }));
      } else {
        assert.equal(request.action, 'send_private_msg'); assert.equal(String(request.params.user_id), route.userId);
        const parts = [];
        for (const part of request.params.message) {
          if (part.type === 'text') parts.push({ type: 'text', text: part.data.text });
          else {
            assert.equal(part.type, 'image');
            const url = new URL(part.data.file); assert.equal(url.protocol, 'file:'); assert.equal(url.hostname, '');
            const file = fileURLToPath(url);
            const image = store.list().flatMap(task => task.result_images).find(item => resolve(item.path) === resolve(file));
            assert(image, 'Outgoing image does not match a verified task archive.');
            const bytes = await media.readStoredImage(image);
            assert.equal(hash(bytes), image.sha256); assert.equal(bytes.length, image.size);
            parts.push({ type: 'image', ...image, verifiedArchive: true, fileUri: true });
          }
        }
        const messageId = String(900000 + receipt.actions.length);
        receipt.actions.push({ action: request.action, parts, messageId, acknowledged: true });
        simulator.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: messageId }, echo: request.echo }));
      }
      save();
    })().catch(error => { simulationFailure = error; });
  });
  await once(simulator, 'open');
  stage('Round 1: submitting anonymous image through the local OneBot pipeline.');
  const first = await round(1, `【图片验收 ${runId} / 1】请只根据附件图片说明左边与右边各是什么颜色、什么形状。用中文按“左边：颜色与形状；右边：颜色与形状”简短回答，不调用工具。`, ['fixture.png']);
  assert.equal(first.task.attachments.length, 1);
  assert.equal(first.task.attachments[0].sha256, receipt.fixture.sha256);
  assert(receipt.submittedAttachment?.decodedImages > 0, 'Submitted user turn has no captured decoded image evidence.');
  const answer = first.task.result.replace(/\s/g, '');
  assert(/左[^右]*绿[^右]*(?:方形|方块|正方)/u.test(answer) && /右.*红.*(?:圆形|圆圈|圆)/u.test(answer), 'Visual answer did not correctly identify both sides.');
  assert.equal(first.task.result_images.length, 0, 'The input-only round unexpectedly generated output images.');
  stage('Round 1 passed. Round 2: requesting a generated PNG in the same conversation.');
  const second = await round(2, `【图片验收 ${runId} / 2】请使用可用的绘图或文件工具，实际生成一张白色背景、蓝色实心三角形的 PNG 图片。将最终 PNG 保存到本轮[图片回传约定]指定的 generated 目录，只保存这一张最终图。不要用 SVG 或文字代替 PNG。成功后正文只回复 IMAGE_OUTPUT_OK；如果无法完成请如实说明。`);
  assert.equal(second.record.conversationKey, first.record.conversationKey, 'Second round did not reuse the same QQ conversation.');
  assert.equal(second.task.result.trim(), 'IMAGE_OUTPUT_OK');
  assert.equal(second.task.result_images.length, 1, 'Expected one archived output PNG.');
  assert.equal(second.task.result_images[0].mimeType, 'image/png');
  const output = second.task.result_images[0];
  const imageActions = receipt.actions.filter(item => item.parts?.some(part => part.type === 'image'));
  assert.equal(imageActions.length, 1);
  assert(imageActions[0].acknowledged && imageActions[0].parts.some(part => part.sha256 === output.sha256 && part.fileUri && part.verifiedArchive));
  assert(second.record.deliveries.some(item => item.kind === 'image' && item.status === 'sent' && item.message_id === imageActions[0].messageId));
  receipt.outputVisualReview = 'Open the archived PNG to confirm white background and blue triangle; this script verifies actual PNG transport and archive integrity.';
  receipt.roundsPassed = true;
  stage('Both image transport rounds passed; restoring the original conversation.');
} catch (error) {
  receipt.error = safeError(error); process.exitCode = 1;
  stage('Validation did not pass. Evidence is saved locally; no automatic model retry.');
} finally {
  // shutdown aborts observation; it does not click desktop Stop or approve tools.
  if (coordinator) await coordinator.shutdown();
  if (store) receipt.finalTasks = store.list().map(task => ({ id: task.id, status: task.status, error: task.error, deliveries: store.deliveries(task.id) }));
  if (original && socket?.readyState === WebSocket.OPEN) {
    try {
      await assertPaused();
      const current = await readDom();
      if (current.dom.conversationKey !== original.conversationKey) {
        const own = new Set(store?.listSessions().map(session => session.binding?.conversationKey) || []);
        assert(own.has(current.dom.conversationKey), 'Current conversation is not the recorded smoke session; left untouched.');
        assert(cleanComposer(current.dom), 'Desktop is busy, waiting, or has draft/attachments; retained for manual review.');
        await evaluate(navigationExpression(current.dom.conversationKey, original.conversationKey.slice(3)), current.contextId);
      }
      const deadline = Date.now() + 15_000;
      let restored;
      while (Date.now() < deadline) {
        try { restored = (await readDom()).dom; if (restored.conversationKey === original.conversationKey) break; } catch {}
        await delay(100);
      }
      assert.equal(restored?.conversationKey, original.conversationKey, 'Original conversation could not be restored.');
      assert(cleanComposer(restored), 'Restored conversation is no longer idle.');
      receipt.restored = { success: true, conversationKey: restored.conversationKey };
    } catch (error) { receipt.restored = { success: false, reason: safeError(error) }; process.exitCode = 1; }
  }
  simulator?.terminate();
  if (onebot) await onebot.close();
  if (desktop) await desktop.close();
  for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error('Desktop evidence connection closed.')); }
  pending.clear(); socket?.terminate(); store?.close();
  process.removeListener('SIGINT', interrupt);
  receipt.finishedAt = new Date().toISOString();
  receipt.passed = !!receipt.roundsPassed && receipt.restored?.success === true && !receipt.error;
  if (!receipt.passed) process.exitCode = 1;
  save(); stage(`Finished: ${receipt.passed ? 'passed' : 'not passed'}; receipt saved to data/images-smoke-result.json.`);
}
