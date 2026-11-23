import { inspectDesktopDom } from './desktop-dom.js';
import type { NativeCommand } from './native-commands.js';

export function selectNativeCommandExpression(key: string, command: NativeCommand): string {
  const description = command === 'compact'
    ? 'Compact the conversation now (summarize history to free up the context window).'
    : 'Run an instruction on a recurring schedule or as a one-time timer.';
  return `(() => {
    const __name = value => value;
    const state = (${inspectDesktopDom.toString()})(true);
    if (!state.supported || state.conversationKey !== ${JSON.stringify(key)} || state.busy || state.waiting || state.error || state.attachments.length || state.untrackedAttachments)
      throw new Error('命令选择期间桌面状态已变化，未发送。');
    const input = document.querySelector('[data-testid="agent-input-box"] [data-lexical-editor="true"][aria-label="Message input"]');
    if (!input || document.activeElement !== input || state.draft !== ${JSON.stringify('/'+command)})
      throw new Error('命令输入框或草稿已改变，未发送。');
    const chosen = input.querySelector('[data-uri]');
    if (chosen) return chosen.getAttribute('data-uri') === ${JSON.stringify('slashCommand:'+command)};
    const rows = [...document.querySelectorAll('[role="option"]')].filter(row => {
      if (!row.closest('[role="listbox"]') || row.closest('[data-testid="user-message"],[data-testid="agent-response"],[contenteditable]')) return false;
      const label = row.querySelector('[data-testid="menu-option-label"]');
      const detail = row.querySelector('[data-testid="menu-option-description"]');
      return label?.textContent?.trim() === ${JSON.stringify(command)} && detail?.textContent?.trim() === ${JSON.stringify(description)};
    });
    if (rows.length !== 1) return false;
    rows[0].querySelector('[data-testid="menu-option-label"]').click();
    return false;
  })()`;
}

export function verifyNativeCommandExpression(key: string, command: NativeCommand): string {
  return `(() => {
    const __name = value => value;
    const state = (${inspectDesktopDom.toString()})(true);
    if (!state.supported || state.conversationKey !== ${JSON.stringify(key)}) throw new Error('命令会话身份已变化，未发送。');
    const input = document.querySelector('[data-testid="agent-input-box"] [data-lexical-editor="true"][aria-label="Message input"]');
    const tokens = input?.querySelectorAll('[data-uri]');
    return tokens?.length === 1 && tokens[0].getAttribute('data-uri') === ${JSON.stringify('slashCommand:'+command)};
  })()`;
}

/** Compact can terminate with an empty response. Require the final toolbar on
 * the same new turn, not the previous response's idle composer. */
export function compactCompletedExpression(key: string): string {
  return `(() => {
    const __name = value => value;
    const state = (${inspectDesktopDom.toString()})(false);
    if (!state.supported || state.conversationKey !== ${JSON.stringify(key)} || !state.ready || state.busy || state.waiting || state.draft || state.error) return false;
    const panel = [...document.querySelectorAll('[data-testid="conversation-view"]')].find(n => 'id:'+n.getAttribute('data-cascade-id') === ${JSON.stringify(key)});
    if (!panel) return false;
    const user = [...panel.querySelectorAll('[data-testid="user-message"]')].at(-1);
    const response = [...panel.querySelectorAll('[data-testid="agent-response"]')].at(-1);
    return !!user?.querySelector('[data-uri="slashCommand:compact"]') && user.nextElementSibling === response && !!response?.nextElementSibling?.querySelector('[data-testid="cascade-system-message-toolbar"]');
  })()`;
}
