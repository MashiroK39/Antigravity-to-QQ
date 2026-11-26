import {dashboardHtml} from './dashboard-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { taskHistoryFixture } from './task-history-fixture.js';

const firstId = '11111111-1111-4111-8111-111111111111', secondId = '22222222-2222-4222-8222-222222222222', newId = '33333333-3333-4333-8333-333333333333';
const profile = (id: string, name: string, content = 'Content for ' + name) => ({ id, name, content, createdAt: 1700000000000, updatedAt: 1700000000000 });
const session = (key: string, personaId: string | null = null) => ({ key, selfId: '12345', kind: 'private', peerId: key === 'first' ? '54321' : '65432', personaId });
type Reply = { ok: boolean; json: () => Promise<any> };
type Request = { url: string; method: string; body?: any };
const json = (value: unknown, ok = true): Reply => ({ ok, json: async () => structuredClone(value) });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function eventually(predicate: () => boolean, message: string) { const deadline = Date.now() + 2000; while (!predicate()) { if (Date.now() >= deadline) assert.fail(message); await delay(2); } }
function dashboard(options: { personas?: any[]; sessions?: any[]; histories?: any[]; global?: string; legacy?: boolean; confirm?: boolean; handle?: (request: Request) => Reply | Promise<Reply> | undefined } = {}) {
  const state: any = { config: { enabled: false, allowedUserIds: [], allowedGroupIds: [], endpoints: [], persona: options.global ?? 'Saved global persona' }, qq: { connectionCount: 1 }, bridge: { blockers: [], hasUnfinishedTasks: false }, tasks: [], sessions: options.sessions ?? [session('first'), session('second', '')], ...(options.legacy ? {} : { personas: options.personas ?? [profile(firstId, 'Concise'), profile(secondId, 'Friendly')] }) };
  const requests: Request[] = [], confirms: string[] = [], errors: string[] = [], queuedStatuses: Promise<Reply>[] = [];
  let poll!: () => Promise<void>, confirmation = options.confirm ?? true;
  const dom = new JSDOM(dashboardHtml(), { url: 'http://127.0.0.1:18300/#token=persona-fixture', runScripts: 'dangerously', beforeParse(window) {
    window.addEventListener('error', event => { errors.push(event.message); event.preventDefault(); });
    window.setInterval = ((callback: () => Promise<void>) => { poll = callback; return 1; }) as any;
    window.confirm = message => { confirms.push(String(message)); return confirmation; };
    (window as any).fetch = async (url: string, init: RequestInit = {}) => {
      assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer persona-fixture');
      const request = { url, method: init.method || 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined }; requests.push(request);
      const override = options.handle?.(request); if (override !== undefined) return await override;
      if (url === '/api/status/summary') return queuedStatuses.length ? await queuedStatuses.shift()! : json(state);
      if (url === '/api/sessions/conversations') return json({histories:options.histories ?? []});
      if (url.startsWith('/api/tasks?')) return json(taskHistoryFixture(url, []));
      if (url === '/api/media-cache') return json({ bytes: 0, fileCount: 0, taskCount: 0, protectedTaskCount: 0, unmanagedDirectories: 0, skippedDirectories: 0, running: false });
      if (url === '/api/settings') { Object.assign(state.config, request.body); return json({ ok: true }); }
      if (url === '/api/personas') { const persona = profile(newId, request.body.name, request.body.content); state.personas ??= []; state.personas.push(persona); return json({ persona }); }
      if (url === '/api/sessions/persona') { const target = state.sessions.find((item: any) => item.key === request.body.sessionKey); target.personaId = request.body.personaId; return json({ session: target }); }
      const match = url.match(/^\/api\/personas\/([^/]+)(\/delete)?$/);
      if (match && request.method === 'POST') {
        if (match[2]) { state.personas = state.personas.filter((item: any) => item.id !== match[1]); return json({ ok: true }); }
        const target = state.personas.find((item: any) => item.id === match[1]); Object.assign(target, request.body); return json({ persona: target });
      }
      throw Error('Unexpected fixture request: ' + url);
    };
  } });
  const element = <T extends HTMLElement = HTMLElement>(id: string) => dom.window.document.getElementById(id) as T;
  const button = (id: string) => element<HTMLButtonElement>(id), input = (id: string) => element<HTMLInputElement>(id);
  const library = () => element<HTMLSelectElement>('persona-library');
  const change = (control: HTMLSelectElement, value: string) => { control.value = value; control.dispatchEvent(new dom.window.Event('change')); };
  const edit = (id: string, value: string) => { input(id).value = value; input(id).dispatchEvent(new dom.window.Event('input')); };
  const card = (key: string) => [...dom.window.document.querySelectorAll<HTMLElement>('#sessions .task')].find(item => item.dataset.sessionKey === key)!;
  const chooser = (key: string) => card(key).querySelector<HTMLSelectElement>('.session-persona-select')!;
  const save = (key: string) => card(key).querySelector<HTMLButtonElement>('.session-persona-save')!;
  const calls = (url: string) => requests.filter(request => request.url === '/api/' + url && request.method === 'POST');
  const ready = () => eventually(() => !!card(state.sessions[0]?.key || '') || element('history-summary').textContent!.includes('共 0 条'), 'initial persona UI should load');
  const navigate = (panel: string) => dom.window.document.querySelector<HTMLButtonElement>('#feature-nav button[data-panel="' + panel + '"]')!.click();
  return { dom, state, requests, confirms, errors, element, button, input, library, change, edit, card, chooser, save, calls, ready, navigate, poll: () => poll(), queueStatus: (reply: Promise<Reply>) => queuedStatuses.push(reply), confirm: (value: boolean) => { confirmation = value; } };
}

test('private cards list their own numbered conversations below the persona editor and localize status badges', async () => {
  const title = '<img src=x> 第一段对话';
  const at = dashboard({
    sessions:[session('first'),{...session('second'),kind:'group'},session('third')],
    histories:[{sessionKey:'first',conversations:[
      {number:1,title,current:false,missing:false,live:true},
      {number:2,title:'当前对话',current:true,missing:false,live:true,projectName:'毕业论文'},
      {number:3,title:'已删对话',current:false,missing:true,live:false},
    ]},{sessionKey:'third',conversations:[]}],
  });
  try {
    await at.ready();
    assert.ok(!at.requests.some(request=>request.url === '/api/sessions/conversations'));
    at.navigate('qq-sessions');
    const first = at.card('first'), section = first.querySelector('.private-history')!;
    await eventually(()=>section.querySelectorAll('li').length === 3,'private history is displayed');
    assert.ok(first.querySelector('.session-persona-saved')!.compareDocumentPosition(section) & at.dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.deepEqual([...section.querySelectorAll('li')].map(item=>item.value),[1,2,3]);
    assert.equal(section.querySelector('li span')!.textContent,title);
    assert.equal(section.querySelector('img'),null);
    assert.deepEqual([...section.querySelectorAll('li[value="2"] .pill')].map(n=>n.textContent),['项目：毕业论文','当前']);
    assert.equal(section.querySelector('li[value="3"] .pill')!.textContent,'已不存在');
    assert.equal(at.card('second').querySelector('.private-history'),null);
    assert.match(at.card('third').querySelector('.private-history')!.textContent!,/尚未建立/);
    at.change(at.element<HTMLSelectElement>('ui-language'),'en');
    assert.equal(section.querySelector('h3')!.textContent,'Conversation history');
    assert.deepEqual([...section.querySelectorAll('li[value="2"] .pill')].map(n=>n.textContent),['Project: 毕业论文','Current']);
    assert.equal(section.querySelector('li span')!.textContent,title);
    assert.deepEqual(at.errors,[]);
  } finally { at.dom.window.close(); }
});

test('historical conversations edit model and thought settings independently and keep unsaved choices during polling',async()=>{
  const histories=[{sessionKey:'first',conversations:[{number:1,title:'Fast chat',current:true,live:true},{number:2,title:'Code chat',current:false,live:true}]}];
  const h=dashboard({histories,handle:request=>{
    if(request.url!=='/api/sessions/conversations/generation')return;
    const {sessionKey,number,generation}=request.body;
    h.state.conversationGenerations=h.state.conversationGenerations.filter((row:any)=>row.sessionKey!==sessionKey||row.number!==number);
    if(generation!==null)h.state.conversationGenerations.push(request.body);
    return json({selection:request.body});
  }});
  h.state.modelCatalogs=[{sessionKey:'first',models:[
    {id:'Fast',label:'Fast',available:true,thinkingLevels:[]},
    {id:'Power',label:'Power',available:true,defaultThinkingLevel:'high',thinkingLevels:[{id:'high',label:'High',available:true},{id:'extra',label:'Extra',available:true}]},
  ]}];
  h.state.conversationGenerations=[];
  try{
    await h.ready();h.navigate('qq-sessions');
    const section=h.card('first').querySelector('.private-history')!;
    await eventually(()=>section.querySelectorAll('.conversation-generation-controls').length===2,'Each live conversation needs its own model editor');
    const editors=section.querySelectorAll('.conversation-generation-controls');
    const first=editors[0].querySelector<HTMLSelectElement>('.conversation-generation-model')!,model=editors[1].querySelector<HTMLSelectElement>('.conversation-generation-model')!;
    const level=editors[1].querySelector<HTMLSelectElement>('.conversation-generation-level')!,save=editors[1].querySelector<HTMLButtonElement>('button')!;
    h.change(model,'Power');h.change(level,'extra');await h.poll();
    assert.equal(model.value,'Power');assert.equal(level.value,'extra');assert.equal(first.value,'');
    save.click();await eventually(()=>save.disabled&&!model.disabled,'Conversation model settings should save');
    assert.deepEqual(h.calls('sessions/conversations/generation').map(c=>c.body),[{sessionKey:'first',number:2,generation:{model:'Power',thinkingLevel:'extra'}}]);
    await h.poll();assert.equal(first.value,'');assert.equal(model.value,'Power');
    h.change(h.element<HTMLSelectElement>('ui-language'),'en');
    assert.match(editors[1].textContent!,/Save conversation model/);
    assert.equal(level.value,'extra');
    assert.deepEqual(h.errors,[]);
  }finally{h.dom.window.close();}
});

test('editing an inactive history row preserves its draft through polling and saves only that dialogue',async()=>{
  const histories=[{sessionKey:'first',conversations:[
    {number:1,title:'First',current:true,live:true},{number:2,title:'Second',current:false,live:true},
    {number:3,title:'Deleted',missing:true,live:false}]}];
  const h=dashboard({histories,handle:request=>{
    if(request.url!=='/api/sessions/conversations/persona')return;
    h.state.conversationPersonas=request.body.personaId===null?[]:[request.body];
    return json({selection:request.body});
  }});
  try{
    await h.ready();h.navigate('qq-sessions');
    const history=h.card('first').querySelector('.private-history')!;
    await eventually(()=>history.querySelectorAll('.conversation-persona select').length===2,'live dialogues should have editors');
    const [first,second]=history.querySelectorAll('.conversation-persona select'),save=history.querySelectorAll('.conversation-persona button')[1];
    assert.equal(first.value,'__private__');h.change(second,secondId);await h.poll();
    assert.equal(second.value,secondId);assert.equal(first.value,'__private__');assert.equal(save.disabled,false);
    save.click();await eventually(()=>save.disabled&&!second.disabled,'save should finish');
    assert.deepEqual(h.calls('sessions/conversations/persona').map(c=>c.body),[{sessionKey:'first',number:2,personaId:secondId}]);
    assert.equal(h.calls('sessions/persona').length,0);
    await h.poll();assert.equal(second.value,secondId);assert.equal(first.value,'__private__');
    h.change(h.library(),secondId);assert.equal(h.button('delete-persona').disabled,true);
    h.change(second,'__private__');save.click();await eventually(()=>save.disabled&&!second.disabled,'inheritance should save');
    assert.equal(h.button('delete-persona').disabled,false);
    assert.deepEqual(h.errors,[]);
  }finally{h.dom.window.close();}
});

test('library selection and loading affect only the custom editor and global save uses its own draft', async () => {
  const attack = '<img src=x onerror="window.personaPwned=true">';
  const h = dashboard({ personas: [profile(firstId, attack, 'A separate library persona')] });
  try {
    await h.ready(); h.navigate('behavior-settings'); h.edit('persona', 'Unsaved global draft'); h.edit('persona-name', 'Unsaved name'); h.edit('persona-content', 'Unsaved custom draft');
    h.change(h.library(), firstId); await h.poll();
    assert.equal(h.input('persona').value, 'Unsaved global draft'); assert.equal(h.input('persona-name').value, 'Unsaved name');
    assert.equal(h.input('persona-content').value, 'Unsaved custom draft');
    assert.match(h.library().selectedOptions[0].textContent!, /<img src=x/); assert.equal(h.element('behavior-settings').querySelector('img'), null); assert.equal((h.dom.window as any).personaPwned, undefined);
    h.button('load-persona').click(); assert.equal(h.input('persona-content').value, 'A separate library persona'); assert.equal(h.input('persona-name').value, attack);
    assert.equal(h.input('persona').value, 'Unsaved global draft');
    assert.equal(h.calls('settings').length, 0); assert.equal(h.state.config.persona, 'Saved global persona');
    h.button('save-global-persona').click(); await eventually(() => h.calls('settings').length === 1, 'explicit global save should still work');
    assert.deepEqual(h.calls('settings')[0].body, { persona: 'Unsaved global draft' });
    assert.equal(h.input('persona-content').value, 'A separate library persona'); assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('copying custom content into the global editor is explicit and saving global never writes the library', async () => {
  const h = dashboard();
  try {
    await h.ready(); h.navigate('behavior-settings');
    assert.equal(h.input('persona-content').value, ''); assert.equal(h.button('copy-persona-to-global').disabled, true);
    h.change(h.library(), firstId); h.button('load-persona').click();
    h.edit('persona-content', 'Edited custom content');
    assert.equal(h.input('persona').value, 'Saved global persona');
    h.button('copy-persona-to-global').click();
    assert.equal(h.input('persona').value, 'Edited custom content');
    assert.equal(h.input('persona-content').value, 'Edited custom content');
    assert.equal(h.dom.window.document.activeElement, h.input('persona'));
    assert.equal(h.calls('settings').length, 0); assert.equal(h.calls('personas/' + firstId).length, 0);
    h.change(h.element<HTMLSelectElement>('ui-language'), 'en');
    assert.match(h.element('global-persona-state').textContent!, /not saved yet/);
    assert.equal(h.button('copy-persona-to-global').textContent, 'Copy to global editor');
    h.button('save-global-persona').click();
    await eventually(() => h.state.config.persona === 'Edited custom content' && h.element('global-persona-state').textContent!.includes('Global persona saved'), 'explicit global save should complete');
    assert.deepEqual(h.calls('settings')[0].body, {persona:'Edited custom content'});
    assert.equal(h.state.personas[0].content, 'Content for Concise');
    assert.equal(h.input('persona-content').value, 'Edited custom content');
    assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('global and library save validate and submit only their own editor, preserving the other invalid draft', async () => {
  const h = dashboard();
  try {
    await h.ready();
    h.edit('persona-name', 'New independent persona');
    h.button('create-persona').click();
    assert.equal(h.calls('personas').length, 0, 'A blank library editor must not use the saved global content');
    h.edit('persona', 'x'.repeat(20001)); h.edit('persona-content', 'Library content');
    h.button('create-persona').click();
    await eventually(() => h.library().value === newId && !h.button('create-persona').disabled, 'library should save independently');
    assert.deepEqual(h.calls('personas')[0].body, {name:'New independent persona',content:'Library content'});
    assert.equal(h.input('persona').value.length, 20001); assert.equal(h.calls('settings').length, 0);
    h.edit('persona-content', ' '); h.edit('persona', 'Independent global content');
    h.button('save-global-persona').click();
    await eventually(() => h.state.config.persona === 'Independent global content', 'global should save independently');
    assert.deepEqual(h.calls('settings')[0].body, {persona:'Independent global content'});
    assert.equal(h.input('persona-content').value, ' '); assert.equal(h.calls('personas').length, 1);
    assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('an in-flight global save preserves newer global edits and an independently saved custom persona', async () => {
  const pending = deferred<Reply>();
  const h = dashboard({handle:request => request.url === '/api/settings' ? pending.promise : undefined});
  try {
    await h.ready();
    h.edit('persona', 'Submitted global content'); h.button('save-global-persona').click();
    h.edit('persona', 'Newer global draft'); h.edit('persona-name', 'Independent custom'); h.edit('persona-content', 'Independent custom content');
    h.button('create-persona').click();
    await eventually(() => h.library().value === newId && !h.button('create-persona').disabled, 'custom save should not wait for global save');
    h.state.config.persona = 'Submitted global content'; pending.resolve(json({ok:true}));
    await eventually(() => h.element('global-persona-state').textContent!.includes('新修改尚未保存'), 'newer global edits must not be reported as saved');
    assert.deepEqual(h.calls('settings').map(request => request.body), [{persona:'Submitted global content'}]);
    assert.equal(h.input('persona').value, 'Newer global draft');
    assert.equal(h.input('persona-content').value, 'Independent custom content'); assert.equal(h.library().value, newId);
    await h.poll(); assert.equal(h.input('persona').value, 'Newer global draft'); assert.equal(h.input('persona-content').value, 'Independent custom content');
    assert.deepEqual(h.errors, []);
  } finally { pending.resolve(json({ok:true})); h.dom.window.close(); }
});

test('editing global content during library creation does not change the library editor version or lose the created selection', async () => {
  const pending = deferred<Reply>();
  const h = dashboard({handle:request => request.url === '/api/personas' ? pending.promise : undefined});
  try {
    await h.ready();
    h.edit('persona-name', 'New custom'); h.edit('persona-content', 'Custom content'); h.button('create-persona').click();
    h.edit('persona', 'Later global draft');
    const persona = profile(newId, 'New custom', 'Custom content'); h.state.personas.push(persona); pending.resolve(json({persona}));
    await eventually(() => !h.button('create-persona').disabled && h.library().value === newId, 'global input must not suppress selecting the newly saved custom persona');
    assert.equal(h.input('persona').value, 'Later global draft'); assert.equal(h.input('persona-content').value, 'Custom content');
    assert.equal(h.calls('settings').length, 0); assert.deepEqual(h.errors, []);
  } finally { pending.resolve(json({persona:profile(newId, 'New custom', 'Custom content')})); h.dom.window.close(); }
});

test('global persona and group policies save independently even when the other module has an invalid draft', async () => {
  const h = dashboard();
  try {
    await h.ready();
    const invalidPersona = 'x'.repeat(20001);
    h.navigate('behavior-settings'); h.edit('persona', invalidPersona);
    h.navigate('group-settings'); h.edit('group-probability', '12.5'); h.edit('group-cooldown', '42'); h.button('save-group-settings').click();
    await eventually(() => h.calls('settings').length === 1 && h.element('notice').textContent === '操作完成', 'group save should ignore the invalid persona draft');
    assert.deepEqual(h.calls('settings')[0].body, { groupReply: { probability: 0.125, cooldownSeconds: 42 }, groupOverrides: {} });
    assert.equal(h.state.config.persona, 'Saved global persona'); assert.equal(h.input('persona').value, invalidPersona);
    h.edit('group-probability', ''); h.edit('group-cooldown', '-1');
    h.navigate('behavior-settings'); h.edit('persona', 'Independent global content'); h.element('notice').textContent = ''; h.button('save-global-persona').click();
    await eventually(() => h.calls('settings').length === 2 && h.element('notice').textContent === '操作完成', 'persona save should ignore invalid group drafts');
    assert.deepEqual(h.calls('settings')[1].body, { persona: 'Independent global content' });
    assert.deepEqual(h.state.config.groupReply, { probability: 0.125, cooldownSeconds: 42 });
    assert.equal(h.input('group-probability').value, ''); assert.equal(h.input('group-cooldown').value, '-1');
    h.edit('persona', 'Next unsaved persona'); h.navigate('group-settings'); h.edit('group-probability', '67'); h.edit('group-cooldown', '90');
    await h.poll(); h.navigate('behavior-settings'); assert.equal(h.input('persona').value, 'Next unsaved persona');
    h.navigate('group-settings'); assert.equal(h.input('group-probability').value, '67'); assert.equal(h.input('group-cooldown').value, '90');
    assert.equal(h.calls('settings').length, 2, 'navigation and polling must not submit either draft'); assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});

test('creating a persona validates content and duplicate names, then stores trimmed editor values without changing the global persona', async () => {
  const h = dashboard();
  try {
    await h.ready();
    for (const [name, content] of [['', 'content'], ['New', ' '], ['Concise', 'new content'], ['x'.repeat(61), 'content'], ['New', 'x'.repeat(20001)]]) {
      h.edit('persona-name', name); h.edit('persona-content', content); h.button('create-persona').click();
      assert.equal(h.calls('personas').length, 0);
    }
    h.edit('persona-name', '  New saved persona  '); h.edit('persona-content', '  Distinct content  '); h.button('create-persona').click();
    await eventually(() => h.calls('personas').length === 1 && !h.button('create-persona').disabled, 'new profile should save');
    assert.deepEqual(h.calls('personas')[0].body, { name: 'New saved persona', content: 'Distinct content' });
    assert.equal(h.library().value, newId); assert.equal(h.calls('settings').length, 0); assert.equal(h.state.config.persona, 'Saved global persona');
    assert.match(h.element('persona-library-state').textContent!, /全局人设未自动改变/);
  } finally { h.dom.window.close(); }
});

test('library capacity disables creating a new entry while keeping existing profiles editable', async () => {
  const profiles = Array.from({ length: 100 }, (_, index) => profile('profile-' + index, 'Persona ' + index));
  const h = dashboard({ personas: profiles });
  try {
    await h.ready(); assert.equal(h.button('create-persona').disabled, true);
    h.change(h.library(), 'profile-0'); assert.equal(h.button('load-persona').disabled, false); assert.equal(h.button('update-persona').disabled, false);
    await h.dom.window.eval('__dashboard.personas.savePersonaLibrary(false)'); assert.equal(h.calls('personas').length, 0);
  } finally { h.dom.window.close(); }
});

test('in-flight library update uses captured id and values, prevents duplicates and preserves edits made during save', async () => {
  const pending = deferred<Reply>();
  const h = dashboard({ handle: request => request.url === '/api/personas/' + firstId ? pending.promise : undefined });
  try {
    await h.ready(); h.change(h.library(), firstId); h.edit('persona-name', 'Submitted name'); h.edit('persona-content', 'Submitted content'); h.button('update-persona').click();
    await h.dom.window.eval('__dashboard.personas.savePersonaLibrary(true)'); assert.equal(h.calls('personas/' + firstId).length, 1); assert.equal(h.button('update-persona').disabled, true);
    h.change(h.library(), secondId); h.edit('persona-name', 'Later draft name'); h.edit('persona-content', 'Later draft content');
    const updated = profile(firstId, 'Submitted name', 'Submitted content'); h.state.personas[0] = updated; pending.resolve(json({ persona: updated }));
    await eventually(() => !h.button('update-persona').disabled, 'library save should finish');
    assert.deepEqual(h.calls('personas/' + firstId)[0].body, { name: 'Submitted name', content: 'Submitted content' });
    assert.equal(h.library().value, secondId); assert.equal(h.input('persona-name').value, 'Later draft name'); assert.equal(h.input('persona-content').value, 'Later draft content');
    assert.equal(h.calls('personas/' + secondId).length, 0); assert.equal(h.calls('settings').length, 0);
  } finally { pending.resolve(json({ persona: profile(firstId, 'Submitted name') })); h.dom.window.close(); }
});

test('library failures preserve drafts and deletion requires confirmation and refuses profiles used by sessions', async () => {
  let fail = true;
  const h = dashboard({ confirm: false, sessions: [session('first', firstId)], handle: request => fail && request.url === '/api/personas/' + secondId ? json({ error: 'fixture update rejected' }, false) : undefined });
  try {
    await h.ready(); h.change(h.library(), secondId); h.edit('persona-name', 'Kept name'); h.edit('persona-content', 'Kept content'); h.button('update-persona').click();
    await eventually(() => h.element('persona-library-state').textContent!.includes('fixture update rejected'), 'update failure should be visible');
    assert.equal(h.button('update-persona').disabled, false); await h.poll(); assert.equal(h.input('persona-content').value, 'Kept content');
    h.change(h.library(), firstId); assert.equal(h.button('delete-persona').disabled, true); await h.dom.window.eval('__dashboard.personas.deletePersonaLibrary()'); assert.equal(h.calls('personas/' + firstId + '/delete').length, 0);
    h.change(h.library(), secondId); h.button('delete-persona').click(); assert.equal(h.confirms.length, 1); assert.equal(h.calls('personas/' + secondId + '/delete').length, 0);
    fail = false; h.confirm(true); h.button('delete-persona').click();
    await eventually(() => h.element('persona-library-state').textContent!.includes('已删除人设'), 'confirmed delete should finish');
    assert.equal(h.calls('personas/' + secondId + '/delete').length, 1); assert.deepEqual(h.calls('personas/' + secondId + '/delete')[0].body, {});
    assert.equal(h.library().value, secondId, 'deleted selection stays explicit rather than silently selecting another entry');
    assert.match(h.element('persona-library-info').textContent!, /已不存在/); assert.equal(h.input('persona-content').value, 'Kept content'); assert.equal(h.calls('settings').length, 0);
    assert.equal(h.input('persona').value, 'Saved global persona');
  } finally { h.dom.window.close(); }
});

test('polling and navigation preserve session controls, focus and unsaved choices while library names update safely', async () => {
  const h = dashboard();
  try {
    await h.ready(); h.navigate('qq-sessions');
    const select = h.chooser('first'), option = select.options[2], card = h.card('first'); h.change(select, firstId); select.focus();
    await h.poll(); assert.equal(h.chooser('first'), select); assert.equal(h.card('first'), card); assert.equal(select.options[2], option, 'unchanged options should not be rebuilt'); assert.equal(h.dom.window.document.activeElement, select);
    assert.equal(select.value, firstId); assert.match(h.card('first').querySelector('.session-persona-draft')!.textContent!, /尚未保存/);
    h.state.personas[0].name = '<b>Renamed</b>'; await h.poll();
    assert.equal(h.chooser('first'), select); assert.equal(h.dom.window.document.activeElement, select); assert.equal(select.value, firstId); assert.match(select.selectedOptions[0].textContent!, /<b>Renamed<\/b>/); assert.equal(h.card('first').querySelector('b'), null);
    h.navigate('behavior-settings'); h.change(h.library(), secondId); h.edit('persona-name', 'Library draft'); h.edit('persona-content', 'Content draft'); h.edit('persona', 'Global draft'); h.navigate('qq-sessions'); await h.poll();
    assert.equal(select.value, firstId); h.navigate('behavior-settings'); assert.equal(h.library().value, secondId); assert.equal(h.input('persona-name').value, 'Library draft'); assert.equal(h.input('persona-content').value, 'Content draft');
    assert.equal(h.input('persona').value, 'Global draft');
  } finally { h.dom.window.close(); }
});

test('sessions serialize global, ordinary-assistant and library choices distinctly and show empty-global fallback accurately', async () => {
  const h = dashboard({ global: '' });
  try {
    await h.ready(); assert.match(h.card('first').querySelector('.session-persona-saved')!.textContent!, /跟随全局人设.*当前为空.*普通助手/);
    assert.match(h.card('second').querySelector('.session-persona-saved')!.textContent!, /不使用自定义人设.*普通助手/);
    for (const [value, expected] of [[firstId, firstId], ['', ''], ['__global__', null]] as const) {
      h.change(h.chooser('first'), value); h.save('first').click();
      await eventually(() => h.card('first').querySelector('.session-persona-result')!.textContent!.includes('已保存') && !h.card('first').querySelector('.session-persona-draft')!.textContent, 'session preference should save');
      assert.deepEqual(h.calls('sessions/persona').at(-1)!.body, { sessionKey: 'first', personaId: expected });
    }
    assert.equal(h.calls('settings').length, 0);
  } finally { h.dom.window.close(); }
});

test('session save preserves a newer selection, prevents duplicate submission and leaves other sessions independent', async () => {
  const pending = deferred<Reply>(); let intercept = true;
  const h = dashboard({ handle: request => intercept && request.url === '/api/sessions/persona' && request.body.sessionKey === 'first' ? pending.promise : undefined });
  try {
    await h.ready(); h.change(h.chooser('first'), firstId); h.save('first').click();
    await h.dom.window.eval("__dashboard.sessions.saveSessionPersona('first')"); assert.equal(h.calls('sessions/persona').length, 1); assert.equal(h.save('first').disabled, true); assert.equal(h.chooser('first').disabled, false);
    h.change(h.chooser('first'), secondId);
    h.change(h.chooser('second'), firstId); h.save('second').click();
    await eventually(() => h.card('second').querySelector('.session-persona-result')!.textContent!.includes('已保存'), 'other session should save independently');
    assert.equal(h.save('first').disabled, true);
    h.state.sessions[0].personaId = firstId; intercept = false; pending.resolve(json({ session: h.state.sessions[0] }));
    await eventually(() => !h.save('first').disabled, 'newer draft should remain saveable');
    assert.equal(h.chooser('first').value, secondId); assert.match(h.card('first').querySelector('.session-persona-saved')!.textContent!, /Concise/); assert.match(h.card('first').querySelector('.session-persona-draft')!.textContent!, /尚未保存/);
    assert.deepEqual(h.calls('sessions/persona')[0].body, { sessionKey: 'first', personaId: firstId });
    h.save('first').click(); await eventually(() => h.state.sessions[0].personaId === secondId, 'explicit second save should apply the newer choice');
    assert.deepEqual(h.calls('sessions/persona').at(-1)!.body, { sessionKey: 'first', personaId: secondId });
  } finally { pending.resolve(json({ session: h.state.sessions[0] })); h.dom.window.close(); }
});

test('session save failure is local, retains the draft, and does not block another session', async () => {
  const h = dashboard({ handle: request => request.url === '/api/sessions/persona' && request.body.sessionKey === 'first' ? json({ error: 'fixture session refused' }, false) : undefined });
  try {
    await h.ready(); h.change(h.chooser('first'), firstId); h.save('first').click();
    await eventually(() => h.card('first').querySelector('.session-persona-result')!.textContent!.includes('fixture session refused'), 'session error should be visible');
    await h.poll(); assert.equal(h.chooser('first').value, firstId); assert.equal(h.save('first').disabled, false);
    h.change(h.chooser('second'), secondId); h.save('second').click();
    await eventually(() => h.card('second').querySelector('.session-persona-result')!.textContent!.includes('已保存'), 'second session should remain functional');
    assert.match(h.card('first').querySelector('.session-persona-result')!.textContent!, /fixture session refused/); assert.doesNotMatch(h.card('second').textContent!, /fixture session refused/);
  } finally { h.dom.window.close(); }
});

test('missing library ids remain explicit and block re-saving instead of silently following the global persona', async () => {
  const h = dashboard({ sessions: [session('first', firstId)] });
  try {
    await h.ready(); h.change(h.library(), firstId); h.edit('persona-name', 'Preserved'); h.edit('persona-content', 'Preserved draft');
    h.state.personas = []; await h.poll();
    assert.equal(h.library().value, firstId); assert.equal(h.input('persona-content').value, 'Preserved draft'); assert.equal(h.button('load-persona').disabled, true); assert.equal(h.button('update-persona').disabled, true);
    assert.equal(h.chooser('first').value, firstId); assert.match(h.card('first').querySelector('.session-persona-saved')!.textContent!, /已不存在.*重新选择后再发送/); assert.equal(h.save('first').disabled, true);
    h.change(h.chooser('first'), ''); h.save('first').click(); await eventually(() => h.state.sessions[0].personaId === '', 'ordinary assistant remains an explicit recovery choice');
    assert.deepEqual(h.calls('sessions/persona')[0].body, { sessionKey: 'first', personaId: '' });
  } finally { h.dom.window.close(); }
});

test('older in-flight status cannot undo a successful library or session mutation', async () => {
  const h = dashboard();
  try {
    await h.ready();
    const oldLibraryState = structuredClone(h.state), delayedLibrary = deferred<Reply>(); h.queueStatus(delayedLibrary.promise); const oldPoll = h.poll();
    h.edit('persona-name', 'New profile'); h.edit('persona-content', 'New profile content'); h.button('create-persona').click();
    await eventually(() => h.library().value === newId && !h.button('create-persona').disabled, 'new profile should be confirmed');
    delayedLibrary.resolve(json(oldLibraryState)); await oldPoll;
    assert.ok([...h.library().options].some(option => option.value === newId));
    const oldSessionState = structuredClone(h.state), delayedSession = deferred<Reply>(); h.queueStatus(delayedSession.promise); const sessionPoll = h.poll();
    h.change(h.chooser('first'), newId); h.save('first').click();
    await eventually(() => h.card('first').querySelector('.session-persona-saved')!.textContent!.includes('New profile'), 'new session selection should be confirmed');
    delayedSession.resolve(json(oldSessionState)); await sessionPoll;
    assert.equal(h.chooser('first').value, newId); assert.match(h.card('first').querySelector('.session-persona-saved')!.textContent!, /New profile/);
  } finally { h.dom.window.close(); }
});

test('legacy status without a library or personaId still offers accurate global and ordinary-assistant choices', async () => {
  const legacySession: any = session('first'); delete legacySession.personaId;
  const h = dashboard({ legacy: true, global: '', sessions: [legacySession] });
  try {
    await h.ready(); assert.equal(h.library().options.length, 1); assert.equal(h.chooser('first').value, '__global__');
    assert.match(h.card('first').querySelector('.session-persona-saved')!.textContent!, /当前为空.*普通助手/);
    h.change(h.chooser('first'), ''); h.save('first').click(); await eventually(() => h.state.sessions[0].personaId === '', 'empty id must remain distinct from null');
    assert.deepEqual(h.calls('sessions/persona')[0].body, { sessionKey: 'first', personaId: '' }); assert.deepEqual(h.errors, []);
  } finally { h.dom.window.close(); }
});
