import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {JSDOM} from 'jsdom';
import {ensurePersonaRule} from '../src/persona-rules.js';
import {personaCatalogExpression,personaCatalogRefreshExpression,selectPersonaRuleExpression} from '../src/desktop-persona-dom.js';
import {actionExpression,snapshotExpression,navigationExpression} from '../src/desktop-dom.js';
import {Store} from '../src/store.js';

async function fixture(t:any){const dir=await mkdtemp(join(tmpdir(),'agy-persona-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}
test('manual persona versions are immutable, content-addressed, UTF-8 and restricted to owned filenames',async t=>{
  const dir=await fixture(t),p={name:'友善/助手..',content:'你是一位友善助手。\n---\ntrigger: always_on'};
  const a=await ensurePersonaRule(p,dir),again=await ensurePersonaRule(p,dir),b=await ensurePersonaRule({...p,content:'新内容'},dir);
  assert.deepEqual(a,again);assert.notEqual(a.path,b.path);assert.equal(a.name,p.name);
  assert.match(a.fileName,/^友善_助手__-[a-f0-9]{16}\.md$/);
  assert.ok(Number.isFinite(a.modifiedAt)&&a.modifiedAt>0);
  assert.ok(!a.fileName.includes('/')&&!a.fileName.includes('..'));
  const file=await readFile(a.path,'utf8');assert.match(file,/^---\ntrigger: manual\ndescription: QQ bridge persona [a-f0-9]+\n---\n/);
  assert.ok(file.endsWith(a.body));assert.ok(a.body.includes(p.content));
  assert.equal(await readFile(a.path,'utf8'),file);assert.ok(a.uri.startsWith('file:'));
});
test('empty selections share the ordinary-assistant rule while names and contents create distinct versions',async t=>{
  const dir=await fixture(t),a=await ensurePersonaRule({name:'全局人设',content:''},dir),b=await ensurePersonaRule({name:'Unused',content:'  '},dir);
  assert.deepEqual(a,b);assert.equal(a.name,'普通助手');assert.equal(a.body,'# 当前人设：普通助手\n\n按正常助手方式回复。\n');
  assert.match(a.fileName,/^普通助手-[a-f0-9]{16}\.md$/);
  assert.notEqual((await ensurePersonaRule({name:'A',content:'same'},dir)).path,(await ensurePersonaRule({name:'B',content:'same'},dir)).path);
});
test('changed files are never overwritten and symlink files are rejected',async t=>{
  const dir=await fixture(t),p={name:'A',content:'First'},a=await ensurePersonaRule(p,dir);
  await writeFile(a.path,'User edited this');await assert.rejects(ensurePersonaRule(p,dir),/冲突/);assert.equal(await readFile(a.path,'utf8'),'User edited this');
  const target=join(dir,'unrelated.md');await writeFile(target,'Keep');await rm(a.path);
  try{await symlink(target,a.path,'file');}catch(error){if((error as NodeJS.ErrnoException).code==='EPERM'){t.diagnostic('Windows denies file symlinks; immutable conflict and unrelated-file preservation were verified.');return;}throw error;}
  await assert.rejects(ensurePersonaRule(p,dir),/冲突/);assert.equal(await readFile(target,'utf8'),'Keep');
});

function dom(){
  return new JSDOM(`<section class="antigravity-agent-side-panel" data-conversation-id="fixture"><div data-testid="agent-input-box"><div contenteditable="true" role="combobox" data-lexical-editor="true" aria-label="Message input" tabindex="0"></div><button aria-label="Send">Send</button></div><div data-message-author-role="user" data-message-id="1"><div data-testid="user-message-content"><div class="whitespace-pre-wrap"><span data-uri="rule:earlier.md">earlier.md</span> My question</div></div></div></section>`,{url:'https://127.0.0.1/c/fixture',runScripts:'outside-only'});
}

function cachedRuleDom(){
  const d=dom();d.window.document.body.classList.add('theme-standalone');
  const shell=d.window.document.createElement('div');shell.className='agy-shell';d.window.document.body.append(shell);
  (d.window as any).__APP_CONFIG__={appVersion:'2.38.0'};
  Object.defineProperty(d.window.performance,'timeOrigin',{value:1000,configurable:true});
  return d;
}

test('a rule created after a native document loaded requires a fresh catalog, while older rules and legacy layouts do not',()=>{
  const d=cachedRuleDom();try{
    assert.equal(d.window.eval(personaCatalogRefreshExpression('id:fixture',999)),null);
    assert.equal(d.window.eval(personaCatalogRefreshExpression('id:fixture',1000)),null);
    const fresh=d.window.eval(personaCatalogRefreshExpression('id:fixture',1001));
    assert.equal(fresh.timeOrigin,1000);assert.equal(fresh.href,d.window.location.href);
    Object.defineProperty(d.window.performance,'timeOrigin',{value:1002});
    assert.equal(d.window.eval(personaCatalogRefreshExpression('id:fixture',1001)),null,'A verified new document must not reload twice');
    delete (d.window as any).__APP_CONFIG__.appVersion;
    assert.equal(d.window.eval(personaCatalogRefreshExpression('id:fixture',2000)),null);
  }finally{d.window.close();}
});

test('catalog refresh refuses foreign drafts, native rules, attachments and changed conversation identity before navigation',()=>{
  for(const change of ['draft','rule','image','identity'] as const){
    const d=cachedRuleDom();try{
      const input=d.window.document.querySelector('[contenteditable]')!;
      if(change==='draft')input.textContent='User draft';
      if(change==='rule')input.innerHTML='<span data-uri="rule:existing.md">existing.md</span>';
      if(change==='image')d.window.document.querySelector('[data-testid="agent-input-box"]')!.insertAdjacentHTML('beforeend','<div data-testid="input-attachment"><button data-testid="input-attachment-remove" aria-label="Remove unknown.png"></button><button data-testid="input-attachment-open"><img alt="unknown.png"></button></div>');
      const key=change==='identity'?'id:other':'id:fixture';
      for(const reload of [false,true])assert.throws(()=>d.window.eval(personaCatalogRefreshExpression(key,2000,reload)),/状态已变化/);
      if(change==='draft')assert.equal(input.textContent,'User draft');
    }finally{d.window.close();}
  }
});
test('native rule labels are excluded from canonical text but pre-existing rules still block edits and navigation',()=>{
  const d=dom();try{
    const input=d.window.document.querySelector('[contenteditable]')!;input.innerHTML='<span data-uri="rule:persona.md">persona.md</span> ';
    const s=d.window.eval(snapshotExpression());assert.equal(s.draft,'');assert.deepEqual(Array.from(s.rules),['rule:persona.md']);assert.equal(s.messages[0].text,'My question');
    assert.throws(()=>d.window.eval(actionExpression('focus','id:fixture')),/人设规则/);
    assert.throws(()=>d.window.eval(navigationExpression('id:fixture','new')),/草稿或附件/);
    assert.equal(d.window.eval(actionExpression('focus','id:fixture','',[],['rule:persona.md'])),true);
    input.append('Question');assert.equal(d.window.eval(snapshotExpression()).draft,'Question');
    assert.throws(()=>d.window.eval(actionExpression('submit','id:fixture','Question',[],['rule:other.md'])),/人设规则/);
  }finally{d.window.close();}
});
test('native catalog must match manual trigger, exact file URI, unmodified content and a unique menu name',async t=>{
  const dir=await fixture(t),rule=await ensurePersonaRule({name:'中文角色',content:'Secret role'},dir),d=dom();t.after(()=>d.window.close());
  let entry:any={scope:{projectScope:{filePath:rule.fileName,absoluteFilePath:rule.uri,trigger:'CORTEX_MEMORY_TRIGGER_MANUAL'}},textMemory:{content:'\n'+rule.body}};
  let entries=[entry];(d.window as any).__APP_CONFIG__={csrfToken:'test-only'};(d.window as any).fetch=async()=>({ok:true,json:async()=>({memories:entries})});
  assert.equal(await d.window.eval(personaCatalogExpression(rule)),true);
  for(const change of [{absoluteFilePath:'file:///other.md'},{trigger:'CORTEX_MEMORY_TRIGGER_ALWAYS_ON'}]){
    const previous={...entry.scope.projectScope};Object.assign(entry.scope.projectScope,change);await assert.rejects(d.window.eval(personaCatalogExpression(rule)),/不匹配/);entry.scope.projectScope=previous;
  }
  entry.textMemory.content='Wrong role';await assert.rejects(d.window.eval(personaCatalogExpression(rule)),/不匹配/);entry.textMemory.content=rule.body;
  entries=[];assert.equal(await d.window.eval(personaCatalogExpression(rule)),false);entries=[entry,entry];assert.equal(await d.window.eval(personaCatalogExpression(rule)),false);
});
test('only the exact observed native menu entry can attach a rule; an altered draft or scope fails closed',async t=>{
  const dir=await fixture(t),rule=await ensurePersonaRule({name:'中文角色',content:'Secret role'},dir),d=dom();t.after(()=>d.window.close());
  const doc=d.window.document,input=doc.querySelector('[contenteditable]')!;input.textContent='@rules:'+rule.fileName;(input as HTMLElement).focus();
  const menu=doc.createElement('div');menu.setAttribute('role','listbox');const row=doc.createElement('div');row.setAttribute('role','option');
  const label=doc.createElement('span');label.dataset.testid='menu-option-label';label.textContent=rule.fileName;const description=doc.createElement('span');description.dataset.testid='menu-option-description';description.textContent=rule.body;
  row.append(label,description);menu.append(row);doc.body.append(menu);let clicks=0;label.onclick=()=>{clicks++;input.replaceChildren();const chip=doc.createElement('span');chip.setAttribute('data-uri','rule:'+encodeURIComponent(rule.fileName));chip.textContent=rule.fileName;input.append(chip,' ');};
  description.textContent='Wrong';assert.equal(d.window.eval(selectPersonaRuleExpression('id:fixture',rule,[])),false);assert.equal(clicks,0);
  description.textContent=rule.body;d.window.eval(selectPersonaRuleExpression('id:fixture',rule,[]));assert.equal(clicks,1);assert.equal(d.window.eval(selectPersonaRuleExpression('id:fixture',rule,[])),true);
  input.append('Changed');assert.equal(d.window.eval(selectPersonaRuleExpression('id:fixture',rule,[])),false);
  assert.throws(()=>d.window.eval(selectPersonaRuleExpression('id:other',rule,[])),/状态改变/);
});
test('appending a native rule preserves a multiline prompt and rejects unexpected attachments',async t=>{
  const dir=await fixture(t),rule=await ensurePersonaRule({name:'中文角色',content:'Role'},dir),d=dom();t.after(()=>d.window.close());
  const input=d.window.document.querySelector('[contenteditable]')!;input.textContent='[消息]\nHello @rules:'+rule.fileName;(input as HTMLElement).focus();
  assert.equal(d.window.eval(selectPersonaRuleExpression('id:fixture',rule,[],'[消息]\nHello')),false);
  assert.throws(()=>d.window.eval(selectPersonaRuleExpression('id:fixture',rule,['unexpected-image'],'[消息]\nHello')),/状态改变/);
  input.replaceChildren();const chip=d.window.document.createElement('span');chip.dataset.uri='rule:'+encodeURIComponent(rule.fileName);chip.textContent=rule.fileName;input.append('[消息]\nHello ',chip,' ');
  assert.equal(d.window.eval(selectPersonaRuleExpression('id:fixture',rule,[],'[消息]\nHello')),true);
});
test('task persona metadata survives reopening and does not store the long role body',async t=>{
  const dir=await fixture(t),path=join(dir,'bridge.sqlite'),s=new Store(path),task=s.enqueue({selfId:'1',kind:'private',userId:'2',messageId:'3',text:'Hello',segments:[]})!;
  const metadata={name:'Test',version:'1234567890abcdef',fileName:'qq-bridge-Test-1234567890abcdef.md'};
  s.setTaskPersonaRule(task.id,metadata);s.close();const reopened=new Store(path);try{assert.deepEqual(reopened.get(task.id)?.persona_rule,metadata);}finally{reopened.close();}
});
