import { $ } from '../core/dom.js';
import { uiText, uiTranslate } from '../i18n/index.js';
export function createBackup(context) {
    const { state, managementHeaders } = context;
    let databaseExportController;
    let databaseExportUrl;
    let databaseExportUrlTimer;
    function syncBackupControls() {
        $('export-database').disabled = !state.current || !!databaseExportController;
        $('cancel-database-export').hidden = !databaseExportController;
        $('cancel-database-export').disabled = !!databaseExportController?.signal.aborted;
        $('data-backup').setAttribute('aria-busy', String(!!databaseExportController));
        uiText($('export-database'), databaseExportController ? '正在导出…' : '导出数据库快照');
    }
    function clearBackupUrl() {
        clearTimeout(databaseExportUrlTimer);
        databaseExportUrlTimer = undefined;
        if (databaseExportUrl)
            URL.revokeObjectURL(databaseExportUrl);
        databaseExportUrl = undefined;
    }
    async function exportDatabase() {
        if (databaseExportController || !state.current)
            return;
        const controller = new AbortController();
        databaseExportController = controller;
        syncBackupControls();
        uiText($('database-backup-state'), '正在生成并校验数据库快照…');
        try {
            const response = await fetch('/api/backups/database', { method: 'POST', headers: managementHeaders(true), body: '{}', signal: controller.signal, cache: 'no-store' });
            if (!response.ok) {
                let detail;
                try {
                    detail = await response.json();
                }
                catch { }
                throw Error(detail?.error || '数据库快照导出失败，请重试。');
            }
            const match = /^attachment;\s*filename="(agy-qq-[A-Za-z0-9-]+\.sqlite)"$/.exec(response.headers.get('Content-Disposition') || '');
            if (response.headers.get('Content-Type') !== 'application/octet-stream' || !match || match[1].length > 128)
                throw Error('数据库快照响应无效，请重试。');
            const blob = await response.blob();
            controller.signal.throwIfAborted();
            if (blob.size < 100 || blob.size !== Number(response.headers.get('Content-Length')) || String.fromCharCode(...new Uint8Array(await blob.slice(0, 16).arrayBuffer())) !== 'SQLite format 3\0')
                throw Error('数据库快照响应无效，请重试。');
            controller.signal.throwIfAborted();
            clearBackupUrl();
            databaseExportUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = databaseExportUrl;
            link.download = match[1];
            document.body.append(link);
            try {
                link.click();
            }
            finally {
                link.remove();
            }
            databaseExportUrlTimer = setTimeout(clearBackupUrl, 60000);
            uiText($('database-backup-state'), '快照已就绪，已交给浏览器下载：{name}', { name: match[1] });
        }
        catch (error) {
            const cancelled = controller.signal.aborted;
            controller.abort();
            if (cancelled)
                uiText($('database-backup-state'), '数据库快照导出已取消。');
            else
                uiText($('database-backup-state'), '导出失败：{error}', { error: () => uiTranslate(error.message) });
        }
        finally {
            if (databaseExportController === controller)
                databaseExportController = undefined;
            syncBackupControls();
        }
    }
    function cancelDatabaseExport() {
        if (!databaseExportController)
            return;
        databaseExportController.abort();
        uiText($('database-backup-state'), '正在取消导出…');
        syncBackupControls();
    }
    window.addEventListener('pagehide', () => { databaseExportController?.abort(); clearBackupUrl(); });
    $('export-database').onclick = exportDatabase;
    $('cancel-database-export').onclick = cancelDatabaseExport;
    return { exportDatabase, syncBackupControls };
}
