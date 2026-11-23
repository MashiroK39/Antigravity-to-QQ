import { open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import type { DesktopImage } from './types.js';
import { inspectDesktopDom, type DomSnapshot } from './desktop-dom.js';

/** Validate the staged files again at the desktop boundary, before any UI mutation. */
export async function validateDesktopImages(images: DesktopImage[]): Promise<string[]> {
  const names: string[] = [];
  for (const image of images) {
    if (!image || !isAbsolute(image.path) || !Number.isSafeInteger(image.size) || image.size <= 0 ||
        image.size > 20 * 1024 * 1024 || !/^[a-f0-9]{64}$/i.test(image.sha256) ||
        !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.mimeType))
      throw new Error('图片元数据无效或超出桌面支持范围，未上传。');
    const name = basename(image.path);
    if (!name || /[\r\n\0]/.test(name) || names.includes(name)) throw new Error('图片实际文件名重复或无效，无法核对桌面附件。');
    const file = await open(image.path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== image.size) throw new Error('图片文件大小已改变，未上传。');
      const bytes = await file.readFile();
      if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.sha256.toLowerCase())
        throw new Error('图片文件校验失败，未上传。');
      const actual = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
        : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
        : /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii')) ? 'image/gif'
        : bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : '';
      if (actual !== image.mimeType) throw new Error('图片内容与 MIME 类型不一致，未上传。');
    } finally { await file.close(); }
    names.push(name);
  }
  return names;
}

/** Returns a real file input handle; it never creates a surrogate input or dispatches synthetic uploads. */
export function fileInputExpression(conversationKey: string): string {
  return `(() => {
    const __name = value => value;
    const state = (${inspectDesktopDom.toString()})(${conversationKey.startsWith('home:')});
    if (!state.supported || state.conversationKey !== ${JSON.stringify(conversationKey)}) throw new Error('上传前会话身份改变。');
    if (state.draft || state.busy || state.waiting || state.error || state.attachments.length || state.untrackedAttachments) throw new Error('桌面已有草稿、附件或未处理任务，未上传。');
    if (!document.body.classList.contains('theme-standalone')) throw new Error('图片上传目前仅支持已验证的 Antigravity App。');
    const panel = state.conversationKey.startsWith('home:') ? document.querySelector('.agy-home') : [...document.querySelectorAll('[data-testid="conversation-view"]')].find(n => 'id:' + n.getAttribute('data-cascade-id') === state.conversationKey);
    const composers = panel?.querySelectorAll('[data-testid="agent-input-box"]');
    if (composers?.length !== 1) throw new Error('无法唯一定位图片输入容器。');
    const inputs = composers[0].querySelectorAll('input[type="file"]');
    if (inputs.length !== 1 || inputs[0].disabled || !inputs[0].multiple) throw new Error('当前图片上传控件不受支持。');
    return inputs[0];
  })()`;
}

export function attachmentsMatch(dom: DomSnapshot, keys: string[]): boolean {
  return !dom.untrackedAttachments && dom.attachments.length === keys.length &&
    dom.attachments.every((item, index) => item.ready && item.key === keys[index]);
}

export function uploadedImagesReady(dom: DomSnapshot, names: string[]): boolean {
  return !dom.untrackedAttachments && dom.attachments.length === names.length &&
    dom.attachments.every((item, index) => item.name === names[index] && item.ready) && dom.submitReady;
}
