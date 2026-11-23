import type { JSDOM } from 'jsdom';

/** Anonymous structural fixture for the observed standalone App's nested model menu. */
export function modelFixture(options: { ignoredSelection?: boolean; onGroup?: () => void; disabledCurrent?: boolean; hiddenLevel?: boolean } = {}) {
  const events: string[] = [];
  const selected = new Map<string, string>();
  const defaults = new Map([['Reasoner A', 'medium'], ['Reasoner B', 'high']]);
  let dom: JSDOM;
  let chat = '';
  const levels = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra' };
  const definitions = [
    { id: 'Reasoner A', levels: ['low', 'medium', 'high', 'xhigh'], available: !options.disabledCurrent },
    { id: 'Reasoner B', levels: ['low', 'high'], available: true },
    { id: 'Fixed (Medium)', levels: [], available: true },
    { id: 'Unavailable model', levels: [], available: false },
  ];
  const label = () => dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.getAttribute('aria-label')!.replace('Select model, current: ', '');
  const setLabel = (value: string) => {
    selected.set(chat, value);
    dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.setAttribute('aria-label', `Select model, current: ${value}`);
  };
  const close = () => {
    dom.window.document.querySelectorAll('[data-fixture-model-menu]').forEach(node => node.remove());
    dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.setAttribute('aria-expanded', 'false');
    events.push('close');
  };
  const choose = (model: string, effort?: string) => {
    events.push(`choose:${model}:${effort || ''}`);
    if (!options.ignoredSelection) {
      if (effort) defaults.set(model, effort);
      setLabel(effort ? `${model} ${levels[effort as keyof typeof levels]}` : model);
    }
    close();
  };
  const attach = (currentDom: JSDOM, id: string | undefined) => {
    dom = currentDom; chat = id || 'home';
    const document = dom.window.document;
    const trigger = document.createElement('button');
    trigger.id = 'model-trigger'; trigger.setAttribute('data-testid', 'model-selector-trigger'); trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-label', `Select model, current: ${selected.get(chat) || 'Reasoner A Medium'}`);
    document.querySelector('[data-testid="agent-input-box"]')!.appendChild(trigger);
    trigger.addEventListener('click', () => {
      if (trigger.getAttribute('aria-expanded') === 'true') { close(); return; }
      events.push('open'); trigger.setAttribute('aria-expanded', 'true');
      const root = document.createElement('div');
      root.setAttribute('role', 'menu'); root.setAttribute('data-open', ''); root.setAttribute('data-fixture-model-menu', ''); root.setAttribute('aria-labelledby', trigger.id);
      root.innerHTML = '<div data-testid="model-selector-panel"></div>';
      const panel = root.firstElementChild!;
      for (const [index, model] of definitions.entries()) {
        const row = document.createElement('div'); row.id = `model-row-${index}`; row.tabIndex = -1; row.setAttribute('role', 'menuitem');
        if (!model.available) { row.setAttribute('data-disabled', ''); row.setAttribute('aria-disabled', 'true'); }
        if (model.levels.length) {
          row.setAttribute('aria-haspopup', 'menu'); row.setAttribute('aria-expanded', 'false');
          row.innerHTML = `<span data-testid="model-selector-effort-group" data-model-base="${model.id}">${model.id}</span>`;
          row.addEventListener('keydown', event => {
            if (event.key !== 'ArrowRight') return;
            events.push(`group:${model.id}`); options.onGroup?.();
            document.querySelectorAll('[data-fixture-submenu]').forEach(node => node.remove());
            panel.querySelectorAll('[aria-expanded]').forEach(node => node.setAttribute('aria-expanded', 'false'));
            row.setAttribute('aria-expanded', 'true');
            const submenu = document.createElement('div');
            submenu.setAttribute('role', 'menu'); submenu.setAttribute('data-open', ''); submenu.setAttribute('data-fixture-model-menu', '');
            submenu.setAttribute('data-fixture-submenu', ''); submenu.setAttribute('aria-labelledby', row.id);
            for (const effort of model.levels) {
              const choice = document.createElement('div'); choice.setAttribute('role', 'menuitemradio'); choice.setAttribute('aria-checked', String(defaults.get(model.id) === effort));
              choice.innerHTML = `<span data-testid="model-selector-effort-option" data-effort="${effort}">${levels[effort as keyof typeof levels]}</span>`;
              choice.addEventListener('click', () => choose(model.id, effort)); submenu.appendChild(choice);
            }
            if (options.hiddenLevel) submenu.insertAdjacentHTML('beforeend', '<div role="menuitemradio" aria-checked="true" hidden><span data-testid="model-selector-effort-option" data-effort="retired">Retired</span></div>');
            document.body.appendChild(submenu);
          });
        } else {
          row.setAttribute('data-testid', 'model-selector-item'); row.setAttribute('data-model-label', model.id); row.textContent = model.id;
          row.addEventListener('click', () => choose(model.id));
        }
        panel.appendChild(row);
      }
      document.body.appendChild(root);
    });
  };
  return { events, attach, label, setLabel, defaults, selected };
}
