import { createHash, randomUUID } from 'node:crypto';
import { qqAdapterPaths } from './runtime-config.js';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DesktopImage, IncomingImage, Route } from './types.js';
import {captureOutputBoundary,verifyOutputBoundary,verifyOutputSource,sameFileState,type OutputBoundary,type OutputSource} from './output-boundary.js';

export const MEDIA_LIMITS = Object.freeze({ count: 4, perImage: 10 * 1024 * 1024, total: 25 * 1024 * 1024 });
export type ImageInfo = { file?: string; url?: string; file_size?: string | number; file_name?: string };
export type GetImage = (route: Route, file: string) => Promise<ImageInfo>;
export type MediaOptions = { rootDir: string; qqCacheRoots?: string[]; timeoutMs?: number };
export type MediaOperationOptions = { signal?: AbortSignal };
type ValidatedImage = { bytes: Buffer; mimeType: string; extension: string; sha256: string; size: number;source?:OutputSource };
type OutputDirectory = OutputBoundary;

/** Errors intentionally omit local paths, QQ metadata and signed media URLs. */
export class MediaError extends Error {
  constructor(public readonly code: string, message: string, options?: ErrorOptions) { super(message, options); this.name = 'MediaError'; }
}
const failure = (code: string, message: string) => new MediaError(code, message);
function within(parent: string, child: string): boolean {
  const difference = relative(parent, child);
  return difference !== '' && difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}
function localAbsolute(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 32768 && isAbsolute(path) && !/^[\\/]{2}/.test(path) && !/[\u0000-\u001f\u007f]/.test(path);
}
function checkCount(count: number): void {
  if (count > MEDIA_LIMITS.count) throw failure('count', '每条消息最多支持 4 张图片。');
}
function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw failure('aborted', '图片处理已取消或超时。');
}
async function interruptible<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  checkSignal(signal);
  let abort: (() => void) | undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    abort = () => reject(failure('aborted', '图片处理已取消或超时。'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([operation, cancellation]); }
  finally { if (abort) signal.removeEventListener('abort', abort); }
}

function identify(bytes: Buffer): { mimeType: string; extension: string } {
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0 &&
      bytes.subarray(-12).equals(Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]))) {
    return { mimeType: 'image/png', extension: 'png' };
  }
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  if (bytes.length >= 14 && /^(GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6)) && bytes.readUInt16LE(6) > 0 && bytes.readUInt16LE(8) > 0 && bytes[bytes.length - 1] === 59) {
    return { mimeType: 'image/gif', extension: 'gif' };
  }
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
      bytes.readUInt32LE(4) === bytes.length - 8 && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))) {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  throw failure('format', '图片格式无效；仅支持 PNG、JPEG、WebP 和 GIF，不支持 SVG。');
}

/** Local-only media staging. No sender URL is fetched, including redirects or private-network URLs. */
export class MediaStore {
  private readonly rootDir: string;
  private readonly qqCacheRoots: string[];
  private readonly timeoutMs: number;
  private readonly outputs = new Map<string, OutputDirectory>();

  constructor(options: MediaOptions) {
    if (!localAbsolute(options.rootDir)) throw failure('configuration', '图片缓存需要本机绝对项目路径。');
    this.rootDir = resolve(options.rootDir);
    this.qqCacheRoots = options.qqCacheRoots ?? qqAdapterPaths(this.rootDir).cacheRoots;
    if (!this.qqCacheRoots.length || this.qqCacheRoots.some(path => !localAbsolute(path))) throw failure('configuration', 'QQ 图片缓存目录配置无效。');
    this.qqCacheRoots = this.qqCacheRoots.map(path => resolve(path));
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw failure('configuration', '图片处理超时配置无效。');
  }

  async cacheIncoming(taskId: string, route: Route, images: IncomingImage[], getImage: GetImage, options: MediaOperationOptions = {}): Promise<DesktopImage[]> {
    this.validateTask(taskId);
    checkCount(images.length);
    return this.operation(options, async signal => {
      const validated: ValidatedImage[] = [];
      let total = 0;
      for (const image of images) {
        checkSignal(signal);
        // SnowCat's image event uses a cached file name, not an arbitrary local/remote path.
        if (typeof image.file !== 'string' || !image.file.trim() || image.file.length > 1024 || /[\\/:\u0000-\u001f\u007f]/.test(image.file) || ['.', '..'].includes(image.file)) {
          throw failure('identifier', 'QQ 图片标识无效，不能使用消息中的路径或网址。');
        }
        let info: ImageInfo;
        try { info = await interruptible(Promise.resolve().then(() => getImage(route, image.file)), signal); }
        catch (error) {
          if (error instanceof MediaError) throw error;
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ONEBOT_GET_IMAGE_TIMEOUT') {
            throw new MediaError('download-timeout', 'QQ 图片接口 get_image 响应超时，请检查 QQ 接入端的本地图片读取补丁是否已启用后重试。',
              { cause: { operation: 'get_image', code: 'ONEBOT_GET_IMAGE_TIMEOUT' } });
          }
          // Keep structured local diagnostics, never the original error's paths or signed URLs.
          throw new MediaError('download', 'QQ 图片下载失败，请重新发送图片后再试。',
            { cause: { operation: 'get_image', code: 'ONEBOT_GET_IMAGE_FAILED' } });
        }
        if (!info || typeof info !== 'object') throw failure('download', 'QQ 图片接口没有返回可用文件。');
        if (info.file_size !== undefined && info.file_size !== '') {
          const size = Number(info.file_size);
          if (!Number.isSafeInteger(size) || size < 0) throw failure('metadata', 'QQ 图片大小信息无效。');
          if (size > MEDIA_LIMITS.perImage) throw failure('size', '单张图片不能超过 10 MiB。');
        }
        const item = await this.readImage(info.file, this.qqCacheRoots, signal);
        total += item.size;
        if (total > MEDIA_LIMITS.total) throw failure('total', '每条消息的图片总大小不能超过 25 MiB。');
        validated.push(item);
      }
      return this.commit(taskId, 'incoming', validated, signal);
    });
  }

  /** The directory must be new: previous outputs are never reused as this turn's result. */
  async createOutputDirectory(taskId: string): Promise<string> {
    this.validateTask(taskId);
    try {
      const task = await this.taskDirectory(taskId);
      const path = join(task, 'generated');
      await mkdir(path);
      this.outputs.set(taskId, await captureOutputBoundary(this.rootDir,path));
      return path;
    } catch (error) {
      if (error instanceof MediaError) throw error;
      throw failure('output-directory', '本轮图片输出目录无法创建或已经存在，未复用历史文件。');
    }
  }

  async collectOutputs(taskId: string, options: MediaOperationOptions = {}): Promise<DesktopImage[]> {
    return this.operation(options, async signal => {
      const output = await this.outputDirectory(taskId);
      const listing=await this.outputEntries(output.path,signal);
      return this.stage(taskId, listing.paths, output, signal,listing.signature);
    });
  }

  async stageOutputs(taskId: string, paths: string[], options: MediaOperationOptions = {}): Promise<DesktopImage[]> {
    checkCount(paths.length);
    return this.operation(options, async signal => this.stage(taskId, paths, await this.outputDirectory(taskId), signal));
  }

  /** Authenticated previews and senders must recheck the staged content against its stored manifest. */
  async readStoredImage(image: DesktopImage): Promise<Buffer> {
    return this.operation({}, async signal => {
      if (!image || !localAbsolute(image.path) || typeof image.name !== 'string' || typeof image.mimeType !== 'string' ||
          !/^[a-f0-9]{64}$/.test(image.sha256) || !Number.isSafeInteger(image.size) || image.size <= 0 || image.size > MEDIA_LIMITS.perImage) {
        throw failure('manifest', '已保存图片信息无效。');
      }
      const root = await realpath(this.rootDir);
      const mediaRoot = join(root, 'data/media');
      const path = resolve(image.path);
      const parts = relative(mediaRoot, path).split(sep);
      if (parts.length !== 3 || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(parts[0]) ||
          !/^(incoming|outgoing)-[a-f0-9-]{36}$/.test(parts[1]) || !/^(incoming|outgoing)-[1-4]\.(png|jpg|gif|webp)$/.test(parts[2]) ||
          parts[1].split('-')[0] !== parts[2].split('-')[0] || image.name !== parts[2] || await realpath(path) !== path ||
          await realpath(mediaRoot) !== mediaRoot) {
        throw failure('manifest', '只能读取已验证并归档的任务图片。');
      }
      const manifestPath = join(dirname(path), 'manifest.json');
      const manifestInfo = await lstat(manifestPath);
      if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > 32 * 1024) throw failure('manifest', '图片清单无效。');
      const manifestHandle = await open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let manifest: unknown;
      try {
        const bytes = Buffer.alloc(32 * 1024 + 1);
        const { bytesRead } = await manifestHandle.read(bytes);
        if (bytesRead > 32 * 1024) throw failure('manifest', '图片清单无效。');
        manifest = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      } finally { await manifestHandle.close(); }
      const entries = (manifest as { version?: unknown; images?: unknown })?.images;
      if ((manifest as { version?: unknown })?.version !== 1 || !Array.isArray(entries) || !entries.some(entry => entry &&
          entry.path === path && entry.name === image.name && entry.mimeType === image.mimeType && entry.sha256 === image.sha256 && entry.size === image.size)) {
        throw failure('manifest', '图片与归档清单不匹配，已停止读取。');
      }
      const verified = await this.readImage(path, [mediaRoot], signal);
      if (verified.size !== image.size || verified.sha256 !== image.sha256 || verified.mimeType !== image.mimeType) throw failure('manifest', '已归档图片内容发生变化，已停止读取。');
      return verified.bytes;
    });
  }

  private async outputEntries(path:string,signal:AbortSignal){
    const paths:string[]=[],entries:string[]=[];
    for await(const entry of await opendir(path)){
      checkSignal(signal);
      if(entry.name==='files'&&entry.isDirectory()&&!entry.isSymbolicLink()){entries.push('d:files');continue;}
      if(!entry.isFile()||entry.isSymbolicLink())throw failure('output-file','本轮图片目录只能包含直接保存的图片文件，不能包含子目录或链接。');
      paths.push(join(path,entry.name));entries.push('f:'+entry.name);checkCount(paths.length);
    }
    return {paths:paths.sort(),signature:JSON.stringify(entries.sort())};
  }
  private async stage(taskId: string, paths: string[], output: OutputDirectory, signal: AbortSignal,structure?:string): Promise<DesktopImage[]> {
    const images: ValidatedImage[] = [];
    let total = 0;
    for (const path of paths) {
      if (!localAbsolute(path) || relative(output.path, resolve(path)).includes(sep)) throw failure('output-file', '只能回传本轮专属目录中直接保存的图片。');
      const item = await this.readImage(path, [output.path], signal, output);
      total += item.size;
      if (total > MEDIA_LIMITS.total) throw failure('total', '本轮输出图片总大小不能超过 25 MiB。');
      images.push(item);
    }
    const verify=async()=>{
      await this.outputDirectory(taskId);
      for(const image of images)if(image.source)await verifyOutputSource(image.source);
      if(structure!==undefined&&(await this.outputEntries(output.path,signal)).signature!==structure)throw failure('changed','本轮输出文件列表已变化，请保存完成后重试。');
    };
    await verify();
    return this.commit(taskId, 'outgoing', images, signal,verify);
  }

  private async outputDirectory(taskId: string): Promise<OutputDirectory> {
    this.validateTask(taskId);
    const output = this.outputs.get(taskId);
    if (!output) throw failure('output-directory', '本轮尚未创建图片输出目录，不能读取任意文件。');
    try{await verifyOutputBoundary(output);}catch{
      throw failure('output-directory', '本轮图片输出目录已变更，已停止读取。');
    }
    return output;
  }

  private async readImage(source: unknown, roots: string[], signal: AbortSignal, output?:OutputDirectory): Promise<ValidatedImage> {
    checkSignal(signal);
    if(output)await verifyOutputBoundary(output);
    if (!localAbsolute(source)) throw failure('path', 'QQ 未提供可信本地图片缓存；不会下载消息中的网址。');
    const normalized = resolve(source);
    const matching = roots.filter(root => within(root, normalized));
    if (!matching.length) throw failure('path', '图片文件不在允许的本机缓存目录内。');
    const sourceInfo = await lstat(normalized,{bigint:true});
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink() || output&&sourceInfo.nlink!==1n) throw failure('path', '图片来源必须是普通本地文件，不能是链接。');
    const canonical = await realpath(normalized);
    let permitted = false;
    for (const root of matching) {
      if (within(await realpath(root), canonical)) { permitted = true; break; }
    }
    if (!permitted) throw failure('path', '图片真实路径超出允许的缓存目录。');
    const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await handle.stat({bigint:true});
      const current = await lstat(canonical,{bigint:true});
      if (!before.isFile() || !sameFileState(sourceInfo,before) || !sameFileState(before,current) || await realpath(normalized) !== canonical) throw failure('path', '读取图片时来源发生变化。');
      if (before.size > BigInt(MEDIA_LIMITS.perImage)) throw failure('size', '单张图片不能超过 10 MiB。');
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        checkSignal(signal);
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MEDIA_LIMITS.perImage + 1 - size));
        const { bytesRead } = await handle.read(chunk);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > MEDIA_LIMITS.perImage) throw failure('size', '单张图片不能超过 10 MiB。');
        chunks.push(chunk.subarray(0, bytesRead));
      }
      const after = await handle.stat({bigint:true}),pathAfter=await lstat(normalized,{bigint:true});
      if (!pathAfter.isFile()||pathAfter.isSymbolicLink()||!sameFileState(before,after)||!sameFileState(after,pathAfter)||BigInt(size)!==before.size) throw failure('changed', '图片尚未写入完成，请等待图片保存完成后重试。');
      if(output)await verifyOutputBoundary(output);
      checkSignal(signal);
      const bytes = Buffer.concat(chunks, size);
      return { bytes, ...identify(bytes), sha256: createHash('sha256').update(bytes).digest('hex'), size,...(output?{source:{path:normalized,identity:after}}:{}) };
    } finally { await handle.close(); }
  }

  private validateTask(taskId: string): void {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(taskId)) throw failure('task', '图片任务标识无效。');
  }

  private async taskDirectory(taskId: string): Promise<string> {
    this.validateTask(taskId);
    let parent = await realpath(this.rootDir);
    for (const name of ['data', 'media', taskId]) {
      const child = join(parent, name);
      try { await mkdir(child); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const info = await lstat(child);
      if (!info.isDirectory() || info.isSymbolicLink() || await realpath(child) !== child) throw failure('path', '图片缓存目录被替换或包含链接，已停止写入。');
      parent = child;
    }
    return parent;
  }

  private async commit(taskId: string, kind: string, images: ValidatedImage[], signal: AbortSignal,verify?:()=>Promise<void>): Promise<DesktopImage[]> {
    checkSignal(signal);
    if (!images.length) return [];
    const parent = await this.taskDirectory(taskId);
    const id = randomUUID();
    const temporary = join(parent, `.${kind}-${id}.partial`);
    const destination = join(parent, `${kind}-${id}`);
    await mkdir(temporary);
    const temporaryBoundary=await captureOutputBoundary(this.rootDir,temporary);
    try {
      const results: DesktopImage[] = [];
      for (const [index, item] of images.entries()) {
        checkSignal(signal);
        const name = `${kind}-${index + 1}.${item.extension}`;
        await writeFile(join(temporary, name), item.bytes, { flag: 'wx', mode: 0o600, signal });
        results.push({ path: join(destination, name), name, mimeType: item.mimeType, sha256: item.sha256, size: item.size });
      }
      await writeFile(join(temporary, 'manifest.json'), JSON.stringify({ version: 1, images: results }), { flag: 'wx', mode: 0o600, signal });
      await verify?.();
      checkSignal(signal);
      await rename(temporary, destination);
      return results;
    } catch (error) {
      // Only this freshly-created random batch directory is removed; completed batches are retained.
      try{await verifyOutputBoundary(temporaryBoundary);await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });}catch{}
      throw error;
    }
  }

  private async operation<T>(options: MediaOperationOptions, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    try { checkSignal(signal); return await action(signal); }
    catch (error) {
      if (signal.aborted) throw failure('aborted', '图片处理已取消或超时。');
      if (error instanceof MediaError) throw error;
      throw failure('io', '图片缓存读取或保存失败，请检查本机目录后重试。');
    } finally { clearTimeout(timer); }
  }
}
