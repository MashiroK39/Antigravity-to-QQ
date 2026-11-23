import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { conversationTitlesExpression, renameConversationExpression } from '../src/desktop-conversation-dom.js';

test('sidebar title management targets the saved UUID with duplicate names and confirms an inline rename', async () => {
  const id = '00000000-0000-0000-0000-000000000001', other = '00000000-0000-0000-0000-000000000002';
  const row = (key: string) => `<div data-testid="conversation-row-sidebar" data-cascade-id="${key}"><a href="/c/${key}" aria-label="Same title"></a><button aria-haspopup="menu" data-testid="conversation-kebab" aria-controls="menu-${key}"></button></div>`;
  const dom = new JSDOM(`<body class="theme-standalone"><div class="agy-shell">${row(id)}${row(other)}</div><div role="menu" data-closed></div></body>`, { url:`https://localhost/c/${other}`,runScripts:'outside-only' });
  try {
    const doc = dom.window.document;
    const [target,peer] = doc.querySelectorAll('[data-cascade-id]');
    const trigger = target.querySelector('button')!;
    let nameToSave = '', commits = 0;
    trigger.addEventListener('click',()=>{
      trigger.setAttribute('aria-expanded','true');
      const menu = doc.createElement('div');
      menu.id = `menu-${id}`;
      menu.setAttribute('role','menu');
      menu.innerHTML = '<button role="menuitem" data-testid="conversation-rename-menu-item">Rename</button>';
      doc.body.append(menu);
      menu.querySelector('button')!.addEventListener('click',()=>{
        menu.remove(); trigger.setAttribute('aria-expanded','false');
        const input = doc.createElement('input');
        input.dataset.testid = 'inline-edit-input'; input.setAttribute('aria-label','Edit title'); input.value = 'Same title';
        target.append(input); input.focus();
        input.addEventListener('input',()=>queueMicrotask(()=>{nameToSave = input.value;}));
        input.addEventListener('keydown',event=>{
          if (event.key === 'Enter') { target.querySelector('a')!.setAttribute('aria-label',nameToSave); commits++; input.remove(); }
        });
      });
    });
    peer.querySelector('button')!.addEventListener('click',()=>assert.fail('Wrong conversation'));
    const evaluate = (step: Parameters<typeof renameConversationExpression>[0]) => dom.window.eval(renameConversationExpression(step,`id:${id}`,'新的 “名称”'));
    assert.equal(evaluate('menu'),'opened');
    assert.equal(evaluate('edit'),true);
    assert.equal(await evaluate('submit'),true);
    assert.equal(evaluate('confirm'),true);
    evaluate('cleanup');
    assert.equal(commits,1);
    const titles = dom.window.eval(conversationTitlesExpression([`id:${id}`,`id:${other}`]));
    assert.deepEqual(JSON.parse(JSON.stringify(titles)),[[`id:${id}`,'新的 “名称”'],[`id:${other}`,'Same title']]);
    assert.equal(dom.window.location.pathname,`/c/${other}`);
  } finally { dom.window.close(); }
});
