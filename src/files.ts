import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, stat, realpath, open, mkdir, writeFile, rename, opendir, rm, readFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import type { IncomingFile, Route, TaskFile } from './types.js';
import type { OneBotImageInfo } from './onebot.js';
import { qqAdapterPaths } from './runtime-config.js';
export const FILE_LIMITS = Object.freeze({ count: 4, perFile: 20 * 1024 * 1024, total: 50 * 1024 * 1024 });
const blocked = /\.(exe|dll|com|scr|msi|msp|sys|drv|cpl|ocx|lnk|url|reg|bat|cmd|vbs|vbe|wsf|wsh|hta|ps1|psm1)$/i;
export function fileName(name: unknown): string {
    if (typeof name !== 'string' || !name || name.length > 180 || name === '.' || name === '..' ||
        /[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(name) || /[. ]$/.test(name) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) || blocked.test(name))
        throw new Error('文件名无效或类型被拦截。支持日志、文本、代码、表格、PDF 和压缩包；不接收可执行程序、安装包、快捷方式或系统脚本。');
    return name;
}
function inside(root: string, path: string) {
    const diff = relative(root, path);
    return !!diff && diff !== '..' && !diff.startsWith('..' + sep) && !isAbsolute(diff);
}
function local(path: unknown): path is string {
    return typeof path === 'string' && isAbsolute(path) && path.length < 32768 && !/^[\\/]{2}|[\u0000-\u001f]/.test(path);
}
function count(files: unknown[]) {
    if (files.length > FILE_LIMITS.count)
        throw new Error('每轮最多处理 4 个文件，请分批发送。');
}
type Options = {
    signal?: AbortSignal;
};
type Output = {
    path: string;
    createdAt: number;
    dev: number;
    ino: number;
};
type Bytes = {
    bytes: Buffer;
    sha256: string;
    size: number;
};
/** Files are read from the isolated QQ cache and copied into an owned task batch. */
export class FileStore {
    private outputs = new Map<string, Output>();
    private root: string;
    private caches: string[];
    constructor(root: string, caches = qqAdapterPaths(root).cacheRoots) {
        if (!local(root) || caches.some(p => !local(p)))
            throw new Error('文件存储需要本机绝对目录。');
        this.root = resolve(root);
        this.caches = caches.map(p => resolve(p));
    }
    private async taskDirectory(taskId: string): Promise<string> {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(taskId))
            throw new Error('文件任务标识无效。');
        let path = await realpath(this.root);
        for (const part of ['data', 'media', taskId]) {
            path = join(path, part);
            await mkdir(path).catch(e => { if (e.code !== 'EEXIST')
                throw e; });
            await this.directory(path);
        }
        return path;
    }
    private async directory(path: string) {
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path)
            throw new Error('任务文件目录包含链接或已被替换。');
        return info;
    }
    private async read(path: unknown, roots: string[], signal?: AbortSignal, since?: number): Promise<Bytes> {
        signal?.throwIfAborted();
        if (!local(path))
            throw new Error('QQ 没有提供可信本地文件，请重新发送；不能使用消息中的网址。');
        const normalized = resolve(path), permitted = roots.filter(root => inside(root, normalized));
        if (!permitted.length)
            throw new Error('文件不在允许的本机缓存目录中。');
        const info = await lstat(normalized), canonical = await realpath(normalized);
        if (!info.isFile() || info.isSymbolicLink())
            throw new Error('文件必须是普通文件。');
        let allowed = false;
        for (const root of permitted)
            if (inside(await realpath(root), canonical))
                allowed = true;
        if (!allowed)
            throw new Error('文件真实路径超出允许目录。');
        const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
            const before = await handle.stat(), current = await stat(canonical);
            if (!before.isFile() || before.ino !== current.ino || before.dev !== current.dev || await realpath(normalized) !== canonical)
                throw new Error('读取期间文件来源已变化。');
            if (before.size > FILE_LIMITS.perFile)
                throw new Error('单个文件不能超过 20 MiB。');
            if (since !== undefined && before.mtimeMs < since - 2)
                throw new Error('输出文件早于本轮任务，不能回传。');
            const chunks: Buffer[] = [];
            let size = 0;
            for (;;) {
                signal?.throwIfAborted();
                const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, FILE_LIMITS.perFile + 1 - size));
                const { bytesRead } = await handle.read(chunk);
                if (!bytesRead)
                    break;
                size += bytesRead;
                if (size > FILE_LIMITS.perFile)
                    throw new Error('单个文件不能超过 20 MiB。');
                chunks.push(chunk.subarray(0, bytesRead));
            }
            const after = await handle.stat();
            if (after.size !== before.size || size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
                throw new Error('文件仍在写入，请保存完成后再试。');
            const bytes = Buffer.concat(chunks, size);
            return { bytes, size, sha256: createHash('sha256').update(bytes).digest('hex') };
        }
        finally {
            await handle.close();
        }
    }
    private async commit(taskId: string, kind: 'incoming-files' | 'outgoing-files', items: Array<Bytes & {
        name: string;
    }>, signal?: AbortSignal): Promise<TaskFile[]> {
        if (!items.length)
            return [];
        const parent = join(await this.taskDirectory(taskId), kind);
        await mkdir(parent).catch(e => { if (e.code !== 'EEXIST')
            throw e; });
        await this.directory(parent);
        const id = randomUUID(), tmp = join(parent, '.' + id + '.partial'), dest = join(parent, id);
        await mkdir(tmp);
        try {
            const files: TaskFile[] = [];
            for (const [i, item] of items.entries()) {
                signal?.throwIfAborted();
                // Prefix duplicates so distinct incoming files with the same name survive.
                const name = kind === 'incoming-files' ? String(i + 1) + '-' + item.name : item.name;
                await writeFile(join(tmp, name), item.bytes, { flag: 'wx', mode: 0o600, signal });
                files.push({ path: join(dest, name), name, sha256: item.sha256, size: item.size });
            }
            await writeFile(join(tmp, 'manifest.json'), JSON.stringify({ version: 1, files }), { flag: 'wx', mode: 0o600, signal });
            await this.directory(parent);
            signal?.throwIfAborted();
            await rename(tmp, dest);
            return files;
        }
        catch (e) {
            if (inside(parent, tmp))
                await rm(tmp, { recursive: true, force: true }).catch(() => { });
            throw e;
        }
    }
    async cacheIncoming(taskId: string, route: Route, files: IncomingFile[], getFile: (route: Route, id: string, signal?: AbortSignal) => Promise<OneBotImageInfo>, options: Options = {}): Promise<TaskFile[]> {
        count(files);
        for (const f of files) {
            fileName(f.name);
            if (f.size !== undefined && f.size > FILE_LIMITS.perFile)
                throw new Error('单个文件不能超过 20 MiB。');
        }
        const items: Array<Bytes & {
            name: string;
        }> = [];
        let total = 0;
        for (const f of files) {
            options.signal?.throwIfAborted();
            const info = await getFile(route, f.id, options.signal);
            if (info.file_size !== undefined && Number(info.file_size) > FILE_LIMITS.perFile)
                throw new Error('单个文件不能超过 20 MiB。');
            const item = await this.read(info.file, this.caches, options.signal);
            total += item.size;
            if (total > FILE_LIMITS.total)
                throw new Error('每轮文件总大小不能超过 50 MiB。');
            items.push({ ...item, name: fileName(f.name) });
        }
        return this.commit(taskId, 'incoming-files', items, options.signal);
    }
    async createOutputDirectory(taskId: string): Promise<string> {
        const parent = join(await this.taskDirectory(taskId), 'generated');
        await mkdir(parent).catch(e => { if (e.code !== 'EEXIST')
            throw e; });
        await this.directory(parent);
        const path = join(parent, 'files'), createdAt = Date.now();
        await mkdir(path);
        const { dev, ino } = await this.directory(path);
        this.outputs.set(taskId, { path, createdAt, dev, ino });
        return path;
    }
    async collectOutputs(taskId: string, options: Options = {}): Promise<TaskFile[]> {
        const output = this.outputs.get(taskId);
        if (!output)
            throw new Error('本轮没有创建文件回传目录。');
        const current = await this.directory(output.path);
        if (current.ino !== output.ino || current.dev !== output.dev)
            throw new Error('本轮输出文件目录已变化。');
        const names: string[] = [];
        for await (const entry of await opendir(output.path)) {
            if (!entry.isFile() || entry.isSymbolicLink())
                throw new Error('回传文件目录只能包含普通文件，请把代码目录打成 ZIP。');
            if (entry.name === 'manifest.json')
                throw new Error('manifest.json 为归档保留名称，请将输出文件改名后重试。');
            names.push(fileName(entry.name));
            count(names);
        }
        const items: Array<Bytes & {
            name: string;
        }> = [];
        let total = 0;
        for (const name of names.sort()) {
            const item = await this.read(join(output.path, name), [output.path], options.signal, output.createdAt);
            total += item.size;
            if (total > FILE_LIMITS.total)
                throw new Error('每轮文件总大小不能超过 50 MiB。');
            items.push({ ...item, name });
        }
        return this.commit(taskId, 'outgoing-files', items, options.signal);
    }
    async readStored(file: TaskFile): Promise<void> {
        const root = join(await realpath(this.root), 'data/media'), parts = relative(root, file.path).split(sep);
        if (parts.length !== 4 || !/^outgoing-files$/.test(parts[1]) || !/^[a-f0-9-]{36}$/.test(parts[2]) ||
            parts[3] !== file.name || file.name === 'manifest.json' || !inside(root, file.path) || !/^[a-f0-9]{64}$/.test(file.sha256))
            throw new Error('文件回传归档无效。');
        fileName(file.name);
        const parent = join(root, ...parts.slice(0, 3));
        await this.directory(parent);
        const manifestPath = join(parent, 'manifest.json'), meta = await lstat(manifestPath);
        if (!meta.isFile() || meta.isSymbolicLink() || meta.size > 32 * 1024)
            throw new Error('文件归档清单无效。');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (manifest.version !== 1 || !Array.isArray(manifest.files) || !manifest.files.some((f: TaskFile) => f.path === file.path && f.name === file.name && f.size === file.size && f.sha256 === file.sha256))
            throw new Error('文件归档与清单不符。');
        const actual = await this.read(file.path, [root]);
        if (actual.size !== file.size || actual.sha256 !== file.sha256)
            throw new Error('回传文件在归档后发生变化，已停止发送。');
    }
}
