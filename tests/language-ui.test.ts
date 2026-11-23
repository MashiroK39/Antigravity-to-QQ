import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const languageKey = 'agyQQUILanguage', profileId = '11111111-1111-4111-8111-111111111111';
const firstDay = '2026-11-16', chinese = /\p{Script=Han}/u;
const navigation = new Map([
  ['task-history', 'Task history'], ['qq-login', 'QQ login'], ['desktop-control', 'Desktop & bridge'],
  ['access-settings', 'Access & connections'], ['behavior-settings', 'Personas'], ['group-settings', 'Group reply rules'],
  ['generation-settings', 'Model & reasoning'], ['message-notifications', 'Message notifications'],
  ['qq-sessions', 'QQ conversations'], ['media-cache', 'Image cache'], ['data-backup', 'Data backup'], ['local-test', 'Local testing'],
]);
async function eventually(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 2500;
  while (!predicate()) { if (Date.now() >= deadline) assert.fail(message); await delay(2); }
}
function dashboard(options: { savedLanguage?: string; storageFailure?: 'read' | 'write'; count?: number; raw?: string } = {}) {
  const raw = options.raw ?? 'Raw fixture value';
  const tasks = Array.from({ length: options.count ?? 1 }, (_, index) => ({
    id: '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'), created_at: Date.parse(firstDay + 'T00:00:00Z'),
    source: 'qq', status: 'completed', prompt: raw, result: raw, error: null, deliveries: [], inputImageCount: 1,
    attachments: [{ name: raw + '.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: 3 }], result_images: [], media_cleaned_at: null,
  }));
  const state: any = {
    config: { enabled: false, allowedUserIds: ['67890'], allowedGroupIds: ['55555'], endpoints: ['http://127.0.0.1:9222'], persona: raw, groupReply: { probability: 0, cooldownSeconds: 60 }, groupOverrides: {}, generation: { model: raw, thinkingLevel: raw }, replyOnReceipt: true, mediaRetention: { enabled: false, days: 30 },
      desktop: { endpoint: 'http://127.0.0.1:9222', targetId: 'fixture', targetTitle: raw, conversationKey: 'id:fixture', conversationTitle: raw } },
    qq: { connectionCount: 1, logoutAvailable: true, loggingOut: false }, bridge: { blockers: [], hasUnfinishedTasks: false }, tasks: [],
    personas: [{ id: profileId, name: raw, content: raw, createdAt: 1, updatedAt: 1 }],
    sessions: [{ key: '12345:private:67890', selfId: '12345', kind: 'private', peerId: '67890', personaId: null, binding: { conversationKey: 'id:fixture-session', conversationTitle: raw } }],
  };
  const catalog = { current: { model: raw, thinkingLevel: raw, label: raw }, models: [{ id: raw, label: raw, available: true, thinkingLevels: [{ id: raw, label: raw, available: true }], defaultThinkingLevel: raw }] };
  const requests: Array<{ url: string; method: string }> = [], errors: string[] = [], created: string[] = [], revoked: string[] = [];
  let poll!: () => Promise<void>;
  const dom = new JSDOM(readFileSync('public/index.html', 'utf8'), { url: 'http://127.0.0.1:18300/#token=language-fixture', runScripts: 'dangerously', pretendToBeVisual: true, beforeParse(window) {
    window.addEventListener('error', event => { errors.push(event.message); event.preventDefault(); });
    Object.defineProperty(window.navigator, 'language', { configurable: true, value: 'en-US' });
    window.Date.now = () => Date.parse('2026-11-15T16:01:02Z');
    if (options.savedLanguage !== undefined) window.localStorage.setItem(languageKey, options.savedLanguage);
    if (options.storageFailure === 'read') Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw Error('Storage read fixture failure'); } });
    if (options.storageFailure === 'write') {
      const values = new Map<string, string>(options.savedLanguage === undefined ? [] : [[languageKey, options.savedLanguage]]);
      Object.defineProperty(window, 'localStorage', { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: () => { throw Error('Storage write fixture failure'); } } });
    }
    window.setInterval = ((callback: () => Promise<void>) => { poll = callback; return 1; }) as any;
    window.URL.createObjectURL = () => { const url = 'blob:http://127.0.0.1:18300/language-' + (created.length + 1); created.push(url); return url; };
    window.URL.revokeObjectURL = url => revoked.push(url);
    (window as any).fetch = async (url: string, init: RequestInit = {}) => {
      requests.push({ url, method: init.method || 'GET' }); assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer language-fixture');
      let value: unknown;
      if (url === '/api/status') value = state;
      else if (url.startsWith('/api/tasks?')) {
        const query = new URL(url, 'http://127.0.0.1').searchParams, page = Number(query.get('page'));
        value = { date: query.get('date'), timeZone: 'Asia/Shanghai', page, pageSize: 50, total: tasks.length, totalPages: Math.max(1, Math.ceil(tasks.length / 50)), tasks: tasks.slice((page - 1) * 50, page * 50) };
      } else if (url === '/api/media-cache') value = { bytes: 2048, fileCount: 2, taskCount: 1, protectedTaskCount: 0, unmanagedDirectories: 0, skippedDirectories: 0, running: false };
      else if (url === '/api/generation-options' && init.method === 'POST') value = catalog;
      else if (/\/images\/input\/0$/.test(url)) return { ok: true, blob: async () => new window.Blob(['abc'], { type: 'image/png' }) };
      else throw Error('Unexpected language fixture request: ' + url);
      return { ok: true, json: async () => structuredClone(value) };
    };
  } });
  const element = <T extends HTMLElement = HTMLElement>(id: string) => dom.window.document.getElementById(id) as T;
  const select = (id: string) => element<HTMLSelectElement>(id), input = (id: string) => element<HTMLInputElement>(id);
  const nav = (panel: string) => dom.window.document.querySelector<HTMLButtonElement>('#feature-nav button[data-panel="' + panel + '"]')!;
  const card = () => dom.window.document.querySelector<HTMLElement>('#sessions .task')!;
  const chooser = () => card().querySelector<HTMLSelectElement>('.session-persona-select')!;
  const change = (control: HTMLSelectElement, value: string) => { control.value = value; control.dispatchEvent(new dom.window.Event('change')); };
  const ready = () => eventually(() => !!card() && dom.window.document.querySelectorAll('#tasks > .task').length > 0 && /2/.test(element('media-cache-summary').textContent || ''), 'Language fixture should finish initial status, history and cache reads');
  const switchLanguage = async (value: 'zh-CN' | 'en') => {
    change(select('ui-language'), value);
    await eventually(() => dom.window.document.documentElement.lang === value && nav('task-history').textContent!.trim() === (value === 'en' ? 'Task history' : '任务记录'), 'Language change should update HTML lang and the current UI');
    await delay(5);
  };
  const uiText = () => {
    const clone = dom.window.document.body.cloneNode(true) as HTMLElement;
    for (const node of clone.querySelectorAll('script,style,#ui-language')) node.remove();
    return clone.textContent || '';
  };
  const loadCatalog = async () => {
    element('load-generation').click();
    await eventually(() => element('notice').textContent === '操作完成' && select('generation-model').selectedOptions[0]?.textContent === raw, 'Fake desktop model catalog should load before language-switch assertions');
  };
  return { dom, state, tasks, raw, requests, errors, created, revoked, element, select, input, nav, card, chooser, change, ready, switchLanguage, uiText, loadCatalog, poll: () => poll(), close: () => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); } };
}

test('language defaults to Chinese independently of browser language and switching translates every static panel plus current dynamic UI without requests', async () => {
  const h = dashboard();
  try {
    await h.ready(); assert.equal(h.select('ui-language').value, 'zh-CN'); assert.equal(h.dom.window.document.documentElement.lang, 'zh-CN');
    assert.deepEqual([...h.select('ui-language').options].map(option => option.value), ['zh-CN', 'en']); assert.equal(h.nav('task-history').textContent!.trim(), '任务记录');
    const count = h.requests.length; await h.switchLanguage('en'); assert.equal(h.requests.length, count);
    for (const [panel, label] of navigation) assert.equal(h.nav(panel).textContent!.trim(), label, panel);
    assert.doesNotMatch(h.uiText(), chinese, 'Built-in page text must not retain Chinese when fixture data contains only English');
    for (const [id, attribute] of [['owners', 'placeholder'], ['persona-name', 'placeholder'], ['persona', 'placeholder'], ['persona-content', 'placeholder'], ['prompt', 'placeholder'], ['targets', 'aria-label'], ['feature-nav', 'aria-label'], ['qr', 'alt']]) {
      const value = h.element(id).getAttribute(attribute); assert.ok(value, id + ' ' + attribute); assert.doesNotMatch(value!, chinese, id + ' ' + attribute);
    }
    assert.match(h.element('tasks').querySelector('.meta')!.textContent!, /Completed/i);
    assert.equal(h.dom.window.localStorage.getItem(languageKey), 'en');
    await h.switchLanguage('zh-CN'); assert.equal(h.requests.length, count); assert.equal(h.dom.window.localStorage.getItem(languageKey), 'zh-CN');
    assert.match(h.element('history-summary').textContent!, /北京时间/); assert.match(h.element('tasks').querySelector('.meta')!.textContent!, /完成/);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test('saved English is restored on a fresh page while invalid or blocked browser storage safely defaults or changes in memory', async () => {
  const saved = dashboard({ savedLanguage: 'en' });
  try { await saved.ready(); await eventually(() => saved.nav('task-history').textContent!.trim() === 'Task history', 'Saved English should restore'); assert.equal(saved.select('ui-language').value, 'en'); assert.equal(saved.dom.window.document.documentElement.lang, 'en'); assert.deepEqual(saved.errors, []); }
  finally { saved.close(); }
  for (const options of [{ savedLanguage: 'fr' }, { savedLanguage: '<img src=x onerror="window.languagePwned=true">' }, { storageFailure: 'read' as const }, { storageFailure: 'write' as const }]) {
    const h = dashboard(options);
    try {
      await h.ready(); assert.equal(h.select('ui-language').value, 'zh-CN'); assert.equal(h.dom.window.document.documentElement.lang, 'zh-CN');
      const count = h.requests.length; await h.switchLanguage('en'); assert.equal(h.requests.length, count); assert.equal(h.select('ui-language').value, 'en');
      assert.equal((h.dom.window as any).languagePwned, undefined); assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  }
});

test('language switching preserves the active panel, control nodes, unsaved drafts, focused session choice, history page and loaded image preview', async () => {
  const h = dashboard({ count: 51 });
  try {
    await h.ready(); await h.loadCatalog();
    h.nav('task-history').click(); h.element('history-query').click();
    await eventually(() => h.element('history-summary').textContent!.includes('固定日期') && !h.element('history-summary').textContent!.includes('正在查询'), 'Fixed date should load');
    h.element('history-next').click();
    await eventually(() => h.dom.window.document.querySelectorAll('#tasks > .task').length === 1 && h.element('history-summary').textContent!.includes('第 2 / 2 页'), 'Second history page should load');
    h.element('tasks').querySelector<HTMLButtonElement>('.task-images button')!.click();
    await eventually(() => h.element('tasks').querySelectorAll('img').length === 1, 'Image preview should finish loading');
    const preview = h.element('tasks').querySelector<HTMLImageElement>('img')!, taskCard = h.element('tasks').firstElementChild, sessionCard = h.card(), chooser = h.chooser();
    const ids = ['persona', 'persona-content', 'persona-name', 'prompt', 'group-probability', 'media-retention-days', 'history-date', 'generation-model', 'generation-thinking'];
    const controls = new Map(ids.map(id => [id, h.input(id)]));
    for (const [id, value] of [['persona', 'Unsaved persona 完成'], ['persona-content', 'Unsaved custom persona 完成'], ['persona-name', 'Unsaved name 完成'], ['prompt', 'Unsaved message 完成'], ['group-probability', '17.5'], ['media-retention-days', '75']]) {
      h.input(id).value = value; h.input(id).dispatchEvent(new h.dom.window.Event('input'));
    }
    h.change(h.select('persona-library'), profileId); h.change(chooser, profileId); h.nav('qq-sessions').click(); chooser.focus();
    const values = new Map(ids.map(id => [id, h.input(id).value])), count = h.requests.length, created = [...h.created], revoked = [...h.revoked];
    await h.switchLanguage('en');
    assert.equal(h.requests.length, count); assert.deepEqual([...h.dom.window.document.querySelectorAll<HTMLElement>('section[data-feature]')].filter(panel => !panel.hidden).map(panel => panel.id), ['qq-sessions']);
    for (const id of ids) { assert.equal(h.input(id), controls.get(id), id + ' must retain its DOM node'); assert.equal(h.input(id).value, values.get(id), id + ' must retain its unsaved value'); }
    assert.equal(h.card(), sessionCard); assert.equal(h.chooser(), chooser); assert.equal(chooser.value, profileId); assert.equal(h.dom.window.document.activeElement, chooser);
    assert.equal(h.select('persona-library').value, profileId); assert.equal(h.element('tasks').firstElementChild, taskCard);
    assert.equal(h.element('tasks').querySelector('img'), preview); assert.equal(preview.src, created[0]); assert.deepEqual(h.created, created); assert.deepEqual(h.revoked, revoked);
    assert.match(h.element('history-summary').textContent!, /2\s*\/\s*2/);
    await h.switchLanguage('zh-CN'); assert.equal(h.requests.length, count); assert.equal(h.element('tasks').querySelector('img'), preview); assert.equal(chooser.value, profileId);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test('user messages, model replies, persona names and content, conversation titles and model IDs remain untranslated even when equal to a UI word', async () => {
  const h = dashboard({ raw: '完成' });
  try {
    await h.ready(); await h.loadCatalog(); h.change(h.select('persona-library'), profileId); h.change(h.chooser(), profileId);
    const count = h.requests.length; await h.switchLanguage('en'); assert.equal(h.requests.length, count);
    const messages = [...h.element('tasks').querySelectorAll('pre')].map(node => node.textContent); assert.deepEqual(messages, ['完成', '完成']);
    assert.match(h.element('tasks').querySelector('.meta')!.textContent!, /Completed/i);
    assert.equal(h.input('persona').value, '完成'); assert.equal(h.select('persona-library').selectedOptions[0].textContent, '完成'); assert.equal(h.chooser().selectedOptions[0].textContent, '完成');
    for (const id of ['generation-model', 'generation-thinking']) { assert.equal(h.select(id).value, '完成'); assert.equal(h.select(id).selectedOptions[0].textContent, '完成'); }
    assert.match(h.element('generation-current').textContent!, /完成/); assert.match(h.card().children[2].textContent!, /完成/);
    await h.poll(); await delay(5);
    assert.deepEqual([...h.element('tasks').querySelectorAll('pre')].map(node => node.textContent), ['完成', '完成']);
    assert.equal(h.select('persona-library').selectedOptions[0].textContent, '完成'); assert.equal(h.chooser().selectedOptions[0].textContent, '完成');
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test('English also applies to dynamic states, newly rendered session controls and group rows after polling', async () => {
  const h = dashboard({ savedLanguage: 'en' });
  try {
    await h.ready(); await eventually(() => h.nav('task-history').textContent!.trim() === 'Task history', 'Saved language should apply before polling');
    h.state.config.enabled = true; h.state.qq.connectionCount = 0; h.tasks[0].status = 'waiting';
    h.state.sessions.push({ key: '12345:group:55555', selfId: '12345', kind: 'group', peerId: '55555', personaId: '' });
    await h.poll(); h.element('add-group-override').click(); await delay(10);
    for (const id of ['status', 'qr-state', 'toggle', 'history-summary', 'sessions', 'group-overrides', 'media-cache-summary']) assert.doesNotMatch(h.element(id).textContent || '', chinese, id);
    assert.doesNotMatch(h.element('tasks').textContent || '', chinese); assert.equal(h.dom.window.document.querySelectorAll('#sessions .task').length, 2);
    for (const control of h.element('group-overrides').querySelectorAll<HTMLInputElement>('input')) {
      assert.doesNotMatch(control.getAttribute('aria-label') || '', chinese); assert.doesNotMatch(control.placeholder, chinese);
    }
    assert.equal(h.select('ui-language').value, 'en'); assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test('client-side validation errors switch language in place and do not submit invalid settings', async () => {
  const h = dashboard();
  try {
    await h.ready(); await h.switchLanguage('en'); h.nav('group-settings').click(); h.input('group-probability').value = '-1';
    const count = h.requests.length; h.element('save-group-settings').click();
    await eventually(() => h.element('notice').style.display === 'block' && !!h.element('notice').textContent, 'Client validation error should be visible');
    assert.equal(h.requests.length, count); assert.doesNotMatch(h.element('notice').textContent!, chinese); assert.match(h.element('notice').textContent!, /\b0\b.*\b100\b/);
    const notice = h.element('notice'); await h.switchLanguage('zh-CN'); assert.equal(h.element('notice'), notice); assert.match(notice.textContent!, /回复概率/); assert.equal(h.input('group-probability').value, '-1');
    assert.equal(h.requests.length, count); assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});
