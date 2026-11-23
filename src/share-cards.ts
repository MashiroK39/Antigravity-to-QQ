type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const linkFields = ['qqdocurl', 'jumpUrl', 'jump_url', 'targetUrl', 'target_url', 'shareUrl', 'share_url', 'url', 'link'] as const;
function entities(text: string): string {
    const names: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (original, entity: string) => {
        if (entity[0] !== '#')
            return names[entity.toLowerCase()] ?? original;
        const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : original;
    });
}
function caption(value: unknown, limit: number): string {
    if (typeof value !== 'string')
        return '';
    const text = entities(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
    return text.length > limit ? text.slice(0, limit) + '…' : text;
}
function webLink(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 8192)
        return;
    const text = entities(value).trim();
    if (/[\s\p{Cc}\p{Cf}]/u.test(text))
        return;
    try {
        const url = new URL(text);
        if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password)
            return text;
    }
    catch { /* An app route is not a web destination. */ }
}
/** Extract visible share content only. Card scripts, images and app actions stay data. */
export function shareCardText(value: unknown): string {
    if (typeof value === 'string') {
        if (value.length > 64 * 1024)
            throw new Error('分享卡片超过解析大小限制，请复制网页链接发送。');
        try {
            value = JSON.parse(value);
        }
        catch {
            throw new Error('分享卡片格式无效，请复制网页链接发送。');
        }
    }
    if (!object(value))
        throw new Error('无法识别分享卡片，请复制网页链接发送。');
    const meta = object(value.meta) ? value.meta : undefined;
    // QQ web shares use meta.news. Miniapps usually use meta.detail_1;
    // other clients use a named detail block with the same visible fields.
    const details = meta ? Object.entries(meta).filter(([key]) => /^(news|detail|article|web|share|music|video|document|doc|link)(?:_\d+)?$/i.test(key))
        .slice(0,32).map(([, block]) => block) : [];
    const blocks = meta ? [meta.news, meta.detail_1, meta.detail, ...details, value] : [value];
    for (const block of blocks) {
        if (!object(block))
            continue;
        let link: string | undefined;
        for (const field of linkFields) {
            link = webLink(block[field]);
            if (link)
                break;
        }
        if (!link)
            continue;
        const title = caption(block.title ?? block.name, 512) || caption(value.prompt, 512);
        const description = caption(block.desc ?? block.description ?? block.summary, 2000);
        const source = caption(block.tag ?? block.source, 120);
        const lines = ['[QQ 分享卡片]'];
        if (title)
            lines.push('标题：' + JSON.stringify(title));
        if (description && description !== title)
            lines.push('简介：' + JSON.stringify(description));
        if (source && source !== title)
            lines.push('来源：' + JSON.stringify(source));
        lines.push('链接：' + link);
        return '\n\n' + lines.join('\n') + '\n\n';
    }
    throw new Error('这张分享卡片没有可读取的 HTTP/HTTPS 网页链接，请复制原文链接发送。');
}
export function normalizeShareCards<T extends {
    type: string;
    data: Record<string, unknown>;
}>(segments: T[]): Array<T | {
    type: 'text';
    data: {
        text: string;
    };
}> {
    return segments.map(segment => segment.type === 'json' ? { type: 'text', data: { text: shareCardText(segment.data.data) } } : segment);
}
