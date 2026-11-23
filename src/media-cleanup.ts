import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, realpath, rename } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstatSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const taskPattern = new RegExp(`^${UUID}$`);
const quarantinePattern = new RegExp(`^\\.cleanup-(${UUID})-(${UUID})$`);
const batchPattern = new RegExp(`^(incoming|outgoing)-${UUID}$`);
const partialPattern = new RegExp(`^\\.(incoming|outgoing)-${UUID}\\.partial$`);
const MAX_ENTRIES = 2000;

export type MediaCleanupReason = 'unknown-task' | 'unsafe-path' | 'unknown-structure' | 'changed' | 'guard' | 'missing' | 'io';
export type MediaTaskScan = { taskId: string; directoryName: string; bytes: number; fileCount: number; mtimeMs: number; safe: boolean; fingerprint: string; reason?: MediaCleanupReason };
export type MediaScan = { tasks: MediaTaskScan[]; totalBytes: number; fileCount: number; reclaimableBytes: number; skippedCount: number };
export type MediaCleanupResult = {
  deleted: { taskId: string; directoryName: string; bytes: number; fileCount: number }[];
  skipped: { taskId: string; directoryName: string; reason: MediaCleanupReason }[];
  deletedBytes: number; deletedFiles: number;
};
export type MediaCleanupOptions = {
  allowedTaskIds: readonly string[]; guard: (taskId: string) => boolean | Promise<boolean>;
  /** Required when guard is asynchronous: deletion needs a final synchronous authorization. */
  finalCheck?: (taskId: string) => boolean;
  expectedFingerprints?: ReadonlyMap<string, string>;
};
type Identity = { dev: bigint; ino: bigint; birthtimeNs: bigint };
type Node = Identity & { relativePath: string; directory: boolean; size: number; mtimeMs: number; mtimeNs: bigint; ctimeNs: bigint };
type Tree = { nodes: Node[]; bytes: number; fileCount: number; mtimeMs: number };
type Base = { path: string; ancestors: { path: string; identity: Identity }[] };

export class MediaCleanupError extends Error {
  constructor(readonly code: MediaCleanupReason, message: string) { super(message); this.name = 'MediaCleanupError'; }
}
const error = (code: MediaCleanupReason) => new MediaCleanupError(code, '图片缓存目录未通过安全检查，已跳过清理。');
const missing = (value: unknown) => (value as NodeJS.ErrnoException)?.code === 'ENOENT';
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const identity = (value: BigIntStats): Identity => ({ dev: value.dev, ino: value.ino, birthtimeNs: value.birthtimeNs });
const sameIdentity = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
function ordinaryName(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !/[\\/:\u0000-\u001f\u007f]/.test(name) && !/[. ]$/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}
function owner(name: string): string | undefined { return taskPattern.test(name) ? name : quarantinePattern.exec(name)?.[1]; }
function ids(values: readonly string[]): Set<string> {
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !taskPattern.test(value))) throw error('unsafe-path');
  return new Set(values);
}

/**
 * Only project data/media is eligible. No recursive removal is used: a task is first
 * renamed within that directory, then each verified file and empty directory is removed.
 * Share one instance with authenticated previews, wrapping their entire read in withReadLock.
 * The caller owns task retention/active/outbox checks and must recheck those in guard.
 */
export class MediaCleanup {
  private readonly root: string;
  private readonly queues = new Map<string, Promise<void>>();
  private rootIdentity?: Identity;
  private mediaIdentity?: Identity;

  constructor(options: { rootDir: string }) {
    if (!isAbsolute(options.rootDir) || /^[\\/]{2}/.test(options.rootDir) || /[\u0000-\u001f\u007f]/.test(options.rootDir)) throw error('unsafe-path');
    this.root = resolve(options.rootDir);
  }

  async withReadLock<T>(taskId: string, read: () => Promise<T>): Promise<T> {
    if (!taskPattern.test(taskId)) throw error('unsafe-path');
    return this.lock(taskId, read);
  }

  async scan(knownTaskIds: readonly string[] = []): Promise<MediaScan> {
    const known = ids(knownTaskIds), tasks: MediaTaskScan[] = [];
    const base = await this.base();
    if (!base) return { tasks, totalBytes: 0, fileCount: 0, reclaimableBytes: 0, skippedCount: 0 };
    for (const name of await readdir(base.path)) {
      const taskId = owner(name);
      const entry: MediaTaskScan = { taskId: taskId ?? name, directoryName: name, bytes: 0, fileCount: 0, mtimeMs: 0, safe: false, fingerprint: '' };
      if (!taskId || !known.has(taskId)) { tasks.push({ ...entry, reason: 'unknown-task' }); continue; }
      await this.lock(taskId, async () => {
        try {
          await this.verifyBase(base);
          const tree = await this.inspect(join(base.path, name));
          tasks.push({ ...entry, bytes: tree.bytes, fileCount: tree.fileCount, mtimeMs: tree.mtimeMs, safe: true, fingerprint: this.fingerprint(tree) });
        } catch (cause) { tasks.push({ ...entry, reason: this.reason(cause) }); }
      });
    }
    return { tasks, totalBytes: tasks.reduce((sum, task) => sum + task.bytes, 0), fileCount: tasks.reduce((sum, task) => sum + task.fileCount, 0),
      reclaimableBytes: tasks.filter(task => task.safe).reduce((sum, task) => sum + task.bytes, 0), skippedCount: tasks.filter(task => !task.safe).length };
  }

  async cleanup(options: MediaCleanupOptions): Promise<MediaCleanupResult> {
    const allowed = ids(options.allowedTaskIds);
    const expected = options.expectedFingerprints === undefined ? undefined : new Map(options.expectedFingerprints);
    if (typeof options.guard !== 'function') throw error('guard');
    const result: MediaCleanupResult = { deleted: [], skipped: [], deletedBytes: 0, deletedFiles: 0 };
    const base = await this.base();
    if (!base) return result;
    for (const directoryName of await readdir(base.path)) {
      const taskId = owner(directoryName);
      if (!taskId || !allowed.has(taskId)) { result.skipped.push({ taskId: taskId ?? directoryName, directoryName, reason: 'unknown-task' }); continue; }
      await this.lock(taskId, async () => {
        let current = join(base.path, directoryName);
        const originalPath = current;
        let originalIdentity: Identity | undefined;
        let removing = false;
        try {
          if (!await options.guard(taskId)) throw error('guard');
          await this.verifyBase(base);
          const original = await this.inspect(current);
          if (expected && expected.get(directoryName) !== this.fingerprint(original)) throw error('changed');
          originalIdentity = original.nodes[0];
          if (!await options.guard(taskId)) throw error('guard');
          await this.verifyBase(base);
          this.compare(original, await this.inspect(current));
          if (!quarantinePattern.test(directoryName)) {
            const destination = join(base.path, `.cleanup-${taskId}-${randomUUID()}`);
            if (!inside(base.path, destination)) throw error('unsafe-path');
            await rename(current, destination);
            current = destination;
          }
          await this.verifyBase(base);
          const staged = await this.inspect(current);
          this.compare(original, staged);
          if (!await options.guard(taskId)) throw error('guard');
          await this.verifyBase(base);
          this.compare(staged, await this.inspect(current));
          await this.remove(base, current, staged, taskId, options, node => {
            removing = true;
            if (!node.directory) { result.deletedBytes += node.size; result.deletedFiles++; }
          });
          result.deleted.push({ taskId, directoryName, bytes: original.bytes, fileCount: original.fileCount });
        } catch (cause) {
          // If a guard changed before any removal, restore the untouched task directory
          // only when its original name is still absent and the moved identity is intact.
          if (!removing && current !== originalPath && originalIdentity) {
            try {
              await this.verifyBase(base); await this.verifyDirectory(current, originalIdentity);
              let absent = false;
              try { await lstat(originalPath); } catch (check) { if (missing(check)) absent = true; else throw check; }
              if (absent) { await rename(current, originalPath); current = originalPath; }
            } catch { /* A verifiable quarantine remains recoverable by a later authorized cleanup. */ }
          }
          result.skipped.push({ taskId, directoryName: relative(base.path, current), reason: this.reason(cause) });
        }
      });
    }
    return result;
  }

  private async lock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => held);
    this.queues.set(taskId, tail);
    await previous;
    try { return await operation(); }
    finally { release(); if (this.queues.get(taskId) === tail) this.queues.delete(taskId); }
  }

  private async base(): Promise<Base | undefined> {
    const ancestors: Base['ancestors'] = [];
    for (const path of [this.root, join(this.root, 'data'), join(this.root, 'data/media')]) {
      let value: BigIntStats;
      try { value = await lstat(path, { bigint: true }); } catch (cause) { if (missing(cause) && path !== this.root) return undefined; throw error('unsafe-path'); }
      if (!value.isDirectory() || value.isSymbolicLink() || !samePath(await realpath(path), path)) throw error('unsafe-path');
      ancestors.push({ path, identity: identity(value) });
    }
    const root = ancestors[0].identity, media = ancestors[2].identity;
    if (this.rootIdentity && !sameIdentity(root, this.rootIdentity) || this.mediaIdentity && !sameIdentity(media, this.mediaIdentity)) throw error('changed');
    this.rootIdentity = root; this.mediaIdentity = media;
    return { path: ancestors[2].path, ancestors };
  }

  private async verifyBase(base: Base): Promise<void> {
    for (const item of base.ancestors) await this.verifyDirectory(item.path, item.identity);
  }

  private async verifyDirectory(path: string, expected: Identity): Promise<void> {
    const value = await lstat(path, { bigint: true });
    if (!value.isDirectory() || value.isSymbolicLink() || !sameIdentity(value, expected) || !samePath(await realpath(path), path)) throw error('changed');
  }

  private async inspect(root: string): Promise<Tree> {
    const nodes: Node[] = [];
    const append = async (path: string, directory: boolean): Promise<Node> => {
      if (nodes.length >= MAX_ENTRIES) throw error('unknown-structure');
      const value = await lstat(path, { bigint: true });
      if (value.isSymbolicLink() || directory !== value.isDirectory() || !directory && (!value.isFile() || value.nlink !== 1n) || !samePath(await realpath(path), path)) throw error('unsafe-path');
      if (value.size > BigInt(Number.MAX_SAFE_INTEGER)) throw error('unknown-structure');
      const node = { ...identity(value), relativePath: relative(root, path), directory, size: directory ? 0 : Number(value.size), mtimeMs: Number(value.mtimeMs), mtimeNs: value.mtimeNs, ctimeNs: value.ctimeNs };
      nodes.push(node); return node;
    };
    await append(root, true);
    for (const name of await readdir(root)) {
      if (!ordinaryName(name)) throw error('unknown-structure');
      if(name==='incoming-files'||name==='outgoing-files') {
        const parent=join(root,name);await append(parent,true);
        for(const batch of await readdir(parent)) {
          if(!taskPattern.test(batch)&&!/^\.[a-f0-9-]{36}\.partial$/.test(batch))throw error('unknown-structure');
          const directory=join(parent,batch);await append(directory,true);
          const entries=await readdir(directory);
          if(taskPattern.test(batch)&&!entries.includes('manifest.json')&&!(entries.length===0&&quarantinePattern.test(basename(root))))throw error('unknown-structure');
          for(const file of entries) {
            if(!ordinaryName(file))throw error('unknown-structure');
            await append(join(directory,file),false);
          }
        }
        continue;
      }
      const batch = batchPattern.exec(name), partial = partialPattern.exec(name);
      if (name !== 'generated' && !batch && !partial) throw error('unknown-structure');
      const directory = join(root, name);
      await append(directory, true);
      const files = await readdir(directory);
      // Manifests are removed after images, so an interrupted cleanup can leave
      // an empty archive. Only task-owned quarantine names admit that state.
      if (batch && !files.includes('manifest.json') && !(files.length === 0 && quarantinePattern.test(basename(root)))) throw error('unknown-structure');
      const kind = batch?.[1] ?? partial?.[1];
      for (const file of files) {
        if(name==='generated'&&file==='files') {
          const output=join(directory,file);await append(output,true);
          for(const item of await readdir(output)) {
            if(!ordinaryName(item))throw error('unknown-structure');
            await append(join(output,item),false);
          }
          continue;
        }
        if (!ordinaryName(file) || kind && file !== 'manifest.json' && !new RegExp(`^${kind}-[1-4]\\.(png|jpg|gif|webp)$`).test(file)) throw error('unknown-structure');
        await append(join(directory, file), false);
      }
    }
    // Detect additions/removals while inspecting instead of deleting a partial snapshot.
    for (const node of nodes.filter(node => node.directory)) {
      const path = join(root, node.relativePath);
      await this.verifyDirectory(path, node);
      const actual = (await readdir(path)).sort();
      const expected = nodes.filter(child => child.relativePath && dirname(child.relativePath) === (node.relativePath || '.'))
        .map(child => basename(child.relativePath)).sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw error('changed');
    }
    return { nodes, bytes: nodes.reduce((sum, node) => sum + node.size, 0), fileCount: nodes.filter(node => !node.directory).length,
      mtimeMs: Math.max(...nodes.map(node => node.mtimeMs)) };
  }

  private compare(a: Tree, b: Tree): void {
    if (a.nodes.length !== b.nodes.length) throw error('changed');
    const current = new Map(b.nodes.map(node => [node.relativePath, node]));
    for (const node of a.nodes) {
      const other = current.get(node.relativePath);
      if (!other || !sameIdentity(node, other) || node.directory !== other.directory || !node.directory &&
          (node.size !== other.size || node.mtimeNs !== other.mtimeNs || node.ctimeNs !== other.ctimeNs)) throw error('changed');
    }
  }

  private fingerprint(tree: Tree): string {
    const values = [...tree.nodes].sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0)
      .map(node => [node.relativePath, node.directory, node.dev.toString(), node.ino.toString(), node.birthtimeNs.toString(),
        node.size, node.mtimeNs.toString(), node.ctimeNs.toString()]);
    return createHash('sha256').update(JSON.stringify(values)).digest('hex');
  }

  private finalAuthorization(taskId: string, options: MediaCleanupOptions): void {
    const allowed = (options.finalCheck ?? options.guard)(taskId);
    if (typeof allowed !== 'boolean') {
      // Awaiting here would reopen the policy/stop race. Consume a possible rejected
      // Promise but require an explicit synchronous gate for asynchronous guards.
      void Promise.resolve(allowed).catch(() => {});
      throw error('guard');
    }
    if (!allowed) throw error('guard');
  }

  private verifyDirectorySync(path: string, expected: Identity): void {
    const value = lstatSync(path, { bigint: true });
    if (!value.isDirectory() || value.isSymbolicLink() || !sameIdentity(value, expected) || !samePath(realpathSync(path), path)) throw error('changed');
  }

  private async remove(base: Base, root: string, tree: Tree, taskId: string, options: MediaCleanupOptions, onDeleted: (node: Node) => void): Promise<void> {
    if (!inside(base.path, root) || !quarantinePattern.test(relative(base.path, root))) throw error('unsafe-path');
    const directories = tree.nodes.filter(node => node.directory);
    const ancestors = (node: Node) => {
      for (const item of base.ancestors) this.verifyDirectorySync(item.path, item.identity);
      const path = join(root, node.relativePath);
      if (node.relativePath && !inside(root, path)) throw error('unsafe-path');
      for (const parent of directories) {
        const parentPath = join(root, parent.relativePath);
        if (parentPath === path || inside(parentPath, path)) this.verifyDirectorySync(parentPath, parent);
      }
      return path;
    };
    // Retain every archive's manifest until its images have been removed. This
    // keeps partial quarantines verifiable if a guard changes or deletion fails.
    const files = tree.nodes.filter(node => !node.directory)
      .sort((a, b) => Number(basename(a.relativePath) === 'manifest.json') - Number(basename(b.relativePath) === 'manifest.json'));
    for (const node of files) {
      // Yield between individual removals so stop/settings changes can take effect.
      // From the final policy check through unlink there must be no await.
      await yieldTurn();
      this.finalAuthorization(taskId, options);
      const path = ancestors(node), current = lstatSync(path, { bigint: true });
      if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || !sameIdentity(current, node) || current.size !== BigInt(node.size) || current.mtimeNs !== node.mtimeNs || current.ctimeNs !== node.ctimeNs || !samePath(realpathSync(path), path)) throw error('changed');
      unlinkSync(path);
      onDeleted(node);
    }
    for (const node of [...directories].sort((a, b) => b.relativePath.length - a.relativePath.length)) {
      await yieldTurn();
      this.finalAuthorization(taskId, options);
      const path = ancestors(node);
      rmdirSync(path);
      onDeleted(node);
    }
  }

  private reason(cause: unknown): MediaCleanupReason { return cause instanceof MediaCleanupError ? cause.code : missing(cause) ? 'missing' : 'io'; }
}
