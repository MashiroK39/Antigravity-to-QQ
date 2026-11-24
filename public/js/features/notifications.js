import { $ } from '../core/dom.js';
import { uiText } from '../i18n/index.js';
export function createNotifications(context) {
    const { state, api, act } = context;
    let debounceDirty = false;
    let receiptDirty = false;
    let typingDirty = false;
    $('private-debounce').onchange = () => { debounceDirty = true; };
    $('save-debounce').onclick = () => act(async () => {
        const selected = $('private-debounce').value;
        await api('settings', 'POST', { privateDebounceMs: Number(selected) });
        state.version++;
        if ($('private-debounce').value === selected)
            debounceDirty = false;
    });
    $('reply-on-receipt').onchange = () => { receiptDirty = true; };
    $('typing-indicator').onchange = () => { typingDirty = true; };
    $('save-typing').onclick = () => act(() => api('settings', 'POST', { typingIndicator: $('typing-indicator').checked }));
    $('save-receipt').onclick = () => act(() => api('settings', 'POST', { replyOnReceipt: $('reply-on-receipt').checked }));
    function initialize() { const c = state.current.config; if (!receiptDirty)
        $('reply-on-receipt').checked = c.replyOnReceipt ?? false; if (!typingDirty)
        $('typing-indicator').checked = c.typingIndicator ?? true; }
    function sync() { const c = state.current.config; if (!debounceDirty)
        $('private-debounce').value = String(c.privateDebounceMs ?? 0); uiText($('debounce-saved'), c.privateDebounceMs ? '已保存：最后一条私聊消息后等待 {seconds} 秒' : '已保存：关闭私聊合并', { seconds: (c.privateDebounceMs ?? 0) / 1000 }); uiText($('typing-saved'), (c.typingIndicator ?? true) ? '已保存：显示私聊输入状态' : '已保存：不显示私聊输入状态'); uiText($('receipt-saved'), (c.replyOnReceipt ?? false) ? '已保存：发送私聊排队提示' : '已保存：不发送私聊排队提示'); }
    return { initialize, sync };
}
