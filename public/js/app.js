import { $ } from './core/dom.js';
import { createApi } from './core/api.js';
import { createNotice } from './core/notice.js';
import { initI18n, uiElem } from './i18n/index.js';
import { createNavigation } from './features/navigation.js';
import { createBackup } from './features/backup.js';
import { createGroupSettings } from './features/groups.js';
import { createPersonas } from './features/personas.js';
import { createSessions } from './features/sessions.js';
import { createGeneration } from './features/generation.js';
import { createMediaCache } from './features/media.js';
import { createHistory } from './features/history.js';
import { createQQLogin } from './features/qq.js';
import { createAccessSettings } from './features/access.js';
import { createNotifications } from './features/notifications.js';
import { createDesktopControls } from './features/desktop.js';
export function createDashboard() {
    initI18n();
    const state = { current: undefined, version: 0 };
    const { api, managementHeaders } = createApi();
    const say = createNotice();
    const context = { state, api, managementHeaders, say, refresh, act };
    let initialized = false;
    const globallyUnfinished = (includeSending = false) => typeof state.current?.bridge.hasUnfinishedTasks === 'boolean' ? state.current.bridge.hasUnfinishedTasks : (state.current?.tasks || []).some(t => ['queued', 'running', 'waiting', 'uncertain'].includes(t.status) || (includeSending && (t.deliveries || []).some(d => d.status === 'sending')));
    async function refresh(includeHistory = true, forceHistory = false) {
        const version = state.version, next = await api('status');
        if (version !== state.version)
            return;
        state.current = next;
        const c = state.current.config;
        const statusEl = $('status');
        const pill = (text, cls, panel, values) => {
            const node = uiElem('span', text, cls, values);
            node.dataset.jump = panel;
            return node;
        };
        statusEl.replaceChildren(
            pill(c.enabled ? '桥接已启用' : '桥接已暂停', 'pill ' + (c.enabled ? 'good' : ''), 'desktop-control'),
            pill(state.current.qq.connectionCount ? 'QQ 已连接' : 'QQ 未连接', 'pill ' + (state.current.qq.connectionCount ? 'good' : 'bad'), 'qq-login'),
            pill('待核对任务 {count}', 'pill', 'task-history', { count: state.current.bridge.blockers.length })
        );
        if (state.current.bridge.parallelLimit > 1)
            statusEl.append(pill('运行任务 {count} / {limit}', 'pill', 'task-history', { count: (state.current.bridge.runningTaskIds ?? state.current.bridge.activeTaskIds)?.length ?? 0, limit: state.current.bridge.parallelLimit }));
        context.qq.sync();
        context.media.syncMediaRetention();
        if (!initialized) {
            for (const feature of [context.access, context.notifications, context.personas, context.groups, context.generation])
                feature.initialize();
            initialized = true;
        }
        context.notifications.sync();
        context.generation.sync();
        context.desktop.sync();
        context.personas.syncPersonaLibrary();
        context.backup.syncBackupControls();
        context.sessions.renderSessions();
        if (!$('qq-sessions').hidden)
            void context.sessions.refreshPrivateHistories();
        context.history.renderTasks();
        if (includeHistory)
            await context.history.refreshHistory(forceHistory);
    }
    async function act(fn) {
        try {
            await fn();
            await refresh(true, true);
            say('操作完成');
        }
        catch (e) {
            say(e.message, true);
        }
    }
    context.globallyUnfinished = globallyUnfinished;
    context.navigation = createNavigation(context);
    $('status').addEventListener('click', event => {
        const target = event.target.closest?.('[data-jump]');
        if (target?.dataset.jump)
            context.navigation.activateFeature(target.dataset.jump);
    });
    context.backup = createBackup(context);
    context.groups = createGroupSettings(context);
    context.personas = createPersonas(context);
    context.sessions = createSessions(context);
    context.generation = createGeneration(context);
    context.media = createMediaCache(context);
    context.history = createHistory(context);
    context.qq = createQQLogin(context);
    context.access = createAccessSettings(context);
    context.notifications = createNotifications(context);
    context.desktop = createDesktopControls(context);
    context.history.renderTasks();
    refresh(false).then(() => {
        void context.history.refreshHistory();
        void context.media.refreshMediaStats();
        if (!state.current.qq.connectionCount)
            return context.qq.loadQr();
    }).catch(e => say(e.message, true));
    setInterval(() => refresh().then(() => {
        if (!context.media.mediaBusy() && Date.now() - context.media.mediaStatsAt >= 30000)
            void context.media.refreshMediaStats();
    }).catch(e => say(e.message, true)), 3000);
    return context;
}
export const dashboard = createDashboard();
