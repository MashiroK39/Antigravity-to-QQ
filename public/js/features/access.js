import { $ } from '../core/dom.js';
export function createAccessSettings(context) {
    const { state, api, act } = context;
    $('save').onclick = () => act(() => api('settings', 'POST', { allowedUserIds: $('owners').value.split(/[,，\s]+/).filter(Boolean), adminUserIds: $('admins').value.split(/[,，\s]+/).filter(Boolean), allowedGroupIds: $('groups').value.split(/[,，\s]+/).filter(Boolean), endpoints: $('endpoints').value.split(/\s+/).filter(Boolean) }));
    function initialize() { const c = state.current.config; $('owners').value = c.allowedUserIds.join(','); $('admins').value = (c.adminUserIds ?? []).join(','); $('groups').value = c.allowedGroupIds.join(','); $('endpoints').value = c.endpoints.join('\n'); }
    return { initialize };
}
