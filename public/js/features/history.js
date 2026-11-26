import { $, elem } from '../core/dom.js';
import { uiText, uiElem, uiAttr, uiTranslate } from '../i18n/index.js';
export function createHistory(context) {
    const { state, api, managementHeaders, refresh, act, say } = context;
    const names = { queued: '排队', running: '执行中', waiting: '等待确认', completed: '完成', failed: '失败', uncertain: '待核对', cancelled: '已停止／已处理' };
    const historyDayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
    const historyTimeFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    function beijingToday() { const parts = Object.fromEntries(historyDayFormat.formatToParts(new Date(Date.now())).map(part => [part.type, part.value])); return parts.year + '-' + parts.month + '-' + parts.day; }
    let historyTasks = [];
    let historyDate = beijingToday();
    let historyPage = 1;
    let historyTotal = 0;
    let historyTotalPages = 1;
    let historyFollowToday = true;
    let historyDateDraft = false;
    let historyLoaded = false;
    let historyLoading = false;
    let historyError = '';
    let historyVersion = 0;
    let historyController;
    let historyPending;
    $('history-date').value = historyDate;
    function clearHistoryView() {
        historyVersion++;
        historyController?.abort();
        historyController = undefined;
        historyPending = undefined;
        historyTasks = [];
        historyTotal = 0;
        historyTotalPages = 1;
        historyLoaded = false;
        historyLoading = false;
        historyError = '';
        for (const key of imagePreviews.keys())
            forgetPreview(key);
        renderTasks();
    }
    function renderHistoryControls() {
        uiText($('history-summary'), historyLoaded ? '{date} · 北京时间 · {mode} · 第 {page} / {pages} 页 · 共 {total} 条{state}' : '{date} · 北京时间 · {mode} · 第 {page} 页{state}', { date: historyDate, mode: () => uiTranslate(historyFollowToday ? '跟随今天' : '固定日期'), page: historyPage, pages: historyTotalPages, total: historyTotal, state: () => historyLoading ? uiTranslate(' · 正在查询…') : historyError ? uiTranslate(' · 查询失败') : '' });
        uiText($('history-error'), historyError);
        $('history-prev').disabled = historyLoading || !historyLoaded || historyPage <= 1;
        $('history-next').disabled = historyLoading || !historyLoaded || historyPage >= historyTotalPages;
    }
    function selectHistoryDate(date, followToday = false) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < '2000-01-01' || date > '9999-12-31' || !Number.isFinite(Date.parse(date + 'T00:00:00Z')) || new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) {
            say('请选择 2000–9999 年的有效日期', true);
            return;
        }
        historyDate = date;
        historyPage = 1;
        historyFollowToday = followToday;
        historyDateDraft = false;
        $('history-date').value = date;
        clearHistoryView();
        return refreshHistory();
    }
    function changeHistoryPage(page) {
        if (historyLoading || !historyLoaded || page < 1 || page > historyTotalPages)
            return;
        historyPage = page;
        clearHistoryView();
        return refreshHistory();
    }
    function refreshHistory(force = false) {
        const today = beijingToday();
        if (historyFollowToday && historyDate !== today) {
            historyDate = today;
            historyPage = 1;
            if (!historyDateDraft)
                $('history-date').value = today;
            clearHistoryView();
        }
        if (historyLoading && !force)
            return historyPending;
        historyController?.abort();
        const controller = new AbortController(), version = ++historyVersion, date = historyDate, page = historyPage;
        historyController = controller;
        historyLoading = true;
        historyError = '';
        renderHistoryControls();
        const pending = (async () => {
            try {
                const result = await api('tasks?date=' + encodeURIComponent(date) + '&page=' + page, 'GET', undefined, controller.signal);
                if (version !== historyVersion || controller.signal.aborted)
                    return;
                if (result?.date !== date || result.timeZone !== 'Asia/Shanghai' || result.page !== page || result.pageSize !== 50 || !Number.isSafeInteger(result.total) || result.total < 0 || !Number.isSafeInteger(result.totalPages) || result.totalPages < 1 || !Array.isArray(result.tasks) || result.tasks.length > 50)
                    throw Error('任务查询返回格式无效');
                historyTasks = result.tasks;
                historyTotal = result.total;
                historyTotalPages = result.totalPages;
                historyLoaded = true;
            }
            catch (error) {
                if (version !== historyVersion || controller.signal.aborted)
                    return;
                historyTasks = [];
                historyLoaded = false;
                historyError = '查询 ' + date + ' 的任务失败：' + error.message + '。请重新查询。';
            }
            finally {
                if (version === historyVersion) {
                    historyLoading = false;
                    historyController = undefined;
                    historyPending = undefined;
                    renderTasks();
                }
            }
        })();
        historyPending = pending;
        return pending;
    }
    const imagePreviews = new Map();
    const imageMimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    const imageList = (task, kind) => kind === 'input' ? (task.attachments || []) : (task.result_images || []);
    const imageSignature = images => JSON.stringify(images.map(image => [image.name, image.mimeType, image.sha256, image.size]));
    function forgetPreview(key) {
        const entry = imagePreviews.get(key);
        if (!entry)
            return;
        imagePreviews.delete(key);
        entry.controller.abort();
        for (const url of entry.urls)
            URL.revokeObjectURL(url);
    }
    function syncImagePreviews() {
        for (const [key, entry] of imagePreviews) {
            const task = historyTasks.find(task => task.id === entry.taskId);
            if (!task || task.media_cleaned_at != null || imageSignature(imageList(task, entry.kind)) !== entry.signature)
                forgetPreview(key);
        }
    }
    function imageSection(task, kind) {
        if (task.media_cleaned_at != null)
            return;
        const images = imageList(task, kind), count = kind === 'input' ? (task.inputImageCount ?? images.length) : images.length;
        if (!count)
            return;
        const key = task.id + ':' + kind, entry = imagePreviews.get(key), box = elem('div', '', 'task-images');
        box.dataset.imageKey = key;
        box.append(uiElem('div', kind === 'input' ? '输入图片 {count} 张' : '生成图片 {count} 张', 'meta', { count }));
        if (!images.length) {
            box.append(uiElem('p', '图片尚未完成下载或校验，暂不能预览。', 'muted'));
            return box;
        }
        const button = uiElem('button', entry?.loading ? '取消加载' : entry?.error ? '重试查看图片' : entry ? '收起图片' : '查看图片', 'secondary');
        button.disabled = context.media.mediaCleaning;
        button.onclick = () => {
            if (entry && !entry.error) {
                forgetPreview(key);
                renderTasks();
            }
            else
                void loadTaskImages(task.id, kind);
        };
        box.append(button);
        if (entry?.loading)
            box.append(uiElem('p', '正在加载已验证图片…', 'muted'));
        else if (entry?.error)
            box.append(uiElem('p', '图片加载失败：' + entry.error, 'muted'));
        else if (entry) {
            const gallery = elem('div', '', 'image-preview');
            entry.urls.forEach((url, index) => { const figure = document.createElement('figure'), image = document.createElement('img'); uiAttr(image, 'alt', (kind === 'input' ? '输入图片' : '生成图片') + ' ' + (index + 1)); image.src = url; figure.append(image, elem('figcaption', images[index].name)); gallery.append(figure); });
            box.append(gallery);
        }
        return box;
    }
    async function loadTaskImages(taskId, kind) {
        const task = historyTasks.find(task => task.id === taskId);
        if (!task || task.media_cleaned_at != null || context.media.mediaCleaning)
            return;
        const images = imageList(task, kind), key = taskId + ':' + kind;
        if (!images.length || images.length > 4)
            return;
        forgetPreview(key);
        while (imagePreviews.size >= 2)
            forgetPreview(imagePreviews.keys().next().value);
        const entry = { taskId, kind, signature: imageSignature(images), urls: [], bytes: 0, loading: true, error: '', controller: new AbortController() };
        imagePreviews.set(key, entry);
        renderTasks();
        const urls = [];
        let bytes = 0;
        try {
            for (const [index, metadata] of images.entries()) {
                const response = await fetch('/api/tasks/' + encodeURIComponent(taskId) + '/images/' + kind + '/' + index, { headers: managementHeaders(), cache: 'no-store', redirect: 'error', signal: entry.controller.signal });
                if (!response.ok) {
                    const error = await response.json();
                    throw Error(error.error || '图片读取失败');
                }
                const blob = await response.blob();
                if (!imageMimeTypes.has(blob.type) || blob.type !== metadata.mimeType || blob.size !== metadata.size || blob.size > 10 * 1024 * 1024 || (bytes += blob.size) > 25 * 1024 * 1024)
                    throw Error('图片类型或大小与归档信息不一致');
                if (entry.controller.signal.aborted || imagePreviews.get(key) !== entry)
                    return;
                urls.push(URL.createObjectURL(blob));
            }
            if (entry.controller.signal.aborted || imagePreviews.get(key) !== entry)
                return;
            for (const [otherKey, other] of imagePreviews) {
                if (otherKey !== key && bytes + [...imagePreviews.values()].reduce((sum, value) => sum + value.bytes, 0) > 32 * 1024 * 1024)
                    forgetPreview(otherKey);
            }
            entry.urls = urls.splice(0);
            entry.bytes = bytes;
        }
        catch (error) {
            if (imagePreviews.get(key) === entry && !entry.controller.signal.aborted)
                entry.error = error.message || '图片读取失败';
        }
        finally {
            for (const url of urls)
                URL.revokeObjectURL(url);
            if (imagePreviews.get(key) === entry)
                entry.loading = false;
            renderTasks();
        }
    }
    const approvalAuditOpen = new Set();
    function approvalSection(task) {
        if (!task.approvals?.length)
            return null;
        const details = document.createElement('details');
        details.className = 'approval-audit';
        details.open = approvalAuditOpen.has(task.id);
        details.addEventListener('toggle', () => {
            if (!details.isConnected)
                return;
            if (details.open)
                approvalAuditOpen.add(task.id);
            else
                approvalAuditOpen.delete(task.id);
        });
        details.append(uiElem('summary', '权限审批记录（{count}）', undefined, { count: task.approvals.length }));
        const states = { pending: '等待审批', submitting: '正在提交审批', submitted: '审批决定已提交', closed: '审批已结束', uncertain: '审批提交结果待核对' };
        const scopes = { once: '仅本次', conversation: '当前 Antigravity 对话', global: 'Antigravity 全局' };
        const outcomes = { submitted: '提交已确认', uncertain: '提交结果待核对', stale: '审批已失效' };
        const types = { command: '命令执行', unsandboxed: '沙箱外执行', read_file: '读取文件', write_file: '写入文件', read_url: '读取网页', execute_url: '浏览器操作', download_url: '下载文件', mcp: 'MCP 工具' };
        for (const a of task.approvals) {
            const row = elem('div', '', 'approval-record');
            row.dataset.approvalId = 'A' + a.id;
            row.append(uiElem('p', '审批 {id} · {state}', 'meta', { id: 'A' + a.id, state: () => uiTranslate(states[a.status] || a.status) }), elem('pre', a.approval.command));
            row.append(uiElem('p', '权限类型：{type}', 'muted', { type: () => uiTranslate(types[a.approval.action || 'command'] || a.approval.action) }));
            if (a.approval.description)
                row.append(uiElem('p', '请求说明：{description}', 'muted', { description: a.approval.description }));
            if (a.approval.reason)
                row.append(uiElem('p', '申请原因：{reason}', 'muted', { reason: a.approval.reason }));
            if (a.approval.source)
                row.append(uiElem('p', '子代理审批：{name} · {id}', 'muted', { name: a.approval.source.name, id: a.approval.source.cascadeId }), uiElem('p', '当前对话授权作用于该子代理会话。', 'muted'));
            if (a.approval.execution?.commandLine && a.approval.execution.commandLine !== a.approval.command)
                row.append(uiElem('p', '桌面执行命令记录：', 'muted'), elem('pre', a.approval.execution.commandLine));
            if (a.approval.execution?.proposedCommandLine && a.approval.execution.proposedCommandLine !== a.approval.command && a.approval.execution.proposedCommandLine !== a.approval.execution.commandLine)
                row.append(uiElem('p', '桌面拟执行命令：', 'muted'), elem('pre', a.approval.execution.proposedCommandLine));
            if (a.approval.shell)
                row.append(uiElem('p', '执行环境：{shell}', 'muted', { shell: a.approval.shell }));
            if (a.approval.cwd)
                row.append(uiElem('p', '工作目录：{cwd}', 'muted', { cwd: a.approval.cwd }));
            if (a.decision) {
                row.append(uiElem('p', a.decision.allow ? '允许 · {scope}' : '拒绝 · {reason}', undefined, { scope: () => a.decision.allow ? uiTranslate(scopes[a.decision.scope] || a.decision.scope) : '', reason: () => a.decision.reason || uiTranslate('未填写替代说明') }));
                row.append(uiElem('p', '审批人：{actor} · 决定时间：{date}', 'muted', { actor: a.actorId || '—', date: a.decidedAt ? historyTimeFormat.format(new Date(a.decidedAt)) : '—' }));
            }
            else
                row.append(uiElem('p', '尚无 QQ 审批决定', 'muted'));
            if (a.approval.scopes.some(scope => scope !== 'once'))
                row.append(uiElem('p', '持久授权规则：{rule}', 'muted', { rule: a.approval.rule }));
            row.append(uiElem('p', '提交结果：{outcome}', 'muted', { outcome: () => uiTranslate(outcomes[a.outcome] || '尚未提交') }));
            details.append(row);
        }
        return details;
    }
    const taskViews = new Map();
    const emptyMessage = elem('p', '', 'muted');
    // Keep unchanged nodes in place: even appending an existing node can discard a selection.
    function reconcileChildren(parent, nodes) {
        const wanted = new Set(nodes);
        for (const child of [...parent.childNodes])
            if (!wanted.has(child))
                child.remove();
        let cursor = parent.firstChild;
        for (const node of nodes) {
            if (node === cursor)
                cursor = cursor.nextSibling;
            else
                parent.insertBefore(node, cursor);
        }
    }
    function updatePart(view, name, value, build) {
        const signature = JSON.stringify(value);
        let part = view.parts.get(name);
        if (!part || signature !== part.signature) {
            const built = build();
            part = { signature, nodes: (Array.isArray(built) ? built : [built]).filter(Boolean) };
            view.parts.set(name, part);
        }
        return part.nodes;
    }
    function renderTask(view, t) {
        const nodes = [];
        const part = (name, value, build) => nodes.push(...updatePart(view, name, value, build));
        if (view.box.dataset.status !== (t.status || ''))
            view.box.dataset.status = t.status || '';
        part('meta', [t.created_at, t.source, t.status], () => uiElem('div', '{date}（北京时间） · {id} · {source} · {status}', 'meta', { date: historyTimeFormat.format(new Date(t.created_at)), id: t.id.slice(0, 8), source: t.source, status: () => uiTranslate(names[t.status] || t.status) }));
        part('prompt', t.prompt, () => elem('pre', t.prompt));
        part('persona', t.persona_rule, () => t.persona_rule && uiElem('p', '本轮人设：{name} · 版本 {version}', 'meta', { name: t.persona_rule.name, version: t.persona_rule.version }));
        const previousApproval = view.parts.get('approval')?.nodes[0];
        part('approval', t.approvals, () => {
            const section = approvalSection(t);
            if (section && previousApproval)
                section.open = previousApproval.open;
            return section;
        });
        part('cleaned', t.media_cleaned_at != null, () => t.media_cleaned_at != null && uiElem('p', '图片缓存已清理', 'muted'));
        const images = kind => {
            const preview = imagePreviews.get(t.id + ':' + kind);
            part(kind, [t.media_cleaned_at, t.inputImageCount, imageList(t, kind), !!preview, preview?.loading, preview?.error, preview?.urls], () => imageSection(t, kind));
        };
        images('input');
        if (t.result) {
            if (!view.reply) {
                const details = document.createElement('details'), text = elem('pre', t.result);
                details.open = true;
                details.append(uiElem('summary', '回复'), text);
                view.reply = { details, text };
            }
            if (view.reply.text.textContent !== t.result)
                view.reply.text.textContent = t.result;
            nodes.push(view.reply.details);
        }
        images('output');
        part('files', [t.files, t.result_files], () => [['收到文件', t.files], ['生成文件', t.result_files]].flatMap(([label, files]) => (files || []).map(file => uiElem('p', '{label} · {name} · {bytes}', 'muted', { label: () => uiTranslate(label), name: file.name, bytes: context.media.mediaBytes(file.size) }))));
        part('error', t.error, () => t.error && uiElem('pre', t.error));
        const deliveries = (t.deliveries || []).filter(d => d.status !== 'sent').map(d => ({ status: d.status, error: d.error }));
        part('deliveries', deliveries, () => deliveries.map(d => uiElem('pre', 'QQ 回传状态：{status} {error}', undefined, { status: () => uiTranslate(d.status), error: () => uiTranslate(d.error || '') })));
        const action = ['queued', 'running', 'waiting', 'uncertain'].includes(t.status) ? (t.status === 'uncertain' ? 'resolve' : 'stop') : '';
        part('action', action, () => {
            if (!action)
                return;
            const button = uiElem('button', action === 'resolve' ? '已核对桌面，标记已处理' : '停止任务', 'secondary');
            button.onclick = () => act(() => api('tasks/' + t.id + '/cancel', 'POST', {}));
            return button;
        });
        reconcileChildren(view.box, nodes);
        for (const button of view.box.querySelectorAll('.task-images > button'))
            button.disabled = context.media.mediaCleaning;
    }
    function renderTasks() {
        syncImagePreviews();
        renderHistoryControls();
        const visible = new Set(historyTasks.map(t => t.id)), nodes = [];
        for (const id of taskViews.keys())
            if (!visible.has(id))
                taskViews.delete(id);
        for (const t of historyTasks) {
            let view = taskViews.get(t.id);
            if (!view) {
                const box = elem('div', '', 'task');
                box.dataset.taskId = t.id;
                view = { box, parts: new Map() };
                taskViews.set(t.id, view);
            }
            renderTask(view, t);
            nodes.push(view.box);
        }
        if (!historyTasks.length) {
            uiText(emptyMessage, historyLoading ? '正在加载所选日期的任务…' : historyError ? '任务未加载，请重试查询。' : historyLoaded ? (historyTotal ? '此页暂无任务，请返回上一页。' : '该日暂无任务。') : '请选择日期查询任务。');
            nodes.push(emptyMessage);
        }
        reconcileChildren($('tasks'), nodes);
    }
    window.addEventListener('pagehide', () => {
        historyVersion++;
        historyController?.abort();
        for (const key of imagePreviews.keys())
            forgetPreview(key);
    });
    $('history-date').oninput = () => { historyDateDraft = true; };
    $('history-date').onkeydown = event => {
        if (event.key === 'Enter')
            void selectHistoryDate($('history-date').value);
    };
    $('history-query').onclick = () => selectHistoryDate($('history-date').value);
    $('history-today').onclick = () => selectHistoryDate(beijingToday(), true);
    $('history-prev').onclick = () => changeHistoryPage(Math.min(historyPage - 1, historyTotalPages));
    $('history-next').onclick = () => changeHistoryPage(historyPage + 1);
    $('refresh').onclick = async () => {
        try {
            await refresh(true, true);
            if (!historyError)
                say('任务记录已刷新');
        }
        catch (error) {
            say(error.message, true);
        }
    };
    function clearImagePreviews() { for (const key of imagePreviews.keys())
        forgetPreview(key); }
    return { clearImagePreviews, loadTaskImages,
        get historyError() { return historyError; },
        refreshHistory,
        renderTasks };
}
