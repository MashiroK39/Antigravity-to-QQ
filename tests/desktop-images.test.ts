import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { WebSocketServer } from 'ws';
import { DesktopBridge } from '../src/desktop.js';
import { actionExpression, navigationExpression, snapshotExpression, type DomSnapshot } from '../src/desktop-dom.js';
import { fileInputExpression, validateDesktopImages } from '../src/desktop-attachments.js';
import type { DesktopBinding, DesktopImage } from '../src/types.js';

const originalId = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
const createdId = 'cccccccc-1111-2222-3333-dddddddddddd';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7woAAAAASUVORK5CYII=', 'base64');

async function fakeImages(options: { timeoutMs?: number; onUpload?: (app: Fixture) => void;
  onInput?: (app: Fixture) => void; disconnectUpload?: boolean; readyAfterMs?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'agy-desktop-images-'));
  const path = join(directory, 'fixture image.png');
  await writeFile(path, png);
  const image: DesktopImage = { path, name: 'original-name.png', mimeType: 'image/png', size: png.length,
    sha256: createHash('sha256').update(png).digest('hex') };
  const dom = new JSDOM('<body class="theme-standalone"></body>', { url: `https://127.0.0.1/c/${originalId}`, runScripts: 'outside-only' });
  const document = dom.window.document;
  const events: string[] = [];
  const sent: Array<{ prompt: string; names: string[] }> = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let current = originalId;
  const panel = () => document.querySelector('[data-testid="conversation-view"],.agy-home')!;
  const render = (id: string | undefined, prompt?: string) => {
    current = id ?? '';
    dom.window.history.replaceState({}, '', id ? `/c/${id}` : '/');
    document.body.innerHTML = `<div class="agy-shell"><nav><a href="/" data-testid="new-conversation-button">New</a>
      ${[originalId, ...(id && id !== originalId ? [id] : [])].map(key => `<div data-testid="conversation-row-sidebar" data-cascade-id="${key}" data-selected="${key === id}"><a aria-label="Fixture" href="/c/${key}">Fixture</a></div>`).join('')}</nav>
      <div ${id ? `data-testid="conversation-view" data-cascade-id="${id}"` : 'class="agy-home"'}>
      ${id ? '<nav data-testid="conversation-navigator" data-turn-count="1"></nav><div data-testid="user-message"><div data-testid="user-message-content"><div class="whitespace-pre-wrap"></div></div></div><div data-testid="agent-response"><div data-markdown-root>Image fixture answer</div></div><div><div data-testid="cascade-system-message-toolbar"></div></div>' : ''}
      <div data-testid="agent-input-box"><div class="hidden-if-empty"></div><div class="surface-composer-card"><div class="relative w-full"><div class="flex flex-wrap border-b" id="attachments"></div>
      <div contenteditable="true" role="combobox" data-lexical-editor="true" aria-label="Message input" tabindex="0"></div></div>
      <button aria-label="Add context"></button><input type="file" multiple class="hidden"><button data-testid="send-button" aria-label="Send message"></button></div></div></div></div>`;
    const body = document.querySelector('.whitespace-pre-wrap');
    if (body) body.textContent = prompt ?? 'Earlier question';
    document.querySelector('[data-testid="new-conversation-button"]')!.addEventListener('click', event => { event.preventDefault(); events.push('new'); render(undefined); });
    document.querySelectorAll('[data-testid="conversation-row-sidebar"] a').forEach(link => link.addEventListener('click', event => {
      event.preventDefault(); const id = link.parentElement!.getAttribute('data-cascade-id')!;
      events.push(`switch:${id}`); render(id);
    }));
    document.querySelector('[data-testid="send-button"]')!.addEventListener('click', () => {
      const prompt = document.querySelector('[contenteditable]')!.textContent || '';
      const names = Array.from(inspect().attachments, item => item.name);
      sent.push({ prompt, names }); events.push('send');
      if (!current) render(createdId, prompt);
      else {
        const turn = document.createElement('div');
        turn.innerHTML = '<div data-testid="user-message"><div data-testid="user-message-content"><div class="whitespace-pre-wrap"></div></div></div><div data-testid="agent-response"><div data-markdown-root>Image fixture answer</div></div><div><div data-testid="cascade-system-message-toolbar"></div></div>';
        turn.querySelector('.whitespace-pre-wrap')!.textContent = prompt;
        panel().insertBefore(turn, document.querySelector('[data-testid="agent-input-box"]'));
        document.querySelector('[data-testid="conversation-navigator"]')!.setAttribute('data-turn-count', '2');
        document.querySelector('#attachments')!.replaceChildren(); document.querySelector('[contenteditable]')!.textContent = '';
      }
    });
  };
  const inspect = (): DomSnapshot => dom.window.eval(snapshotExpression(true));
  const addCard = (name: string, ready = true) => {
    const card = document.createElement('div'); card.setAttribute('data-testid', 'input-attachment');
    card.innerHTML = '<button data-testid="input-attachment-open"><img alt="Image attachment" src="data:image/png;base64,fixture"></button><button data-testid="input-attachment-remove"></button>';
    card.querySelector('[data-testid="input-attachment-open"]')!.setAttribute('aria-label', `Open ${name}`);
    card.querySelector('[data-testid="input-attachment-remove"]')!.setAttribute('aria-label', `Remove ${name}`);
    const preview = card.querySelector('img')!;
    for (const [key, value] of Object.entries({ complete: ready, naturalWidth: ready ? 1 : 0, naturalHeight: ready ? 1 : 0 }))
      Object.defineProperty(preview, key, { value, configurable: true });
    document.querySelector('#attachments')!.appendChild(card); return card;
  };
  (dom.window as any).__fixtureNewOrdinary=()=>{events.push('new');render(undefined);dom.window.history.replaceState({},'','/?project=outside-of-project');};
  render(originalId);
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify([{ id: 'target', type: 'page', title: 'Fixture', url: dom.window.location.href,
      webSocketDebuggerUrl: `${endpoint.replace('http:', 'ws:')}/devtools/page/target` }]));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', socket => socket.on('message', raw => {
    const request = JSON.parse(raw.toString()); let result: unknown = {};
    try {
      if (request.method === 'Runtime.enable') socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, auxData: { isDefault: true } } } }));
      else if (request.method === 'Runtime.evaluate') {
        // JSDOM has no full-page navigation; keep the production guard and
        // replace only its observed ordinary-home navigation boundary.
        const expression=request.params.expression.replace("location.assign(new URL('/?project=outside-of-project',location.href).href);","window.__fixtureNewOrdinary();");
        const value = dom.window.eval(expression);
        if (request.params.returnByValue === false) { assert.ok(value instanceof dom.window.HTMLInputElement); result = { result: { objectId: 'file-input' } }; }
        else result = { result: { value } };
      } else if (request.method === 'DOM.setFileInputFiles') {
        assert.equal(request.params.objectId, 'file-input'); assert.deepEqual(request.params.files, [image.path]); events.push('upload');
        addCard(basename(image.path), options.readyAfterMs === undefined);
        const send = document.querySelector('[data-testid="send-button"]') as HTMLButtonElement;
        if (options.readyAfterMs !== undefined) {
          send.disabled = true;
          const timer = setTimeout(() => {
            document.querySelector('#attachments')!.replaceChildren(); addCard(basename(image.path)); send.disabled = false; events.push('ready');
          }, options.readyAfterMs); timers.add(timer);
        }
        options.onUpload?.(app);
        if (options.disconnectUpload) { socket.terminate(); return; }
      } else if (request.method === 'Input.insertText') {
        events.push('input'); assert.equal(document.activeElement?.getAttribute('contenteditable'), 'true');
        document.querySelector('[contenteditable]')!.textContent = request.params.text; options.onInput?.(app);
      }
    } catch (error) { result = { exceptionDetails: { text: String(error) } }; }
    socket.send(JSON.stringify({ id: request.id, result }));
  }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const binding: DesktopBinding = { endpoint, targetId: 'target', targetTitle: 'Fixture', conversationKey: `id:${originalId}`, conversationTitle: 'Fixture' };
  const bridge = new DesktopBridge({ pollMs: 25, timeoutMs: options.timeoutMs ?? 2500 });
  const app = { dom, document, events, sent, image, binding, bridge, inspect, addCard, render, async close() {
    timers.forEach(clearTimeout); await bridge.close(); sockets.clients.forEach(socket => socket.terminate()); sockets.close(); server.close();
    await once(server, 'close'); dom.window.close(); await rm(directory, { recursive: true, force: true });
  } };
  return app;
}
type Fixture = Awaited<ReturnType<typeof fakeImages>>;

test('images use the real file input, wait for decoded previews and upload completion, then send once', async () => {
  const app = await fakeImages({ readyAfterMs: 100 });
  try {
    const result = await app.bridge.runConversation(app.binding, app.binding, 'Private', 'Describe this image', { images: [app.image] });
    assert.equal(result.status, 'completed');
    assert.deepEqual(app.events, ['upload', 'ready', 'input', 'send']);
    assert.deepEqual(app.sent, [{ prompt: 'Describe this image', names: ['fixture image.png'] }]);
  } finally { await app.close(); }
});

test('first-turn image upload remains owned by the home composer and captures the new UUID once', async () => {
  const app = await fakeImages();
  try {
    const bindings: DesktopBinding[] = [];
    const result = await app.bridge.runConversation(app.binding, undefined, 'Image group', 'Describe image', {
      images: [app.image], onBinding: binding => { bindings.push(binding); },
    });
    assert.equal(result.status, 'completed',result.error); assert.deepEqual(app.events, ['new', 'upload', 'input', 'send']);
    assert.equal(bindings.length, 1); assert.equal(bindings[0].conversationKey, `id:${createdId}`);
    assert.equal(app.sent[0].prompt, '【QQ 会话：Image group】\nDescribe image');
  } finally { await app.close(); }
});

test('human attachments block text-only sends and navigation before any mutation', async () => {
  const app = await fakeImages();
  try {
    app.addCard('human.png');
    assert.throws(() => app.dom.window.eval(navigationExpression(app.binding.conversationKey, 'new')), /附件/);
    assert.throws(() => app.dom.window.eval(fileInputExpression(app.binding.conversationKey)), /附件/);
    assert.throws(() => app.dom.window.eval(actionExpression('focus', app.binding.conversationKey)), /附件/);
    assert.equal((await app.bridge.run(app.binding, 'Text only')).status, 'failed');
    assert.equal((await app.bridge.runConversation(app.binding, undefined, 'Private', 'New chat')).status, 'failed');
    assert.deepEqual(app.events, []); assert.equal(app.inspect().attachments[0].name, 'human.png');
  } finally { await app.close(); }
});

test('non-image media and unknown attachment-strip entries block sends instead of being ignored', async () => {
  const app = await fakeImages();
  try {
    app.document.querySelector('#attachments')!.innerHTML = '<div><audio src="blob:human"></audio></div>';
    assert.equal(app.inspect().untrackedAttachments, true);
    assert.equal((await app.bridge.run(app.binding, 'Text only')).status, 'failed');
    app.document.querySelector('#attachments')!.innerHTML = '<div role="status">Zipping human folder</div>';
    assert.equal((await app.bridge.run(app.binding, 'Text only')).status, 'failed'); assert.deepEqual(app.events, []);
  } finally { await app.close(); }
});

test('media upload error cards, preview timeouts and disconnects never submit or retry', async t => {
  for (const mode of ['error', 'timeout', 'disconnect'] as const) await t.test(mode, async () => {
    const app = await fakeImages({ timeoutMs: 170, disconnectUpload: mode === 'disconnect',
      readyAfterMs: mode === 'timeout' ? 1500 : undefined,
      onUpload: app => { if (mode === 'error') app.document.querySelector('.hidden-if-empty')!.innerHTML = '<div><h3>Invalid Media</h3><div>Media upload failed after 3 attempts.</div></div>'; } });
    try {
      const result = await app.bridge.run(app.binding, 'Describe', { images: [app.image] });
      assert.equal(result.status, 'uncertain'); assert.equal(app.sent.length, 0); assert.deepEqual(app.events, ['upload']);
      if (mode === 'error') assert.match(result.error!, /Media upload failed/);
    } finally { await app.close(); }
  });
});

test('cancellation during upload leaves the staged attachment visible without inserting or sending text', async () => {
  const controller = new AbortController();
  const app = await fakeImages({ onUpload: () => controller.abort() });
  try {
    const result = await app.bridge.run(app.binding, 'Describe', { images: [app.image], signal: controller.signal });
    assert.equal(result.status, 'uncertain'); assert.deepEqual(app.events, ['upload']); assert.equal(app.inspect().attachments.length, 1);
    // The UI can briefly look empty while its asynchronous file processing continues.
    app.document.querySelector('#attachments')!.replaceChildren();
    await assert.rejects(app.bridge.stop(app.binding), /浏览器可能仍在处理附件/);
  } finally { await app.close(); }
});

test('a preview replacement or extra human attachment after text insertion prevents submission', async t => {
  for (const mode of ['replacement', 'extra'] as const) await t.test(mode, async () => {
    const app = await fakeImages({ onInput: app => {
      if (mode === 'extra') app.addCard('human.png');
      else app.document.querySelector('[data-testid="input-attachment"] img')!.setAttribute('src', 'data:image/png;base64,changed');
    } });
    try {
      const result = await app.bridge.run(app.binding, 'Describe', { images: [app.image] });
      assert.equal(result.status, 'uncertain'); assert.deepEqual(app.events, ['upload', 'input']); assert.equal(app.sent.length, 0);
    } finally { await app.close(); }
  });
});

test('file integrity and actual MIME are checked before file input selection or draft insertion', async () => {
  const app = await fakeImages();
  try {
    const result = await app.bridge.run(app.binding, 'Describe', { images: [{ ...app.image, sha256: '0'.repeat(64) }] });
    assert.equal(result.status, 'failed'); assert.deepEqual(app.events, []);
    await assert.rejects(validateDesktopImages([{ ...app.image, mimeType: 'image/jpeg' }]), /MIME/);
    await assert.rejects(validateDesktopImages([app.image, app.image]), /重复/);
  } finally { await app.close(); }
});
