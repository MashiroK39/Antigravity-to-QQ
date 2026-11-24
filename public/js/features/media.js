import { $ } from '../core/dom.js';
import { uiText, uiTranslate } from '../i18n/index.js';
export function createMediaCache(context) {
    const { state, api, refresh, say } = context;
    let mediaStats;
    let mediaLoading = false;
    let mediaCleaning = false;
    let mediaSaving = false;
    let mediaRetentionDirty = false;
    let mediaStatsAt = 0;
    function mediaBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes < 0)
            return '未知';
        if (bytes < 1024)
            return bytes + ' B';
        if (bytes < 1024 * 1024)
            return (bytes / 1024).toFixed(1) + ' KiB';
        if (bytes < 1024 * 1024 * 1024)
            return (bytes / 1024 / 1024).toFixed(1) + ' MiB';
        return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GiB';
    }
    const mediaCount = value => Array.isArray(value) ? value.length : Number.isSafeInteger(value) && value >= 0 ? value : 0;
    const mediaBusy = () => mediaLoading || mediaCleaning || mediaSaving;
    function syncMediaControls() {
        const busy = mediaBusy(), running = Boolean(mediaStats?.running);
        $('refresh-media-cache').disabled = busy;
        for (const id of ['cleanup-media-expired', 'cleanup-media-all', 'save-media-retention'])
            $(id).disabled = busy || running;
        $('media-retention-enabled').disabled = $('media-retention-days').disabled = mediaSaving;
    }
    function syncMediaRetention() {
        const saved = state.current?.config.mediaRetention || { enabled: false, days: 30 };
        if (!mediaRetentionDirty && !mediaSaving) {
            $('media-retention-enabled').checked = saved.enabled;
            $('media-retention-days').value = String(saved.days);
        }
        uiText($('media-retention-saved'), '已保存：自动清理{state}，保留 {days} 天。{draft}', { state: () => uiTranslate(saved.enabled ? '开启' : '关闭'), days: saved.days, draft: () => mediaRetentionDirty ? uiTranslate(' 当前修改尚未保存。') : '' });
        syncMediaControls();
    }
    function mediaRetentionSettings() {
        const raw = $('media-retention-days').value.trim(), days = Number(raw);
        if (!raw || !Number.isInteger(days) || days < 1 || days > 3650)
            throw Error('图片保留天数必须为 1–3650 的整数');
        return { enabled: $('media-retention-enabled').checked, days };
    }
    function renderMediaStats() {
        if (!mediaStats)
            return;
        const stats = mediaStats, qqDetails = () => stats.qqBytes === undefined ? uiTranslate(' · 隔离 QQ 分项统计尚未提供') : uiTranslate(' · 桥接归档 {bridge} · 隔离 QQ 原始图片 {qq}（{files} 个文件，保护 {protected} 个）', { bridge: () => uiTranslate(mediaBytes(stats.bridgeBytes)), qq: () => uiTranslate(mediaBytes(stats.qqBytes)), files: mediaCount(stats.qqFileCount), protected: mediaCount(stats.protectedQqFiles) });
        uiText($('media-cache-summary'), '总占用 {bytes} · {files} 个文件{qqDetails} · {tasks} 个有缓存的桥接任务 · {protected} 个受保护任务 · {unmanaged} 个其他目录 · {skipped} 个跳过目录{running}', { bytes: () => uiTranslate(mediaBytes(stats.bytes)), files: stats.fileCount, qqDetails, tasks: stats.taskCount, protected: stats.protectedTaskCount, unmanaged: mediaCount(stats.unmanagedDirectories), skipped: mediaCount(stats.skippedDirectories), running: () => stats.running ? uiTranslate(' · 正在清理…') : '' });
        const run = mediaStats.lastRun;
        if (run)
            uiText($('media-cache-last-run'), '上次{mode}清理：{date}，清理 {tasks} 个桥接任务及 {qqFiles} 个隔离 QQ 原始图片文件，共删除 {files} 个文件，释放 {bytes}，跳过 {skippedTasks} 个任务及 {skippedQqFiles} 个 QQ 文件，错误 {errors} 项。', { mode: () => uiTranslate(run.automatic ? '自动' : '手动'), date: new Date(run.at).toLocaleString(), tasks: run.deletedTasks, qqFiles: mediaCount(run.deletedQqFiles), files: run.deletedFiles, bytes: () => uiTranslate(mediaBytes(run.freedBytes)), skippedTasks: run.skippedTasks, skippedQqFiles: mediaCount(run.skippedQqFiles), errors: mediaCount(run.errors) });
        else
            uiText($('media-cache-last-run'), '尚无清理记录。');
        syncMediaControls();
    }
    let mediaStatsError = false;
    async function refreshMediaStats() {
        if (mediaLoading || mediaCleaning)
            return;
        mediaLoading = true;
        mediaStatsAt = Date.now();
        syncMediaControls();
        try {
            const stats = await api('media-cache');
            if (!stats || !['bytes', 'fileCount', 'taskCount', 'protectedTaskCount'].every(key => Number.isSafeInteger(stats[key]) && stats[key] >= 0))
                throw Error('图片缓存统计格式无效');
            mediaStats = stats;
            if (mediaStatsError) {
                uiText($('media-cache-state'), '');
                mediaStatsError = false;
            }
            renderMediaStats();
            return true;
        }
        catch (error) {
            mediaStatsError = true;
            uiText($('media-cache-state'), '统计读取失败：' + error.message);
            return false;
        }
        finally {
            mediaLoading = false;
            syncMediaControls();
        }
    }
    async function saveMediaRetention() {
        if (mediaBusy() || mediaStats?.running)
            return;
        let settings;
        try {
            settings = mediaRetentionSettings();
        }
        catch (error) {
            say(error.message, true);
            return;
        }
        mediaSaving = true;
        syncMediaControls();
        let saved = false;
        try {
            await api('settings', 'POST', { mediaRetention: settings });
            saved = true;
            state.version++;
            if (state.current)
                state.current.config.mediaRetention = settings;
            mediaRetentionDirty = $('media-retention-enabled').checked !== settings.enabled || Number($('media-retention-days').value) !== settings.days;
            await refresh();
            say('图片清理设置已保存');
        }
        catch (error) {
            say((saved ? '设置已保存，但状态刷新失败：' : '保存失败：') + error.message, true);
        }
        finally {
            mediaSaving = false;
            syncMediaRetention();
        }
    }
    async function cleanupMedia(mode) {
        if (mediaBusy() || mediaStats?.running)
            return;
        mediaCleaning = true;
        mediaStatsError = false;
        syncMediaControls();
        context.history.renderTasks();
        uiText($('media-cache-state'), '正在预览可清理图片…');
        let completed = false;
        try {
            const plan = await api('media-cache/preview', 'POST', { mode });
            if (!plan?.planId || !['taskCount', 'fileCount', 'bytes', 'protectedTaskCount'].every(key => Number.isSafeInteger(plan[key]) && plan[key] >= 0) || !['qqFileCount', 'bridgeFileCount'].every(key => plan[key] === undefined || (Number.isSafeInteger(plan[key]) && plan[key] >= 0)))
                throw Error('清理预览格式无效');
            const qqFiles = mediaCount(plan.qqFileCount), bridgeFiles = plan.bridgeFileCount ?? plan.fileCount - qqFiles;
            if (!plan.taskCount && !qqFiles) {
                uiText($('media-cache-state'), '没有符合条件的可清理图片；受保护任务 {count} 个。', { count: plan.protectedTaskCount });
                return;
            }
            const scope = mode === 'expired' ? uiTranslate('清理过期图片（已保存保留天数：{days} 天）', { days: plan.days }) : uiTranslate('清空可清理缓存');
            if (!window.confirm(uiTranslate('{scope}？\n桥接图片归档：{tasks} 个任务，{bridgeFiles} 个文件。\n隔离 QQ 原始图片：{qqFiles} 个文件。\n共删除 {files} 个文件，占用 {bytes}。\n受保护任务 {protected} 个将跳过；最近 1 小时及未结束任务引用的 QQ 原始图片也会保留。清理后相关图片无法再预览；任务文字、日常 QQ、数据库、登录数据与二维码保留。', { scope, tasks: plan.taskCount, bridgeFiles, qqFiles, files: plan.fileCount, bytes: () => uiTranslate(mediaBytes(plan.bytes)), protected: plan.protectedTaskCount }))) {
                uiText($('media-cache-state'), '已取消清理，未删除图片。');
                return;
            }
            uiText($('media-cache-state'), '正在清理，请稍候…');
            const result = await api('media-cache/cleanup', 'POST', { planId: plan.planId });
            completed = true;
            state.version++;
            context.history.clearImagePreviews();
            if (mediaStats)
                mediaStats = { ...mediaStats, lastRun: result, running: false };
            const errors = mediaCount(result.errors);
            uiText($('media-cache-state'), '清理完成：清理 {tasks} 个桥接任务及 {qqFiles} 个隔离 QQ 原始图片文件，共删除 {files} 个文件，释放 {bytes}。{errors}', { tasks: result.deletedTasks, qqFiles: mediaCount(result.deletedQqFiles), files: result.deletedFiles, bytes: () => uiTranslate(mediaBytes(result.freedBytes)), errors: () => errors ? uiTranslate(' 有 {count} 项失败，请刷新统计后核对。', { count: errors }) : '' });
            renderMediaStats();
            await refresh(true, true);
        }
        catch (error) {
            const message = (completed ? '清理已完成，但任务状态刷新失败：' : '清理未确认完成：') + error.message;
            uiText($('media-cache-state'), message);
            say(message, true);
        }
        finally {
            mediaCleaning = false;
            syncMediaControls();
            context.history.renderTasks();
            if (completed)
                await refreshMediaStats();
        }
    }
    $('media-retention-enabled').onchange = $('media-retention-days').oninput = () => { mediaRetentionDirty = true; syncMediaRetention(); };
    $('save-media-retention').onclick = saveMediaRetention;
    $('refresh-media-cache').onclick = () => refreshMediaStats();
    $('cleanup-media-expired').onclick = () => cleanupMedia('expired');
    $('cleanup-media-all').onclick = () => cleanupMedia('all');
    return { cleanupMedia, mediaBusy,
        mediaBytes,
        get mediaCleaning() { return mediaCleaning; },
        get mediaStatsAt() { return mediaStatsAt; },
        refreshMediaStats,
        syncMediaRetention };
}
