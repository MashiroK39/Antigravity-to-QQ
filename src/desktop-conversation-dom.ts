function conversationSidebar() {
  const shell = document.body.classList.contains('theme-standalone') && document.querySelector('.agy-shell');
  if (!shell) throw new Error('未找到受支持的 Antigravity 对话侧栏。');
  const rows = (key: string) => Array.from(shell.querySelectorAll('[data-testid="conversation-row-sidebar"]')).filter(row => {
    const id = row.getAttribute('data-cascade-id');
    const link = row.querySelector('a[href][aria-label]');
    return id && `id:${id.toLowerCase()}` === key.toLowerCase() &&
      link?.getAttribute('href') === `/c/${id}`;
  });
  const title = (row: Element) => row.querySelector('a[href][aria-label]')?.getAttribute('aria-label')?.trim() || '';
  return { rows, title };
}

function readTitles(keys: string[]) {
  const sidebar = conversationSidebar();
  return keys.flatMap(key => {
    const rows = sidebar.rows(key);
    const title = rows.length === 1 && sidebar.title(rows[0]);
    return title ? [[key, title]] : [];
  });
}

type RenameState = { key: string; url: string; row: Element; trigger: HTMLButtonElement; input?: HTMLInputElement; oldError: Element | null; editing?: boolean; submitted?: boolean };
type RenameStep = 'menu' | 'edit' | 'submit' | 'confirm' | 'cleanup';

function changeTitle(step: RenameStep, key: string, name: string) {
  const stateHost = window as Window & { __agyQqRename?: RenameState };
  const state = stateHost.__agyQqRename;
  const inputSelector = 'input[data-testid="inline-edit-input"][aria-label="Edit title"]';
  if (step === 'cleanup') {
    delete stateHost.__agyQqRename;
    if (!state || state.key !== key || state.url !== location.href || state.submitted) return;
    const input = state.input ?? (state.editing ? state.row.querySelector(inputSelector) : null);
    if (input?.isConnected) {
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    } else if (state.trigger.isConnected && state.trigger.getAttribute('aria-expanded') === 'true') state.trigger.click();
    return;
  }
  const sidebar = conversationSidebar();
  const rows = sidebar.rows(key);
  if (step === 'menu') {
    if (rows.length !== 1) throw new Error('侧栏未载入这个对话，请先在 Antigravity 中打开它，再重试。');
    const row = rows[0];
    if (sidebar.title(row) === name) return 'done';
    if (document.querySelector('[role="menu"]:not([data-closed]),[role="dialog"]:not([data-closed]),[data-testid="inline-edit-input"]'))
      throw new Error('请先关闭桌面上打开的菜单或对话框。');
    const trigger = row.querySelector<HTMLButtonElement>('button[data-testid="conversation-kebab"]');
    if (!trigger || trigger.disabled || trigger.getAttribute('aria-haspopup') !== 'menu') throw new Error('无法定位此对话的重命名菜单。');
    const oldError = document.querySelector('[data-testid="toast-notification"][data-notification-tag="rename-conversation-error"]');
    stateHost.__agyQqRename = {key,url:location.href,row,trigger,oldError};
    trigger.click();
    return 'opened';
  }
  if (!state || state.key !== key || state.url !== location.href) throw new Error('桌面已切换页面，请发送 /show 核对标题。');
  if (step === 'confirm') {
    const failure = document.querySelector('[data-testid="toast-notification"][data-notification-tag="rename-conversation-error"]');
    if (failure && failure !== state.oldError) throw new Error('Antigravity 报告重命名失败。');
    return rows.length === 1 && sidebar.title(rows[0]) === name && !state.input?.isConnected;
  }
  if (rows.length !== 1 || rows[0] !== state.row || !state.trigger.isConnected) throw new Error('对话侧栏已变化，重命名已停止。');
  if (step === 'edit') {
    const popupId = state.trigger.getAttribute('aria-controls');
    const menu = popupId && document.getElementById(popupId);
    if (!menu || state.trigger.getAttribute('aria-expanded') !== 'true') return false;
    const item = menu.querySelector<HTMLElement>('[data-testid="conversation-rename-menu-item"][role="menuitem"]');
    if (!item || menu.getAttribute('role') !== 'menu') throw new Error('这个对话没有可用的重命名入口。');
    state.editing = true;
    item.click();
    return true;
  }
  const inputs = state.row.querySelectorAll<HTMLInputElement>(inputSelector);
  const input = inputs.length === 1 ? inputs[0] : undefined;
  if (!input) return false;
  if (input.value.trim() !== sidebar.title(state.row) || document.activeElement !== input)
    throw new Error('标题编辑框已变化，未提交。');
  state.input = input;
  if (input.maxLength >= 0 && name.length > input.maxLength) throw new Error('新名称超过 Antigravity 的标题长度限制。');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,name);
  input.dispatchEvent(new Event('input',{bubbles:true}));
  // Let React process its input state update before Enter, in the same browser task.
  return Promise.resolve().then(() => {
    if (!input.isConnected || input.value !== name || document.activeElement !== input)
      throw new Error('标题编辑框已变化，未提交。');
    state.submitted = true;
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    return true;
  });
}

export function conversationTitlesExpression(keys: string[]): string {
  return `(() => { const __name = value => value; const conversationSidebar = ${conversationSidebar.toString()}; return (${readTitles.toString()})(${JSON.stringify(keys)}); })()`;
}

export function renameConversationExpression(step: RenameStep, key: string, name: string): string {
  return `(() => { const __name = value => value; const conversationSidebar = ${conversationSidebar.toString()}; return (${changeTitle.toString()})(${JSON.stringify(step)}, ${JSON.stringify(key)}, ${JSON.stringify(name)}); })()`;
}
