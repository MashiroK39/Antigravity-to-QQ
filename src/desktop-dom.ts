/**
 * DOM selector research adapted from LazyGravity (MIT), Copyright (c) 2026 LazyGravity Project.
 * https://github.com/tokyoweb3/LazyGravity (cdpService, responseMonitor, userMessageDetector).
 * This adapter deliberately fails closed for unrecognised layouts. Navigation uses exact UUIDs.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
export type DomSnapshot = {
  supported: boolean;
  reason?: string;
  conversationKey: string;
  conversationTitle: string;
  draft: string;
  rules?: string[];
  busy: boolean;
  waiting: boolean;
  question?: boolean;
  error?: string;
  ready: boolean;
  submitReady: boolean;
  attachments: { key: string; name: string; ready: boolean }[];
  untrackedAttachments: boolean;
  messages: import('./types.js').DesktopSnapshot['messages'];
};

/** Self-contained so it can also execute in a CDP execution context. */
export function inspectDesktopDom(allowHome = false): DomSnapshot {
  const unsupported = (reason: string): DomSnapshot => ({ supported: false, reason,
    conversationKey: '', conversationTitle: '', draft: '', busy: false, waiting: false,
    ready: false, submitReady: false, attachments: [], untrackedAttachments: false, messages: [] });
  const visible = (element: Element) => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' ||
          style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const text = (node: Element) => ((node as HTMLElement).innerText ?? node.textContent ?? '').replace(/\r/g, '').trim();
  const panels = Array.from(document.querySelectorAll('.antigravity-agent-side-panel')).filter(visible);
  // The homepage is accepted only by the explicit conversation-creation path.
  const appShell = document.body.classList.contains('theme-standalone') && !!document.querySelector('.agy-shell');
  let appConversationId: string | undefined;
  let appHome = false;
  let appTitle = '';
  if (!panels.length && appShell) {
    const route = /^\/c\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/?$/i.exec(location.pathname);
    if (!route) {
      if (!allowHome || location.pathname !== '/') return unsupported('当前是 Antigravity 首页；请手动打开已有聊天后绑定。');
      appHome = true; appTitle = '新会话';
      panels.push(...Array.from(document.querySelectorAll('.agy-home')).filter(node => visible(node) &&
        !!node.querySelector('[data-testid="agent-input-box"] [data-lexical-editor="true"][aria-label="Message input"]')));
    } else {
      appConversationId = route[1];
      const activeRow = Array.from(document.querySelectorAll('[data-testid="conversation-row-sidebar"][data-selected="true"]'))
        .find(row => row.getAttribute('data-cascade-id') === appConversationId);
      if (!activeRow) return unsupported('当前地址与侧栏选中会话不一致，请等待页面载入完成。');
      appTitle = activeRow.querySelector('a[aria-label]')?.getAttribute('aria-label') || '';
      panels.push(...Array.from(document.querySelectorAll('[data-testid="conversation-view"]')).filter(node =>
        visible(node) && node.getAttribute('data-cascade-id') === appConversationId &&
        !!node.querySelector('[data-testid="agent-input-box"] [data-lexical-editor="true"][aria-label="Message input"]')));
    }
  }
  // The standalone app must expose explicit role-bearing messages. A generic #root is not sufficient.
  if (!panels.length) panels.push(...Array.from(document.querySelectorAll('#conversation, #cascade'))
    .filter(node => visible(node) && !!node.querySelector('[data-message-author-role], [data-message-role]')));
  if (panels.length !== 1) return unsupported(panels.length ? '检测到多个聊天面板，无法安全选择。' : '当前页面不是已支持的 Antigravity 聊天布局。');
  const panel = panels[0];
  const inputs = Array.from(panel.querySelectorAll(
    '[contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"], textarea[aria-label="Message input"]',
  )).filter(node => visible(node) && !node.closest('.xterm, [role="dialog"]'));
  if (inputs.length !== 1) return unsupported('无法唯一定位当前会话的输入框。');
  const input = inputs[0];
  const inputClone = input.cloneNode(true) as Element;
  const rules=Array.from(input.querySelectorAll('[data-uri^="rule:"]')).map(n=>n.getAttribute('data-uri')!);
  inputClone.querySelectorAll('[data-uri^="rule:"]').forEach(n=>n.remove());
  // Native slash commands render as chips without a leading slash. Preserve
  // their command spelling for draft checks and current-turn attribution.
  inputClone.querySelectorAll('[data-uri^="slashCommand:"]').forEach(node=>{
    node.replaceWith(document.createTextNode('/'+node.getAttribute('data-uri')!.slice('slashCommand:'.length)));
  });
  const draft = input instanceof HTMLTextAreaElement ? input.value : text(inputClone);
  const rawTitle = panel.querySelector('[data-conversation-title], [data-testid="conversation-title"]')
    ?? panel.querySelector('div[class*="border-b"] div[class*="text-ellipsis"]');
  const title = appTitle || (rawTitle ? (rawTitle.getAttribute('data-conversation-title') || text(rawTitle)) : '');

  const roleSelector = '[data-message-author-role="user"], [data-message-role="user"], [data-message-author-role="assistant"], [data-message-role="assistant"]';
  const semantic = Array.from(panel.querySelectorAll(roleSelector));
  const legacy = Array.from(panel.querySelectorAll('.bg-input.p-2, .text-ide-message-block-bot-color'));
  const appMessages = appConversationId ? Array.from(panel.querySelectorAll('[data-testid="user-message"], [data-testid="agent-response"]')) : [];
  const candidates = appConversationId ? appMessages : semantic.length ? semantic : legacy;
  const nodes = candidates.filter(node => !candidates.some(other => other !== node && other.contains(node)) &&
    !node.closest('details, [role="dialog"], .notify-user-container, form'));
  if (!nodes.length && !appHome) return unsupported('没有可识别的现有会话消息；请在桌面打开已有聊天。');
  type State = { root: Element; anchor: Element; anchorText: string; title: string; token: string;
    sequence: number; keys: WeakMap<Element, string>; attachmentSources: WeakMap<Element, string> };
  const global = window as unknown as { __agyQqDomState?: State };
  const anchor = nodes[0] ?? panel;
  const firstText = appHome ? '' : text(anchor.querySelector('[data-testid="user-message-content"]') ?? anchor);
  let state = global.__agyQqDomState;
  if (!state || state.root !== panel || state.anchor !== anchor || state.anchorText !== firstText || state.title !== title) {
    state = { root: panel, anchor, anchorText: firstText, title,
      token: crypto.randomUUID(), sequence: 0, keys: new WeakMap(), attachmentSources: new WeakMap() };
    global.__agyQqDomState = state;
  }
  // Only read an ID from the active conversation container, never from history/sidebar entries.
  const identityRoot = panel.matches('[data-conversation-id], [data-chat-id]') ? panel
    : panel.querySelector(':scope > [data-conversation-id], :scope > [data-chat-id]');
  const observedId = appConversationId || identityRoot?.getAttribute('data-conversation-id') || identityRoot?.getAttribute('data-chat-id');
  const conversationKey = observedId ? `id:${observedId}` : `${appHome ? 'home' : 'dom'}:${state.token}`;
  if (!observedId && (!title || title === 'Agent')) return unsupported('此布局既无可观察会话 ID，也无可验证标题。');

  const messages: DomSnapshot['messages'] = [];
  const visibleUserCount = appMessages.filter(node => node.getAttribute('data-testid') === 'user-message').length;
  const navigator = panel.querySelector('[data-testid="conversation-navigator"]');
  let totalTurns = navigator ? Number(navigator.getAttribute('data-turn-count')) : Number.NaN;
  // The observed standalone App omits the turn navigator for a single-turn chat.
  // Count rendered user turns only when its explicit history sentinel confirms all messages are loaded.
  if (appConversationId && !navigator) {
    const historyComplete = Array.from(panel.querySelectorAll('button[aria-disabled="true"][aria-label]')).some(node => {
      const counts = /^No more older messages, showing (\d+) of (\d+)$/.exec(node.getAttribute('aria-label') || '');
      return !!counts && Number(counts[1]) > 0 && counts[1] === counts[2];
    });
    if (historyComplete) totalTurns = visibleUserCount;
  }
  if (appConversationId && (!Number.isInteger(totalTurns) || totalTurns < visibleUserCount || visibleUserCount === 0))
    return unsupported('会话轮次信息尚未载入，无法建立稳定消息边界。');
  let appTurn = totalTurns - visibleUserCount - 1;
  const privateContent = '[data-step-rows], [data-thinking], [data-tool-call], [data-tool-result], [data-testid="turn-cards-container"], [role="dialog"], .notify-user-container';
  for (const node of nodes) {
    const role = node.getAttribute('data-message-author-role') || node.getAttribute('data-message-role') ||
      (node.matches('.bg-input.p-2, [data-testid="user-message"]') ? 'user' : 'assistant');
    if (role !== 'user' && role !== 'assistant') continue;
    if (appConversationId && role === 'user') appTurn++;
    if (role === 'user' && !semantic.length && !node.querySelector('.whitespace-pre-wrap, [data-testid="user-message-content"]')) continue;
    const finalBodies = appConversationId && role === 'assistant' ? Array.from(node.querySelectorAll('[data-markdown-root]')).filter(body =>
      !body.closest(privateContent+', details') && !body.parentElement?.closest('[data-markdown-root]')) : [];
    // Step rows contain thought/tool progress. Only the rendered response outside those rows is relayed.
    if (appConversationId && role === 'assistant' && !finalBodies.length) continue;
    const userBody = role === 'user' ? node.querySelector('[data-testid="user-message-content"]') : null;
    const body = role === 'user' ? (userBody?.querySelector('[data-uri^="slashCommand:"]') ? userBody : node.querySelector('[data-testid="user-message-content"] .whitespace-pre-wrap, [data-testid="user-message-content"], .whitespace-pre-wrap')) ?? node
      : appConversationId ? finalBodies.at(-1)! : node;
    const clone = body.cloneNode(true) as Element;
    if (role === 'assistant' && finalBodies.length > 1) {
      clone.replaceChildren();
      for (const part of finalBodies) clone.append(part.cloneNode(true),document.createTextNode('\n\n'));
    }
    if (role === 'user') clone.querySelectorAll('[data-uri^="slashCommand:"]').forEach(node=>{
      node.replaceWith(document.createTextNode('/'+node.getAttribute('data-uri')!.slice('slashCommand:'.length)));
    });
    if(role==='user')clone.querySelectorAll('[data-uri^="rule:"]').forEach(n=>n.remove());
    clone.querySelectorAll(privateContent+', style, script, [class*="feedback"], footer').forEach(child => child.remove());
    if(role==='assistant') {
      // A detached clone exposes HTML formatting whitespace as textContent rather
      // than the browser's collapsed display text. Remove layout indentation before
      // inserting our own paragraph/list boundaries; literal code stays untouched.
      const walker=document.createTreeWalker(clone,4 /* SHOW_TEXT */),leaves:Node[]=[];
      for(let item=walker.nextNode();item;item=walker.nextNode())leaves.push(item);
      const block=(item:Node|null)=>item?.nodeType===1&&/^(?:P|DIV|UL|OL|LI|PRE|TABLE|THEAD|TBODY|TR|TD|TH|BLOCKQUOTE|H[1-6]|DETAILS|SUMMARY|BR|HR)$/.test(item.nodeName);
      for(const item of leaves) {
        if(item.parentElement?.closest('pre,code,.whitespace-pre-wrap,[style*="white-space"],.katex-display,.katex,mjx-container,math,svg,.mermaid,.mermaid-container,[data-mermaid-source],[data-testid="mermaid-diagram"],[data-language="mermaid" i]'))continue;
        const value=item.nodeValue??'';if(!/[\r\n]/.test(value))continue;
        item.nodeValue=value.trim()?value.replace(/[ \t]*\r?\n[ \t]*/g,' ')
          : !item.previousSibling||!item.nextSibling||block(item.previousSibling)||block(item.nextSibling)||item.parentElement?.matches('ul,ol')?'':' ';
      }
    }
    const taskItems = new Set<Element>();
    for (const fold of clone.querySelectorAll('details')) {
      const summary = fold.querySelector(':scope > summary');
      const publicBody = fold.closest('[data-markdown-root]');
      // Older panels also wrap internal logs in unlabelled details outside the reply Markdown.
      const labelledReply = fold.parentElement===clone && node.matches(roleSelector) && summary && !fold.querySelector('[data-markdown-root]');
      if (role !== 'assistant' || (!publicBody && !labelledReply)) {
        fold.remove(); continue;
      }
      if (summary) {
        if (!summary.textContent?.trim()) summary.append('详细说明');
        summary.prepend(document.createTextNode('【'));
        summary.append(document.createTextNode('】\n'));
        fold.prepend(summary);
      } else fold.prepend(document.createTextNode('【详细说明】\n'));
      fold.querySelectorAll(':scope > div').forEach(block=>block.append('\n'));
      fold.replaceWith(document.createTextNode('\n'),...fold.childNodes,document.createTextNode('\n'));
    }
    if (role === 'assistant') for (const box of clone.querySelectorAll('input[type="checkbox"], [role="checkbox"][aria-checked]')) {
      if (box.closest('pre, code')) continue;
      const item = box.closest('li');
      if (item) taskItems.add(item);
      const state = box instanceof HTMLInputElement ? (box.indeterminate?'mixed':String(box.checked)) : box.getAttribute('aria-checked');
      const mark = state === 'mixed' ? '◩' : state === 'true' ? '☑' : '☐';
      box.querySelectorAll('svg, [aria-hidden="true"]').forEach(icon=>icon.remove());
      if (!(item ?? box.parentElement)?.textContent?.trim() && box.hasAttribute('aria-label')) box.after(' '+box.getAttribute('aria-label'));
      const space = /^\s/.test(box.textContent || box.nextSibling?.textContent || '') ? '' : ' ';
      box.replaceWith(document.createTextNode(mark+space),...box.childNodes);
    }
    clone.querySelectorAll('button, [role="button"]').forEach(child=>child.remove());
    let hasMath = false;
    const mermaidPreviews:string[] = [];
    if (role === 'assistant') {
      const mathSelector = '.katex-display, .katex, mjx-container, math';
      const tables = Array.from(clone.querySelectorAll('table')).filter(table => !table.closest('pre,code'));
      const mergedTables = new Set(tables.filter(table => Array.from(table.rows).some(row =>
        Array.from(row.cells).some(cell => cell.colSpan !== 1 || cell.rowSpan !== 1))));
      // Cells are display text. Quote literal Markdown before inserting our own math/code delimiters.
      for (const table of tables) {
        if (mergedTables.has(table)) continue;
        const walker = document.createTreeWalker(table, 4 /* SHOW_TEXT */);
        for (let item = walker.nextNode(); item; item = walker.nextNode()) {
          if (!item.parentElement?.closest(mathSelector+', pre, code')) {
            item.nodeValue = (item.nodeValue ?? '').replace(/[&<>\\|*_~$`\[\]]/g,c=>'&#'+c.charCodeAt(0)+';');
          }
        }
      }
      for (const formula of clone.querySelectorAll(mathSelector)) {
        if (!clone.contains(formula) || formula.closest('code, pre')) continue;
        hasMath = true;
        const tex = formula.querySelector('annotation[encoding="application/x-tex" i]')?.textContent?.trim() ||
          formula.getAttribute('data-tex') || formula.getAttribute('data-latex') ||
          formula.querySelector('[data-mml-node="math"][data-latex]')?.getAttribute('data-latex') ||
          formula.getAttribute('alttext') || formula.querySelector('math[alttext]')?.getAttribute('alttext');
        const display = formula.matches('.katex-display, [display="true"], [display="block"]');
        const single = tex ? (display ? '\n\\[' + tex + '\\]\n' : '\\(' + tex + '\\)') :
          formula.getAttribute('aria-label') || formula.querySelector('.katex-html, svg title, math')?.textContent || formula.textContent || '';
        formula.replaceWith(document.createTextNode(formula.closest('td,th') ? single.trim().replace(/\s*\n\s*/g,' ') : single));
      }
      function fenced(body:string, lang:string) {
        let length=3;
        for (const match of body.matchAll(/`+/g)) length=Math.max(length,match[0].length+1);
        const ticks=String.fromCharCode(96).repeat(length);
        return '\n'+ticks+lang+'\n'+body.replace(/\n$/,'')+'\n'+ticks+'\n';
      }
      const mermaidSVG = 'svg[id^="mermaid-" i], svg[id^="mermaid" i][aria-roledescription]';
      const diagramHosts = '.mermaid, .mermaid-container, [data-mermaid-source], [data-testid="mermaid-diagram"], [data-language="mermaid" i], '+mermaidSVG;
      for (const host of clone.querySelectorAll(diagramHosts)) {
        if (!clone.contains(host)) continue;
        const svg = host.matches('svg') ? host : host.querySelector(mermaidSVG+', svg[aria-roledescription], svg:only-child');
        const pre = host.closest('pre');
        const explicit = host.getAttribute('data-mermaid-source') || host.querySelector('[data-mermaid-source]')?.getAttribute('data-mermaid-source');
        const sourceBlock = pre ?? host.querySelector('pre');
        if (!explicit && !svg && sourceBlock) {
          sourceBlock.setAttribute('data-language','mermaid');
          continue; // Let the common code reader preserve highlighted lines.
        }
        const sourceElement = sourceBlock?.querySelector('code') ?? sourceBlock;
        const body = explicit || (sourceElement ? readCodeText(sourceElement) : !svg ? host.textContent : '');
        const target = pre ?? host;
        if (body?.trim()) {
          target.replaceWith(document.createTextNode(fenced(body,'mermaid')));
        } else if (svg) {
          const labels = Array.from(svg.querySelectorAll('title, text, .nodeLabel, .edgeLabel'),n=>n.textContent?.trim()).filter(Boolean);
          const caption = '【Mermaid 图】'+[...new Set(labels)].join(' · ');
          mermaidPreviews.push(caption);
          target.replaceWith(document.createTextNode('\n\n'+caption+'\n\n'));
        }
      }
      // Rebuild block delimiters before text extraction loses the line structure.
      function readCodeText(element:Element) {
        element.querySelectorAll('br').forEach(br => br.replaceWith(document.createTextNode('\n')));
        const lines = element.querySelectorAll('.code-line, [data-code-line], .line');
        return lines.length ? Array.from(lines, line => line.textContent ?? '').join('\n') : element.textContent || '';
      }
      for (const code of clone.querySelectorAll('pre, code')) {
        if (!clone.contains(code)) continue;
        if (mergedTables.has(code.closest('table')!)) continue;
        const block = code.matches('pre');
        if (!block && !code.closest('td,th') && !/[$\s]|\\[([]|\\begin\{/.test(code.textContent || '')) continue;
        const inner = code.querySelector('code') ?? code;
        const header = block ? code.querySelector('[data-code-header], [class*="rounded-t"][class*="border-b"]') : null;
        const lang = inner.getAttribute('data-language') || code.getAttribute('data-language') ||
          [...inner.classList,...code.classList].find(c => c.startsWith('language-'))?.slice(9) ||
          (code.classList.contains('mermaid') ? 'mermaid' : header?.textContent?.trim()) || '';
        header?.remove();
        const body = readCodeText(inner);
        const longest = (body.match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length), 0);
        const ticks = String.fromCharCode(96).repeat(longest + 1);
        const language = /^[\w.+#-]{1,32}$/.test(lang) ? lang : '';
        code.replaceWith(document.createTextNode(block ? fenced(body,language) : ticks+' '+body+' '+ticks));
      }
      clone.querySelectorAll('br').forEach(child => child.replaceWith(document.createTextNode('\n')));
      for (const list of clone.querySelectorAll('ul, ol')) {
        let number = Number(list.getAttribute('start') ?? 1);
        let indent = '';
        for (let parent = list.parentElement?.closest('li'); parent; parent = parent.parentElement?.closest('li')) indent += '  ';
        if (indent) list.prepend(document.createTextNode('\n'));
        for (const item of list.querySelectorAll(':scope > li')) {
          if (item.hasAttribute('value')) number = Number(item.getAttribute('value'));
          const prefix = list.tagName === 'OL' ? String(number++) + '. ' : taskItems.has(item) ? '' : '• ';
          item.prepend(document.createTextNode(indent+prefix));
        }
      }
      for (const anchor of clone.querySelectorAll('a[href]')) {
        const href = anchor.getAttribute('href') || '', label = anchor.textContent?.trim();
        if (/^https?:\/\//i.test(href) && label !== href) anchor.append(document.createTextNode(label ? '（'+href+'）' : href));
      }
      clone.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, pre, blockquote, tr').forEach(child => child.appendChild(document.createTextNode('\n')));
      for (const table of tables) {
        const rows = Array.from(table.rows);
        if (!rows.length || !rows[0].cells.length) continue;
        if (mergedTables.has(table)) {
          // Pipe tables cannot express spans. Serialize just the visible cell content
          // and geometry, preserving row groups for rowspan="0".
          function cellHtml(node:Node):string {
            if (node.nodeType===3) return (node.nodeValue ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;')
              .replace(/>/g,'&gt;').replace(/\n/g,'<br>');
            const inner = Array.from(node.childNodes,cellHtml).join('');
            return node.nodeName==='CODE' ? '<code>'+inner+'</code>' : inner;
          }
          let html = '<table>';
          if (table.caption) html += '<caption>'+cellHtml(table.caption)+'</caption>';
          const groups = new Set(rows.map(row=>row.parentElement!));
          for (const group of groups) {
            const tag = group.matches('thead,tfoot') ? group.localName : 'tbody';
            html += '<'+tag+'>';
            for (const row of Array.from(group.children).filter(el=>el.tagName==='TR') as HTMLTableRowElement[]) {
              html += '<tr>';
              for (const cell of row.cells) {
                const align = cell.getAttribute('align') || cell.style.textAlign;
                const attrs = (cell.rowSpan===1?'':' rowspan="'+cell.rowSpan+'"')+
                  (cell.colSpan===1?'':' colspan="'+cell.colSpan+'"')+
                  (/^(left|right|center)$/.test(align)?' align="'+align+'"':'');
                html += '<'+cell.localName+attrs+'>'+cellHtml(cell)+'</'+cell.localName+'>';
              }
              html += '</tr>';
            }
            html += '</'+tag+'>';
          }
          table.replaceWith(document.createTextNode('\n\n'+html+'</table>\n\n'));
          continue;
        }
        const lines = rows.map(row => '| '+Array.from(row.cells,cell=>(cell.textContent || '').trim()
          .replace(/\|/g,'\\|').replace(/\s*\n\s*/g,'<br>')).join(' | ')+' |');
        const divider = Array.from(rows[0].cells,cell=>{
          const align = cell.getAttribute('align') || cell.style.textAlign;
          return align === 'center' ? ':---:' : align === 'right' ? '---:' : '---';
        });
        lines.splice(1,0,'| '+divider.join(' | ')+' |');
        table.replaceWith(document.createTextNode('\n\n'+lines.join('\n')+'\n\n'));
      }
    }
    const content = text(clone);
    if (!content) continue;
    let key = appConversationId ? `app:${appConversationId}:turn:${appTurn}` : node.getAttribute('data-message-id') || node.getAttribute('data-turn-id');
    if (!key) {
      key = state.keys.get(node) || `node:${state.token}:${++state.sequence}`;
      state.keys.set(node, key);
    }
    messages.push({ role, text: content, key: `${role}:${key}`, ...(hasMath?{hasMath:true}:{}),
      ...(mermaidPreviews.length?{mermaidPreviews}:{}), ...(finalBodies.length>1?{parts:finalBodies.length}:{}) });
  }
  const buttons = Array.from(panel.querySelectorAll('button, [role="button"]')).filter(visible);
  const label = (node: Element) => (node.getAttribute('aria-label') || node.getAttribute('title') || text(node)).toLowerCase().replace(/\s+/g, ' ').trim();
  const stop = buttons.filter(node => node.getAttribute('data-tooltip-id') === 'input-send-button-cancel-tooltip' ||
    /^(stop|stop generating|stop response|停止|停止生成|生成を停止|応答を停止)$/.test(label(node)));
  const approve = buttons.some(node => /^(allow( once| this time)?|accept( all)?|approve|run|proceed|允许(一次)?|批准|接受|运行|继续)$/.test(label(node)));
  const deny = buttons.some(node => /^(deny|reject( all)?|cancel|拒绝|取消)$/.test(label(node)));
  const pending = panel.querySelector('[data-state="waiting-for-approval"], [data-state="waiting-for-input"], [data-testid="approval-dialog"], .permission-dialog');
  const question = Array.from(panel.querySelectorAll('[data-testid="ask-question-header-text"]')).some(visible);
  const waiting = question || !!(pending && visible(pending)) || (approve && deny);
  const busyMarker = panel.querySelector('[aria-busy="true"], [data-state="generating"], [data-state="running"]');
  const busy = stop.length > 0 || !!(busyMarker && visible(busyMarker));
  const submit = buttons.filter(node => /^(send|send message|submit|发送|发送消息)$/.test(label(node)) ||
    (!!node.querySelector('svg.lucide-arrow-right, svg.lucide-arrow-up, svg.lucide-send') && !node.closest('[data-message-author-role], [data-message-role], .text-ide-message-block-bot-color')));
  // Send buttons may be disabled when the draft is empty; their presence still identifies the idle composer.
  const lastAppResponse = appMessages.filter(node => node.getAttribute('data-testid') === 'agent-response').at(-1);
  const finalToolbar = lastAppResponse?.nextElementSibling?.querySelector('[data-testid="cascade-system-message-toolbar"]');
  const voiceStart = buttons.filter(node => node.getAttribute('data-testid') === 'voice-start-button' &&
    node.getAttribute('aria-label') === 'Start Voice mode' && !!node.closest('[data-testid="agent-input-box"]'));
  // Voice is an idle-composer signal only. The bridge never clicks or starts audio recording.
  const idleComposer = submit.length === 1 || ((!!appConversationId || appHome) && !draft && voiceStart.length === 1);
  const ready = !busy && !waiting && idleComposer && (!appConversationId || !!finalToolbar);
  const submitReady = !busy && !waiting && submit.length === 1 && !(submit[0] as HTMLButtonElement).disabled && submit[0].getAttribute('aria-disabled') !== 'true';
  const errors = Array.from(panel.querySelectorAll('[role="alert"], [data-testid="error-message"], [data-state="error"]'))
    .filter(visible).filter(node => !node.closest('[data-message-author-role="user"], [data-message-role="user"]'));
  const error = errors.map(text).filter(Boolean).join('\n') || undefined;
  const composer = panel.querySelector('[data-testid="agent-input-box"]') ?? panel;
  // A live page may still hold the marker created by the previous adapter version.
  state.attachmentSources ??= new WeakMap();
  const cards = Array.from(composer.querySelectorAll('[data-testid="input-attachment"]')).filter(visible);
  const attachments = cards.map(card => {
    const open = card.querySelector('[data-testid="input-attachment-open"]');
    const remove = card.querySelector('[data-testid="input-attachment-remove"]');
    const name = (remove?.getAttribute('aria-label') || '').replace(/^Remove /, '');
    const preview = card.querySelector('img[alt="Image attachment"]') as HTMLImageElement | null;
    const source = preview?.getAttribute('src') || '';
    if (!state!.keys.has(card) || state!.attachmentSources.get(card) !== source) {
      state!.keys.set(card, `attachment:${state!.token}:${++state!.sequence}`);
      state!.attachmentSources.set(card, source);
    }
    return { key: state!.keys.get(card)!, name,
      ready: !!name && open?.getAttribute('aria-label') === `Open ${name}` && !!source &&
        !!preview?.complete && preview.naturalWidth > 0 && preview.naturalHeight > 0 };
  });
  // Observed App attachment strip also holds audio, folder-zipping and other context.
  // Unknown entries are treated as human draft content, never silently mixed into a run.
  const strips = Array.from(composer.querySelectorAll('.surface-composer-card > .relative.w-full > .flex.flex-wrap.border-b')).filter(visible);
  const untrackedAttachments = Array.from(composer.querySelectorAll('input[type="file"]')).some(node => (node as HTMLInputElement).files?.length) ||
    Array.from(composer.querySelectorAll('audio, video')).some(node => !node.closest('[data-testid="input-attachment"]')) ||
    strips.some(strip => Array.from(strip.children).filter(visible).some(child => !child.matches('[data-testid="input-attachment"]') && !child.querySelector('[data-testid="input-attachment"]')));
  // The App's media errors are cards headed "Invalid Media", without role=alert.
  const mediaError = Array.from(composer.querySelectorAll(':scope > .hidden-if-empty')).filter(visible)
    .map(text).find(value => value.startsWith('Invalid Media'));
  return { supported: true, conversationKey, conversationTitle: title, draft, rules, busy, waiting, ...(question?{question:true}:{}),
    error: [error, mediaError].filter(Boolean).join('\n') || undefined, ready, submitReady, attachments, untrackedAttachments, messages };
}

// tsx/esbuild can add a function-name helper to the stringified function in dev mode.
export const snapshotExpression = (allowHome = false) => `(() => { const __name = value => value; return (${inspectDesktopDom.toString()})(${allowHome}); })()`;

export type NavigationEvidence = {
  standalone: boolean;
  pathname: string;
  conversationIds: string[];
  missingNoticeCount: number;
  confirmedMissingNotice: boolean;
};

/** Read the route even while the conversation loader has no supported message DOM.
 * The observed App emits this dedicated toast after repeated trajectory NotFound
 * responses, then returns to home. Generic errors and absent sidebar rows are not evidence.
 */
export function inspectNavigationEvidence(): NavigationEvidence {
  const visible = (element: Element) => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const notices = Array.from(document.querySelectorAll('[data-testid="toast-notification"][data-notification-tag="trajectory-not-found"]'))
    .filter(node => !node.closest('[data-testid="conversation-view"], [data-testid="user-message"], [data-testid="agent-response"], [contenteditable], .antigravity-agent-side-panel'));
  const text = (node: Element) => (node.textContent ?? '').replace(/\s+/g, ' ').trim();
  const confirmed = notices.filter(visible).some(node => {
    const titles = node.querySelectorAll('.font-medium.leading-normal');
    const descriptions = node.querySelectorAll('.text-secondary-foreground.leading-snug');
    return titles.length === 1 && descriptions.length === 1 && text(titles[0]) === 'Conversation unavailable' &&
      text(descriptions[0]) === 'The conversation could not be loaded because its data was not found.';
  });
  return {
    standalone: document.body.classList.contains('theme-standalone') && !!document.querySelector('.agy-shell'),
    pathname: location.pathname,
    conversationIds: Array.from(document.querySelectorAll('[data-testid="conversation-view"]')).filter(visible).map(node => node.getAttribute('data-cascade-id') ?? ''),
    missingNoticeCount: notices.length,
    confirmedMissingNotice: confirmed,
  };
}
export const navigationEvidenceExpression = () => `(() => { const __name = value => value; return (${inspectNavigationEvidence.toString()})(); })()`;
export type NavigationSnapshot = { evidence: NavigationEvidence; dom: DomSnapshot };
/** Keep route/toast evidence and the composer snapshot in the same JS turn and context. */
export const navigationSnapshotExpression = () => `(() => { const __name = value => value; return { evidence: (${inspectNavigationEvidence.toString()})(), dom: (${inspectDesktopDom.toString()})(true) }; })()`;

/** All DOM actions recheck identity and never navigate to a different conversation. */
export function actionExpression(action: 'focus' | 'prepare-submit' | 'submit' | 'stop', conversationKey: string, expectedDraft = '', expectedAttachments: string[] = [], expectedRules:string[]=[]): string {
  return `(() => {
    const __name = value => value;
    const inspect = ${inspectDesktopDom.toString()};
    const state = inspect(${conversationKey.startsWith('home:')});
    if (!state.supported || state.conversationKey !== ${JSON.stringify(conversationKey)}) throw new Error('会话身份改变，已停止操作。');
    const panel = document.querySelector('.antigravity-agent-side-panel') || (state.conversationKey.startsWith('home:') ? document.querySelector('.agy-home') : document.body.classList.contains('theme-standalone') ? [...document.querySelectorAll('[data-testid="conversation-view"]')].find(n => 'id:' + n.getAttribute('data-cascade-id') === state.conversationKey) : document.querySelector('#conversation, #cascade'));
    const visible = node => { for (let n = node; n; n = n.parentElement) { const s = getComputedStyle(n); if (n.hidden || n.getAttribute('aria-hidden') === 'true' || s.display === 'none' || s.visibility === 'hidden') return false; } return true; };
    const buttons = [...panel.querySelectorAll('button, [role="button"]')].filter(visible);
    const label = n => (n.getAttribute('aria-label') || n.getAttribute('title') || n.innerText || n.textContent || '').toLowerCase().replace(/\\s+/g, ' ').trim();
    if (${JSON.stringify(action)} === 'stop') {
      const stops = buttons.filter(n => n.getAttribute('data-tooltip-id') === 'input-send-button-cancel-tooltip' || /^(stop|stop generating|stop response|停止|停止生成|生成を停止|応答を停止)$/.test(label(n)));
      if (stops.length !== 1) throw new Error('无法唯一定位停止按钮。');
      stops[0].click(); return true;
    }
    if (state.busy || state.waiting) throw new Error('桌面会话忙碌或等待确认。');
    if (state.draft !== ${JSON.stringify(expectedDraft)}) throw new Error('输入框草稿已改变，已停止操作。');
    if(JSON.stringify(state.rules||[])!==${JSON.stringify(JSON.stringify(expectedRules))})throw new Error('输入框人设规则已改变，已停止操作。');
    if (state.untrackedAttachments || JSON.stringify(state.attachments.map(a => a.key)) !== ${JSON.stringify(JSON.stringify(expectedAttachments))} || state.attachments.some(a => !a.ready)) throw new Error('桌面附件已改变或尚未就绪，已停止操作。');
    if (state.error) throw new Error('桌面存在错误提示，已停止操作。');
    if (${JSON.stringify(action)} === 'focus' || ${JSON.stringify(action)} === 'prepare-submit') {
      if (${JSON.stringify(action)} === 'prepare-submit' && !state.submitReady) throw new Error('发送按钮不可用。');
      const inputs = [...panel.querySelectorAll('[contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"], textarea[aria-label="Message input"]')].filter(visible);
      if (inputs.length !== 1) throw new Error('输入框不唯一。');
      inputs[0].focus(); return document.activeElement === inputs[0];
    }
    const sends = buttons.filter(n => /^(send|send message|submit|发送|发送消息)$/.test(label(n)) || (!!n.querySelector('svg.lucide-arrow-right, svg.lucide-arrow-up, svg.lucide-send') && !n.closest('[data-message-author-role], [data-message-role], .text-ide-message-block-bot-color')));
    if (sends.length !== 1 || sends[0].disabled || sends[0].getAttribute('aria-disabled') === 'true') throw new Error('发送按钮不可用。');
    sends[0].click(); return true;
  })()`;
}

/** Exact in-app navigation. UUIDs come from previously observed bindings, never a title search. */
export function navigationExpression(currentKey: string, destination: 'new' | string, projectId?: string): string {
  if (destination !== 'new' && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(destination))
    throw new Error('保存的会话 UUID 无效，未切换。');
  return `(() => {
    const __name = value => value;
    const state = (${inspectDesktopDom.toString()})(true);
    if (!state.supported || state.conversationKey !== ${JSON.stringify(currentKey)}) throw new Error('切换前会话身份已改变。');
    if (state.busy || state.waiting || state.draft || state.rules?.length || state.error || state.attachments.length || state.untrackedAttachments) throw new Error('当前会话忙碌、有草稿或附件或等待处理，未切换。');
    if (!document.body.classList.contains('theme-standalone') || !document.querySelector('.agy-shell')) throw new Error('自动创建和切换目前仅支持已验证的 Antigravity App。');
    const destination = ${JSON.stringify(destination)};
    const projectId = ${JSON.stringify(projectId ?? null)};
    if (destination === 'new') {
      if (projectId) {
        const links = [...document.querySelectorAll('.agy-shell a[aria-label="New Conversation in Project"][href]')].filter(link => {
          const url = new URL(link.getAttribute('href'),location.href);
          return url.origin === location.origin && url.pathname === '/' && url.searchParams.get('project') === projectId;
        });
        if (links.length !== 1) throw new Error('所选项目入口已不存在，请重新发送 /project 查看项目。');
        if (state.conversationKey.startsWith('home:') && new URLSearchParams(location.search).get('project') === projectId) return 'already-home';
        links[0].click(); return 'project';
      }
      const currentProject = new URLSearchParams(location.search).get('project');
      if (currentProject && currentProject !== 'outside-of-project') {
        location.assign(new URL('/?project=outside-of-project',location.href).href);return 'outside-project';
      }
      if (state.conversationKey.startsWith('home:')) return 'already-home';
      const buttons = [...document.querySelectorAll('a[data-testid="new-conversation-button"][href="/"]')];
      if (buttons.length !== 1) throw new Error('无法唯一定位新会话入口。');
      buttons[0].click(); return 'new';
    }
    if (state.conversationKey === 'id:' + destination) return 'already-selected';
    const rows = [...document.querySelectorAll('[data-testid="conversation-row-sidebar"]')].filter(n => n.getAttribute('data-cascade-id') === destination);
    const link = rows.length === 1 ? rows[0].querySelector('a[href]') : null;
    if (link && new URL(link.getAttribute('href'), location.href).pathname === '/c/' + destination) {
      link.click(); return 'sidebar';
    }
    // Long histories may virtualise the sidebar entry. Use the App's observed /c/UUID route,
    // then verify both the rendered conversation ID and the URL before any message is submitted.
    location.assign(new URL('/c/' + destination + (projectId ? '?project='+encodeURIComponent(projectId) : ''), location.href).href); return 'route';
  })()`;
}
