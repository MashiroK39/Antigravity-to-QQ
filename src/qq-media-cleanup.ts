import { constants, lstatSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, parse, relative, sep } from 'node:path';
import { normalizeQQAdapter, qqAdapterPaths } from './runtime-config.js';

const HOUR = 60 * 60 * 1000;
const ACCOUNT = /^[1-9]\d{4,19}$/;
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const IMAGE_NAME = /^([a-f0-9]{32})\.(jpg|jpeg|png|gif|webp)$/i;
const IMAGE_ID = /^([a-f0-9]{32})(?:\.(?:jpg|jpeg|png|gif|webp))?$/i;
const MAX_ENTRIES = 100_000;

export type QQMediaCleanupPreview = Readonly<{
  totalBytes: number; totalFiles: number; scannedFiles: number; protectedFiles: number;
  skippedFiles: number; skippedDirectories: number; candidateFiles: number; candidateBytes: number; cutoff: number;
}>;
export type QQMediaCleanupResult = { deletedFiles: number; deletedBytes: number; skippedFiles: number; failedFiles: number };
export type QQMediaPreviewOptions = { cutoff: number | null; protectedFiles: readonly string[]; accountIds: readonly string[] };
export type QQMediaCleanupOptions = {
  guard: () => boolean | Promise<boolean>;
  protectedFiles: () => readonly string[] | Promise<readonly string[]>;
  /** Required for deletion when either callback above is asynchronous. */
  finalCheck?: () => { allowed: boolean; protectedFiles: readonly string[] };
};
type Identity = { dev: bigint; ino: bigint; birthtimeNs: bigint };
type Directory = Identity & { path: string };
type FileIdentity = Identity & { size: bigint; mtimeNs: bigint; ctimeNs: bigint };
type Candidate = { path: string; stem: string; extension: string; identity: FileIdentity; directories: Directory[] };
type Plan = { candidates: Candidate[]; cutoff: number };
type Reason = 'unsafe-path' | 'changed' | 'configuration' | 'plan' | 'busy' | 'limit';

export class QQMediaCleanupError extends Error {
  constructor(readonly code: Reason) { super('QQ 原始图片缓存未通过安全检查，未清理该项。'); this.name = 'QQMediaCleanupError'; }
}
const failure = (code: Reason) => new QQMediaCleanupError(code);
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const identity = (s: BigIntStats): Identity => ({ dev: s.dev, ino: s.ino, birthtimeNs: s.birthtimeNs });
const fileIdentity = (s: BigIntStats): FileIdentity => ({ ...identity(s), size: s.size, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs });
const sameIdentity = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const sameFile = (a: FileIdentity, b: FileIdentity) => sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const mtime = (s: FileIdentity) => Number(s.mtimeNs) / 1_000_000;
function protectedStems(values: readonly string[]): Set<string> {
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) throw failure('configuration');
  // Inputs are opaque IDs, never paths to open. Unknown names cannot match the
  // stricter cache filename allowlist, and are intentionally not interpreted.
  return new Set(values.flatMap(value => { const match = IMAGE_ID.exec(value); return match ? [match[1].toLowerCase()] : []; }));
}
function validImage(extension: string, head: Buffer, tail: Buffer, size: number): boolean {
  if (extension === 'jpg' || extension === 'jpeg')
    return size >= 4 && head[0] === 255 && head[1] === 216 && head[2] === 255 && tail.at(-2) === 255 && tail.at(-1) === 217;
  if (extension === 'png') return size >= 45 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    head.readUInt32BE(8) === 13 && head.toString('ascii', 12, 16) === 'IHDR' && head.readUInt32BE(16) > 0 && head.readUInt32BE(20) > 0 &&
    tail.subarray(-12).equals(Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]));
  if (extension === 'gif') return size >= 14 && /^(GIF87a|GIF89a)$/.test(head.toString('ascii', 0, 6)) &&
    head.readUInt16LE(6) > 0 && head.readUInt16LE(8) > 0 && tail.at(-1) === 59;
  return extension === 'webp' && size >= 20 && head.toString('ascii', 0, 4) === 'RIFF' && head.readUInt32LE(4) === size - 8 &&
    head.toString('ascii', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(head.toString('ascii', 12, 16));
}

/**
 * Only the observed isolated QQ Pic/YYYY-MM/Ori layout is eligible. OriTemp,
 * unobserved thumbnail layouts, unknown accounts and all other QQ data are skipped.
 * Previews are single-use capabilities tied to this instance, with no public paths.
 */
export class SnowCatMediaCleanup {
  private readonly root: string;
  private readonly dataDir: string;
  private readonly now: () => number;
  private readonly plans = new WeakMap<QQMediaCleanupPreview, Plan>();
  private rootIdentity?: Identity;
  private cleaning = false;
  constructor(options: { rootDir: string; dataDir?: string; now?: () => number }) {
    if (!isAbsolute(options.rootDir) || /^[\\/]{2}/.test(options.rootDir) || /[\u0000-\u001f\u007f]/.test(options.rootDir) ||
      options.rootDir.split(/[\\/]/).includes('..')) throw failure('unsafe-path');
    this.root = resolve(options.rootDir); this.now = options.now ?? Date.now;
    try {
      const adapter = options.dataDir === undefined ? undefined : normalizeQQAdapter({dataDir:options.dataDir});
      this.dataDir = qqAdapterPaths(this.root,adapter).dataDir;
    } catch { throw failure('unsafe-path'); }
  }

  async preview(options: QQMediaPreviewOptions): Promise<QQMediaCleanupPreview> {
    if (options.cutoff !== null && !Number.isSafeInteger(options.cutoff)) throw failure('configuration');
    if (!Array.isArray(options.accountIds) || options.accountIds.some(id => typeof id !== 'string' || !ACCOUNT.test(id))) throw failure('configuration');
    const now = this.clock(), cutoff = Math.min(options.cutoff ?? now, now - HOUR);
    const accounts = new Set(options.accountIds), protectedIds = protectedStems(options.protectedFiles);
    const summary = { totalBytes: 0, totalFiles: 0, scannedFiles: 0, protectedFiles: 0,
      skippedFiles: 0, skippedDirectories: 0, candidateFiles: 0, candidateBytes: 0, cutoff };
    const candidates: Candidate[] = [];
    let entries = 0;
    const list = async (directory: Directory) => {
      await this.verifyDirectory(directory);
      const values = await readdir(directory.path, { withFileTypes: true });
      entries += values.length; if (entries > MAX_ENTRIES) throw failure('limit');
      return values.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    };
    const child = async (parents: Directory[], name: string): Promise<Directory[]> => {
      for (const parent of parents) await this.verifyDirectory(parent);
      return [...parents, await this.directory(join(parents.at(-1)!.path, name))];
    };
    const skip = (entry: { isDirectory(): boolean; isSymbolicLink(): boolean }) => {
      if (entry.isDirectory() || entry.isSymbolicLink()) summary.skippedDirectories++;
      else summary.skippedFiles++;
    };
    const base = await this.base();
    if (base) for (const account of await list(base.at(-1)!)) {
      if (!ACCOUNT.test(account.name) || !accounts.has(account.name) || !account.isDirectory() || account.isSymbolicLink()) { skip(account); continue; }
      let pic: Directory[];
      try {
        pic = await child(base, account.name);
        for (const name of ['nt_qq', 'nt_data', 'Pic']) pic = await child(pic, name);
      } catch { summary.skippedDirectories++; continue; }
      for (const month of await list(pic.at(-1)!)) {
        if (!MONTH.test(month.name) || !month.isDirectory() || month.isSymbolicLink()) { skip(month); continue; }
        let months: Directory[];
        try { months = await child(pic, month.name); } catch { summary.skippedDirectories++; continue; }
        for (const leaf of await list(months.at(-1)!)) {
          if (leaf.name !== 'Ori' || !leaf.isDirectory() || leaf.isSymbolicLink()) { skip(leaf); continue; }
          let directories: Directory[];
          try { directories = await child(months, leaf.name); } catch { summary.skippedDirectories++; continue; }
          for (const entry of await list(directories.at(-1)!)) {
            if (entry.isDirectory() || entry.isSymbolicLink()) { skip(entry); continue; }
            summary.scannedFiles++;
            const match = IMAGE_NAME.exec(entry.name);
            if (!match || !entry.isFile()) { summary.skippedFiles++; continue; }
            const candidate: Candidate = { path: join(directories.at(-1)!.path, entry.name), stem: match[1].toLowerCase(),
              extension: match[2].toLowerCase(), directories, identity: {} as FileIdentity };
            try { candidate.identity = await this.inspect(candidate); }
            catch { summary.skippedFiles++; continue; }
            const size = Number(candidate.identity.size);
            summary.totalBytes += size; summary.totalFiles++;
            if (protectedIds.has(candidate.stem)) { summary.protectedFiles++; summary.skippedFiles++; continue; }
            if (mtime(candidate.identity) > cutoff) { summary.skippedFiles++; continue; }
            candidates.push(candidate); summary.candidateFiles++; summary.candidateBytes += size;
          }
        }
      }
    }
    const preview = Object.freeze(summary);
    this.plans.set(preview, { candidates, cutoff });
    return preview;
  }

  async cleanup(preview: QQMediaCleanupPreview, options: QQMediaCleanupOptions): Promise<QQMediaCleanupResult> {
    const plan = this.plans.get(preview);
    if (!plan) throw failure('plan');
    if (this.cleaning) throw failure('busy');
    if (typeof options.guard !== 'function' || typeof options.protectedFiles !== 'function') throw failure('configuration');
    this.cleaning = true; this.plans.delete(preview);
    const result = { deletedFiles: 0, deletedBytes: 0, skippedFiles: 0, failedFiles: 0 };
    let previous:readonly string[]|undefined,stems=new Set<string>();
    const protectedIds=(values:readonly string[])=>{
      // Mutable callbacks are always re-read. Maintenance supplies a frozen, versioned snapshot.
      if(values!==previous||!Object.isFrozen(values)){stems=protectedStems(values);previous=values;}
      return stems;
    };
    try {
      for (let index = 0; index < plan.candidates.length; index++) {
        const candidate = plan.candidates[index];
        try {
          if (!await options.guard()) { result.skippedFiles += plan.candidates.length - index; break; }
          if (protectedIds(await options.protectedFiles()).has(candidate.stem)) { result.skippedFiles++; continue; }
          const current = await this.inspect(candidate);
          if (!sameFile(current, candidate.identity) || mtime(current) > Math.min(plan.cutoff, this.clock() - HOUR)) throw failure('changed');
          // Re-read live protections after asynchronous file checks. The final
          // metadata checks and unlink share one synchronous turn so bridge work
          // cannot start between its final guard and the unlink in this process.
          if (protectedIds(await options.protectedFiles()).has(candidate.stem)) { result.skippedFiles++; continue; }
          if (!await options.guard()) { result.skippedFiles += plan.candidates.length - index; break; }
          const final = this.finalAuthorization(options);
          if (!final.allowed) { result.skippedFiles += plan.candidates.length - index; break; }
          if (protectedIds(final.protectedFiles).has(candidate.stem)) { result.skippedFiles++; continue; }
          this.finalIdentityCheck(candidate);
          unlinkSync(candidate.path);
          result.deletedFiles++; result.deletedBytes += Number(candidate.identity.size);
        } catch (error) {
          if (error instanceof QQMediaCleanupError || missing(error)) result.skippedFiles++;
          else result.failedFiles++;
        }
      }
    } finally { this.cleaning = false; }
    return result;
  }

  private clock(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw failure('configuration');
    return now;
  }
  private finalAuthorization(options: QQMediaCleanupOptions): { allowed: boolean; protectedFiles: readonly string[] } {
    if (options.finalCheck) {
      const final = options.finalCheck();
      if (!final || typeof final.allowed !== 'boolean' || !Array.isArray(final.protectedFiles)) throw failure('configuration');
      return final;
    }
    const allowed = options.guard();
    if (typeof allowed !== 'boolean') {
      // Do not await in the final critical section or leave a rejected callback
      // unhandled. Without a synchronous final check this file is not deleted.
      void Promise.resolve(allowed).catch(() => {});
      throw failure('configuration');
    }
    if (!allowed) return { allowed: false, protectedFiles: [] };
    const files = options.protectedFiles();
    if (!Array.isArray(files)) { void Promise.resolve(files).catch(() => {}); throw failure('configuration'); }
    return { allowed, protectedFiles: files };
  }
  private async base(): Promise<Directory[] | undefined> {
    const root = await this.directory(this.root);
    if (this.rootIdentity && !sameIdentity(this.rootIdentity, root)) throw failure('changed');
    this.rootIdentity = root;
    const volume = parse(this.dataDir).root;
    const directories = [root, await this.directory(volume)];
    for (const name of relative(volume, this.dataDir).split(sep)) {
      try { directories.push(await this.directory(join(directories.at(-1)!.path, name))); }
      catch (error) { if (missing(error)) return undefined; throw error; }
    }
    return directories;
  }
  private async directory(path: string): Promise<Directory> {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(path), path)) throw failure('unsafe-path');
    const value = { path, ...identity(stat) };
    await this.verifyDirectory(value);
    return value;
  }
  private async verifyDirectory(value: Directory): Promise<void> {
    const current = await lstat(value.path, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, value) || !samePath(await realpath(value.path), value.path)) throw failure('changed');
  }
  private async inspect(candidate: Candidate): Promise<FileIdentity> {
    for (const directory of candidate.directories) await this.verifyDirectory(directory);
    const before = await lstat(candidate.path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER) ||
      !samePath(await realpath(candidate.path), candidate.path)) throw failure('unsafe-path');
    const handle = await open(candidate.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !sameFile(fileIdentity(before), fileIdentity(opened))) throw failure('changed');
      const size = Number(opened.size), head = Buffer.alloc(Math.min(64, size)), tail = Buffer.alloc(Math.min(16, size));
      const a = await handle.read(head, 0, head.length, 0), b = await handle.read(tail, 0, tail.length, size - tail.length);
      if (a.bytesRead !== head.length || b.bytesRead !== tail.length || !validImage(candidate.extension, head, tail, size)) throw failure('unsafe-path');
      const after = await handle.stat({ bigint: true });
      if (!sameFile(fileIdentity(before), fileIdentity(after))) throw failure('changed');
      for (const directory of candidate.directories) await this.verifyDirectory(directory);
      const current = await lstat(candidate.path, { bigint: true });
      if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || !sameFile(fileIdentity(after), fileIdentity(current)) ||
        !samePath(await realpath(candidate.path), candidate.path)) throw failure('changed');
      return fileIdentity(after);
    } finally { await handle.close(); }
  }
  private finalIdentityCheck(candidate: Candidate): void {
    for (const directory of candidate.directories) {
      const current = lstatSync(directory.path, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, directory) || !samePath(realpathSync(directory.path), directory.path)) throw failure('changed');
    }
    const current = lstatSync(candidate.path, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || !sameFile(fileIdentity(current), candidate.identity) ||
      !samePath(realpathSync(candidate.path), candidate.path)) throw failure('changed');
  }
}
