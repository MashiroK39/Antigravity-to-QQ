import { inspectDesktopDom, type DomSnapshot } from './desktop-dom.js';

export type GenerationLevel = { id: string; label: string; available: boolean };
export type GenerationModel = { id: string; label: string; available: boolean; thinkingLevels: GenerationLevel[]; defaultThinkingLevel?: string };
export type GenerationOptions = {
  current: { model?: string; thinkingLevel?: string; label: string };
  models: GenerationModel[];
};
export type ModelMenuState = { label: string; open: boolean; models?: Array<{ id: string; label: string; available: boolean; grouped: boolean }> };
export type ModelGroupState = { levels: GenerationLevel[]; selected?: string };
type Action = 'read' | 'read-selection' | 'open' | 'close' | 'open-group' | 'read-group' | 'select';

/** Uses only the model controls observed in the standalone App; never touches permissions. */
function operateModelDom(inspect: (allowHome: boolean) => DomSnapshot, action: Action, key: string, model?: string, effort?: string): unknown {
  const state = inspect(true);
  if (!state.supported || state.conversationKey !== key) throw new Error('设置模型时会话身份改变，未发送消息。');
  if (action !== 'close' && action !== 'read-selection' && (state.busy || state.waiting || state.draft || state.error)) throw new Error('桌面忙碌、有草稿或等待处理，无法读取或设置模型。');
  if (!document.body.classList.contains('theme-standalone') || !document.querySelector('.agy-shell')) throw new Error('当前桌面布局尚不支持模型设置。');
  const visible = (element: Element) => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const disabled = (node: Element) => node.hasAttribute('disabled') || node.hasAttribute('data-disabled') || node.getAttribute('aria-disabled') === 'true';
  const text = (node: Element) => (node.textContent || '').trim();
  const triggers = Array.from(document.querySelectorAll('[data-testid="agent-input-box"] [data-testid="model-selector-trigger"]')).filter(visible);
  if (triggers.length !== 1) throw new Error('无法唯一定位当前会话的模型选择按钮。');
  const trigger = triggers[0] as HTMLElement;
  const label = trigger.getAttribute('aria-label')?.replace(/^Select model, current: /, '');
  if (!label || label === trigger.getAttribute('aria-label')) throw new Error('无法识别桌面当前模型标签。');
  const open = trigger.getAttribute('aria-expanded') === 'true';
  if (action === 'read-selection') return { label, open } satisfies ModelMenuState;
  if (action === 'close') { if (open) trigger.click(); return true; }
  if (disabled(trigger)) throw new Error('桌面模型选择按钮当前不可用。');
  if (action === 'open') { if (open) throw new Error('桌面模型菜单已经打开，请先关闭该菜单。'); trigger.click(); return true; }
  const menus = Array.from(document.querySelectorAll('[role="menu"][data-open]')).filter(visible);
  const roots = menus.filter(node => node.getAttribute('aria-labelledby') === trigger.id && node.querySelector('[data-testid="model-selector-panel"]'));
  const root = roots.length === 1 ? roots[0] : undefined;
  if (action === 'read' && (!open || !root)) return { label, open } satisfies ModelMenuState;
  if (!open || !root) throw new Error('模型菜单尚未就绪。');
  const entries: Array<{ element: HTMLElement; id: string; label: string; available: boolean; grouped: boolean }> = [];
  for (const node of Array.from(root.querySelectorAll('[data-testid="model-selector-effort-group"][data-model-base], [data-testid="model-selector-item"][data-model-label]'))) {
    const grouped = node.getAttribute('data-testid') === 'model-selector-effort-group';
    const row = (grouped ? node.closest('[role="menuitem"]') : node) as HTMLElement | null;
    const id = node.getAttribute(grouped ? 'data-model-base' : 'data-model-label')?.trim();
    if (!row || !id || !visible(row)) continue;
    entries.push({ element: row, id, label: id, available: !disabled(row), grouped });
  }
  if (!entries.length || new Set(entries.map(item => item.id)).size !== entries.length) throw new Error('桌面模型列表为空或存在重名，无法安全匹配。');
  if (action === 'read') return { label, open, models: entries.map(({ element: _element, ...item }) => item) } satisfies ModelMenuState;
  const entry = entries.find(item => item.id === model);
  if (!entry) throw new Error(`桌面模型列表中找不到：${model}`);
  if (!entry.available) throw new Error(`桌面模型当前不可用：${model}`);
  if (action === 'open-group') {
    if (!entry.grouped || entry.element.getAttribute('aria-haspopup') !== 'menu') throw new Error('该模型没有可观察的思考等级菜单。');
    // This submenu opens with its documented accessible keyboard interaction, not a model selection.
    if (entry.element.getAttribute('aria-expanded') !== 'true') {
      entry.element.focus();
      entry.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }));
    }
    return true;
  }
  if (!entry.grouped) {
    if (action !== 'select' || effort !== undefined) throw new Error('该模型不支持单独指定思考等级。');
    entry.element.click(); return true;
  }
  const submenus = menus.filter(node => node.getAttribute('aria-labelledby') === entry.element.id);
  if (submenus.length !== 1) throw new Error('思考等级菜单尚未就绪。');
  const rows = Array.from(submenus[0].querySelectorAll('[data-testid="model-selector-effort-option"][data-effort]')).filter(visible).map(node => {
    const row = node.closest('[role="menuitemradio"]') as HTMLElement | null;
    return { element: row, id: node.getAttribute('data-effort') || '', label: text(node), available: !!row && !disabled(row), selected: row?.getAttribute('aria-checked') === 'true' };
  });
  if (!rows.length || rows.some(row => !row.element || !row.id || !row.label) || new Set(rows.map(row => row.id)).size !== rows.length)
    throw new Error('思考等级列表为空或存在歧义。');
  const checked = rows.filter(row => row.selected);
  if (checked.length > 1) throw new Error('桌面标记了多个默认思考等级，无法安全选择。');
  if (action === 'read-group') return {
    levels: rows.map(({ id, label, available }) => ({ id, label, available })),
    ...(checked.length ? { selected: checked[0].id } : {}),
  } satisfies ModelGroupState;
  const choice = rows.find(row => row.id === effort);
  if (!choice || !choice.available) throw new Error(`该模型不支持或无法选择思考等级：${effort}`);
  choice.element!.click(); return true;
}

export function modelExpression(action: Action, key: string, model?: string, effort?: string): string {
  return `(() => { const __name = value => value; return (${operateModelDom.toString()})(${inspectDesktopDom.toString()}, ${JSON.stringify(action)}, ${JSON.stringify(key)}, ${JSON.stringify(model)}, ${JSON.stringify(effort)}); })()`;
}
