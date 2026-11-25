import { $, elem } from '../core/dom.js';
import { uiText, uiTranslate } from '../i18n/index.js';
export function createDesktopControls(context) {
    const { state, api, act } = context;
    let targets = [];
    $('discover').onclick = () => act(async () => {
        targets = await api('discover');
        $('targets').replaceChildren();
        targets.forEach((t, i) => { const o = elem('option', t.title + ' — ' + t.endpoint); o.value = i; $('targets').append(o); });
        if (!targets.length)
            throw Error('未找到桌面调试窗口，请使用带调试端口的启动脚本');
    });
    $('bind').onclick = () => act(() => {
        const t = targets[Number($('targets').value)];
        if (!t)
            throw Error('请先扫描并选择窗口');
        return api('bind', 'POST', { endpoint: t.endpoint, targetId: t.id });
    });
    $('unbind').onclick = () => act(() => api('unbind', 'POST', {}));
    $('toggle').onclick = () => act(() => api('settings', 'POST', { enabled: !state.current.config.enabled }));
    $('snapshot').onclick = () => act(async () => { const s = await api('snapshot'); uiText($('desktop-state'), '{title}\n{state}{draft}{error}', { title: () => s.conversationTitle || uiTranslate('未知会话'), state: () => uiTranslate(s.busy ? '生成中' : s.waiting ? '等待确认' : '空闲'), draft: () => s.draft ? uiTranslate(' · 有未发送草稿') : '', error: () => s.error ? '\n' + uiTranslate(s.error) : '' }); });
    let testSubmitting = false;
    async function submitTest() {
        if (testSubmitting)
            return;
        testSubmitting = true;
        $('test').disabled = true;
        try {
            await act(async () => {
                await api('test', 'POST', { prompt: $('prompt').value });
                $('prompt').value = '';
            });
        }
        finally {
            testSubmitting = false;
            $('test').disabled = false;
        }
    }
    $('test').onclick = submitTest;
    $('prompt').addEventListener('keydown', event => {
        if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter' || event.isComposing)
            return;
        event.preventDefault();
        if (event.repeat || testSubmitting || $('test').disabled)
            return;
        void submitTest();
    });
    function sync() { const c = state.current.config; uiText($('binding'), c.desktop ? '本地联调窗口：{window} · 会话：{conversation}' : 'QQ 桥接使用独立工作窗口；尚未选择本地联调会话', { window: c.desktop?.targetTitle, conversation: c.desktop?.conversationTitle }); uiText($('toggle'), c.enabled ? '暂停桥接' : '启用桥接'); }
    return { sync };
}
