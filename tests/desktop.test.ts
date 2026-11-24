import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { WebSocketServer } from 'ws';
import { DesktopBridge, currentTurn } from '../src/desktop.js';
import { formatReply, replySpans } from '../src/reply-math.js';
import { structuredReplySource } from '../src/desktop-replies.js';
import { actionExpression, snapshotExpression, type DomSnapshot } from '../src/desktop-dom.js';
import type { DesktopBinding } from '../src/types.js';

function html() {
  return `<section class="antigravity-agent-side-panel" data-conversation-id="conversation-a">
    <header data-conversation-title="Existing conversation">Existing conversation</header>
    <div data-message-author-role="user" data-message-id="old-user">Earlier question</div>
    <div data-message-author-role="assistant" data-message-id="old-assistant">Old answer</div>
    <div role="combobox" contenteditable="true" aria-label="Message input" tabindex="0"></div>
    <button aria-label="Send message">Send</button>
  </section>`;
}
function documentFixture(source = html()) {
  return new JSDOM(source, { url: 'https://127.0.0.1/c/conversation-a', runScripts: 'outside-only' });
}
function inspect(dom: JSDOM): DomSnapshot { return dom.window.eval(snapshotExpression()); }
const appId = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
function appHtml() {
  // Anonymised structural fixture from the observed standalone App; no user history is copied.
  return `<body class="theme-standalone"><div class="agy-shell"><nav>
    <div data-testid="conversation-row-sidebar" data-cascade-id="${appId}" data-selected="true"><a aria-label="Fixture conversation"></a></div>
    </nav><div data-main-content-body="true"><div data-testid="conversation-view" data-cascade-id="${appId}">
      <nav data-testid="conversation-navigator" data-turn-count="1"></nav>
      <div class="fixture-turn"><div data-testid="user-message"><h5>You said</h5><div data-testid="user-message-content"><div class="whitespace-pre-wrap">Earlier question</div></div><div data-testid="user-message-actions">2d ago</div></div>
      <div data-testid="agent-response"><h6>Agent said</h6><div data-step-list="true"><div data-step-rows="true"><div data-markdown-root>Hidden tool history</div></div><div><div data-markdown-root><style>.x{color:red}</style><p>Old answer</p><p>Second paragraph</p></div></div></div><div data-testid="turn-cards-container">Artifact card</div></div>
      <div><div data-testid="cascade-system-message-toolbar"><button aria-label="Good response">Good</button></div></div></div>
      <div data-testid="agent-input-box"><div role="combobox" contenteditable="true" data-lexical-editor="true" aria-label="Message input" tabindex="0"></div><button data-testid="send-button" aria-label="Send message">Send</button></div>
    </div></div></div></body>`;
}

test('standalone DOM substitutes one TeX annotation per rendered formula and keeps code literal', () => {
  const dom = new JSDOM(appHtml(), {url:'https://127.0.0.1/c/'+appId,runScripts:'outside-only'});
  try {
    const publicBody = dom.window.document.querySelector('[data-testid="agent-response"] [data-step-list] > div:last-child [data-markdown-root]')!;
    publicBody.innerHTML = String.raw`<p>前文</p><span class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>accessibility copy</mi></mrow><annotation encoding="application/x-tex">\frac{1}{2}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">visual copy</span></span></span><p>后文 <code>$x$</code></p>`;
    const reply = inspect(dom).messages.at(-1)!;
    assert.ok(reply.hasMath);
    assert.equal(reply.text.match(/\\frac/g)?.length,1);
    assert.match(reply.text,/前文[\s\S]*\\\[\\frac\{1\}\{2\}\\\][\s\S]*后文/);
    assert.doesNotMatch(reply.text,/accessibility copy|visual copy|Hidden tool/);
    assert.match(reply.text,/` \$x\$ `/);
  } finally { dom.window.close(); }
});

test('DOM extractor excludes user echo, historical tools, and feedback from assistant content', () => {
  const dom = documentFixture();
  const answer = dom.window.document.querySelector('[data-message-id="old-assistant"]')!;
  answer.innerHTML = 'Useful answer<details>Internal tool log</details><button>Good</button><span data-tool-result>Secret tool result</span>';
  const snapshot = inspect(dom);
  assert.equal(snapshot.supported, true);
  assert.equal(snapshot.messages[1].text, 'Useful answer');
  assert.equal(snapshot.conversationKey, 'id:conversation-a');
  assert.equal(snapshot.ready, true);
  dom.window.close();
});

test('public closed disclosures include their bodies and nested checklist states, while tool folds stay private', async () => {
  const dom = new JSDOM(appHtml(), {url:'https://127.0.0.1/c/'+appId,runScripts:'outside-only'});
  try {
    const doc = dom.window.document;
    const publicBody = doc.querySelector('[data-step-list] > div:last-child [data-markdown-root]')!;
    doc.querySelector('[data-step-rows]')!.innerHTML = '<details open><summary>内部步骤</summary><div data-markdown-root>工具输出</div></details>';
    publicBody.innerHTML = '<p>结果</p><details><summary>判断依据</summary><div>条件 A</div><div>条件 B</div>'+
      '<details><summary>核对项</summary><ol start="3"><li><input type="checkbox">编译<ul><li><button role="checkbox" aria-checked="mixed"><svg></svg></button>同步</li></ul></li>'+
      '<li><input type="checkbox" checked>发布</li></ol></details><div data-thinking><details><summary>内部思考</summary>私有内容</details></div>'+
      '<div data-tool-result>工具日志</div></details><p>结束</p>';
    const boxes = publicBody.querySelectorAll('input');
    boxes[0].checked=true; boxes[1].checked=false; // Live state can differ from the initial HTML.
    const snapshot = inspect(dom);
    const message = snapshot.messages.at(-1)!;
    assert.equal(snapshot.messages.length,2);
    assert.match(message.text,/结果\s+【判断依据】\s+条件 A\s+条件 B\s+【核对项】\s+3\. ☑ 编译\n  ◩ 同步\s+4\. ☐ 发布\s+结束/);
    assert.doesNotMatch(message.text,/私有|内部|工具|<details>/);
    assert.equal(message.text.split('【判断依据】').length,2);
    assert.equal(publicBody.querySelectorAll('details[open]').length,0);
    assert.deepEqual(await formatReply(message.text,true),[{text:message.text.replace(/\n{3,}/g,'\n\n')}]);
  } finally { dom.window.close(); }
});

test('a labelled legacy reply fold and an unlabelled public Markdown fold are readable in QQ', () => {
  const dom=documentFixture();
  try {
    const answer=dom.window.document.querySelector('[data-message-id="old-assistant"]')!;
    answer.innerHTML='<p>结果</p><details><summary>判断依据</summary><p>条件 A</p></details>'+
      '<div data-markdown-root><details>附加条件</details></div><details>Internal tool log</details>';
    const text=inspect(dom).messages[1].text;
    assert.match(text,/结果\s+【判断依据】\s+条件 A\s+【详细说明】\s+附加条件/);
    assert.doesNotMatch(text,/Internal/);
  } finally { dom.window.close(); }
});

test('public Mermaid previews recover the matching turn and keep visible labels on a mismatch', () => {
  const dom = documentFixture();
  try {
    const answer = dom.window.document.querySelector('[data-message-id="old-assistant"]')!;
    answer.innerHTML = '<p>结果</p><div class="mermaid-container"><svg id="mermaid-one"><text>输入</text><text>输出</text></svg></div>'+
      '<div data-tool-result><svg id="mermaid-private"><text>工具内部</text></svg></div>'+
      '<pre><code class="mermaid"><span class="line">graph LR</span><span class="line">C-->D</span></code></pre><p>结束</p>';
    const reply = inspect(dom).messages[1];
    assert.equal(reply.mermaidPreviews?.join('\n'),'【Mermaid 图】输入 · 输出');
    assert.doesNotMatch(reply.text,/工具内部/);
    const diagram = '~~~mermaid\ngraph LR\nC-->D\n~~~';
    assert.match(reply.text,/mermaid\ngraph LR\nC-->D/);
    const source = '结果\n~~~mermaid\ngraph LR\nA[输入]-->B[输出]\n~~~\n'+diagram+'\n结束';
    const run = {turn:3,prompt:'画图',ended:true,replies:[{id:'reply',text:source,done:true}]};
    const recover = (data:typeof run) => structuredReplySource(data,3,'画图',1,reply.text,reply.text,reply.mermaidPreviews);
    assert.equal(recover(run),source);
    assert.equal(recover({...run,turn:2}),reply.text);
    assert.equal(recover({...run,replies:[{...run.replies[0],done:false}]}),reply.text);
    assert.equal(recover({...run,replies:[{...run.replies[0],text:source.replace('~~~mermaid','~~~js')}]}),reply.text);
    assert.equal(recover({...run,replies:[{...run.replies[0],text:source.replace('C-->D','C-->E')}]}),reply.text);
    answer.innerHTML = '<div data-mermaid-source="graph LR; A-->B"><svg id="mermaid-one"><text>重复预览</text></svg></div>';
    const direct = inspect(dom).messages[1];
    assert.equal(direct.mermaidPreviews,undefined);
    assert.doesNotMatch(direct.text,/重复预览/);
    assert.match(direct.text,/mermaid\ngraph LR; A-->B/);
  } finally { dom.window.close(); }
});

test('desktop tables preserve cell boundaries and publish the verified table or its visible fallback', async () => {
  const dom = documentFixture();
  try {
    const answer = dom.window.document.querySelector('[data-message-id="old-assistant"]')!;
    answer.innerHTML = '<p>前文</p><table><thead><tr><th>算法</th><th align="center">复杂度</th></tr></thead>'+
      '<tbody><tr><td>A|B<br>**字面量**</td><td><span class="katex" data-tex="n^2">visual copy</span></td></tr>'+
      '<tr><td><code>$foo$</code></td><td></td></tr></tbody></table><p>后文</p>';
    const reply = inspect(dom).messages[1].text;
    const [span] = replySpans(reply);
    assert.ok('table' in span);
    assert.deepEqual(span.table.rows,[[['算法'],['复杂度']],[['A|B\n**字面量**'],[{tex:'n^2'}]],[['$foo$'],[]]]);
    const raw = '前文\n\n算法 | 复杂度\n-- | :-:\nA\\|B<br>\\*\\*字面量\\*\\* | $n^2$\n' +
      '`$foo$` | \n\n后文';
    const run = {turn:0,prompt:'test',ended:true,replies:[{id:'reply',text:raw,done:true}]};
    assert.equal(structuredReplySource(run,0,'test',1,reply),raw);
    assert.equal(structuredReplySource({...run,replies:[{...run.replies[0],text:raw.replace('算法','另一列')}]},0,'test',1,reply),reply);
    const parts = await formatReply(reply,true);
    assert.equal(parts.length,3);
    assert.ok('png' in parts[1]);
    assert.ok('text' in parts[0] && parts[0].text.trim()==='前文');
    assert.ok('text' in parts[2] && parts[2].text.trim()==='后文');
  } finally { dom.window.close(); }
});

test('rendered desktop lists and links preserve bullets, numbers, targets and literal asterisks', () => {
  const dom = documentFixture();
  try {
    const answer = dom.window.document.querySelector('[data-message-id="old-assistant"]')!;
    answer.innerHTML = '<ul><li><strong>复杂度</strong> O(1)</li><li>**字面量**</li></ul>' +
      '<ol start="5"><li><a href="https://example.org/test">参考</a></li></ol>';
    assert.equal(inspect(dom).messages[1].text, '• 复杂度 O(1)\n• **字面量**\n5. 参考（https://example.org/test）');
  } finally { dom.window.close(); }
});

test('HTML layout indentation does not introduce blank lines, detached numbering or fake code in nested lists', async()=>{
  const dom=documentFixture();
  try {
    dom.window.document.querySelector('[data-message-id="old-assistant"]')!.innerHTML=`<p>语法说明</p>
      <ol>
        <li>
          <p><strong>名词作宾补</strong>（身份）</p>
          <ul>
            <li><p>We elected him monitor.</p></li>
            <li><p>They named the baby Tom.</p></li>
          </ul>
        </li>
        <li>
          <p>形容词作宾补</p>
          <ul><li><p>The news made me happy.</p></li></ul>
        </li>
      </ol><p>结尾</p>`;
    const reply=inspect(dom).messages[1].text;
    assert.match(reply,/1\. 名词作宾补（身份）/);assert.match(reply,/2\. 形容词作宾补/);
    const {formatReply}=await import('../src/reply-math.js'),parts=await formatReply(reply,true);
    assert.ok(parts.every(part=>'text' in part));const output=parts.map(part=>'text' in part?part.text:'').join('');
    assert.match(output,/  • We elected him monitor\./);assert.ok(!/\n(?:[ \t]*\n){2,}/.test(output));
  }finally{dom.window.close();}
});

test('HTML whitespace cleanup preserves inline separation, code blank lines, TeX comments and Mermaid source',()=>{
  const dom=documentFixture();
  try {
    const tex='a% keep this newline\n+b',diagram='flowchart TD\n  A --> B\n  B --> C';
    dom.window.document.querySelector('[data-message-id="old-assistant"]')!.innerHTML='<p><strong>Hello</strong>\n  <em>world</em></p><pre><code>def f():\n\n\n    return 1\n</code></pre>'+
      '<span class="katex"><annotation encoding="application/x-tex">'+tex+'</annotation></span><div class="mermaid">'+diagram+'</div><p>结束</p>';
    const reply=inspect(dom).messages[1].text;assert.match(reply,/Hello world/);
    const code=replySpans(reply,true).find(span=>'code' in span);assert.ok(code&&'code' in code);assert.equal(code.code,'def f():\n\n\n    return 1');
    const math=replySpans(reply,true).find(span=>'tex' in span);assert.ok(math&&'tex' in math);assert.equal(math.tex,tex);
    const mermaid=replySpans(reply,true).find(span=>'code' in span&&span.language==='mermaid');assert.ok(mermaid&&'code' in mermaid);assert.equal(mermaid.code,diagram);
  }finally{dom.window.close();}
});

test('merged desktop tables retain both span axes, row groups, math and code through QQ delivery', async () => {
  const dom = documentFixture();
  try {
    const table = '<table><thead><tr><th rowspan="2">类别</th><th colspan="2">详情</th></tr>'+
      '<tr><th>名称</th><th>数量</th></tr></thead><tbody><tr><td rowspan="0">输出</td><td>文字</td>'+
      '<td><span class="katex" data-tex="n^2">visual copy</span></td></tr><tr><td>图片</td><td><code>$x$</code></td></tr></tbody>'+
      '<tbody><tr><td>其他</td><td colspan="2">结束</td></tr></tbody></table>';
    dom.window.document.querySelector('[data-message-id="old-assistant"]')!.innerHTML = '<p>开始</p>'+table+'<p>完成</p>';
    const visible = inspect(dom).messages[1].text;
    const [s] = replySpans(visible);
    assert.ok('table' in s);
    assert.equal(s.table.headerRows,2);
    assert.deepEqual(s.table.rows,[[['类别'],['详情'],[]],[[],['名称'],['数量']],
      [['输出'],['文字'],[{tex:'n^2'}]],[[],['图片'],['$x$']],[['其他'],['结束'],[]]]);
    assert.deepEqual(s.table.merges?.map(m=>[m.row,m.col,m.rowSpan,m.colSpan]),[[0,0,2,1],[0,1,1,2],[2,0,2,1],[4,1,1,2]]);
    const raw = table.replace(/<span class="katex".*?<\/span>/,'$n^2$');
    const run = {turn:0,prompt:'表',ended:true,replies:[{id:'r',text:raw,done:true}]};
    assert.equal(structuredReplySource(run,0,'表',1,visible),raw);
    for (const [text,desktop] of [[visible,true],['开始\n\n'+raw+'\n\n完成',false]] as const) {
      const parts = await formatReply(text,desktop);
      assert.equal(parts.length,3);
      assert.ok('png' in parts[1] && parts[1].png.readUInt32BE(20)>200);
      assert.ok('text' in parts[0] && parts[0].text.trim()==='开始');
      assert.ok('text' in parts[2] && parts[2].text.trim()==='完成');
    }
  } finally { dom.window.close(); }
});

test('desktop code extraction preserves source lines and whitespace and drops the copy toolbar', () => {
  const dom = documentFixture();
  try {
    const answer = dom.window.document.querySelector('[data-message-id="old-assistant"]')!;
    answer.innerHTML = '<p>例子</p><pre><div data-code-header>python<button>Copy</button></div><div class="code-line">if a &lt; b:</div><div class="code-line">    print("```")</div></pre><pre><code class="language-js">x();<br>  y();</code></pre>';
    const value = inspect(dom).messages[1].text;
    assert.match(value,/````python\nif a < b:\n    print\("```"\)\n````/);
    assert.match(value,/```js\nx\(\);\n  y\(\);\n```/);
    assert.doesNotMatch(value,/Copy/);
  } finally { dom.window.close(); }
});

test('native question card marks the desktop waiting and prevents ordinary composer submission',()=>{
  const dom=new JSDOM(appHtml(),{url:`https://127.0.0.1/c/${appId}`,runScripts:'outside-only'});
  try{
    dom.window.document.querySelector('[data-testid="agent-input-box"]')!.insertAdjacentHTML('beforebegin',
      '<div><div data-testid="ask-question-header-text">Choose an option</div><label data-testid="ask-question-option"><input type="radio">A</label><textarea data-testid="ask-question-writein"></textarea><button>Skip</button><button>Submit</button></div>');
    const snapshot=inspect(dom);assert.equal(snapshot.supported,true);assert.equal(snapshot.question,true);assert.equal(snapshot.waiting,true);assert.equal(snapshot.ready,false);assert.equal(snapshot.submitReady,false);
  }finally{dom.window.close();}
});

test('fallback identity survives appended messages but changes on title, anchor, or panel replacement', () => {
  const dom = documentFixture();
  const panel = dom.window.document.querySelector('section')!;
  panel.removeAttribute('data-conversation-id');
  const first = inspect(dom);
  panel.insertAdjacentHTML('beforeend', '<div data-message-role="assistant">A new message</div>');
  assert.equal(inspect(dom).conversationKey, first.conversationKey);
  panel.querySelector('[data-conversation-title]')!.setAttribute('data-conversation-title', 'Other conversation');
  const renamed = inspect(dom);
  assert.notEqual(renamed.conversationKey, first.conversationKey);
  panel.querySelector('[data-message-id="old-user"]')!.replaceWith(panel.querySelector('[data-message-id="old-user"]')!.cloneNode(true));
  assert.notEqual(inspect(dom).conversationKey, renamed.conversationKey);
  dom.window.close();
});

test('unknown layouts and multiple visible composer inputs fail closed', () => {
  const unknown = documentFixture('<main><textarea></textarea><p>hello</p></main>');
  assert.equal(inspect(unknown).supported, false);
  const duplicate = documentFixture();
  duplicate.window.document.querySelector('section')!.insertAdjacentHTML('beforeend', '<div contenteditable="true" role="textbox"></div>');
  assert.equal(inspect(duplicate).supported, false);
  unknown.window.close(); duplicate.window.close();
});

test('observed standalone App shell refuses the homepage and unrecognised conversation message layout', () => {
  const source = `<body class="theme-standalone"><div class="agy-shell"><nav>
    <div data-testid="conversation-row-sidebar" data-cascade-id="1f81a8c4-3690-4143-8346-2c58f00c9d48" data-selected="true"><a aria-label="Casual Greeting"></a></div>
    </nav><div data-main-content-body="true"><div data-testid="conversation-view" data-cascade-id="1f81a8c4-3690-4143-8346-2c58f00c9d48"><div data-testid="agent-input-box"><div data-lexical-editor="true" role="combobox" contenteditable="true" aria-label="Message input"></div><button data-testid="send-button" aria-label="Send message"></button></div></div></div></div></body>`;
  const home = new JSDOM(source, { url: 'https://127.0.0.1:62244/', runScripts: 'outside-only' });
  assert.equal(inspect(home).supported, false);
  assert.match(inspect(home).reason!, /首页/);
  home.reconfigure({ url: 'https://127.0.0.1:62244/c/1f81a8c4-3690-4143-8346-2c58f00c9d48' });
  assert.equal(inspect(home).supported, false);
  assert.match(inspect(home).reason!, /现有会话消息/);
  home.window.close();
});

test('standalone App uses the route and active view ID, stable turn keys and response-only markdown', () => {
  const dom = new JSDOM(appHtml(), { url: `https://127.0.0.1:62244/c/${appId}?project=outside-of-project`, runScripts: 'outside-only' });
  const snapshot = inspect(dom);
  assert.equal(snapshot.supported, true);
  assert.equal(snapshot.conversationKey, `id:${appId}`);
  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.messages[0].text, 'Earlier question');
  assert.equal(snapshot.messages[1].text, 'Old answer\nSecond paragraph');
  assert.equal(snapshot.ready, true);
  const view = dom.window.document.querySelector('[data-testid="conversation-view"]')!;
  view.innerHTML = view.innerHTML; // React may remount message elements while preserving the conversation.
  assert.deepEqual(inspect(dom).messages.map(item => item.key), snapshot.messages.map(item => item.key));
  view.setAttribute('data-cascade-id', 'cccccccc-1111-2222-3333-bbbbbbbbbbbb');
  assert.equal(inspect(dom).supported, false);
  dom.window.close();
});

test('standalone App does not declare final output until the matching turn toolbar exists', () => {
  const dom = new JSDOM(appHtml(), { url: `https://127.0.0.1/c/${appId}`, runScripts: 'outside-only' });
  dom.window.document.querySelector('[data-testid="cascade-system-message-toolbar"]')!.remove();
  assert.equal(inspect(dom).ready, false);
  dom.window.close();
});

test('single-turn App supports the observed history sentinel and blank voice composer without clicking voice', () => {
  const dom = new JSDOM(appHtml(), { url: `https://127.0.0.1/c/${appId}`, runScripts: 'outside-only' });
  const document = dom.window.document;
  document.querySelector('[data-testid="conversation-navigator"]')!.remove();
  document.querySelector('[data-testid="conversation-view"]')!.insertAdjacentHTML('afterbegin', '<button aria-disabled="true" aria-label="No more older messages, showing 7 of 7">No more older messages</button>');
  const composerButton = document.querySelector('[data-testid="send-button"]')!;
  composerButton.setAttribute('data-testid', 'voice-start-button'); composerButton.setAttribute('aria-label', 'Start Voice mode'); composerButton.textContent = '';
  let clicks = 0; composerButton.addEventListener('click', () => { clicks++; });
  const snapshot = inspect(dom);
  assert.equal(snapshot.supported, true); assert.equal(snapshot.ready, true); assert.equal(snapshot.submitReady, false);
  assert.equal(snapshot.messages[0].key, `user:app:${appId}:turn:0`);
  assert.throws(() => dom.window.eval(actionExpression('submit', snapshot.conversationKey)), /发送按钮不可用/);
  assert.equal(clicks, 0);
  document.querySelector('[contenteditable]')!.textContent = 'A staged prompt';
  composerButton.setAttribute('data-testid', 'send-button'); composerButton.setAttribute('aria-label', 'Send message');
  assert.equal(inspect(dom).submitReady, true);
  dom.window.eval(actionExpression('submit', snapshot.conversationKey, 'A staged prompt'));
  assert.equal(clicks, 1);
  document.querySelector('[data-testid="cascade-system-message-toolbar"]')!.remove();
  assert.equal(inspect(dom).ready, false);
  dom.window.close();
});

test('without a turn navigator, partially loaded history does not invent a turn offset', () => {
  const dom = new JSDOM(appHtml(), { url: `https://127.0.0.1/c/${appId}`, runScripts: 'outside-only' });
  dom.window.document.querySelector('[data-testid="conversation-navigator"]')!.remove();
  dom.window.document.querySelector('[data-testid="conversation-view"]')!.insertAdjacentHTML('afterbegin', '<button aria-disabled="true" aria-label="No more older messages, showing 7 of 15">Load history</button>');
  assert.equal(inspect(dom).supported, false);
  dom.window.close();
});

test('currentTurn requires a new matching user message and refuses interleaved human messages', () => {
  const baseline = [{ role: 'user' as const, key: 'old-u', text: 'repeat' }, { role: 'assistant' as const, key: 'old-a', text: 'old reply' }];
  assert.equal(currentTurn(baseline, baseline, 'repeat').accepted, false);
  const remountedHistory = baseline.map(item => ({ ...item, key: `remount-${item.key}` }));
  assert.equal(currentTurn(baseline, remountedHistory, 'repeat').accepted, false);
  const own = { role: 'user' as const, key: 'new-u', text: 'repeat' };
  const reply = { role: 'assistant' as const, key: 'new-a', text: 'new reply' };
  assert.equal(currentTurn(baseline, [...baseline, own, reply], 'repeat').text, 'new reply');
  assert.ok(currentTurn(baseline, [...baseline, own, { role: 'user', key: 'other-u', text: 'different request' }, reply], 'repeat').conflict);
});

async function fakeDesktop(mode: 'complete' | 'wait' | 'disconnect' | 'switch' | 'never' = 'complete', schema: 'ide' | 'app' = 'ide') {
  const dom = schema === 'ide' ? documentFixture() : new JSDOM(appHtml(), { url: `https://127.0.0.1/c/${appId}`, runScripts: 'outside-only' });
  const document = dom.window.document;
  const panel = document.querySelector('section, [data-testid="conversation-view"]')!;
  const input = panel.querySelector('[contenteditable]') as HTMLElement;
  const send = panel.querySelector('[aria-label="Send message"]')!;
  let sends = 0;
  const timers: NodeJS.Timeout[] = [];
  const later = (callback: () => void, ms: number) => timers.push(setTimeout(callback, ms));
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify([
      { id: 'target-1', type: 'page', title: 'Antigravity', url: 'https://127.0.0.1/c/conversation-a', webSocketDebuggerUrl: `${endpoint.replace('http:', 'ws:')}/devtools/page/target-1` },
      { id: 'splash', type: 'page', title: 'A splash page', url: 'data:text/html,<body>splash</body>', webSocketDebuggerUrl: `${endpoint.replace('http:', 'ws:')}/devtools/page/splash` },
      { id: 'devtools', type: 'page', title: 'Developer Tools', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: `${endpoint.replace('http:', 'ws:')}/devtools/page/devtools` },
    ]));
  });
  const sockets = new WebSocketServer({ server });
  const finish = () => {
    if (schema === 'app') {
      panel.querySelector('.fixture-new-turn')!.insertAdjacentHTML('beforeend', '<div data-testid="agent-response"><div data-step-list="true"><div data-markdown-root><p>This is the final answer.</p></div></div></div><div><div data-testid="cascade-system-message-toolbar"><button aria-label="Good response">Good</button></div></div>');
    } else {
      panel.insertBefore(Object.assign(document.createElement('div'), { textContent: 'This is the final answer.' }), input);
      const reply = input.previousElementSibling!;
      reply.setAttribute('data-message-author-role', 'assistant'); reply.setAttribute('data-message-id', 'new-answer');
    }
    send.setAttribute('aria-label', 'Send message'); send.textContent = 'Send';
  };
  send.addEventListener('click', () => {
    if (send.getAttribute('aria-label') !== 'Send message') return;
    sends++;
    const user = document.createElement('div');
    if (schema === 'app') {
      user.className = 'fixture-new-turn';
      user.innerHTML = '<div data-testid="user-message"><div data-testid="user-message-content"><div class="whitespace-pre-wrap"></div></div></div>';
      user.querySelector('.whitespace-pre-wrap')!.textContent = input.textContent;
      panel.insertBefore(user, input.parentElement);
      panel.querySelector('[data-testid="conversation-navigator"]')!.setAttribute('data-turn-count', String(sends + 1));
    } else {
      user.textContent = input.textContent;
      user.setAttribute('data-message-author-role', 'user'); user.setAttribute('data-message-id', `new-user-${sends}`);
      panel.insertBefore(user, input);
    }
    input.textContent = '';
    send.setAttribute('aria-label', 'Stop generating'); send.textContent = 'Stop generating';
    if (mode === 'disconnect') later(() => sockets.clients.forEach(socket => socket.terminate()), 10);
    else if (mode === 'switch') later(() => panel.setAttribute('data-conversation-id', 'conversation-b'), 10);
    else if (mode === 'complete') later(finish, 50);
    else if (mode === 'wait') {
      later(() => {
        const dialog = document.createElement('div'); dialog.id = 'approval'; dialog.setAttribute('data-state', 'waiting-for-approval');
        dialog.innerHTML = '<button>Allow once</button><button>Deny</button>'; panel.appendChild(dialog);
      }, 25);
      later(() => { document.getElementById('approval')!.remove(); finish(); }, 150);
    }
  });
  sockets.on('connection', socket => socket.on('message', raw => {
    const request = JSON.parse(raw.toString());
    let result: any = {};
    try {
      if (request.method === 'Runtime.enable') {
        socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, auxData: { isDefault: true } } } }));
        socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 2, auxData: { isDefault: false } } } }));
      } else if (request.method === 'Runtime.evaluate') {
        result = { result: { value: dom.window.eval(request.params.expression) } };
      } else if (request.method === 'Input.insertText') input.textContent = request.params.text;
    } catch (error) { result = { exceptionDetails: { text: String(error) } }; }
    socket.send(JSON.stringify({ id: request.id, result }));
  }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const bridge = new DesktopBridge({ pollMs: 30, timeoutMs: 3000 });
  const snapshot = await bridge.snapshot({ endpoint, targetId: 'target-1' });
  const binding: DesktopBinding = { endpoint, targetId: snapshot.targetId, targetTitle: snapshot.targetTitle,
    conversationKey: snapshot.conversationKey, conversationTitle: snapshot.conversationTitle };
  return { bridge, binding, dom, get sends() { return sends; }, async close() {
    timers.forEach(clearTimeout); await bridge.close(); sockets.clients.forEach(socket => socket.terminate());
    sockets.close(); server.close(); await once(server, 'close'); dom.window.close();
  } };
}

test('CDP end-to-end sends once and returns only the new completed assistant response', async () => {
  const app = await fakeDesktop();
  try {
    const result = await app.bridge.run(app.binding, 'Please respond');
    assert.deepEqual(result, { text: 'This is the final answer.', status: 'completed' });
    assert.equal(app.sends, 1);
  } finally { await app.close(); }
});

test('discovery excludes splash data URLs and DevTools windows', async () => {
  const app = await fakeDesktop();
  try {
    const targets = await app.bridge.discover([app.binding.endpoint]);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].id, app.binding.targetId);
  } finally { await app.close(); }
});

test('standalone App CDP end-to-end sends to the existing UUID and returns only the new turn', async () => {
  const app = await fakeDesktop('complete', 'app');
  try {
    const result = await app.bridge.run(app.binding, 'Please respond');
    assert.deepEqual(result, { text: 'This is the final answer.', status: 'completed' });
    assert.equal(app.binding.conversationKey, `id:${appId}`);
    assert.equal(app.sends, 1);
  } finally { await app.close(); }
});

test('waiting approval preserves the same turn and resumes observation without resending', async () => {
  const app = await fakeDesktop('wait');
  try {
    const states: string[] = [];
    const result = await app.bridge.run(app.binding, 'Please respond', { onState: state => { states.push(state); } });
    assert.equal(result.status, 'completed');
    assert.deepEqual(states, ['running', 'waiting', 'running']);
    assert.equal(app.sends, 1);
  } finally { await app.close(); }
});

test('disconnect after submission is uncertain and never retries the input', async () => {
  const app = await fakeDesktop('disconnect');
  try {
    const result = await app.bridge.run(app.binding, 'Please respond');
    assert.equal(result.status, 'uncertain'); assert.equal(app.sends, 1);
    assert.equal(result.text, '');
  } finally { await app.close(); }
});

test('conversation switch during a run is uncertain, never returns another conversation output', async () => {
  const app = await fakeDesktop('switch');
  try {
    const result = await app.bridge.run(app.binding, 'Please respond');
    assert.equal(result.status, 'uncertain'); assert.equal(result.text, ''); assert.equal(app.sends, 1);
  } finally { await app.close(); }
});

test('nonempty local draft refuses submission and preserves the existing draft', async () => {
  const app = await fakeDesktop();
  try {
    app.dom.window.document.querySelector('[contenteditable]')!.textContent = 'Local unsent work';
    const result = await app.bridge.run(app.binding, 'QQ message');
    assert.equal(result.status, 'failed'); assert.equal(app.sends, 0);
    assert.equal(app.dom.window.document.querySelector('[contenteditable]')!.textContent, 'Local unsent work');
  } finally { await app.close(); }
});

test('stop resolves only after the desktop visibly acknowledges cancellation', async () => {
  const app = await fakeDesktop('never');
  try {
    const button = app.dom.window.document.querySelector('button')!;
    button.setAttribute('aria-label', 'Stop generating'); button.textContent = 'Stop generating';
    button.addEventListener('click', () => setTimeout(() => {
      button.setAttribute('aria-label', 'Send message'); button.textContent = 'Send';
    }, 100));
    const started = Date.now();
    await app.bridge.stop(app.binding);
    assert.ok(Date.now() - started >= 100);
    assert.equal((await app.bridge.snapshot(app.binding)).busy, false);
  } finally { await app.close(); }
});

test('stop fails if the desktop remains busy after the click', async () => {
  const app = await fakeDesktop('never');
  const shortBridge = new DesktopBridge({ pollMs: 25, timeoutMs: 200 });
  try {
    const button = app.dom.window.document.querySelector('button')!;
    button.setAttribute('aria-label', 'Stop generating'); button.textContent = 'Stop generating';
    await assert.rejects(shortBridge.stop(app.binding), /未能确认桌面任务已停止/);
    assert.equal((await app.bridge.snapshot(app.binding)).busy, true);
  } finally { await shortBridge.close(); await app.close(); }
});
