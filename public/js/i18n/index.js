import { translations, patterns } from './messages.js';
const storageKey = 'agyQQUILanguage';
let language = 'zh-CN';
try {
    if (localStorage.getItem(storageKey) === 'en')
        language = 'en';
}
catch { }
const textRecords = new WeakMap(), attributeRecords = new WeakMap();
function translate(source, values, depth = 0) {
    source = String(source ?? '');
    let result = source;
    if (language === 'en') {
        if (Object.hasOwn(translations, source))
            result = translations[source];
        else {
            const trimmed = source.trim();
            if (trimmed && Object.hasOwn(translations, trimmed))
                result = source.replace(trimmed, () => translations[trimmed]);
            else
                for (const entry of patterns) {
                    const match = entry.regex.exec(source);
                    if (!match)
                        continue;
                    result = entry.replacement.replace(/\$(\d+)/g, (_, number) => {
                        const index = Number(number), value = match[index] ?? '';
                        return depth < 5 && entry.errorGroups?.includes(index) ? translate(value, undefined, depth + 1) : value;
                    });
                    break;
                }
        }
    }
    if (values)
        result = result.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (whole, key) => Object.hasOwn(values, key) ? String(typeof values[key] === 'function' ? values[key]() : values[key]) : whole);
    return result;
}
function text(node, source, values) {
    // A registered element owns its whole text, superseding any initial static leaves.
    const descendants = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    while (descendants.nextNode())
        textRecords.delete(descendants.currentNode);
    const translated = translate(source, values);
    textRecords.set(node, { source, values, rendered: translated });
    if (node.textContent !== translated)
        node.textContent = translated;
    return node;
}
function attribute(node, name, source, values) {
    let entries = attributeRecords.get(node);
    if (!entries)
        attributeRecords.set(node, entries = new Map());
    const translated = translate(source, values);
    entries.set(name, { source, values, rendered: translated });
    node.setAttribute(name, translated);
    return node;
}
function element(tag, source, cls, values) {
    const node = document.createElement(tag);
    text(node, source, values);
    if (cls)
        node.className = cls;
    return node;
}
function setLanguage(next, remember = true) {
    language = next === 'en' ? 'en' : 'zh-CN';
    document.documentElement.lang = language;
    const select = document.getElementById('ui-language');
    if (select)
        select.value = language;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const node = walker.currentNode, record = textRecords.get(node);
        if (record && node.textContent === record.rendered) {
            const value = translate(record.source, record.values);
            if (node.textContent !== value)
                node.textContent = value;
            record.rendered = value;
        }
        else if (record)
            textRecords.delete(node);
        const entries = attributeRecords.get(node);
        if (entries)
            for (const [name, record] of entries) {
                if (node.getAttribute(name) !== record.rendered) {
                    entries.delete(name);
                    continue;
                }
                record.rendered = translate(record.source, record.values);
                node.setAttribute(name, record.rendered);
            }
    }
    if (remember)
        try {
            localStorage.setItem(storageKey, language);
        }
        catch { }
}
export { text as uiText, element as uiElem, attribute as uiAttr, translate as uiTranslate };
export const uiTextNode = (source, values) => text(document.createTextNode(''), source, values);
export const uiLanguage = () => language;
export function initI18n() {
    // Only capture authored markup, before the application inserts any user data.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeValue.trim() && !node.parentElement.closest('script,style,textarea,#ui-language'))
            nodes.push(node);
    }
    for (const node of nodes)
        text(node, node.nodeValue);
    for (const node of document.querySelectorAll('[placeholder],[aria-label],[alt],[title]')) {
        for (const name of ['placeholder', 'aria-label', 'alt', 'title'])
            if (node.hasAttribute(name))
                attribute(node, name, node.getAttribute(name));
    }
    document.getElementById('ui-language').addEventListener('change', event => setLanguage(event.target.value));
    setLanguage(language, false);
}
