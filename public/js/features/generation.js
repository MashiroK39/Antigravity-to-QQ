import { $, elem } from '../core/dom.js';
import { uiText, uiElem, uiTranslate } from '../i18n/index.js';
export function createGeneration(context) {
    const { state, api, act, globallyUnfinished } = context;
    let generationCatalog;
    let generationCatalogBinding;
    let generationLoading = false;
    const generationBinding = () => { const d = state.current?.config.desktop; return d ? JSON.stringify([d.endpoint, d.targetId, d.conversationKey]) : JSON.stringify(['auto', state.current?.config.endpoints || []]); };
    const generationDraft = () => ({ model: $('generation-model').value, thinkingLevel: $('generation-thinking').value });
    function generationSelect(select, options, value, emptyLabel) {
        const empty = uiElem('option', emptyLabel);
        empty.value = '';
        select.replaceChildren(empty);
        for (const item of options) {
            const option = item.available ? elem('option', item.label) : uiElem('option', '{label}（当前不可用）', undefined, { label: item.label });
            option.value = item.id;
            option.disabled = !item.available;
            select.append(option);
        }
        if (value && !options.some(item => item.id === value)) {
            const saved = uiElem('option', '{label}（保留值，尚未验证）', undefined, { label: value });
            saved.value = value;
            select.append(saved);
        }
        select.value = value || '';
    }
    function renderGeneration(draft) {
        const models = generationCatalog?.models || [];
        generationSelect($('generation-model'), models, draft.model, '跟随桌面（不指定模型）');
        const model = models.find(item => item.id === draft.model), levels = model?.thinkingLevels || [];
        generationSelect($('generation-thinking'), levels, draft.thinkingLevel, draft.model ? '使用该模型的桌面默认等级' : '跟随桌面');
        $('generation-thinking').disabled = !draft.model || (!levels.length && !draft.thinkingLevel);
        uiText($('generation-current'), generationCatalog ? '读取时桌面选择：{label}' : '', { label: generationCatalog?.current.label });
        let hint = '不指定模型时，保留桌面当前模型与思考等级。';
        if (draft.model) {
            if (!model)
                hint = '此模型保留在输入中，但尚未在当前目录中验证。请读取可用选项或明确选择跟随桌面。';
            else if (!model.available)
                hint = '所选模型当前不可用，请选择其他模型或跟随桌面。';
            else if (draft.thinkingLevel && !levels.some(item => item.id === draft.thinkingLevel && item.available))
                hint = '保留的思考等级不适用于当前模型，请重新选择等级或该模型默认值。';
            else if (!levels.length)
                hint = '此模型没有单独的思考等级选项。';
            else {
                const level = levels.find(item => item.id === model.defaultThinkingLevel);
                if (level) {
                    uiText($('generation-hint'), '本次读取到的模型默认等级：{level}', { level: level.label });
                    return;
                }
                hint = '未能识别该模型的默认等级，请明确选择可用等级。';
            }
        }
        uiText($('generation-hint'), hint);
    }
    function syncGenerationControls() {
        const unavailable = (!state.current?.config.desktop && !state.current?.config.endpoints?.length) || state.current.config.enabled || state.current.bridge.activeTaskId || state.current.bridge.blockers.length || globallyUnfinished();
        $('load-generation').disabled = generationLoading || Boolean(unavailable);
        $('save-generation').disabled = generationLoading;
        if (generationCatalogBinding && generationCatalogBinding !== generationBinding()) {
            const draft = generationDraft();
            generationCatalog = undefined;
            generationCatalogBinding = undefined;
            renderGeneration(draft);
            uiText($('generation-load-state'), '运行窗口或调试地址已改变，请重新读取可用选项。保留的设置尚未验证。');
        }
    }
    async function loadGeneration() {
        if (generationLoading)
            return;
        if (!state.current?.config.desktop && !state.current?.config.endpoints?.length)
            throw Error('请先配置 Antigravity 调试地址');
        generationLoading = true;
        syncGenerationControls();
        uiText($('generation-load-state'), '正在读取桌面模型菜单，请保持窗口空闲…');
        try {
            const binding = generationBinding(), catalog = await api('generation-options', 'POST', {});
            if (binding !== generationBinding())
                throw Error('运行窗口或调试地址已改变，请重新读取');
            if (!catalog?.current || !Array.isArray(catalog.models))
                throw Error('桌面返回的模型选项格式无效');
            generationCatalog = catalog;
            generationCatalogBinding = binding;
            renderGeneration(generationDraft());
            context.sessions.renderSessions();
            uiText($('generation-load-state'), '可用选项已读取。选择并保存后，从下一轮任务开始使用。');
        }
        catch (error) {
            const draft = generationDraft();
            generationCatalog = undefined;
            generationCatalogBinding = undefined;
            renderGeneration(draft);
            uiText($('generation-load-state'), '读取失败：' + error.message + '。已保留当前输入和保存值。');
            throw error;
        }
        finally {
            generationLoading = false;
            syncGenerationControls();
        }
    }
    function generationSettings() {
        const draft = generationDraft();
        if (!draft.model)
            return {};
        const model = generationCatalog?.models.find(item => item.id === draft.model);
        if (!model?.available)
            throw Error('请先从桌面读取并选择当前可用的模型；保留值不会自动清空');
        if (draft.thinkingLevel && !model.thinkingLevels.some(item => item.id === draft.thinkingLevel && item.available))
            throw Error('请为所选模型选择可用的思考等级');
        if (!draft.thinkingLevel && model.thinkingLevels.length && !model.defaultThinkingLevel)
            throw Error('未能识别该模型默认等级，请明确选择思考等级');
        return { model: draft.model, ...(draft.thinkingLevel ? { thinkingLevel: draft.thinkingLevel } : {}) };
    }
    $('load-generation').onclick = () => act(loadGeneration);
    $('generation-model').onchange = () => {
        const draft = generationDraft();
        if (!draft.model)
            draft.thinkingLevel = '';
        renderGeneration(draft);
    };
    $('generation-thinking').onchange = () => renderGeneration(generationDraft());
    $('save-generation').onclick = () => act(() => api('settings', 'POST', { generation: generationSettings() }));
    function initialize() { renderGeneration(state.current.config.generation || {}); }
    function sync() { const c = state.current.config; syncGenerationControls(); uiText($('generation-saved'), c.generation?.model ? '已保存：{model} · {level}' : '已保存：跟随桌面', { model: c.generation?.model, level: () => c.generation?.thinkingLevel || uiTranslate('该模型的桌面默认等级') }); }
    return { initialize, sync, get generationCatalog() { return generationCatalog; },
        generationSelect };
}
