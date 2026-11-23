import type { GenerationSettings } from './types.js';
export type ModelCommand = {
    kind: 'list' | 'global' | 'desktop';
} | {
    kind: 'select';
    model: number;
    level?: number;
};
export const MODEL_USAGE = '私聊发送 /model 查看模型和等级编号；/model 2 1 选择模型 2 的等级 1；/model 2 使用模型默认等级；/model default 跟随全局；/model desktop 跟随桌面。';
export function modelCommand(text: string): ModelCommand | undefined {
    const command = text.trim();
    if (command === '/model')
        return { kind: 'list' };
    if (command === '/model default')
        return { kind: 'global' };
    if (command === '/model desktop')
        return { kind: 'desktop' };
    const match = /^\/model\s+([1-9]\d*)(?:\s+([1-9]\d*))?$/.exec(command);
    if (!match)
        return;
    const model = Number(match[1]), level = match[2] ? Number(match[2]) : undefined;
    if (!Number.isSafeInteger(model) || (level !== undefined && !Number.isSafeInteger(level)))
        return;
    return { kind: 'select', model, ...(level !== undefined ? { level } : {}) };
}
export function generationDescription(settings: GenerationSettings): string {
    return settings.model ? settings.model + ' · ' + (settings.thinkingLevel ?? '模型默认等级') : '跟随桌面';
}
export function normalizeGeneration(value: unknown): GenerationSettings {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['model', 'thinkingLevel'].includes(key))) {
        throw new Error('模型设置格式无效');
    }
    const input = value as GenerationSettings;
    const result: GenerationSettings = {};
    for (const field of ['model', 'thinkingLevel'] as const) {
        const text = input[field];
        if (text === undefined)
            continue;
        if (typeof text !== 'string' || !text.trim() || text.length > (field === 'model' ? 200 : 80) || /[\p{Cc}\p{Cf}]/u.test(text)) {
            throw new Error(field === 'model' ? '模型名称须为 1–200 字符的单行文本' : '思考等级须为 1–80 字符的单行文本');
        }
        result[field] = text.trim();
    }
    if (result.thinkingLevel && !result.model)
        throw new Error('设置思考等级时必须同时选择模型');
    return result;
}
