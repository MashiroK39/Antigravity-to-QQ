import { $ } from '../core/dom.js';
import { uiText } from '../i18n/index.js';
export function createQQLogin(context) {
    const { state, api, managementHeaders, refresh, act, say, globallyUnfinished } = context;
    let qrUrl;
    let qrLoading = false;
    let qrWasConnected = false;
    let qqLoggingOut = false;
    let qqWasLoggingOut = false;
    let qqLogoutSucceeded = false;
    let qqLogoutError = '';
    const qqLogoutBusy = () => qqLoggingOut || Boolean(state.current?.qq.loggingOut);
    const qqUnfinished = () => Boolean(state.current?.bridge.activeTaskId || state.current?.bridge.blockers?.length || globallyUnfinished(true));
    function clearQr() {
        if (qrUrl) {
            URL.revokeObjectURL(qrUrl);
            qrUrl = undefined;
        }
        $('qr').removeAttribute('src');
        $('qr').style.display = 'none';
    }
    function syncQrState() {
        const connected = Boolean(state.current?.qq.connectionCount), busy = qqLogoutBusy(), unfinished = qqUnfinished();
        $('show-qr').disabled = $('refresh-qr').disabled = qrLoading || busy || connected;
        $('logout-qq').disabled = qrLoading || busy || !state.current?.qq.logoutAvailable || unfinished;
        uiText($('logout-qq'), busy ? '正在退出 QQ…' : '退出 QQ 登录');
        uiText($('qq-logout-state'), qqLogoutError || (!state.current?.qq.logoutAvailable ? '当前接入端不支持在此页面退出，请在接入端自身界面操作。' : unfinished ? '请先处理所有排队、运行和待核对任务。' : ''));
        if (busy) {
            clearQr();
            uiText($('qr-state'), '正在退出 QQ 登录，请稍候…');
        }
        else if (qqLogoutSucceeded) {
            clearQr();
            uiText($('qr-state'), 'QQ 已退出，请刷新二维码重新登录；桥接已暂停。');
        }
        else if (connected) {
            clearQr();
            uiText($('qr-state'), 'QQ 已连接，无需扫码。');
        }
        else if (qrWasConnected || qqWasLoggingOut) {
            clearQr();
            uiText($('qr-state'), 'QQ 未连接；如登录已失效，可显示或刷新二维码。');
        }
        qrWasConnected = connected;
        qqWasLoggingOut = busy;
    }
    async function logoutQQ() {
        if (qrLoading || qqLogoutBusy())
            return;
        if (!state.current?.qq.logoutAvailable || qqUnfinished()) {
            say(!state.current?.qq.logoutAvailable ? '当前接入端不支持在此页面退出' : '请先处理所有未完成任务，再退出 QQ 登录', true);
            return;
        }
        qqLoggingOut = true;
        qqLogoutSucceeded = false;
        qqLogoutError = '';
        state.version++;
        syncQrState();
        try {
            const result = await api('qq/logout', 'POST', {});
            if (result?.ok !== true)
                throw Error('退出接口未确认成功，请检查 QQ 接入端状态');
            qqLogoutSucceeded = true;
            state.version++;
            try {
                await refresh();
            }
            catch (error) {
                qqLogoutError = '已确认退出，但管理页状态刷新失败：' + error.message;
                say(qqLogoutError, true);
                return;
            }
            say('QQ 已退出，桥接已暂停。');
        }
        catch (error) {
            qqLogoutError = '退出失败：' + error.message;
            state.version++;
            await refresh().catch(() => { });
            say(qqLogoutError, true);
        }
        finally {
            qqLoggingOut = false;
            syncQrState();
        }
    }
    async function loadQr(renew = false) {
        if (qrLoading || qqLogoutBusy() || state.current?.qq.connectionCount) {
            syncQrState();
            return;
        }
        qqLogoutSucceeded = false;
        qqLogoutError = '';
        qrLoading = true;
        syncQrState();
        $('qr').style.display = 'none';
        uiText($('qr-state'), renew ? '正在刷新…' : '正在加载二维码…');
        try {
            if (renew) {
                const result = await api('qq/refresh', 'POST', {});
                if (result?.ok !== true)
                    throw Error('刷新接口未确认成功，请稍后重试');
            }
            const r = await fetch('/api/qq/qr', { headers: managementHeaders() });
            if (!r.ok) {
                const d = await r.json();
                throw Error(d.error);
            }
            const blob = await r.blob();
            if (state.current?.qq.connectionCount || qqLogoutBusy())
                return;
            if (qrUrl)
                URL.revokeObjectURL(qrUrl);
            qrUrl = URL.createObjectURL(blob);
            $('qr').src = qrUrl;
            await $('qr').decode();
            if (state.current?.qq.connectionCount || qqLogoutBusy())
                return;
            $('qr').style.display = 'block';
            uiText($('qr-state'), '请用手机 QQ 扫描；失效时点击刷新。');
        }
        catch (e) {
            clearQr();
            if (state.current?.qq.connectionCount || qqLogoutBusy())
                return;
            const message = '二维码加载失败：' + e.message;
            uiText($('qr-state'), message);
            throw Error(message);
        }
        finally {
            qrLoading = false;
            syncQrState();
        }
    }
    $('show-qr').onclick = () => act(() => loadQr());
    $('refresh-qr').onclick = () => act(() => loadQr(true));
    $('logout-qq').onclick = logoutQQ;
    function sync() { if (state.current.qq.connectionCount && !qqLoggingOut && !state.current.qq.loggingOut)
        qqLogoutSucceeded = false; syncQrState(); }
    return { sync, loadQr };
}
