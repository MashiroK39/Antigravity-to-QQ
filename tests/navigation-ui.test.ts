import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { taskHistoryFixture } from './task-history-fixture.js';

const panelIds = ['qq-login', 'access-settings', 'desktop-control', 'message-notifications', 'behavior-settings', 'group-settings', 'generation-settings', 'qq-sessions', 'local-test', 'media-cache', 'data-backup', 'task-history'];
const storageKey = 'agyQQActivePanel';
async function eventually(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 2000;
  while (!predicate()) { if (Date.now() >= deadline) assert.fail(message); await delay(2); }
}
function dashboard(options: { savedPanel?: string; unavailableStorage?: 'read' | 'write'; historyCount?: number } = {}) {
  const status = { config: { enabled: false, allowedUserIds: [], allowedGroupIds: [], endpoints: [], persona: '', mediaRetention: { enabled: false, days: 30 } }, qq: { connectionCount: 1, logoutAvailable: true }, bridge: { blockers: [], hasUnfinishedTasks: false }, tasks: [], sessions: [] };
  const tasks = Array.from({ length: options.historyCount || 0 }, (_, index) => ({ id: 'navigation-fixture-' + index, created_at: 1794700800000, source: 'local', status: 'completed', prompt: 'Anonymous fixture ' + index, result: '', deliveries: [] }));
  const requests: Array<{ url: string; method: string }> = [], errors: string[] = [];
  let poll!: () => Promise<void>;
  const dom = new JSDOM(readFileSync('public/index.html', 'utf8'), { url: 'http://127.0.0.1:18300/#token=navigation-test-token', runScripts: 'dangerously', beforeParse(window) {
    window.addEventListener('error', event => { errors.push(event.message); event.preventDefault(); });
    if (options.savedPanel !== undefined) window.localStorage.setItem(storageKey, options.savedPanel);
    if (options.unavailableStorage === 'read') Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw Error('Fixture storage is unavailable'); } });
    if (options.unavailableStorage === 'write') Object.defineProperty(window, 'localStorage', { configurable: true, value: { getItem: () => options.savedPanel ?? null, setItem: () => { throw Error('Fixture storage is full'); } } });
    window.setInterval = ((callback: () => Promise<void>) => { poll = callback; return 1; }) as any;
    (window as any).fetch = async (url: string, init: RequestInit = {}) => {
      requests.push({ url, method: init.method || 'GET' });
      assert.equal(init.method || 'GET', 'GET', 'navigation must not submit settings, model tasks, QQ actions or deletion requests');
      assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer navigation-test-token');
      let value: unknown;
      if (url === '/api/status') value = status;
      else if (url.startsWith('/api/tasks?')) value = taskHistoryFixture(url, tasks);
      else if (url === '/api/media-cache') value = { bytes: 0, fileCount: 0, taskCount: 0, protectedTaskCount: 0, unmanagedDirectories: 0, skippedDirectories: 0, running: false };
      else throw Error('Unexpected navigation fixture request: ' + url);
      return { ok: true, json: async () => structuredClone(value) };
    };
  } });
  const element = <T extends HTMLElement = HTMLElement>(id: string) => dom.window.document.getElementById(id) as T;
  const navButton = (id: string) => dom.window.document.querySelector<HTMLButtonElement>('#feature-nav button[data-panel="' + id + '"]')!;
  const panels = () => [...dom.window.document.querySelectorAll<HTMLElement>('section.card[data-feature]')];
  const visible = () => panels().filter(panel => !panel.hidden).map(panel => panel.id);
  const ready = () => eventually(() => element('history-summary').textContent!.includes('共 ') && element('media-cache-summary').textContent!.includes('总占用'), 'read-only dashboard state should initialize');
  const assertSelected = (id: string) => {
    assert.deepEqual(visible(), [id]);
    for (const panelId of panelIds) { const button = navButton(panelId); assert.equal(button.getAttribute('aria-current') === 'page', panelId === id); assert.equal(button.classList.contains('active'), panelId === id); }
  };
  return { dom, status, requests, errors, element, navButton, panels, visible, ready, assertSelected, poll: () => poll() };
}

test('feature navigation maps all twelve entries to one visible panel and keeps persona and group controls separate', async () => {
  const h = dashboard();
  try {
    await h.ready();
    const nav = h.element('feature-nav'), main = h.element('feature-content');
    assert.equal(nav.tagName, 'NAV'); assert.equal(nav.getAttribute('aria-label'), '功能导航'); assert.equal(main.tagName, 'MAIN');
    assert.equal(main.contains(nav), false);
    assert.deepEqual(h.panels().map(panel => panel.id).sort(), [...panelIds].sort());
    assert.deepEqual([...nav.querySelectorAll<HTMLButtonElement>('button[data-panel]')].map(button => button.dataset.panel).sort(), [...panelIds].sort());
    for (const panel of h.panels()) assert.equal(main.contains(panel), true, panel.id);
    assert.equal(h.navButton('behavior-settings').textContent!.trim(), '人设管理');
    assert.equal(h.navButton('group-settings').textContent!.trim(), '群回复策略');
    for (const id of ['persona-library', 'persona-name', 'persona-content', 'persona', 'save-global-persona', 'copy-persona-to-global']) assert.equal(h.element('behavior-settings').contains(h.element(id)), true, id);
    assert.equal(h.element('global-persona-editor').contains(h.element('persona')), true);
    assert.equal(h.element('global-persona-editor').contains(h.element('persona-content')), false);
    assert.equal(h.element('library-persona-editor').contains(h.element('persona-content')), true);
    assert.equal(h.element('library-persona-editor').contains(h.element('persona')), false);
    for (const id of ['group-probability', 'group-cooldown', 'group-overrides', 'save-group-settings']) assert.equal(h.element('group-settings').contains(h.element(id)), true, id);
    assert.equal(h.element('behavior-settings').contains(h.element('group-probability')), false);
    assert.equal(h.element('group-settings').contains(h.element('persona')), false);
    assert.equal(h.dom.window.document.getElementById('save-behavior'), null);
    h.assertSelected('task-history');
    const count = h.requests.length;
    for (const id of panelIds) {
      h.navButton(id).click(); h.assertSelected(id);
      for (const globalId of ['status', 'notice']) {
        const global = h.element(globalId); assert.ok(global); assert.equal(global.closest('[hidden]'), null, globalId);
        assert.ok(h.panels().every(panel => !panel.contains(global)), globalId + ' must remain global');
      }
    }
    assert.equal(h.requests.length, count, 'switching panels itself should not perform any API operation');
    assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('navigation uses focusable native buttons and activation preserves the token-free URL', async () => {
  const h = dashboard();
  try {
    await h.ready();
    assert.equal(h.dom.window.location.hash, '');
    assert.equal(h.dom.window.sessionStorage.getItem('agyQQToken'), 'navigation-test-token');
    const address = h.dom.window.location.href, count = h.requests.length;
    for (const id of ['access-settings', 'media-cache', 'task-history']) {
      const button = h.navButton(id);
      assert.ok(button instanceof h.dom.window.HTMLButtonElement);
      assert.equal(button.disabled, false); assert.ok(button.tabIndex >= 0);
      button.focus(); assert.equal(h.dom.window.document.activeElement, button);
      // JSDOM does not execute Enter/Space's native default click. Exercising the
      // native button activation verifies the common click handler without claiming a browser keyboard smoke test.
      button.click(); h.assertSelected(id);
      assert.equal(h.dom.window.location.href, address);
    }
    assert.equal(h.requests.length, count); assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('navigation restores the existing persona panel key and persists later selection on a fresh dashboard load', async () => {
  const first = dashboard({ savedPanel: 'behavior-settings' }); let saved: string | null;
  try {
    await first.ready(); first.assertSelected('behavior-settings'); assert.equal(first.navButton('behavior-settings').textContent!.trim(), '人设管理');
    first.navButton('generation-settings').click(); first.assertSelected('generation-settings');
    saved = first.dom.window.localStorage.getItem(storageKey); assert.equal(saved, 'generation-settings');
  } finally { first.dom.window.close(); }
  const restored = dashboard({ savedPanel: saved! });
  try { await restored.ready(); restored.assertSelected('generation-settings'); assert.deepEqual(restored.errors, []); }
  finally { restored.dom.window.close(); }
});

test('unknown persisted panels fall back to task history without hiding all content or interpreting markup', async () => {
  for (const savedPanel of ['old-panel', '', '<img src=x onerror="window.navigationPwned=true">']) {
    const h = dashboard({ savedPanel });
    try {
      await h.ready(); h.assertSelected('task-history');
      assert.equal((h.dom.window as any).navigationPwned, undefined);
      assert.equal(h.element('feature-nav').querySelector('img'), null);
      assert.deepEqual(h.errors, []);
    } finally { h.dom.window.close(); }
  }
});

test('blocked localStorage reads do not prevent initial display or later navigation', async () => {
  const h = dashboard({ unavailableStorage: 'read' });
  try {
    await h.ready(); h.assertSelected('task-history');
    h.navButton('qq-login').click(); h.assertSelected('qq-login');
    h.navButton('local-test').click(); h.assertSelected('local-test');
    assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('failed localStorage writes preserve the visible selection and normal status polling', async () => {
  const h = dashboard({ savedPanel: 'access-settings', unavailableStorage: 'write' });
  try {
    await h.ready(); h.assertSelected('access-settings');
    h.navButton('message-notifications').click(); h.assertSelected('message-notifications');
    await h.poll(); h.assertSelected('message-notifications'); assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('switching panels preserves DOM controls, unsaved drafts and the historical date and page during polling', async () => {
  const h = dashboard({ historyCount: 51 });
  try {
    await h.ready();
    const persona = h.element<HTMLTextAreaElement>('persona'), retention = h.element<HTMLInputElement>('media-retention-days'), probability = h.element<HTMLInputElement>('group-probability');
    h.navButton('behavior-settings').click(); persona.value = 'Unsaved navigation fixture'; persona.dispatchEvent(new h.dom.window.Event('input'));
    h.navButton('group-settings').click(); probability.value = '17.5'; probability.dispatchEvent(new h.dom.window.Event('input'));
    h.navButton('media-cache').click(); retention.value = '75'; retention.dispatchEvent(new h.dom.window.Event('input'));
    h.navButton('task-history').click();
    const date = h.element<HTMLInputElement>('history-date'); date.value = '2026-11-14'; h.element('history-query').click();
    await eventually(() => h.element('history-summary').textContent!.includes('2026-11-14') && h.element('history-summary').textContent!.includes('共 51 条') && !h.element('history-summary').textContent!.includes('正在查询'), 'historical day should load');
    h.element('history-next').click();
    await eventually(() => h.element('history-summary').textContent!.includes('第 2 / 2 页') && !h.element('history-summary').textContent!.includes('正在查询'), 'second page should load');
    h.navButton('access-settings').click(); const count = h.requests.length;
    h.navButton('behavior-settings').click(); h.navButton('group-settings').click(); h.navButton('media-cache').click();
    assert.equal(h.requests.length, count, 'panel switches must not reload or submit controls');
    await h.poll(); h.assertSelected('media-cache');
    assert.equal(h.element('persona'), persona, 'hidden controls must not be rebuilt');
    assert.equal(h.element('media-retention-days'), retention);
    assert.equal(h.element('group-probability'), probability);
    assert.equal(persona.value, 'Unsaved navigation fixture'); assert.equal(retention.value, '75'); assert.equal(probability.value, '17.5');
    h.navButton('task-history').click(); h.assertSelected('task-history');
    assert.equal(h.element('history-date'), date); assert.equal(date.value, '2026-11-14');
    assert.match(h.element('history-summary').textContent!, /固定日期.*第 2 \/ 2 页/);
    assert.match(h.requests.filter(request => request.url.startsWith('/api/tasks?')).at(-1)!.url, /date=2026-11-14&page=2$/);
    assert.ok(h.requests.every(request => request.method === 'GET'));
    assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});
