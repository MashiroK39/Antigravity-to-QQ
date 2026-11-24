import { $, elem } from '../core/dom.js';
import { uiElem, uiAttr, uiTextNode } from '../i18n/index.js';
export function createGroupSettings(context) {
    const { state, api, act, say } = context;
    function addGroupOverride(groupId = '', policy = { probability: 0, cooldownSeconds: 60 }) {
        const row = elem('div', '', 'task override');
        const fields = elem('div', '', 'grid');
        for (const [name, label, value, min, max, step] of [['group-id', '群号', groupId], ['probability', '回复概率（%）', policy.probability * 100, 0, 100, 'any'], ['cooldown', '冷却（秒）', policy.cooldownSeconds, 0, 86400, '1']]) {
            const field = document.createElement('label');
            field.append(uiTextNode(label));
            const input = document.createElement('input');
            input.className = name;
            uiAttr(input, 'aria-label', label);
            input.value = String(value);
            if (name === 'group-id') {
                input.inputMode = 'numeric';
                uiAttr(input, 'placeholder', '允许的群号');
            }
            else {
                input.type = 'number';
                input.min = String(min);
                input.max = String(max);
                input.step = step;
            }
            field.append(input);
            fields.append(field);
        }
        const remove = uiElem('button', '移除覆盖', 'secondary');
        remove.onclick = () => row.remove();
        row.append(fields, remove);
        $('group-overrides').append(row);
    }
    function numericSetting(input, label, max) {
        const value = Number(input.value);
        if (!input.value.trim() || !Number.isFinite(value) || value < 0 || value > max)
            throw Error(label + '必须为 0–' + max + ' 的数字');
        return value;
    }
    function groupSettings() {
        const groupReply = { probability: numericSetting($('group-probability'), '回复概率', 100) / 100, cooldownSeconds: numericSetting($('group-cooldown'), '冷却秒数', 86400) };
        const groupOverrides = Object.create(null);
        for (const row of $('group-overrides').children) {
            const id = row.querySelector('.group-id').value.trim();
            if (!/^\d{5,20}$/.test(id))
                throw Error('群号必须是 5–20 位数字');
            if (Object.hasOwn(groupOverrides, id))
                throw Error('同一群号只能设置一次覆盖');
            groupOverrides[id] = { probability: numericSetting(row.querySelector('.probability'), '群回复概率', 100) / 100, cooldownSeconds: numericSetting(row.querySelector('.cooldown'), '群冷却秒数', 86400) };
        }
        return { groupReply, groupOverrides };
    }
    $('add-group-override').onclick = () => {
        try {
            addGroupOverride('', { probability: numericSetting($('group-probability'), '回复概率', 100) / 100, cooldownSeconds: numericSetting($('group-cooldown'), '冷却秒数', 86400) });
        }
        catch (e) {
            say(e.message, true);
        }
    };
    $('save-group-settings').onclick = () => act(() => api('settings', 'POST', groupSettings()));
    function initialize() {
        const c = state.current.config;
        $('group-probability').value = (c.groupReply?.probability ?? 0) * 100;
        $('group-cooldown').value = c.groupReply?.cooldownSeconds ?? 60;
        for (const [id, policy] of Object.entries(c.groupOverrides || {}))
            addGroupOverride(id, policy);
    }
    return { initialize };
}
