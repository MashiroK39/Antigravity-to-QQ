import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync,readdirSync,readFileSync } from 'node:fs';
import {pathToFileURL} from 'node:url';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { WebSocketServer } from 'ws';
import { DesktopBridge } from '../src/desktop.js';
import { Coordinator } from '../src/coordinator.js';
import type { Config } from '../src/config.js';
import type { OneBotServer } from '../src/onebot.js';
import { Store, sessionKey } from '../src/store.js';
import { navigationExpression, navigationEvidenceExpression, navigationSnapshotExpression, snapshotExpression, type DomSnapshot, type NavigationSnapshot } from '../src/desktop-dom.js';
import type { DesktopBinding, DesktopProject, IncomingMessage, Route } from '../src/types.js';
import { modelFixture } from './desktop-model-fixture.js';

const originalId = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
const savedId = 'cccccccc-1111-2222-3333-dddddddddddd';
const createdId = 'eeeeeeee-1111-2222-3333-ffffffffffff';
type Turn = { prompt: string; answer: string };

// Anonymous SPA fixture retaining only the selectors observed in the desktop App.
async function fakeConversations(options: { timeoutMs?: number; onSend?: () => void; createId?: string; noCreate?: boolean;
  nativeSummaries?: Record<string,unknown>;
  queuedDeliveryPreference?:string; afterDeliveryRead?:(dom:JSDOM)=>void;
  nativeCommands?: boolean;
  compactWithoutReply?: boolean;
  cachedPersonaCatalog?: boolean; beforeReload?: (dom:JSDOM)=>void;
  projects?: DesktopProject[]; wrongProjectOnCreate?: boolean;
  onRender?: (dom: JSDOM, id: string | undefined) => void; onInput?: () => void;
  routeNavigation?: (destination: string, dom: JSDOM, render: (id: string | undefined) => void) => void;
  afterEvaluate?: (expression: string, dom: JSDOM, render: (id: string | undefined) => void) => void } = {}) {
  const dom = new JSDOM('<body class="theme-standalone"></body>', { url: `https://127.0.0.1/c/${originalId}`, runScripts: 'outside-only' });
  const document = dom.window.document;
  const personaRulesDirectory=mkdtempSync(join(tmpdir(),'agy-cdp-rules-'));
  const chats = new Map<string, Turn[]>([
    [originalId, [{ prompt: 'Original old question', answer: 'Original old answer' }]],
    [savedId, [{ prompt: 'Saved old question', answer: 'Saved old answer' }]],
  ]);
  let current: string | undefined = originalId;
  let homeProject: DesktopProject | undefined;
  const chatProjects = new Map<string,DesktopProject>();
  const events: string[] = [];
  const sent: Array<{ id: string | undefined; prompt: string }> = [];
  const queued:string[]=[],keys:number[]=[];
  let immediateSubmission=false,preferenceReads=0;
  (dom.window as any).__APP_CONFIG__={csrfToken:'fixture-only'};
  let cachedRules=new Set<string>();
  if(options.cachedPersonaCatalog){
    (dom.window as any).__APP_CONFIG__.appVersion='2.38.0';
    Object.defineProperty(dom.window.performance,'timeOrigin',{value:Date.now()-5000,configurable:true});
    dom.window.localStorage.setItem('agy_session_csrf_token','fixture-only');
  }
  (dom.window as any).TextDecoder=TextDecoder;
  (dom.window as any).fetch=async(url:string,init:any)=>{
    assert.equal(init.headers['x-codeium-csrf-token'],'fixture-only');
    if(url.endsWith('/JetboxSubscribeToSummaries')) {
      const payload=Buffer.from(JSON.stringify({updates:options.nativeSummaries??{}}));
      const frame=Buffer.alloc(5+payload.length);frame.writeUInt32BE(payload.length,1);payload.copy(frame,5);let offset=0;
      return {ok:true,body:{getReader:()=>({read:async()=>{
        if(offset===frame.length)return {done:true};
        const value=frame.subarray(offset,Math.min(offset+7,frame.length));offset+=value.length;return {done:false,value};
      }})}};
    }
    if(url.endsWith('/GetAllRules'))return {ok:true,json:async()=>({memories:readdirSync(personaRulesDirectory).map(fileName=>({scope:{projectScope:{filePath:fileName,absoluteFilePath:pathToFileURL(join(personaRulesDirectory,fileName)).href,trigger:'CORTEX_MEMORY_TRIGGER_MANUAL'}},textMemory:{content:readFileSync(join(personaRulesDirectory,fileName),'utf8').split('\n---\n').slice(1).join('\n---\n')}}))})};
    assert.ok(url.endsWith('/JetboxSubscribeToState'));preferenceReads++;
    const payload=Buffer.from(JSON.stringify({userConfig:{userSettings:{queuedMessageDeliveryStrategy:options.queuedDeliveryPreference}}}));
    const bytes=Buffer.alloc(5+payload.length);bytes.writeUInt32BE(payload.length,1);payload.copy(bytes,5);let read=false;
    return {ok:true,body:{getReader:()=>({read:async()=>{if(read)return {done:true};read=true;options.afterDeliveryRead?.(dom);return {done:false,value:bytes};}})}};
  };
  const render = (id: string | undefined) => {
    current = id;
    const project = id ? chatProjects.get(id) : homeProject;
    dom.window.history.replaceState({}, '', id ? `/c/${id}${project?'?project='+project.id:''}` : '/?project='+(project?.id??'outside-of-project'));
    document.title = id ? `Shared title - ${id}` : 'New conversation';
    document.body.innerHTML = `<div class="agy-shell"><nav><a data-testid="new-conversation-button" href="/">New Conversation</a>${[...chats.keys()].map(key => `<div data-testid="conversation-row-sidebar" data-cascade-id="${key}" data-selected="${key === id}"><a aria-label="Shared title" href="/c/${key}">Shared title</a></div>`).join('')}</nav><main></main></div>`;
    for (const p of options.projects??[]) {
      const section = document.createElement('div');section.dataset.sidebarSectionDropId=p.id;
      section.innerHTML = `<button data-testid="project-header" data-project-label="${p.name}">${p.name}</button><a aria-label="New Conversation in Project" href="/?project=${p.id}">New Conversation in Project</a>`;
      document.querySelector('nav')!.append(section);
      section.querySelector('a')!.addEventListener('click',event=>{event.preventDefault();homeProject=p;events.push('project:'+p.id);render(undefined);});
    }
    const panel = document.createElement('div');
    if (id) {
      panel.setAttribute('data-testid', 'conversation-view'); panel.setAttribute('data-cascade-id', id);
      panel.innerHTML = `<nav data-testid="conversation-navigator" data-turn-count="${chats.get(id)!.length}"></nav>`;
      for (const turn of chats.get(id)!) {
        const row = document.createElement('div');
        row.innerHTML = '<div data-testid="user-message"><div data-testid="user-message-content"><div class="whitespace-pre-wrap"></div></div></div><div data-testid="agent-response"><div data-markdown-root></div></div><div><div data-testid="cascade-system-message-toolbar"></div></div>';
        row.querySelector('.whitespace-pre-wrap')!.textContent = turn.prompt;
        const command = /^\/(compact|schedule)(?: |$)/.exec(turn.prompt);
        if (options.nativeCommands && command) {
          const body = row.querySelector('[data-testid="user-message-content"]')!;
          const token = document.createElement('span');token.dataset.uri='slashCommand:'+command[1];token.textContent=command[1];
          const rest = document.createElement('span');rest.className='whitespace-pre-wrap';rest.textContent=turn.prompt.slice(command[0].length);
          body.replaceChildren(token,document.createTextNode(' '),rest);
        }
        row.querySelector('[data-markdown-root]')!.textContent = turn.answer;
        panel.appendChild(row);
      }
    } else panel.className = 'agy-home';
    panel.insertAdjacentHTML('beforeend', '<div data-testid="agent-input-box"><div role="combobox" contenteditable="true" data-lexical-editor="true" aria-label="Message input" tabindex="0"></div><button data-testid="voice-start-button" aria-label="Start Voice mode"></button></div>');
    document.querySelector('main')!.appendChild(panel);
    document.querySelector('[data-testid="new-conversation-button"]')!.addEventListener('click', event => {
      event.preventDefault(); events.push('new'); homeProject=undefined;render(undefined);
    });
    document.querySelectorAll('[data-testid="conversation-row-sidebar"] a').forEach(link => link.addEventListener('click', event => {
      event.preventDefault(); const next = link.parentElement!.getAttribute('data-cascade-id')!;
      events.push(`switch:${next}`); render(next);
    }));
    panel.querySelector('button')!.addEventListener('click', () => {
      const button = panel.querySelector('button')!;
      if (button.getAttribute('aria-label') !== 'Send message') { events.push('voice'); return; }
      const input = panel.querySelector('[contenteditable]')!;
      const clone=input.cloneNode(true) as Element;clone.querySelectorAll('[data-uri^="rule:"]').forEach(n=>n.remove());
      const prompt = (input.querySelector('[data-uri^="slashCommand:"]') ? '/' : '') + (clone.textContent || '').trim();
      if(options.queuedDeliveryPreference!==undefined&&!immediateSubmission){queued.push(prompt);input.textContent='';return;}
      events.push('send'); sent.push({ id: current, prompt });
      options.onSend?.();
      if (!current && options.noCreate) return;
      const destination = current || options.createId || (chats.has(createdId) ? randomUUID() : createdId);
      if (!chats.has(destination)) chats.set(destination, []);
      if (!current && homeProject && !options.wrongProjectOnCreate) chatProjects.set(destination,homeProject);
      chats.get(destination)!.push({ prompt, answer: options.compactWithoutReply && prompt === '/compact' ? '' : `Reply in ${destination}` });
      render(destination);
    });
    options.onRender?.(dom, id);
  };
  (dom.window as unknown as { __fixtureNavigate: (id: string) => void }).__fixtureNavigate = id => options.routeNavigation?.(id, dom, render);
  (dom.window as unknown as { __fixtureNewOrdinary: () => void }).__fixtureNewOrdinary = () => {homeProject=undefined;events.push('new');render(undefined);};
  (dom.window as any).__fixtureReload=()=>{
    events.push('reload');cachedRules=new Set(readdirSync(personaRulesDirectory));
    Object.defineProperty(dom.window.performance,'timeOrigin',{value:Date.now()+1,configurable:true});
    delete (dom.window as any).__APP_CONFIG__.csrfToken;
    render(current);
  };
  render(originalId);
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify([{ id: 'target', type: 'page', title: document.title, url: dom.window.location.href, webSocketDebuggerUrl: `${endpoint.replace('http:', 'ws:')}/devtools/page/target` }]));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', socket => socket.on('message', async raw => {
    const request = JSON.parse(raw.toString());
    let result: unknown = {};
    try {
      if (request.method === 'Runtime.enable') socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, auxData: { isDefault: true } } } }));
      else if (request.method === 'Runtime.evaluate') {
        if(request.params.expression.includes('location.reload();'))options.beforeReload?.(dom);
        // JSDOM does not implement full-page navigation. Execute the real adapter
        // expression, replacing only the browser's location.assign boundary.
        const expression = request.params.expression
          .replace("location.assign(new URL('/?project=outside-of-project',location.href).href);", "window.__fixtureNewOrdinary();")
          .replace('location.reload();','window.__fixtureReload();')
          .replace(options.routeNavigation ? "location.assign(new URL('/c/' + destination + (projectId ? '?project='+encodeURIComponent(projectId) : ''), location.href).href);" : 'fixture-disabled-placeholder', 'window.__fixtureNavigate(destination);');
        const value=dom.window.eval(expression);
        result = { result: { value: request.params.awaitPromise?await value:value } };
        options.afterEvaluate?.(request.params.expression, dom, render);
      }
      else if(request.method==='Input.dispatchKeyEvent'&&request.params.type==='keyDown'&&request.params.key==='Enter'){
        const modifiers=request.params.modifiers??0;keys.push(modifiers);
        const primaryImmediate=options.queuedDeliveryPreference==='MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION';
        immediateSubmission=options.queuedDeliveryPreference===undefined||(primaryImmediate?modifiers===0:modifiers===1);
        try{(document.querySelector('[data-testid="agent-input-box"] button') as HTMLButtonElement).click();}finally{immediateSubmission=false;}
      }
      else if (request.method === 'Input.insertText') {
        events.push('input');
        const input = document.querySelector('[contenteditable]')!;
        if ((options.nativeCommands && input.querySelector('[data-uri^="slashCommand:"]'))||request.params.text.startsWith(' @rules:')) input.append(document.createTextNode(request.params.text));
        else input.textContent = request.params.text;
        if(request.params.text.startsWith(' @rules:')){
          const name=request.params.text.slice(' @rules:'.length),body=readFileSync(join(personaRulesDirectory,name),'utf8').split('\n---\n').slice(1).join('\n---\n');
          if(options.cachedPersonaCatalog&&!cachedRules.has(name))return socket.send(JSON.stringify({id:request.id,result:{}}));
          const list=document.createElement('div');list.setAttribute('role','listbox');const row=document.createElement('div');row.setAttribute('role','option');
          const label=document.createElement('span');label.dataset.testid='menu-option-label';label.textContent=name;
          const description=document.createElement('span');description.dataset.testid='menu-option-description';description.textContent=body;row.append(label,description);list.append(row);document.body.append(list);
          label.onclick=()=>{events.push('persona');input.lastChild!.remove();const chip=document.createElement('span');chip.dataset.uri='rule:'+encodeURIComponent(name);chip.textContent=name;input.append(' ',chip,' ');list.remove();};
        }
        if (options.nativeCommands && ['/compact','/schedule'].includes(request.params.text)) {
          const name = request.params.text.slice(1);
          const option = document.createElement('div');option.setAttribute('role','option');
          option.innerHTML = `<span data-testid="menu-option-label">${name}</span><span data-testid="menu-option-description">${name === 'compact' ? 'Compact the conversation now (summarize history to free up the context window).' : 'Run an instruction on a recurring schedule or as a one-time timer.'}</span>`;
          const list = document.createElement('div');list.setAttribute('role','listbox');list.append(option);document.body.append(list);
          option.querySelector('[data-testid="menu-option-label"]')!.addEventListener('click',()=>{
            events.push('native:'+name);
            input.innerHTML = `<span contenteditable="false" data-uri="slashCommand:${name}">${name}</span> `;
            option.remove();
          });
        }
        const button = document.querySelector('[data-testid="agent-input-box"] button')!;
        button.setAttribute('data-testid', 'send-button'); button.setAttribute('aria-label', 'Send message');
        options.onInput?.();
      }
    } catch (error) { result = { exceptionDetails: { text: String(error) } }; }
    socket.send(JSON.stringify({ id: request.id, result }));
  }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const binding = (id: string): DesktopBinding => ({ endpoint, targetId: 'target', targetTitle: 'Antigravity', conversationKey: `id:${id}`, conversationTitle: 'Shared title' });
  const bridge = new DesktopBridge({ pollMs: 25, timeoutMs: options.timeoutMs ?? 3000,personaRulesDirectory });
  return { dom, bridge, events, sent, chats, render, binding, queued, keys,get preferenceReads(){return preferenceReads;}, get current() { return current; }, async close() {
    await bridge.close(); sockets.clients.forEach(socket => socket.terminate()); sockets.close(); server.close();
    await once(server, 'close'); dom.window.close();
    assert.equal(dirname(resolve(personaRulesDirectory)),resolve(tmpdir()));assert.ok(basename(personaRulesDirectory).startsWith('agy-cdp-rules-'));rmSync(personaRulesDirectory,{recursive:true,force:true});
  } };
}

test('native recent conversations read collapsed project metadata and fragmented frames without changing the desktop', async () => {
  const project={id:'project-1',name:'Desktop project'};
  const app=await fakeConversations({projects:[project],nativeSummaries:{
    [originalId]:{trajectoryType:'CORTEX_TRAJECTORY_TYPE_CASCADE',annotations:{title:'Manual work'},lastModifiedTime:'2026-11-22T08:00:00Z',trajectoryMetadata:{projectId:'outside-of-project'}},
    [savedId]:{trajectoryType:'CORTEX_TRAJECTORY_TYPE_CASCADE',annotations:{title:'Project work'},lastModifiedTime:'2026-11-22T09:00:00Z',trajectoryMetadata:{projectId:project.id}},
  }});
  try {
    const rows=await app.bridge.listRecentConversations(app.binding(originalId));
    assert.deepEqual(rows.map(row=>row.conversationKey),['id:'+savedId,'id:'+originalId]);
    assert.equal(rows[0].conversationTitle,'Project work');assert.deepEqual(rows[0].project,project);
    assert.equal(rows[0].endpoint,app.binding(originalId).endpoint);assert.equal(rows[0].targetId,'target');
    assert.equal(app.current,originalId);assert.deepEqual(app.events,[]);assert.deepEqual(app.sent,[]);
    await assert.rejects(()=>app.bridge.listRecentConversations(app.binding(originalId),AbortSignal.abort()),/abort/i);
  } finally {await app.close();}
});

test('home composer is accepted only in explicit creation mode and keeps identity while typing', async () => {
  const app = await fakeConversations();
  try {
    app.render(undefined);
    assert.equal((app.dom.window.eval(snapshotExpression()) as DomSnapshot).supported, false);
    const home = app.dom.window.eval(snapshotExpression(true)) as DomSnapshot;
    assert.equal(home.supported, true); assert.match(home.conversationKey, /^home:/); assert.equal(home.ready, true);
    app.dom.window.document.querySelector('[contenteditable]')!.textContent = 'Draft';
    assert.equal((app.dom.window.eval(snapshotExpression(true)) as DomSnapshot).conversationKey, home.conversationKey);
  } finally { await app.close(); }
});

test('new persona versions refresh the cached native catalog before input, retaining UUID and stored session on subsequent turns',async()=>{
  const app=await fakeConversations({cachedPersonaCatalog:true});
  try{
    for(const content of ['First persona','Changed persona']){
      const result=await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'Fixture','Probe '+content,{persona:{name:'Compat',content},immediateSend:true});
      assert.equal(result.status,'completed',result.error);
    }
    assert.deepEqual(app.sent.map(row=>row.id),[savedId,savedId]);
    assert.equal(app.events.filter(value=>value==='reload').length,2);
    assert.equal(app.events.filter(value=>value==='persona').length,2);
    assert.ok(app.events.indexOf('reload')<app.events.indexOf('input'));
    const again=await app.bridge.runConversation(app.binding(savedId),app.binding(savedId),'Fixture','Unchanged persona',{persona:{name:'Compat',content:'Changed persona'}});
    assert.equal(again.status,'completed',again.error);
    assert.equal(app.events.filter(value=>value==='reload').length,2,'Existing catalog version must not reload');
    assert.equal(app.sent.length,3);
  }finally{await app.close();}
});

test('a bare native home route explicitly enters outside-of-project before ordinary chat creation',async()=>{
  const app=await fakeConversations({projects:[{id:'last-project',name:'Last selected project'}]});
  try{
    app.render(undefined);app.dom.window.history.replaceState({},'','/');
    const result=await app.bridge.runConversation(app.binding(originalId),undefined,'Fixture','Ordinary message');
    assert.equal(result.status,'completed',result.error);
    assert.equal(app.events[0],'new');assert.equal(app.sent.length,1);
    assert.equal(app.dom.window.location.search,'');
    assert.equal(app.current,createdId);
  }finally{await app.close();}
});

test('a foreign draft arriving at the reload boundary survives and prevents reload, navigation and send',async()=>{
  const app=await fakeConversations({cachedPersonaCatalog:true,beforeReload:dom=>{dom.window.document.querySelector('[contenteditable]')!.textContent='Human draft';}});
  try{
    const result=await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'Fixture','Probe',{persona:{name:'Compat',content:'New persona'}});
    assert.equal(result.status,'failed');assert.match(result.error!,/状态已变化/);
    assert.equal(app.dom.window.document.querySelector('[contenteditable]')!.textContent,'Human draft');
    assert.deepEqual(app.events,[]);assert.deepEqual(app.sent,[]);
  }finally{await app.close();}
});

test('saved conversation switches by exact UUID despite duplicate titles and binds before input', async () => {
  const app = await fakeConversations();
  try {
    let observed: DesktopBinding | undefined;
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Unused label', 'New private message', {
      onBinding: async binding => { observed = binding; app.events.push('binding'); assert.equal(app.sent.length, 0); },
    });
    assert.equal(result.status, 'completed'); assert.equal(result.text, `Reply in ${savedId}`);
    assert.equal(observed!.conversationKey, `id:${savedId}`); assert.equal(observed!.targetTitle, `Shared title - ${savedId}`);
    assert.deepEqual(app.events, [`switch:${savedId}`, 'binding', 'input', 'send']);
    assert.deepEqual(app.sent, [{ id: savedId, prompt: 'New private message' }]);
  } finally { await app.close(); }
});

test('multiple public reply segments in one turn are collected together with a follow-up cursor',async()=>{
  const app=await fakeConversations({onRender:(dom,id)=>{
    if(id!==savedId || dom.window.document.querySelectorAll('[data-testid=user-message]').length<2)return;
    const response=[...dom.window.document.querySelectorAll('[data-testid=agent-response]')].at(-1)!;
    response.innerHTML='<div data-markdown-root><p>First reply</p></div><div data-step-rows><div data-markdown-root>Private tool output</div></div><div data-testid="planner-response-text"><div data-markdown-root><p>Second reply</p></div></div>';
  }});
  try {
    const result=await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'QQ fixture','Question',{trackReplies:true});
    assert.equal(result.status,'completed',result.error);
    assert.match(result.text,/First reply[\s\S]*Second reply/);
    assert.doesNotMatch(result.text,/Private tool output/);
    assert.deepEqual(result.followup,{turn:1,prompt:'Question',replies:2});
  } finally {await app.close();}
});

for (const command of ['compact','schedule'] as const) test(`native /${command} selects the actual command chip and submits once in the saved conversation`,async()=>{
  const app = await fakeConversations({nativeCommands:true});
  try {
    const prompt = command === 'compact' ? '/compact' : '/schedule 每天早上 9 点提醒我喝水';
    const result = await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'QQ fixture',prompt,{nativeCommand:command});
    assert.equal(result.status,'completed',result.error);
    assert.deepEqual(app.sent,[{id:savedId,prompt}]);
    assert.deepEqual(app.events,['switch:'+savedId,'input','native:'+command,...(command === 'schedule' ? ['input'] : []),'send']);
  } finally { await app.close(); }
});

test('an unavailable native command never falls back to submitting ordinary text',async()=>{
  const app = await fakeConversations();
  try {
    const result = await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'QQ fixture','/compact',{nativeCommand:'compact'});
    assert.equal(result.status,'uncertain');
    assert.equal(app.sent.length,0);
    assert.match(result.error!,/未识别这个原生命令/);
  } finally { await app.close(); }
});

for(const preference of ['MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE','MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION'])test(`QQ follow-up sends immediately during a background timer without changing desktop preference: ${preference}`,async()=>{
  const app=await fakeConversations({queuedDeliveryPreference:preference});
  try{
    const result=await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'QQ fixture','Continue chatting',{immediateSend:true});
    assert.equal(result.status,'completed',result.error);assert.equal(app.sent.length,1);assert.equal(app.queued.length,0);
    assert.deepEqual(app.keys,[preference.endsWith('NEXT_INVOCATION')?0:1]);assert.equal(app.preferenceReads,1);
    assert.equal(app.chats.get(savedId)?.at(-1)?.prompt,'Continue chatting');
  }finally{await app.close();}
});
test('ordinary desktop send keeps its existing queue behavior while immediate sending is opt-in',async()=>{
  const app=await fakeConversations({queuedDeliveryPreference:'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',timeoutMs:300});
  try{
    const result=await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'Local','Local message');
    assert.equal(result.status,'uncertain');assert.deepEqual(app.queued,['Local message']);assert.equal(app.sent.length,0);assert.equal(app.keys.length,0);assert.equal(app.preferenceReads,0);
  }finally{await app.close();}
});
for(const change of ['draft','busy','disabled','unknown-preference'] as const)test(`native immediate submission rechecks desktop state and never falls back to a queued send: ${change}`,async()=>{
  const app=await fakeConversations({queuedDeliveryPreference:change==='unknown-preference'?'UNSUPPORTED':'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',afterDeliveryRead:dom=>{
    if(change==='draft')dom.window.document.querySelector('[contenteditable]')!.textContent='User draft';
    if(change==='busy')dom.window.document.querySelector('[data-testid="conversation-view"]')!.insertAdjacentHTML('beforeend','<button aria-label="Stop">Stop</button>');
    if(change==='disabled')(dom.window.document.querySelector('[data-testid="send-button"]') as HTMLButtonElement).disabled=true;
  }});
  try{
    const result=await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'QQ fixture','Continue chatting',{immediateSend:true});
    assert.equal(result.status,'uncertain');assert.equal(app.keys.length,0);assert.equal(app.sent.length,0);assert.equal(app.queued.length,0);
  }finally{await app.close();}
});

test('a first schedule command creates its own UUID without adding a chat label to the command',async()=>{
  const app = await fakeConversations({nativeCommands:true});
  try {
    let captured: DesktopBinding | undefined;
    const prompt = '/schedule 明天早上9点提醒我喝水';
    const result = await app.bridge.runConversation(app.binding(originalId),undefined,'QQ fixture',prompt,{
      nativeCommand:'schedule',onBinding:binding=>{captured=binding;},
    });
    assert.equal(result.status,'completed',result.error);
    assert.equal(captured?.conversationKey,'id:'+createdId);
    assert.deepEqual(app.sent,[{id:undefined,prompt}]);
  } finally { await app.close(); }
});

test('native compact without a text reply completes only with its own final response toolbar',async()=>{
  let transient = false;
  const app = await fakeConversations({nativeCommands:true,compactWithoutReply:true,onRender:(dom,id)=>{
    if (id !== savedId || dom.window.document.querySelectorAll('[data-testid="user-message"]').length < 2) return;
    const nav = dom.window.document.querySelector('[data-testid="conversation-navigator"]')!;
    const value = nav.getAttribute('data-turn-count')!;nav.setAttribute('data-turn-count','0');transient=true;
    setTimeout(()=>nav.setAttribute('data-turn-count',value),100);
  }});
  try {
    const result = await app.bridge.runConversation(app.binding(originalId),app.binding(savedId),'QQ fixture','/compact',{nativeCommand:'compact'});
    assert.equal(result.status,'completed',result.error);
    assert.equal(result.text,'上下文压缩命令已执行。');
    assert.equal(transient,true);
    assert.deepEqual(app.sent,[{id:savedId,prompt:'/compact'}]);
  } finally { await app.close(); }
});

test('first request creates once, persists its UUID, and subsequent requests reuse that conversation', async () => {
  const app = await fakeConversations();
  try {
    let saved: DesktopBinding | undefined;
    const first = await app.bridge.runConversation(app.binding(originalId), undefined, '群聊 Fixture', 'First question', {
      onBinding: async binding => { saved = binding; app.events.push('binding'); assert.equal(app.sent.length, 1); },
    });
    assert.equal(first.status, 'completed'); assert.equal(saved!.conversationKey, `id:${createdId}`);
    assert.deepEqual(app.events, ['new', 'input', 'send', 'binding']);
    assert.equal(app.sent[0].prompt, '【QQ 会话：群聊 Fixture】\nFirst question');
    app.render(originalId);
    const second = await app.bridge.runConversation(app.binding(originalId), saved, '群聊 Fixture', 'Second question');
    assert.equal(second.status, 'completed'); assert.equal(app.chats.size, 3);
    assert.equal(app.events.filter(item => item === 'new').length, 1);
    assert.deepEqual(app.sent[1], { id: createdId, prompt: 'Second question' });
  } finally { await app.close(); }
});

test('project creation verifies the exact project, captures its UUID and metadata, and continues switching in and out',async()=>{
  const project = {id:'11111111-2222-3333-4444-555555555555',name:'论文项目'};
  const app = await fakeConversations({projects:[project]});
  try {
    assert.deepEqual(await app.bridge.listProjects(app.binding(originalId)),[project]);
    let created: DesktopBinding | undefined;
    const result = await app.bridge.runConversation(app.binding(originalId),undefined,'Project chat','Initialize',{
      project,onBinding:binding=>{created=binding;},
    });
    assert.equal(result.status,'completed',result.error);
    assert.deepEqual(created?.project,project);
    assert.equal(created?.conversationKey,'id:'+createdId);
    assert.equal(app.sent[0].prompt,'Initialize','Project creation must not add a QQ identity banner');
    await app.bridge.openConversation(app.binding(originalId),app.binding(originalId));
    const reopened = await app.bridge.openConversation(app.binding(originalId),created!);
    assert.deepEqual(reopened.project,project);
    const ordinary = await app.bridge.runConversation(app.binding(originalId),undefined,'Ordinary','Fresh',{onBinding:binding=>{assert.equal(binding.project,undefined);}});
    assert.equal(ordinary.status,'completed',ordinary.error);
    assert.equal(app.sent[1].prompt,'【QQ 会话：Ordinary】\nFresh');
  } finally { await app.close(); }
});

test('a removed project fails before sending and an incorrect new project never replaces the prior binding',async()=>{
  const project = {id:'11111111-2222-3333-4444-555555555555',name:'Project'};
  const app = await fakeConversations({projects:[project],wrongProjectOnCreate:true});
  try {
    const removed = await app.bridge.runConversation(app.binding(originalId),undefined,'Project','Init',{project:{id:'removed',name:'Removed'}});
    assert.equal(removed.status,'failed');assert.equal(app.sent.length,0);
    let bound = false;
    const wrong = await app.bridge.runConversation(app.binding(originalId),undefined,'Project','Init',{project,onBinding:()=>{bound=true;}});
    assert.equal(wrong.status,'uncertain');assert.equal(bound,false);assert.equal(app.sent.length,1);
  } finally { await app.close(); }
});

test('opening a saved conversation verifies its UUID without typing or submitting', async () => {
  const app = await fakeConversations();
  try {
    const binding = await app.bridge.openConversation(app.binding(originalId),app.binding(savedId));
    assert.equal(binding.conversationKey,`id:${savedId}`);
    assert.deepEqual(app.events,[`switch:${savedId}`]);
    assert.deepEqual(app.sent,[]);
  } finally { await app.close(); }
});

test('private /new_session automatically resolves an unselected window, persists the new binding and routes later messages without altering old chats', async () => {
  const prefix = 'agy-new-session-cdp-', directory = mkdtempSync(join(tmpdir(), prefix)), databasePath = join(directory, 'bridge.sqlite');
  const route: Route = { selfId: '12345', kind: 'private', userId: '67890' };
  const store = new Store(databasePath), observedBindingsAtSend: string[] = [];
  const app = await fakeConversations({ onSend: () => { observedBindingsAtSend.push(store.getSession(sessionKey(route))!.binding!.conversationKey); } });
  class FakeQQ extends EventEmitter {
    calls: Array<{ route: Route; text: string }> = [];
    async send(destination: Route, text: string) { this.calls.push({ route: destination, text }); return 'fixture-receipt-' + this.calls.length; }
  }
  const qq = new FakeQQ();
  const config: Config = { port: 0, onebotPort: 0, adminToken: 'unused-fixture-admin', onebotToken: 'unused-fixture-onebot', allowedUserIds: [route.userId], allowedGroupIds: [], enabled: true, endpoints: [app.binding(originalId).endpoint], timeoutMs: 10000, replyOnReceipt: false, persona: 'Global fixture persona' };
  const coordinator = new Coordinator(config, store, qq as unknown as OneBotServer, app.bridge);
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 6000;
    while (!predicate()) { assert.ok(Date.now() < deadline, 'Coordinator/CDP fixture did not reach the expected state'); await delay(5); }
  };
  try {
    assert.equal(config.desktop, undefined);
    const previous = app.binding(savedId), oldChats = new Map([...app.chats].map(([id, turns]) => [id, structuredClone(turns)]));
    store.bindSession(route, previous); store.setSessionPersona(sessionKey(route), '');
    const realReplace = store.replaceSessionBinding.bind(store);
    store.replaceSessionBinding = (destination, binding, expected) => {
      assert.equal(app.current, createdId, 'real DOM must display the new UUID before persistence');
      assert.equal(app.sent.length, 1, 'persistence must follow exactly one homepage submission');
      assert.equal(config.desktop, undefined, 'automatic window resolution must not create an explicit selection');
      assert.equal(binding.conversationKey, `id:${createdId}`); assert.deepEqual(expected, previous);
      app.events.push('cas'); realReplace(destination, binding, expected);
    };
    const reset: IncomingMessage = { ...route, messageId: 'reset-command', text: '/new_session', segments: [] };
    await coordinator.receive(reset);
    const resetTask = store.list().find(task => task.operation === 'new_session')!; assert.ok(resetTask);
    await waitFor(() => store.get(resetTask.id)?.status === 'completed' && !coordinator.getStatus().activeTaskId);
    assert.deepEqual(app.events, ['new', 'input', 'input','persona','send', 'cas']);
    assert.equal(store.get(resetTask.id)?.persona_rule?.name,'普通助手');
    assert.deepEqual(observedBindingsAtSend, [`id:${savedId}`], 'the old binding survives until the new UUID is observed');
    assert.equal(app.sent[0].id, undefined, 'the initialization message is sent from the fresh home composer');
    assert.match(app.sent[0].prompt, /新对话的初始化消息/); assert.ok(app.sent[0].prompt.includes(resetTask.id));
    assert.ok(!app.sent[0].prompt.includes('/new_session'), 'the command itself must not become the model request');
    assert.equal(store.getSession(sessionKey(route))!.binding!.conversationKey, `id:${createdId}`);
    assert.equal(config.desktop, undefined);
    assert.equal(store.getSession(sessionKey(route))!.personaId, '', 'reset preserves the explicit ordinary-assistant choice');
    assert.equal(store.deliveries(resetTask.id)[0].status, 'sent'); assert.match(qq.calls[0].text, /已创建并绑定.*旧对话已保留/);
    const reopened = new Store(databasePath);
    try { assert.equal(reopened.getSession(sessionKey(route))!.binding!.conversationKey, `id:${createdId}`); }
    finally { reopened.close(); }

    // Make routing observable: the next request must navigate from an unrelated
    // selected conversation back to the binding loaded from the real Store.
    app.render(originalId);
    await coordinator.receive({ ...route, messageId: 'follow-up', text: 'Follow-up after reset', segments: [] });
    await waitFor(() => store.list().length === 2 && store.list().every(task => task.status === 'completed') && !coordinator.getStatus().activeTaskId);
    assert.deepEqual(app.events, ['new', 'input', 'input','persona','send', 'cas', `switch:${createdId}`, 'input','input','persona','send']);
    assert.equal(app.sent.length, 2); assert.equal(app.sent[1].id, createdId); assert.match(app.sent[1].prompt, /Follow-up after reset/);
    assert.deepEqual(observedBindingsAtSend, [`id:${savedId}`, `id:${createdId}`]);
    assert.equal(app.chats.size, 3); for (const [id, turns] of oldChats) assert.deepEqual(app.chats.get(id), turns, 'existing chat ' + id + ' must remain unchanged');
    assert.equal(app.chats.get(createdId)!.length, 2); assert.equal(qq.calls.length, 2); assert.equal(qq.calls[1].text, `Reply in ${createdId}`);
    assert.ok(qq.calls.every(call => call.route.kind === 'private' && call.route.selfId === route.selfId && call.route.userId === route.userId));
    assert.deepEqual(store.blockers(), []);
    assert.equal(config.desktop, undefined, 'follow-up routing must keep automatic window selection');
  } finally {
    await coordinator.shutdown(); store.close(); await app.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const state of ['draft', 'busy', 'waiting'] as const) test(`conversation switch refuses ${state} before navigation or submission`, async () => {
  const app = await fakeConversations();
  try {
    const document = app.dom.window.document;
    if (state === 'draft') document.querySelector('[contenteditable]')!.textContent = 'Unsent local work';
    if (state === 'busy') document.querySelector('[data-testid="agent-input-box"] button')!.setAttribute('aria-label', 'Stop generating');
    if (state === 'waiting') document.querySelector('[data-testid="conversation-view"]')!.insertAdjacentHTML('beforeend', '<div data-state="waiting-for-approval">Approval pending</div>');
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Private', 'Question');
    assert.equal(result.status, 'failed'); assert.deepEqual(app.events, []); assert.equal(app.current, originalId);
  } finally { await app.close(); }
});

test('cancellation in onBinding prevents submission in an existing selected conversation', async () => {
  const app = await fakeConversations();
  const abort = new AbortController();
  try {
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Private', 'Question', {
      signal: abort.signal, onBinding: () => abort.abort(),
    });
    assert.equal(result.status, 'failed'); assert.equal(app.sent.length, 0); assert.deepEqual(app.events, [`switch:${savedId}`]);
  } finally { await app.close(); }
});

test('cancellation immediately after a first send still captures UUID once and does not resend', async () => {
  const abort = new AbortController();
  const app = await fakeConversations({ onSend: () => abort.abort() });
  try {
    let captured: DesktopBinding | undefined;
    const result = await app.bridge.runConversation(app.binding(originalId), undefined, 'Private', 'Question', {
      signal: abort.signal, onBinding: binding => { captured = binding; },
    });
    assert.equal(result.status, 'uncertain'); assert.equal(captured!.conversationKey, `id:${createdId}`);
    assert.equal(app.sent.length, 1); assert.equal(app.events.filter(item => item === 'new').length, 1);
  } finally { await app.close(); }
});

test('first submit without an observable new UUID stays uncertain and never creates or sends again', async () => {
  const app = await fakeConversations({ noCreate: true, timeoutMs: 200 });
  try {
    let bindings = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), undefined, 'Private', 'Question', { onBinding: () => { bindings++; } });
    assert.equal(result.status, 'uncertain'); assert.match(result.error!, /UUID/); assert.equal(bindings, 0);
    assert.equal(app.sent.length, 1); assert.equal(app.events.filter(item => item === 'new').length, 1);
  } finally { await app.close(); }
});

test('new conversation capture refuses an old UUID even when a matching user prompt appears there', async () => {
  const app = await fakeConversations({ createId: originalId });
  try {
    let bindings = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), undefined, 'Private', 'Question', { onBinding: () => { bindings++; } });
    assert.equal(result.status, 'uncertain'); assert.match(result.error!, /已有会话/); assert.equal(bindings, 0); assert.equal(app.sent.length, 1);
  } finally { await app.close(); }
});

test('navigation rejects a stale observed identity and malformed UUID before clicking', async () => {
  const app = await fakeConversations();
  try {
    assert.throws(() => app.dom.window.eval(navigationExpression(`id:${savedId}`, originalId)), /身份已改变/);
    assert.throws(() => navigationExpression(`id:${originalId}`, 'Shared title'), /UUID/);
    assert.deepEqual(app.events, []);
  } finally { await app.close(); }
});

test('a navigation that does not render the saved UUID fails without input or retry', async () => {
  const app = await fakeConversations({ timeoutMs: 200 });
  try {
    const link = app.dom.window.document.querySelector(`[data-cascade-id="${savedId}"] a`)!;
    link.addEventListener('click', event => { event.preventDefault(); event.stopImmediatePropagation(); app.events.push('ignored-navigation'); }, true);
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Private', 'Question');
    assert.equal(result.status, 'failed'); assert.match(result.error!, /UUID/);
    assert.deepEqual(app.events, ['ignored-navigation']); assert.equal(app.sent.length, 0);
  } finally { await app.close(); }
});

const missingToast = '<div data-testid="toast-notification" data-notification-tag="trajectory-not-found"><div class="font-medium leading-normal select-text"><span>Conversation unavailable</span></div><p class="text-secondary-foreground leading-snug select-text"><span class="whitespace-pre-line">The conversation could not be loaded because its data was not found.</span></p><button aria-label="Dismiss notification"></button></div>';
type MissingScenario = 'confirmed' | 'no-toast' | 'old-toast' | 'wrong-tag' | 'wrong-title' | 'no-target-observation' | 'foreign-route' | 'foreign-snapshot' | 'multiple-panes' | 'unsupported-home' | 'message-counterfeit' | 'draft' | 'busy' | 'waiting';
async function missingConversationFixture(scenario: MissingScenario = 'confirmed', extra: { createId?: string; onHome?: () => void } = {}) {
  let phase = 'initial', navigations = 0, unsupportedLoader = false;
  const navigationObservations: NavigationSnapshot[] = [];
  const home = (dom: JSDOM, render: (id: string | undefined) => void) => {
    render(undefined); phase = 'home';
    if (scenario !== 'no-toast') {
      let toast = missingToast;
      if (scenario === 'wrong-tag') toast = toast.replace('trajectory-not-found', 'generic-error');
      if (scenario === 'wrong-title') toast = toast.replace('Conversation unavailable', 'Connection unavailable');
      if (scenario === 'message-counterfeit') toast = '<div data-testid="agent-response">' + toast + '</div>';
      dom.window.document.body.insertAdjacentHTML('beforeend', toast);
    }
    if (scenario === 'unsupported-home') dom.window.document.querySelector('.agy-home')!.className = 'unknown-layout';
    if (scenario === 'draft') dom.window.document.querySelector('[contenteditable]')!.textContent = 'Do not overwrite my work';
    if (scenario === 'busy') dom.window.document.querySelector('[data-testid="agent-input-box"] button')!.setAttribute('aria-label', 'Stop generating');
    if (scenario === 'waiting') dom.window.document.querySelector('.agy-home')!.insertAdjacentHTML('beforeend', '<div data-state="waiting-for-approval">Needs approval</div>');
    extra.onHome?.();
  };
  const app = await fakeConversations({
    timeoutMs: scenario === 'confirmed' ? 3000 : 220,
    createId: extra.createId,
    routeNavigation: (destination, dom, render) => {
      assert.equal(destination, savedId); navigations++;
      if (scenario === 'no-target-observation') { home(dom, render); return; }
      dom.window.history.replaceState({}, '', '/c/' + destination);
      dom.window.document.querySelector('main')!.innerHTML = '<div data-testid="fixture-loader">Loading conversation</div>';
      if (scenario === 'multiple-panes') dom.window.document.querySelector('main')!.insertAdjacentHTML('beforeend', `<div data-testid="conversation-view" data-cascade-id="${savedId}"></div><div data-testid="conversation-view" data-cascade-id="${originalId}"></div>`);
      unsupportedLoader = !(dom.window.eval(snapshotExpression(true)) as DomSnapshot).supported;
      phase = 'loader';
    },
    afterEvaluate: (expression, dom, render) => {
      if (expression !== snapshotExpression(true) && expression !== navigationSnapshotExpression()) return;
      if (expression === navigationSnapshotExpression() && phase !== 'initial') navigationObservations.push(dom.window.eval(expression) as NavigationSnapshot);
      if (phase === 'loader' && scenario === 'foreign-route') { dom.window.history.replaceState({}, '', '/c/' + originalId); phase = 'foreign'; }
      else if (phase === 'loader' && scenario === 'foreign-snapshot') { render(originalId); phase = 'foreign'; }
      else if (phase === 'loader' || phase === 'foreign') home(dom, render);
    },
  });
  app.chats.delete(savedId); app.render(originalId);
  if (scenario === 'old-toast') app.dom.window.document.body.insertAdjacentHTML('beforeend', missingToast);
  return { ...app, navigationObservations, get navigations() { return navigations; }, get unsupportedLoader() { return unsupportedLoader; } };
}

test('a newly confirmed missing conversation recovers from its unsupported loader to home once under the window lock', async () => {
  const app = await missingConversationFixture();
  try {
    const old = structuredClone(app.chats.get(originalId));
    let persisted: DesktopBinding | undefined, transition: unknown, callbacks = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'QQ fixture', 'Current message', {
      recoverMissingConversation: true,
      onBinding: async (binding, detail) => {
        callbacks++; persisted = binding; transition = detail;
        assert.equal(app.sent.length, 1); assert.equal(binding.conversationKey, `id:${createdId}`);
        await assert.rejects(app.bridge.run(app.binding(originalId), 'Concurrent work'), /已有桥接任务/);
      },
    });
    assert.equal(result.status, 'completed'); assert.equal(result.text, `Reply in ${createdId}`);
    assert.equal(app.unsupportedLoader, true, 'the route probe must observe the target while the full snapshot is unsupported');
    assert.equal(app.navigations, 1); assert.equal(callbacks, 1); assert.equal(persisted!.conversationKey, `id:${createdId}`);
    assert.deepEqual(transition, { reason: 'missing', previousConversationKey: `id:${savedId}` });
    assert.deepEqual(app.sent, [{ id: undefined, prompt: '【QQ 会话：QQ fixture】\nCurrent message' }]);
    assert.deepEqual(app.events, ['input', 'send'], 'the verified home needs no additional New Conversation click');
    assert.deepEqual(app.chats.get(originalId), old); assert.equal(app.chats.has(savedId), false);
  } finally { await app.close(); }
});

test('missing-conversation recovery remains opt-in and never resubmits a failed existing conversation by default', async () => {
  const app = await missingConversationFixture();
  try {
    const abort = new AbortController();
    // Use the short navigation limit for the deliberately disabled recovery path.
    const bridge = new DesktopBridge({ pollMs: 25, timeoutMs: 180 });
    try {
      let callbacks = 0;
      const result = await bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Fixture', 'Question', { signal: abort.signal, onBinding: () => { callbacks++; } });
      assert.equal(result.status, 'failed'); assert.match(result.error!, /未能核对/);
      assert.equal(callbacks, 0); assert.equal(app.sent.length, 0); assert.equal(app.navigations, 1);
    } finally { await bridge.close(); }
  } finally { await app.close(); }
});

test('opening a confirmed deleted conversation reports it without creating a replacement', async () => {
  const app = await missingConversationFixture();
  try {
    await assert.rejects(app.bridge.openConversation(app.binding(originalId),app.binding(savedId)),{ message:/已不存在/ });
    assert.equal(app.navigations,1);
    assert.deepEqual(app.events,[]);
    assert.deepEqual(app.sent,[]);
  } finally { await app.close(); }
});

for (const scenario of ['no-toast', 'old-toast', 'wrong-tag', 'wrong-title', 'no-target-observation', 'foreign-route', 'multiple-panes', 'unsupported-home', 'message-counterfeit'] as const) test(`missing recovery refuses insufficient or conflicting evidence: ${scenario}`, async () => {
  const app = await missingConversationFixture(scenario);
  try {
    let callbacks = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Fixture', 'Do not send', { recoverMissingConversation: true, onBinding: () => { callbacks++; } });
    assert.equal(result.status, 'failed'); assert.match(result.error!, /未能核对/);
    assert.equal(app.navigations, 1); assert.equal(app.sent.length, 0); assert.equal(callbacks, 0); assert.deepEqual(app.events, []);
  } finally { await app.close(); }
});

for (const scenario of ['draft', 'busy', 'waiting'] as const) test(`confirmed missing recovery preserves the home ${scenario} guard`, async () => {
  const app = await missingConversationFixture(scenario);
  try {
    let callbacks = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Fixture', 'Do not send', { recoverMissingConversation: true, onBinding: () => { callbacks++; } });
    assert.equal(result.status, 'failed'); assert.match(result.error!, /草稿|忙碌|等待确认/);
    assert.equal(app.sent.length, 0); assert.equal(callbacks, 0);
    if (scenario === 'draft') assert.equal(app.dom.window.document.querySelector('[contenteditable]')!.textContent, 'Do not overwrite my work');
  } finally { await app.close(); }
});

test('cancellation after a missing redirect prevents home input and binding replacement', async () => {
  const abort = new AbortController();
  const app = await missingConversationFixture('confirmed', { onHome: () => abort.abort(new Error('Cancelled on home')) });
  try {
    let callbacks = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Fixture', 'Do not send', { recoverMissingConversation: true, signal: abort.signal, onBinding: () => { callbacks++; } });
    assert.equal(result.status, 'failed'); assert.match(result.error!, /Cancelled on home/);
    assert.equal(app.sent.length, 0); assert.equal(callbacks, 0); assert.deepEqual(app.events, []);
  } finally { await app.close(); }
});

test('a readable foreign conversation interleaved between the missing loader and home permanently prevents recovery', async () => {
  const app = await missingConversationFixture('foreign-snapshot');
  try {
    let callbacks = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Fixture', 'Do not send', { recoverMissingConversation: true, onBinding: () => { callbacks++; } });
    assert.equal(result.status, 'failed'); assert.match(result.error!, /未能核对/);
    assert.equal(app.navigationObservations[0].evidence.pathname, '/c/' + savedId);
    assert.equal(app.navigationObservations[0].dom.supported, false);
    assert.ok(app.navigationObservations.some(value => value.dom.supported && value.dom.conversationKey === `id:${originalId}`), 'the intervening readable foreign UUID must be observed by the same atomic read');
    assert.ok(app.navigationObservations.some(value => value.dom.conversationKey.startsWith('home:') && value.evidence.confirmedMissingNotice), 'later home plus a fresh missing toast must not undo the foreign identity conflict');
    assert.equal(app.sent.length, 0); assert.equal(callbacks, 0); assert.equal(app.navigations, 1); assert.deepEqual(app.events, []);
  } finally { await app.close(); }
});

test('recovery rejects a supposedly new UUID equal to the missing saved UUID after one submission', async () => {
  const app = await missingConversationFixture('confirmed', { createId: savedId });
  try {
    let callbacks = 0;
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Fixture', 'Question', { recoverMissingConversation: true, onBinding: () => { callbacks++; } });
    assert.equal(result.status, 'uncertain'); assert.match(result.error!, /已有会话/);
    assert.equal(app.sent.length, 1); assert.equal(callbacks, 0); assert.equal(app.navigations, 1);
  } finally { await app.close(); }
});

test('missing-notice probe excludes a forged tag inside conversation content', async () => {
  const app = await fakeConversations();
  try {
    app.dom.window.document.querySelector('[data-testid="conversation-view"]')!.insertAdjacentHTML('beforeend', missingToast);
    const value = app.dom.window.eval(navigationEvidenceExpression());
    assert.equal(value.missingNoticeCount, 0); assert.equal(value.confirmedMissingNotice, false);
  } finally { await app.close(); }
});

test('the window lock remains held while an async binding callback persists a conversation', async () => {
  const app = await fakeConversations();
  const abort = new AbortController();
  let release!: () => void;
  let announce!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { announce = resolve; });
  try {
    const running = app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Private', 'Question', {
      signal: abort.signal, onBinding: async () => { announce(); await blocked; },
    });
    await entered;
    await assert.rejects(app.bridge.run(app.binding(savedId), 'Other task'), /已有桥接任务/);
    await assert.rejects(app.bridge.runConversation(app.binding(originalId), undefined, 'Group', 'Other task'), /已有桥接任务/);
    abort.abort(); release();
    assert.equal((await running).status, 'failed'); assert.equal(app.sent.length, 0);
  } finally { release?.(); await app.close(); }
});

test('generation catalog reads the current target without navigating to an old bound UUID or changing models', async () => {
  const models = modelFixture({ hiddenLevel: true });
  const app = await fakeConversations({ onRender: models.attach });
  try {
    app.render(savedId); models.setLabel('Reasoner B High');
    const catalog = await app.bridge.getGenerationOptions(app.binding(originalId));
    assert.equal(catalog.current.model, 'Reasoner B'); assert.equal(catalog.current.thinkingLevel, 'high');
    assert.deepEqual(catalog.models[0].thinkingLevels.map(item => item.id), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(catalog.models[1].thinkingLevels.map(item => item.id), ['low', 'high']);
    assert.equal(catalog.models[0].defaultThinkingLevel, 'medium'); assert.equal(catalog.models[3].available, false);
    assert.equal(models.label(), 'Reasoner B High'); assert.equal(app.current, savedId); assert.deepEqual(app.events, []);
    assert.equal(models.events.some(event => event.startsWith('choose:')), false);
    assert.equal(app.dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.getAttribute('aria-expanded'), 'false');
  } finally { await app.close(); }
});

test('a disabled current grouped model does not prevent cataloging other available models', async () => {
  const models = modelFixture({ disabledCurrent: true });
  const app = await fakeConversations({ onRender: models.attach });
  try {
    const catalog = await app.bridge.getGenerationOptions(app.binding(originalId));
    assert.deepEqual(catalog.current, { label: 'Reasoner A Medium' });
    assert.equal(catalog.models[0].available, false); assert.equal(catalog.models[1].thinkingLevels.length, 2);
  } finally { await app.close(); }
});

test('catalog leaves a model menu opened by the user untouched', async () => {
  const models = modelFixture(); const app = await fakeConversations({ onRender: models.attach });
  try {
    (app.dom.window.document.querySelector('[data-testid="model-selector-trigger"]') as HTMLElement).click();
    await assert.rejects(app.bridge.getGenerationOptions(app.binding(originalId)), /已经打开/);
    assert.deepEqual(models.events, ['open']);
    assert.equal(app.dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.getAttribute('aria-expanded'), 'true');
  } finally { await app.close(); }
});

test('explicit model and level take effect after exact navigation and before inserting or submitting the prompt', async () => {
  const models = modelFixture(); let atInput = '', atSend = '';
  const app = await fakeConversations({ onRender: models.attach, onInput: () => { atInput = models.label(); }, onSend: () => { atSend = models.label(); } });
  try {
    const result = await app.bridge.runConversation(app.binding(originalId), app.binding(savedId), 'Private', 'Question', { generation: { model: 'Reasoner B', thinkingLevel: 'low' } });
    assert.equal(result.status, 'completed'); assert.equal(atInput, 'Reasoner B Low'); assert.equal(atSend, 'Reasoner B Low');
    assert.equal(models.selected.get(savedId), 'Reasoner B Low'); assert.equal(models.selected.has(originalId), false);
    assert.deepEqual(app.events, [`switch:${savedId}`, 'input', 'send']); assert.ok(models.events.includes('choose:Reasoner B:low'));
  } finally { await app.close(); }
});

test('first conversation prompt applies model settings on home before the new UUID exists', async () => {
  const models = modelFixture(); let atSend = '';
  const app = await fakeConversations({ onRender: models.attach, onSend: () => { atSend = models.label(); } });
  try {
    const result = await app.bridge.runConversation(app.binding(originalId), undefined, 'Private', 'Question', { generation: { model: 'Reasoner A', thinkingLevel: 'xhigh' } });
    assert.equal(result.status, 'completed'); assert.equal(atSend, 'Reasoner A Extra'); assert.equal(app.sent.length, 1);
  } finally { await app.close(); }
});

test('model-only setting uses the observed checked default and does not invent a shared effort level', async () => {
  const models = modelFixture(); let atSend = '';
  const app = await fakeConversations({ onRender: models.attach, onSend: () => { atSend = models.label(); } });
  try {
    const result = await app.bridge.run(app.binding(originalId), 'Question', { generation: { model: 'Reasoner B' } });
    assert.equal(result.status, 'completed'); assert.equal(atSend, 'Reasoner B High');
  } finally { await app.close(); }
});

test('an empty generation setting follows the desktop without opening any model menus', async () => {
  const models = modelFixture(); const app = await fakeConversations({ onRender: models.attach });
  try {
    const result = await app.bridge.run(app.binding(originalId), 'Question', { generation: {} });
    assert.equal(result.status, 'completed'); assert.deepEqual(models.events, []);
  } finally { await app.close(); }
});

for (const generation of [
  { model: 'Missing model' }, { model: 'Unavailable model' },
  { model: 'Reasoner B', thinkingLevel: 'xhigh' }, { model: 'Fixed (Medium)', thinkingLevel: 'medium' },
  { thinkingLevel: 'high' },
]) test(`unsupported generation setting refuses input: ${JSON.stringify(generation)}`, async () => {
  const models = modelFixture(); const app = await fakeConversations({ onRender: models.attach });
  try {
    const result = await app.bridge.run(app.binding(originalId), 'Question', { generation });
    assert.equal(result.status, 'failed'); assert.equal(app.sent.length, 0); assert.deepEqual(app.events, []);
    assert.equal(models.events.some(event => event.startsWith('choose:')), false);
  } finally { await app.close(); }
});

test('an ignored model click fails before draft insertion instead of silently using the old model', async () => {
  const models = modelFixture({ ignoredSelection: true }); const app = await fakeConversations({ onRender: models.attach });
  try {
    const result = await app.bridge.run(app.binding(originalId), 'Question', { generation: { model: 'Reasoner A', thinkingLevel: 'high' } });
    assert.equal(result.status, 'failed'); assert.match(result.error!, /未确认/); assert.deepEqual(app.events, []);
  } finally { await app.close(); }
});

test('cancellation while reading levels prevents selection and input, then closes its own menu', async () => {
  const abort = new AbortController(); const models = modelFixture({ onGroup: () => abort.abort() });
  const app = await fakeConversations({ onRender: models.attach });
  try {
    const result = await app.bridge.run(app.binding(originalId), 'Question', { signal: abort.signal, generation: { model: 'Reasoner A', thinkingLevel: 'high' } });
    assert.equal(result.status, 'failed'); assert.deepEqual(app.events, []); assert.equal(models.events.some(event => event.startsWith('choose:')), false);
    assert.equal(models.events.at(-1), 'close');
  } finally { await app.close(); }
});

test('a model change during text insertion preserves the draft and refuses to click send', async () => {
  const models = modelFixture();
  const app = await fakeConversations({ onRender: models.attach, onInput: () => models.setLabel('Reasoner A Low') });
  try {
    const result = await app.bridge.run(app.binding(originalId), 'Question', { generation: { model: 'Reasoner A', thinkingLevel: 'high' } });
    assert.equal(result.status, 'uncertain'); assert.match(result.error!, /填写后模型/); assert.equal(app.sent.length, 0);
    assert.equal(app.dom.window.document.querySelector('[contenteditable]')!.textContent, 'Question');
  } finally { await app.close(); }
});
