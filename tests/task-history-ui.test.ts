import {dashboardHtml} from './dashboard-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = dashboardHtml();
const firstDay = '2026-11-16';
type Request = { url: string; method: string; body?: unknown; signal?: AbortSignal };
type Reply = { ok: boolean; json?: () => Promise<any>; blob?: () => Promise<Blob> };
const json = (value: unknown, ok = true): Reply => ({ ok, json: async () => structuredClone(value) });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function eventually(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 2000;
  while (!predicate()) { if (Date.now() >= deadline) assert.fail(message); await delay(2); }
}
function task(id: string, day = firstDay, status = 'completed') {
  return { id, created_at: Date.parse(day + 'T00:00:00Z'), source: 'local', status, prompt: 'Prompt ' + id, result: 'Reply ' + id, deliveries: [] as any[], attachments: [] as any[], result_images: [], media_cleaned_at: null };
}
function page(date: string, requestedPage: number, tasks: unknown[]) {
  return { date, timeZone: 'Asia/Shanghai', page: requestedPage, pageSize: 50, total: tasks.length, totalPages: Math.max(1, Math.ceil(tasks.length / 50)), tasks: tasks.slice((requestedPage - 1) * 50, requestedPage * 50) };
}
function dashboard(options: { days?: Record<string, any[]>; now?: number; handle?: (request: Request) => Reply | Promise<Reply> | undefined } = {}) {
  let now = options.now ?? Date.parse('2026-11-15T16:01:02Z');
  const days = options.days || { [firstDay]: [task('today-only')] };
  const status: any = {
    config: { enabled: false, allowedUserIds: [], allowedGroupIds: [], endpoints: [], desktop: { endpoint: 'http://127.0.0.1:9222', targetId: 'fixture', conversationKey: 'id:fixture', targetTitle: 'Fixture', conversationTitle: 'Fixture' } },
    qq: { connectionCount: 1, logoutAvailable: true, loggingOut: false }, bridge: { blockers: [], hasUnfinishedTasks: false },
    tasks: [task('STATUS-MUST-NOT-BE-SHOWN', '2026-11-15')], sessions: [],
  };
  const requests: Request[] = [], created: string[] = [], revoked: string[] = [];
  let poll!: () => Promise<void>;
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:18300/#token=history-fixture', runScripts: 'dangerously', beforeParse(window) {
    window.Date.now = () => now;
    window.setInterval = ((callback: () => Promise<void>) => { poll = callback; return 1; }) as any;
    window.URL.createObjectURL = () => { const value = 'blob:http://127.0.0.1:18300/history-' + (created.length + 1); created.push(value); return value; };
    window.URL.revokeObjectURL = value => { revoked.push(value); };
    (window as any).fetch = async (url: string, init: RequestInit = {}) => {
      assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer history-fixture');
      const request: Request = { url, method: init.method || 'GET', ...(init.body ? { body: JSON.parse(String(init.body)) } : {}), signal: init.signal || undefined };
      requests.push(request);
      const override = options.handle?.(request); if (override !== undefined) return await override;
      if (url === '/api/status/summary') {
        // Also exercise the retained fallback when an old response contains tasks instead of the global flag.
        if(typeof status.bridge.hasUnfinishedTasks!=='boolean')return json(status);
        const {tasks,...summary}=status;return json(summary);
      }
      if (url === '/api/media-cache') return json({ bytes: 0, fileCount: 0, taskCount: 0, protectedTaskCount: 0, unmanagedDirectories: 0, skippedDirectories: 0, running: false });
      if (url.startsWith('/api/tasks?')) {
        const query = new URL(url, 'http://127.0.0.1').searchParams, date = query.get('date')!, requestedPage = Number(query.get('page'));
        return json(page(date, requestedPage, days[date] || []));
      }
      if (url.includes('/images/')) return { ok: true, blob: async () => new window.Blob(['abc'], { type: 'image/png' }) };
      if (url.endsWith('/cancel')) { const id = url.split('/')[3]; for (const items of Object.values(days)) for (const item of items) if (item.id === id) item.status = 'cancelled'; return json({ ok: true }); }
      throw Error('Unexpected fixture request: ' + url);
    };
  } });
  const element = <T extends HTMLElement = HTMLElement>(id: string) => dom.window.document.getElementById(id) as T;
  const button = (id: string) => element<HTMLButtonElement>(id);
  const input = (id: string) => element<HTMLInputElement>(id);
  const taskRequests = () => requests.filter(request => request.url.startsWith('/api/tasks?'));
  const ready = () => eventually(() => element('history-summary').textContent!.includes('共 ') && !element('history-summary').textContent!.includes('正在查询'), 'history should finish loading');
  const select = async (date: string) => { input('history-date').value = date; button('history-query').click(); await ready(); };
  return { dom, days, status, requests, created, revoked, element, button, input, taskRequests, ready, select, poll: () => poll(), setNow: (value: number) => { now = value; } };
}

test('history defaults to the Beijing date, uses its own endpoint and displays creation time in Beijing', async () => {
  const item = { ...task('boundary'), created_at: Date.parse('2026-11-15T16:00:00Z') };
  const h = dashboard({ days: { [firstDay]: [item] } });
  try {
    await h.ready();
    assert.ok(h.requests.some(request=>request.url==='/api/status/summary'));
    assert.equal(h.requests.some(request=>request.url==='/api/status'),false,'Dashboard polling must not request legacy recent task bodies');
    assert.equal(h.input('history-date').value, firstDay, 'UTC is still the previous day');
    assert.equal(h.taskRequests()[0].url, '/api/tasks?date=2026-11-16&page=1');
    assert.match(h.element('history-summary').textContent!, /2026-11-16.*北京时间.*跟随今天.*第 1 \/ 1 页.*共 1 条/);
    assert.match(h.element('tasks').textContent!, /2026\/11\/16 00:00:00（北京时间）/);
    assert.match(h.element('tasks').textContent!, /Prompt boundary/);
    assert.doesNotMatch(h.element('tasks').textContent!, /STATUS-MUST-NOT-BE-SHOWN/);
  } finally { h.dom.window.close(); }
});
test('task history shows the saved persona version and treats a persona name as plain text',async()=>{
  const item={...task('persona-task'),persona_rule:{name:'<img src=x onerror=alert(1)>',version:'1234567890abcdef',fileName:'qq-bridge-test.md'}};
  const h=dashboard({days:{[firstDay]:[item]}});try{
    await h.ready();assert.ok(h.element('tasks').textContent!.includes('本轮人设：'+item.persona_rule.name+' · 版本 '+item.persona_rule.version));assert.equal(h.element('tasks').querySelector('img'),null);
  }finally{h.dom.window.close();}
});

test('history pagination reaches all daily tasks and polling preserves date, page and settings drafts', async () => {
  const items = Array.from({ length: 123 }, (_, index) => task('entry-' + index));
  const h = dashboard({ days: { [firstDay]: items, '2026-11-15': [task('yesterday', '2026-11-15')] } });
  try {
    await h.ready();
    assert.equal(h.dom.window.document.querySelectorAll('#tasks > .task').length, 50);
    assert.equal(h.button('history-prev').disabled, true);
    h.button('history-next').click(); await h.ready();
    assert.match(h.element('tasks').textContent!, /Prompt entry-50/);
    assert.doesNotMatch(h.element('tasks').textContent!, /Prompt entry-49/);
    await h.poll();
    assert.match(h.element('history-summary').textContent!, /第 2 \/ 3 页.*共 123 条/);
    h.button('history-next').click(); await h.ready();
    assert.equal(h.dom.window.document.querySelectorAll('#tasks > .task').length, 23);
    assert.match(h.element('tasks').textContent!, /Prompt entry-122/);
    assert.equal(h.button('history-next').disabled, true);
    h.input('persona').value = 'Unsaved persona'; h.input('media-retention-days').value = '75'; h.input('media-retention-days').dispatchEvent(new h.dom.window.Event('input'));
    await h.select('2026-11-15'); await h.poll();
    assert.match(h.element('history-summary').textContent!, /2026-11-15.*固定日期.*第 1 \/ 1 页/);
    assert.equal(h.input('persona').value, 'Unsaved persona'); assert.equal(h.input('media-retention-days').value, '75');
    assert.match(h.taskRequests().at(-1)!.url, /date=2026-11-15&page=1$/);
  } finally { h.dom.window.close(); }
});

test('late response for an old selected date cannot overwrite a newer date and failed queries show no stale tasks', async () => {
  const delayed = deferred<Reply>();
  const h = dashboard({ days: { [firstDay]: [task('today')], '2026-11-14': [task('new-selection', '2026-11-14')] }, handle: request => request.url === '/api/tasks?date=2026-11-15&page=1' ? delayed.promise : request.url === '/api/tasks?date=2026-11-13&page=1' ? json({ error: 'fixture unavailable' }, false) : undefined });
  try {
    await h.ready();
    h.input('history-date').value = '2026-11-15'; h.button('history-query').click();
    assert.doesNotMatch(h.element('tasks').textContent!, /Prompt today/, 'clear the prior day immediately');
    const oldRequest = h.taskRequests().at(-1)!;
    await h.select('2026-11-14');
    assert.equal(oldRequest.signal?.aborted, true);
    delayed.resolve(json(page('2026-11-15', 1, [task('late-old-day', '2026-11-15')]))); await delay(5);
    assert.match(h.element('tasks').textContent!, /Prompt new-selection/); assert.doesNotMatch(h.element('tasks').textContent!, /late-old-day/);
    h.input('history-date').value = '2026-11-13'; h.button('history-query').click();
    await eventually(() => h.element('history-error').textContent!.includes('fixture unavailable'), 'selected query error should be visible');
    assert.match(h.element('history-summary').textContent!, /2026-11-13.*查询失败/);
    assert.doesNotMatch(h.element('tasks').textContent!, /new-selection|late-old-day|STATUS-MUST-NOT-BE-SHOWN/);
    assert.equal(h.button('history-prev').disabled, true);
  } finally { delayed.resolve(json(page('2026-11-15', 1, []))); h.dom.window.close(); }
});

test('today mode follows Beijing midnight while an explicitly selected historical date stays fixed', async () => {
  const h = dashboard({ now: Date.parse('2026-11-16T15:59:59Z'), days: { [firstDay]: [], '2026-11-17': [], '2026-11-18': [], '2026-11-19': [] } });
  try {
    await h.ready();
    h.setNow(Date.parse('2026-11-16T16:00:01Z')); await h.poll();
    assert.equal(h.input('history-date').value, '2026-11-17');
    assert.match(h.element('history-summary').textContent!, /2026-11-17.*跟随今天/);
    await h.select(firstDay);
    h.setNow(Date.parse('2026-11-17T16:00:01Z')); await h.poll();
    assert.equal(h.input('history-date').value, firstDay);
    assert.match(h.taskRequests().at(-1)!.url, /date=2026-11-16&page=1$/);
    h.button('history-today').click(); await h.ready();
    assert.equal(h.input('history-date').value, '2026-11-18');
    h.setNow(Date.parse('2026-11-18T16:00:01Z')); await h.poll();
    assert.equal(h.input('history-date').value, '2026-11-19');
    assert.match(h.element('tasks').textContent!, /该日暂无任务/);
  } finally { h.dom.window.close(); }
});

test('global unfinished state blocks model reads and QQ logout regardless of the selected history page', async () => {
  const h = dashboard({ days: { [firstDay]: [], '2026-11-15': [] } });
  try {
    await h.ready(); await h.select('2026-11-15');
    h.status.bridge.hasUnfinishedTasks = true; await h.poll();
    assert.equal(h.button('load-generation').disabled, true); assert.equal(h.button('logout-qq').disabled, true);
    assert.match(h.element('qq-logout-state').textContent!, /排队、运行和待核对任务/);
    h.status.bridge.hasUnfinishedTasks = false; await h.poll();
    assert.equal(h.button('load-generation').disabled, false); assert.equal(h.button('logout-qq').disabled, false);
    delete h.status.bridge.hasUnfinishedTasks;
    h.status.tasks = [task('legacy-queued', firstDay, 'queued')]; await h.poll();
    assert.equal(h.button('load-generation').disabled, true); assert.equal(h.button('logout-qq').disabled, true);
    h.status.tasks = [{ ...task('legacy-terminal'), deliveries: [{ status: 'uncertain' }] }]; await h.poll();
    assert.equal(h.button('load-generation').disabled, false); assert.equal(h.button('logout-qq').disabled, false, 'fallback must preserve the previous terminal-delivery semantics');
    h.status.tasks[0].deliveries = [{ status: 'sending' }]; await h.poll();
    assert.equal(h.button('load-generation').disabled, false); assert.equal(h.button('logout-qq').disabled, true);
  } finally { h.dom.window.close(); }
});

test('historical image previews read the displayed task and switching days revokes loaded and pending previews', async () => {
  const item = task('history-picture', '2026-11-15'); item.attachments = [{ name: 'fixture.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: 3 }];
  const delayed = deferred<Reply>(); let slow = false;
  const h = dashboard({ days: { [firstDay]: [], '2026-11-15': [item] }, handle: request => slow && request.url.includes('/images/') ? delayed.promise : undefined });
  try {
    await h.ready(); await h.select('2026-11-15');
    await h.dom.window.eval("__dashboard.history.loadTaskImages('history-picture','input')");
    assert.equal(h.created.length, 1); assert.equal(h.dom.window.document.querySelectorAll('#tasks img').length, 1);
    await h.poll(); assert.equal(h.created.length, 1, 'same-date polling should retain loaded previews');
    await h.select(firstDay); assert.deepEqual(h.revoked, h.created);
    assert.equal(h.dom.window.document.querySelectorAll('#tasks img').length, 0);
    await h.select('2026-11-15'); slow = true;
    const loading = h.dom.window.eval("__dashboard.history.loadTaskImages('history-picture','input')");
    const request = h.requests.filter(request => request.url.includes('/images/')).at(-1)!;
    await h.select(firstDay); assert.equal(request.signal?.aborted, true);
    delayed.resolve({ ok: true, blob: async () => new h.dom.window.Blob(['abc'], { type: 'image/png' }) as unknown as Blob }); await loading;
    assert.equal(h.created.length, 1, 'late image bytes must not create a blob for the new day');
    assert.equal(h.dom.window.document.querySelectorAll('#tasks img').length, 0);
  } finally { h.dom.window.close(); }
});

test('cancelling a historical task keeps the selected date and refreshes its status by task id', async () => {
  const h = dashboard({ days: { [firstDay]: [], '2026-11-15': [task('old-waiting', '2026-11-15', 'waiting')] } });
  try {
    await h.ready(); await h.select('2026-11-15');
    const cancel = h.dom.window.document.querySelector<HTMLButtonElement>('#tasks button')!; cancel.click();
    await eventually(() => h.element('tasks').textContent!.includes('已停止／已处理'), 'cancel should refresh the historical task');
    const request = h.requests.find(request => request.url === '/api/tasks/old-waiting/cancel'); assert.ok(request); assert.equal(request.method, 'POST');
    assert.equal(h.input('history-date').value, '2026-11-15');
    assert.match(h.taskRequests().at(-1)!.url, /date=2026-11-15&page=1$/);
    assert.doesNotMatch(h.element('tasks').textContent!, /STATUS-MUST-NOT-BE-SHOWN/);
  } finally { h.dom.window.close(); }
});

test('empty or invalid history dates never reuse recent-status tasks and an out-of-range page can return to the last page', async () => {
  const h = dashboard({ days: { [firstDay]: Array.from({ length: 51 }, (_, index) => task('item-' + index)), '2026-11-15': [] } });
  try {
    await h.ready(); h.button('history-next').click(); await h.ready();
    h.days[firstDay] = [task('remaining')]; await h.poll();
    assert.match(h.element('tasks').textContent!, /此页暂无任务/); assert.equal(h.button('history-next').disabled, true); assert.equal(h.button('history-prev').disabled, false);
    h.button('history-prev').click(); await h.ready(); assert.match(h.element('tasks').textContent!, /Prompt remaining/);
    const count = h.taskRequests().length;
    h.input('history-date').value = '1999-12-31'; h.button('history-query').click();
    assert.equal(h.taskRequests().length, count); assert.match(h.element('notice').textContent!, /2000–9999/);
    await h.select('2026-11-15'); assert.match(h.element('tasks').textContent!, /该日暂无任务/);
    assert.match(h.element('history-summary').textContent!, /第 1 \/ 1 页.*共 0 条/);
    assert.doesNotMatch(h.element('tasks').textContent!, /remaining|STATUS-MUST-NOT-BE-SHOWN/);
  } finally { h.dom.window.close(); }
});


test('approval history preserves command text, escapes markup, translates labels and stays expanded across refresh',async()=>{
  const raw='<img src=x onerror="window.auditInjected=true">\nWrite-Output 审批已结束';
  const item={...task('approval-history'),approvals:[{id:12,status:'closed',actorId:'67890',decidedAt:Date.parse('2026-11-16T03:00:00Z'),outcome:'submitted',decision:{allow:true,scope:'global'},approval:{command:raw,shell:'powershell',cwd:'C:/fixture',scopes:['once','conversation','global'],rule:'command(Get-Date)'}}]};
  const h=dashboard({days:{[firstDay]:[item]}});
  try{
    await h.ready();const section=h.dom.window.document.querySelector('.approval-audit') as HTMLDetailsElement;assert.ok(section);
    assert.match(section.textContent!,/67890/);assert.match(section.textContent!,/Antigravity 全局/);assert.equal(section.querySelector('pre')!.textContent,raw);assert.equal(section.querySelector('img'),null);
    section.open=true;await delay(5);await h.poll();assert.equal((h.dom.window.document.querySelector('.approval-audit') as HTMLDetailsElement).open,true);
    const language=h.dom.window.document.getElementById('ui-language') as HTMLSelectElement;language.value='en';language.dispatchEvent(new h.dom.window.Event('change',{bubbles:true}));await delay(5);
    assert.match(h.element('tasks').textContent!,/Permission approval history/);assert.match(h.element('tasks').textContent!,/Command execution/);assert.match(h.element('tasks').textContent!,/Controller: 67890/);assert.match(h.element('tasks').textContent!,/Allowed.*Antigravity global/);assert.equal(h.dom.window.document.querySelector('.approval-record pre')!.textContent,raw);
    assert.equal((h.dom.window as any).auditInjected,undefined);assert.equal(h.requests.some(r=>r.method==='POST'),false);
  }finally{h.dom.window.close();}
});

test('file, web, browser, download and MCP permission history keeps raw targets and typed labels in both languages',async()=>{
  const kinds=['read_file','write_file','read_url','execute_url','download_url','mcp'];
  const labels=['读取文件','写入文件','读取网页','浏览器操作','下载文件','MCP 工具'];
  const english=['Read files','Write files','Read web pages','Browser actions','File downloads','MCP tools'];
  const item={...task('permissions'),approvals:kinds.map((action,i)=>({id:i+1,status:'closed',actorId:'67890',outcome:'submitted',decision:{allow:false,reason:'其他方法'},
    approval:{action,command:i<2?'E:\\Data\\<report>.csv':i===5?'db/query':'https://example.com/<path>',description:'Public description <script>injected</script>',reason:'Public reason',scopes:['once'],rule:action+'(target)'}}))};
  const h=dashboard({days:{[firstDay]:[item]}});
  try {
    await h.ready();const records=h.dom.window.document.querySelectorAll('.approval-record');assert.equal(records.length,6);
    records.forEach((record,i)=>{assert.ok(record.textContent!.includes(labels[i]));assert.equal(record.querySelector('pre')!.textContent,item.approvals[i].approval.command);assert.equal(record.querySelector('script'),null);});
    const language=h.dom.window.document.getElementById('ui-language') as HTMLSelectElement;language.value='en';language.dispatchEvent(new h.dom.window.Event('change',{bubbles:true}));await delay(5);
    english.forEach(label=>assert.ok(h.element('tasks').textContent!.includes(label),label));assert.match(h.element('tasks').textContent!,/Request: Public description/);assert.match(h.element('tasks').textContent!,/Reason: Public reason/);
    assert.equal(h.requests.some(r=>r.method==='POST'),false);
  } finally {h.dom.window.close();}
});

test('unchanged history polling preserves nodes, collapsed replies, text selection and scroll without content mutations',async()=>{
  const h=dashboard();try{
    await h.ready();const root=h.element('tasks'),card=root.firstElementChild!,reply=card.querySelector('details')!,text=reply.querySelector('pre')!.firstChild!;
    reply.open=false;root.scrollTop=77;
    const selection=h.dom.window.getSelection()!,range=h.dom.window.document.createRange();range.setStart(text,0);range.setEnd(text,5);selection.addRange(range);
    const records:MutationRecord[]=[];const observer=new h.dom.window.MutationObserver(changes=>records.push(...changes));observer.observe(root,{childList:true,characterData:true,subtree:true});
    for(let i=0;i<3;i++)await h.poll();await delay(5);observer.disconnect();
    assert.equal(root.firstElementChild,card);assert.equal(card.querySelector('details'),reply);assert.equal(reply.open,false);
    assert.equal(selection.anchorNode,text);assert.equal(selection.toString(),'Reply');assert.equal(root.scrollTop,77);assert.deepEqual(records,[]);
  }finally{h.dom.window.close();}
});

test('status and delivery updates and a newly inserted task preserve existing reply and prompt text nodes',async()=>{
  const current=task('stable',firstDay,'running'),h=dashboard({days:{[firstDay]:[current]}});try{
    await h.ready();const root=h.element('tasks'),card=root.firstElementChild!,prompt=card.querySelector('pre')!.firstChild!,reply=card.querySelector('details')!,text=reply.querySelector('pre')!.firstChild!;
    reply.open=false;const selection=h.dom.window.getSelection()!,range=h.dom.window.document.createRange();range.selectNodeContents(text);selection.addRange(range);
    current.status='uncertain';current.deliveries=[{part:0,status:'uncertain',error:'Receipt unknown'}];h.days[firstDay].unshift(task('new-first'));
    await h.poll();assert.equal(root.children[1],card);assert.equal(card.querySelector('pre')!.firstChild,prompt);assert.equal(reply.querySelector('pre')!.firstChild,text);
    assert.equal(reply.open,false);assert.equal(selection.toString(),'Reply stable');assert.equal(selection.anchorNode,text);
    assert.match(card.textContent!,/待核对/);assert.match(card.textContent!,/Receipt unknown/);assert.match(card.querySelector('button')!.textContent!,/标记已处理/);
    current.status='completed';current.deliveries=[{part:0,status:'sent',message_id:'receipt'}];await h.poll();
    assert.equal(card.querySelector('button'),null);assert.doesNotMatch(card.textContent!,/Receipt unknown/);assert.equal(card.querySelector('details'),reply);assert.equal(reply.open,false);
  }finally{h.dom.window.close();}
});

test('changed reply and approval metadata update independently and preserve their current disclosure state',async()=>{
  const current={...task('changes'),approvals:[{id:1,status:'pending',outcome:null as string|null,approval:{command:'Get-Date',scopes:['once'],rule:'command(Get-Date)'}}]},h=dashboard({days:{[firstDay]:[current]}});try{
    await h.ready();const card=h.element('tasks').firstElementChild!,audit=card.querySelector<HTMLDetailsElement>('.approval-audit')!,reply=card.querySelector<HTMLDetailsElement>('details:not(.approval-audit)')!;
    audit.open=true;reply.open=false;
    current.result='New answer';current.approvals[0].status='submitted';current.approvals[0].outcome='submitted';await h.poll();
    assert.equal(card.querySelector('details:not(.approval-audit)'),reply);assert.equal(reply.open,false);assert.equal(reply.querySelector('pre')!.textContent,'New answer');
    const nextAudit=card.querySelector<HTMLDetailsElement>('.approval-audit')!;assert.equal(nextAudit.open,true);assert.match(nextAudit.textContent!,/提交已确认/);
    const raw=reply.querySelector('pre')!.firstChild;const language=h.input('ui-language');language.value='en';language.dispatchEvent(new h.dom.window.Event('change'));
    await h.poll();assert.equal(reply.querySelector('pre')!.firstChild,raw);assert.equal(reply.open,false);assert.equal(nextAudit.open,true);
    assert.equal(reply.querySelector('pre')!.textContent,'New answer');assert.match(reply.querySelector('summary')!.textContent!,/Reply/);
  }finally{h.dom.window.close();}
});

test('loaded image nodes survive polling and status updates while cleaned or changed media revoke old previews',async()=>{
  const current=task('image-stable');current.attachments=[{name:'fixture.png',mimeType:'image/png',sha256:'a'.repeat(64),size:3}];
  const h=dashboard({days:{[firstDay]:[current]}});try{
    await h.ready();await h.dom.window.eval("__dashboard.history.loadTaskImages('image-stable','input')");
    const card=h.element('tasks').firstElementChild!,image=card.querySelector('img')!,reply=card.querySelector('details')!;reply.open=false;
    for(let i=0;i<3;i++){current.status=i%2?'completed':'running';await h.poll();assert.equal(card.querySelector('img'),image);}
    assert.deepEqual(h.revoked,[]);assert.equal(h.created.length,1);assert.equal(reply.open,false);
    current.attachments[0].sha256='b'.repeat(64);await h.poll();assert.deepEqual(h.revoked,h.created);assert.equal(card.querySelector('img'),null);
    await h.dom.window.eval("__dashboard.history.loadTaskImages('image-stable','input')");assert.equal(h.created.length,2);
    (current as any).media_cleaned_at=Date.now();await h.poll();assert.deepEqual(h.revoked,h.created);assert.equal(card.querySelector('.task-images'),null);assert.match(card.textContent!,/图片缓存已清理/);assert.equal(card.querySelector('details'),reply);
  }finally{h.dom.window.close();}
});
