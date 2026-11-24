import { $, elem } from '../core/dom.js';
import { uiText, uiElem, uiTranslate } from '../i18n/index.js';
export function createPersonas(context) {
    const { state, api, refresh, act } = context;
    const personaCatalog = () => Array.isArray(state.current?.personas) ? state.current.personas : [];
    const sessionPersonaValue = session => session.personaId == null ? '__global__' : session.personaId;
    let personaLibraryBusy = false;
    let personaEditorVersion = 0;
    function personaOptions(select, value, session = false) {
        const options = session ? [['__global__', '跟随全局人设'], ['', '不使用自定义人设（普通助手）']] : [['', '请选择库中人设']];
        if (session === 'conversation')
            options.unshift(['__private__', '跟随私聊默认人设']);
        for (const persona of personaCatalog())
            options.push([persona.id, persona.name]);
        if (!options.some(option => option[0] === value))
            options.push([value, '已不存在的人设（保留选择）']);
        const signature = JSON.stringify(options);
        if (select.dataset.optionsSignature !== signature) {
            select.replaceChildren(...options.map(([id, name]) => { const option = personaCatalog().some(persona => persona.id === id) ? elem('option', name) : uiElem('option', name); option.value = id; return option; }));
            select.dataset.optionsSignature = signature;
        }
        if (select.value !== value)
            select.value = value;
    }
    function personaDescription(value) {
        if (value === '__global__')
            return uiTranslate(state.current?.config.persona?.trim() ? '跟随全局人设' : '跟随全局人设（当前为空，使用普通助手）');
        if (value === '')
            return uiTranslate('不使用自定义人设（普通助手）');
        return personaCatalog().find(persona => persona.id === value)?.name || uiTranslate('人设已不存在，请重新选择后再发送消息');
    }
    function personaUsage(id) {
        if (!id)
            return 0;
        return (state.current?.sessions || []).filter(session => session.personaId === id).length +
            (state.current?.conversationPersonas || []).filter(selection => selection.personaId === id).length;
    }
    function syncPersonaLibrary() {
        const selected = $('persona-library').value;
        personaOptions($('persona-library'), selected);
        const persona = personaCatalog().find(item => item.id === selected), usage = personaUsage(selected);
        $('load-persona').disabled = $('update-persona').disabled = personaLibraryBusy || !persona;
        $('delete-persona').disabled = personaLibraryBusy || !persona || usage > 0;
        $('create-persona').disabled = personaLibraryBusy || !state.current || personaCatalog().length >= 100;
        $('copy-persona-to-global').disabled = !state.current || !$('persona-content').value.trim();
        if (selected && !persona)
            uiText($('persona-library-info'), '所选人设已不存在，已保留选择和编辑内容，请重新选择。');
        else if (persona)
            uiText($('persona-library-info'), usage ? '已选：{name} · {count} 个会话正在使用。正在使用的人设不能删除。' : '已选：{name} · {count} 个会话正在使用。', { name: persona.name, count: usage });
        else
            uiText($('persona-library-info'), '人设库 {count} / 100 个；选择后点击“载入编辑框”复制名称和内容。', { count: personaCatalog().length });
    }
    function loadPersona() {
        if (personaLibraryBusy)
            return;
        const persona = personaCatalog().find(item => item.id === $('persona-library').value);
        if (!persona) {
            uiText($('persona-library-state'), '所选人设不存在，请重新选择。');
            return;
        }
        $('persona-name').value = persona.name;
        $('persona-content').value = persona.content;
        personaEditorVersion++;
        syncPersonaLibrary();
        uiText($('persona-library-state'), '已载入自定义人设编辑框。全局人设草稿保持不变。');
    }
    function copyPersonaToGlobal() {
        const content = $('persona-content').value;
        if (!state.current || !content.trim())
            return;
        if (content.length > 20000) {
            uiText($('persona-library-state'), '人设库内容不能为空，且不能超过 20,000 字');
            return;
        }
        $('persona').value = content;
        globalPersonaVersion++;
        uiText($('global-persona-state'), '已复制到全局编辑框，尚未保存。');
        $('persona').focus();
    }
    function personaLibraryInput(excludeId) {
        const name = $('persona-name').value.trim(), content = $('persona-content').value.trim();
        if (!name || name.length > 60)
            throw Error('人设名称须为 1–60 字');
        if (!content || content.length > 20000)
            throw Error('人设库内容不能为空，且不能超过 20,000 字');
        if (personaCatalog().some(persona => persona.id !== excludeId && persona.name === name))
            throw Error('人设名称已存在，请使用其他名称');
        return { name, content };
    }
    async function savePersonaLibrary(update = false) {
        if (personaLibraryBusy || !state.current)
            return;
        const id = $('persona-library').value, version = personaEditorVersion;
        let input;
        try {
            if (update && !personaCatalog().some(persona => persona.id === id))
                throw Error('所选人设已不存在，请重新选择');
            if (!update && personaCatalog().length >= 100)
                throw Error('人设库最多保存 100 个');
            input = personaLibraryInput(update ? id : undefined);
        }
        catch (error) {
            uiText($('persona-library-state'), error.message);
            return;
        }
        personaLibraryBusy = true;
        syncPersonaLibrary();
        uiText($('persona-library-state'), '正在保存人设…');
        let saved = false;
        try {
            const response = await api(update ? 'personas/' + encodeURIComponent(id) : 'personas', 'POST', input), persona = response?.persona;
            if (!persona?.id || (update && persona.id !== id))
                throw Error('服务未确认人设保存结果，请刷新后核对');
            saved = true;
            state.version++;
            state.current.personas = [...personaCatalog().filter(item => item.id !== persona.id), persona];
            if (!update && personaEditorVersion === version) {
                personaOptions($('persona-library'), persona.id);
                personaEditorVersion++;
            }
            syncPersonaLibrary();
            context.sessions.renderSessions();
            uiText($('persona-library-state'), update ? '已更新人设：{name}。全局人设未自动改变。' : '已保存新人设：{name}。全局人设未自动改变。', { name: input.name });
            await refresh(false);
        }
        catch (error) {
            uiText($('persona-library-state'), (saved ? '人设已保存，但状态刷新失败：' : '保存失败：') + error.message);
        }
        finally {
            personaLibraryBusy = false;
            syncPersonaLibrary();
        }
    }
    async function deletePersonaLibrary() {
        if (personaLibraryBusy || !state.current)
            return;
        const id = $('persona-library').value, persona = personaCatalog().find(item => item.id === id);
        if (!persona)
            return;
        if (personaUsage(id)) {
            uiText($('persona-library-state'), '仍有会话使用此人设，请先修改这些会话的选择并保存。');
            return;
        }
        if (!window.confirm(uiTranslate('删除人设“{name}”？全局编辑框与已保存的全局文本不会改变。', { name: persona.name }))) {
            uiText($('persona-library-state'), '已取消删除人设。');
            return;
        }
        personaLibraryBusy = true;
        syncPersonaLibrary();
        uiText($('persona-library-state'), '正在删除人设…');
        let removed = false;
        try {
            const response = await api('personas/' + encodeURIComponent(id) + '/delete', 'POST', {});
            if (response?.ok !== true)
                throw Error('服务未确认删除结果，请刷新后核对');
            removed = true;
            state.version++;
            state.current.personas = personaCatalog().filter(item => item.id !== id);
            syncPersonaLibrary();
            context.sessions.renderSessions();
            uiText($('persona-library-state'), '已删除人设：{name}。编辑框内容保留。', { name: persona.name });
            await refresh(false);
        }
        catch (error) {
            uiText($('persona-library-state'), (removed ? '人设已删除，但状态刷新失败：' : '删除失败：') + error.message);
        }
        finally {
            personaLibraryBusy = false;
            syncPersonaLibrary();
        }
    }
    let globalPersonaVersion = 0;
    $('save-global-persona').onclick = () => {
        const persona = $('persona').value, version = globalPersonaVersion;
        return act(async () => {
            await api('settings', 'POST', { persona });
            state.version++;
            uiText($('global-persona-state'), version === globalPersonaVersion ? '全局人设已保存，从下一轮生效。' : '已保存提交的全局人设；编辑框中的新修改尚未保存。');
        });
    };
    $('persona-library').onchange = () => { personaEditorVersion++; syncPersonaLibrary(); };
    $('persona-name').oninput = $('persona-content').oninput = () => { personaEditorVersion++; syncPersonaLibrary(); };
    $('persona').oninput = () => { globalPersonaVersion++; uiText($('global-persona-state'), '全局人设有未保存的修改。'); };
    $('copy-persona-to-global').onclick = copyPersonaToGlobal;
    $('load-persona').onclick = loadPersona;
    $('create-persona').onclick = () => savePersonaLibrary();
    $('update-persona').onclick = () => savePersonaLibrary(true);
    $('delete-persona').onclick = deletePersonaLibrary;
    function initialize() { $('persona').value = state.current.config.persona || ''; }
    return { initialize, savePersonaLibrary, deletePersonaLibrary, personaCatalog,
        personaDescription,
        personaOptions,
        sessionPersonaValue,
        syncPersonaLibrary };
}
