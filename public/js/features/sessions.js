import { $, elem } from '../core/dom.js';
import { uiText, uiElem, uiAttr, uiTextNode, uiTranslate } from '../i18n/index.js';
export function createSessions(context) {
    const { state, api, refresh } = context;
    const sessionPersonaEditors = new Map();
    let privateHistories = new Map();
    let privateHistoriesAt = 0;
    let privateHistoriesLoading = false;
    let privateHistoriesError = false;
    function createConversationEditor(sessionKey, number) {
        const controls = elem('div', '', 'conversation-persona'), label = document.createElement('label');
        const select = document.createElement('select'), save = uiElem('button', '保存对话人设', 'secondary'), note = elem('p', '', 'muted');
        label.append(uiTextNode('对话人设'), select);
        uiAttr(select, 'aria-label', '对话 {number} 的人设', { number });
        save.type = 'button';
        note.setAttribute('role', 'status');
        controls.append(label, save, note);
        let saved, dirty = false, busy = false;
        function update() {
            const value = select.value;
            dirty = value !== saved;
            const valid = ['__private__', '__global__', ''].includes(value) || context.personas.personaCatalog().some(profile => profile.id === value);
            save.disabled = busy || !dirty || !valid;
            select.disabled = busy;
        }
        select.onchange = () => { update(); uiText(note, dirty ? '当前选择尚未保存。' : ''); };
        save.onclick = async () => {
            if (!dirty || busy)
                return;
            const value = select.value, personaId = value === '__private__' ? null : value === '__global__' ? 'global' : value;
            busy = true;
            update();
            uiText(note, '正在保存…');
            try {
                const { selection } = await api('sessions/conversations/persona', 'POST', { sessionKey, number, personaId });
                if (selection?.sessionKey !== sessionKey || selection.number !== number || selection.personaId !== personaId)
                    throw Error('服务未确认对话人设，请刷新后核对');
                state.version++;
                const others = (state.current.conversationPersonas || []).filter(row => row.sessionKey !== sessionKey || row.number !== number);
                state.current.conversationPersonas = personaId === null ? others : [...others, selection];
                saved = value;
                context.personas.syncPersonaLibrary();
                uiText(note, '已保存，从下一轮生效。');
            }
            catch (error) {
                uiText(note, '保存失败：' + error.message);
            }
            finally {
                busy = false;
                update();
            }
        };
        return { controls, render(personaId) {
                const value = personaId == null ? '__private__' : personaId === 'global' ? '__global__' : personaId;
                if (saved !== undefined && value !== saved && !busy)
                    uiText(note, '');
                const draft = dirty || busy ? select.value : value;
                saved = value;
                context.personas.personaOptions(select, draft, 'conversation');
                update();
            } };
    }
    function createConversationGenerationEditor(sessionKey, number) {
        const controls = elem('div', '', 'conversation-generation-controls'), label = document.createElement('label');
        const model = document.createElement('select'), level = document.createElement('select');
        const save = uiElem('button', '保存对话模型', 'secondary'), note = elem('p', '', 'muted'), savedNote = elem('p', '', 'muted');
        model.className = 'conversation-generation-model';
        level.className = 'conversation-generation-level';
        uiAttr(model, 'aria-label', '对话 {number} 的模型', { number });
        uiAttr(level, 'aria-label', '对话 {number} 的思考等级', { number });
        label.append(uiTextNode('对话模型与思考等级'), model, level);
        save.type = 'button';
        note.setAttribute('role', 'status');
        controls.append(label, save, savedNote, note);
        let saved = null, dirty = false, busy = false;
        const encode = value => JSON.stringify(value ?? null);
        const models = () => context.generation.generationCatalog?.models || (state.current?.modelCatalogs || []).find(item => item.sessionKey === sessionKey)?.models || [];
        const draft = () => !model.value ? null : model.value === '__desktop__' ? {} : { model: model.value, ...(level.value ? { thinkingLevel: level.value } : {}) };
        function update() {
            const value = draft(), selected = models().find(item => item.id === value?.model);
            const valid = !value?.model || (selected?.available &&
                (value.thinkingLevel ? selected.thinkingLevels.some(item => item.id === value.thinkingLevel && item.available) :
                    !selected.thinkingLevels.length || selected.defaultThinkingLevel));
            dirty = encode(value) !== encode(saved);
            save.disabled = busy || !dirty || !valid;
            model.disabled = busy;
            level.disabled = busy || !value?.model;
        }
        function populate(value) {
            const selected = value === null ? '' : value.model || '__desktop__', catalog = models();
            context.generation.generationSelect(model, [{ id: '__desktop__', label: '', available: true }, ...catalog], selected, '跟随全局模型设置');
            uiText(model.querySelector('option[value="__desktop__"]'), '跟随桌面（不指定模型）');
            const levels = catalog.find(item => item.id === value?.model)?.thinkingLevels || [];
            context.generation.generationSelect(level, levels, value?.thinkingLevel || '', '使用该模型的桌面默认等级');
            update();
        }
        model.onchange = () => {
            const value = draft();
            if (value?.model)
                delete value.thinkingLevel;
            populate(value);
            uiText(note, dirty ? '当前选择尚未保存。' : '');
        };
        level.onchange = () => { update(); uiText(note, dirty ? '当前选择尚未保存。' : ''); };
        save.onclick = async () => {
            if (save.disabled)
                return;
            const value = draft();
            busy = true;
            update();
            uiText(note, '正在保存…');
            try {
                const { selection } = await api('sessions/conversations/generation', 'POST', { sessionKey, number, generation: value });
                if (selection?.sessionKey !== sessionKey || selection.number !== number || encode(selection.generation) !== encode(value))
                    throw Error('服务未确认对话模型，请刷新后核对');
                state.version++;
                saved = value;
                const others = (state.current.conversationGenerations || []).filter(row => row.sessionKey !== sessionKey || row.number !== number);
                state.current.conversationGenerations = value === null ? others : [...others, selection];
                uiText(note, '已保存，从下一轮生效。');
            }
            catch (error) {
                uiText(note, '保存失败：' + error.message);
            }
            finally {
                busy = false;
                populate(draft());
                renderSaved();
            }
        };
        function renderSaved() {
            uiText(savedNote, '当前已保存：{settings}', { settings: () => saved === null ? uiTranslate('跟随全局模型设置') :
                    saved.model ? saved.model + ' · ' + (saved.thinkingLevel || uiTranslate('使用该模型的桌面默认等级')) : uiTranslate('跟随桌面（不指定模型）') });
        }
        return { controls, render(value) {
                const keep = dirty || busy ? draft() : value ?? null;
                saved = value ?? null;
                populate(keep);
                renderSaved();
            } };
    }
    function renderPrivateHistory(entry) {
        if (entry.session.kind !== 'private')
            return;
        const rows = privateHistories.get(entry.session.key);
        const signature = JSON.stringify([rows, privateHistoriesError]);
        if (entry.historySignature !== signature) {
            entry.historySignature = signature;
            const editors = new Map(), generationEditors = new Map(), items = [];
            for (const row of rows ?? []) {
                const item = elem('li', '');
                item.value = row.number;
                item.append(elem('span', row.title));
                if (row.projectName)
                    item.append(uiElem('span', '项目：{name}', 'pill', { name: row.projectName }));
                if (row.current)
                    item.append(uiElem('span', '当前', 'pill good'));
                if (row.missing)
                    item.append(uiElem('span', '已不存在', 'pill'));
                else if (entry.editable) {
                    const editor = entry.conversationEditors?.get(row.number) || createConversationEditor(entry.session.key, row.number);
                    item.append(editor.controls);
                    editors.set(row.number, editor);
                    const generation = entry.conversationGenerationEditors?.get(row.number) || createConversationGenerationEditor(entry.session.key, row.number);
                    item.append(generation.controls);
                    generationEditors.set(row.number, generation);
                }
                items.push(item);
            }
            entry.historyList.replaceChildren(...items);
            entry.conversationEditors = editors;
            entry.conversationGenerationEditors = generationEditors;
        }
        const selections = new Map((state.current?.conversationPersonas || []).filter(row => row.sessionKey === entry.session.key).map(row => [row.number, row.personaId]));
        for (const [number, editor] of entry.conversationEditors)
            editor.render(selections.get(number));
        const generations = new Map((state.current?.conversationGenerations || []).filter(row => row.sessionKey === entry.session.key).map(row => [row.number, row.generation]));
        for (const [number, editor] of entry.conversationGenerationEditors)
            editor.render(generations.get(number));
        entry.historyList.hidden = !rows?.length;
        uiText(entry.historyNote, privateHistoriesError ? '对话列表刷新失败，请稍后重试。' : !rows ? '正在读取对话列表…' : !rows.length ? '此私聊尚未建立对话。' : rows.some(row => !row.live && !row.missing) ? '部分实时标题未能读取，显示已保存的名称。' : '');
    }
    async function refreshPrivateHistories(force = false) {
        if (!(state.current?.sessions || []).some(session => session.kind === 'private'))
            return;
        if (privateHistoriesLoading || (!force && Date.now() - privateHistoriesAt < 9000))
            return;
        privateHistoriesLoading = true;
        try {
            const { histories } = await api('sessions/conversations');
            privateHistories = new Map(histories.map(entry => [entry.sessionKey, entry.conversations]));
            privateHistoriesError = false;
        }
        catch {
            privateHistoriesError = true;
        }
        finally {
            privateHistoriesLoading = false;
            privateHistoriesAt = Date.now();
            for (const entry of sessionPersonaEditors.values())
                renderPrivateHistory(entry);
        }
    }
    function renderSessionPersona(entry) {
        const session = entry.session;
        uiText(entry.title, session.kind === 'group' ? '群聊 · {peer}' : '私聊 · {peer}', { peer: session.peerId });
        uiText(entry.self, '登录 QQ：{account}', { account: session.selfId });
        uiText(entry.binding, session.binding ? '桌面对话：{title}' : '等待首次建立桌面对话', { title: session.binding?.conversationTitle });
        entry.key.textContent = session.binding?.conversationKey || '';
        context.personas.personaOptions(entry.select, entry.draft, true);
        entry.select.disabled = !entry.editable;
        const missing = entry.draft !== '' && entry.draft !== '__global__' && !context.personas.personaCatalog().some(persona => persona.id === entry.draft);
        entry.save.disabled = entry.busy || !entry.editable || !entry.dirty || missing;
        uiText(entry.save, entry.busy ? '正在保存…' : session.kind === 'private' ? '保存私聊默认人设' : '保存会话人设');
        uiText(entry.savedLabel, '当前已保存：{persona}', { persona: () => context.personas.personaDescription(entry.saved) });
        uiText(entry.draftLabel, !entry.editable ? '会话标识缺失，暂不能设置人设。' : (entry.dirty ? '当前选择尚未保存。' : '') + (missing ? ' 所选人设已不存在，请重新选择后再发送消息。' : ''));
        uiText(entry.result, entry.error || entry.message || '');
    }
    function createSessionPersonaEditor(session, key, editable) {
        const box = elem('div', '', 'task');
        box.dataset.sessionKey = key;
        const title = elem('div', ''), self = elem('div', '', 'meta'), binding = elem('div', '', 'muted'), bindingKey = elem('div', '', 'meta'), label = document.createElement('label'), select = document.createElement('select'), save = uiElem('button', '保存会话人设'), savedLabel = elem('p', '', 'muted'), draftLabel = elem('p', '', 'muted'), result = elem('p', '', 'muted');
        label.append(uiTextNode(session.kind === 'private' ? '私聊默认人设' : '会话专属人设'));
        select.className = 'session-persona-select';
        if (session.kind === 'private')
            uiAttr(select, 'aria-label', '私聊默认人设：{peer}', { peer: session.peerId });
        else
            uiAttr(select, 'aria-label', '会话专属人设：' + session.peerId);
        save.className = 'session-persona-save';
        save.type = 'button';
        savedLabel.classList.add('session-persona-saved');
        draftLabel.classList.add('session-persona-draft');
        result.classList.add('session-persona-result');
        result.setAttribute('role', 'status');
        label.append(select);
        box.append(title, self, binding, bindingKey, label, save, savedLabel, draftLabel, result);
        const historyList = elem('ol', ''), historyNote = elem('p', '', 'muted');
        historyList.hidden = true;
        if (session.kind === 'private') {
            const history = elem('section', '', 'private-history');
            history.append(uiElem('h3', '历史对话'), uiElem('p', '可先在“模型与思考”读取选项，或在此私聊发送 /model。', 'muted'), historyList, historyNote);
            box.append(history);
        }
        const value = context.personas.sessionPersonaValue(session), entry = { box, title, self, binding, key: bindingKey, select, save, savedLabel, draftLabel, result, historyList, historyNote, session, editable, saved: value, draft: value, dirty: false, busy: false, editVersion: 0, error: '', message: '' };
        select.onchange = () => { entry.draft = select.value; entry.dirty = entry.draft !== entry.saved; entry.editVersion++; entry.error = ''; entry.message = ''; renderSessionPersona(entry); };
        save.onclick = () => saveSessionPersona(key);
        return entry;
    }
    function renderSessions() {
        const sessions = state.current?.sessions || [], container = $('sessions'), seen = new Set(), focused = document.activeElement;
        if (sessions.length)
            $('empty-sessions')?.remove();
        sessions.forEach((session, index) => {
            const editable = typeof session.key === 'string' && !!session.key, key = editable ? session.key : 'missing-key:' + index;
            seen.add(key);
            let entry = sessionPersonaEditors.get(key);
            if (!entry) {
                entry = createSessionPersonaEditor(session, key, editable);
                sessionPersonaEditors.set(key, entry);
            }
            entry.session = session;
            entry.editable = editable;
            const saved = context.personas.sessionPersonaValue(session);
            if (!entry.dirty && !entry.busy)
                entry.draft = saved;
            entry.saved = saved;
            entry.dirty = entry.draft !== entry.saved;
            renderSessionPersona(entry);
            renderPrivateHistory(entry);
            if (container.children[index] !== entry.box)
                container.insertBefore(entry.box, container.children[index] || null);
        });
        for (const [key, entry] of sessionPersonaEditors)
            if (!seen.has(key)) {
                entry.box.remove();
                if (!entry.busy)
                    sessionPersonaEditors.delete(key);
            }
        if (!sessions.length && !$('empty-sessions')) {
            const empty = uiElem('p', '收到符合条件的 QQ 消息后，会在这里显示独立会话。', 'muted');
            empty.id = 'empty-sessions';
            container.append(empty);
        }
        if (focused?.isConnected && document.activeElement !== focused && focused !== document.body)
            focused.focus({ preventScroll: true });
    }
    async function saveSessionPersona(key) {
        const entry = sessionPersonaEditors.get(key);
        if (!entry || entry.busy || !entry.editable || !entry.dirty)
            return;
        const value = entry.draft, version = entry.editVersion;
        if (value !== '' && value !== '__global__' && !context.personas.personaCatalog().some(persona => persona.id === value)) {
            entry.error = '所选人设已不存在，请重新选择后再保存。';
            renderSessionPersona(entry);
            return;
        }
        entry.busy = true;
        entry.error = '';
        entry.message = '';
        renderSessionPersona(entry);
        let saved = false;
        try {
            const response = await api('sessions/persona', 'POST', { sessionKey: key, personaId: value === '__global__' ? null : value }), session = response?.session;
            if (session?.key !== key || context.personas.sessionPersonaValue(session) !== value)
                throw Error('服务未确认会话人设，请刷新后核对');
            saved = true;
            state.version++;
            entry.saved = value;
            entry.session = session;
            if (entry.editVersion === version)
                entry.draft = value;
            entry.dirty = entry.draft !== entry.saved;
            entry.message = '已保存，从下一轮生效。';
            if (state.current)
                state.current.sessions = (state.current.sessions || []).map(item => item.key === key ? session : item);
            context.personas.syncPersonaLibrary();
            renderSessionPersona(entry);
            await refresh(false);
        }
        catch (error) {
            entry.error = (saved ? '会话人设已保存，但状态刷新失败：' : '保存失败：') + error.message;
        }
        finally {
            entry.busy = false;
            entry.dirty = entry.draft !== entry.saved;
            renderSessionPersona(entry);
        }
    }
    return { saveSessionPersona, refreshPrivateHistories,
        renderSessions };
}
