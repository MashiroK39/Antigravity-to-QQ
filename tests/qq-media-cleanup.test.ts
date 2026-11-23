import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { QQMediaCleanupError, SnowCatMediaCleanup } from '../src/qq-media-cleanup.js';

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.UTC(2026, 10, 17, 12);
const account = '12345';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGJkAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from([255, 216, 255, 224, 0, 2, 255, 217]);
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBPVP8L'), Buffer.from([4, 0, 0, 0, 47, 0, 0, 0])]);
const name = (value: string, extension = 'png') => value.repeat(32) + '.' + extension;
const options = (cutoff: number | null = null, protectedFiles: string[] = []) => ({ cutoff, protectedFiles, accountIds: [account] });
const allowed = { guard: () => true, protectedFiles: () => [] as string[] };
const exists = async (path: string) => stat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });

async function fixture() {
  const prefix = 'agy-qq-raw-cleanup-', root = await mkdtemp(join(tmpdir(), prefix));
  const data = join(root, 'runtime/snowcat/qq-data');
  const pic = join(data, account, 'nt_qq/nt_data/Pic');
  const ori = join(pic, '2026-11/Ori');
  await mkdir(ori, { recursive: true });
  const cleanup = new SnowCatMediaCleanup({ rootDir: root, now: () => NOW });
  async function place(filename: string, bytes = png, at = NOW - 2 * HOUR, directory = ori) {
    await mkdir(directory, { recursive: true });
    const path = join(directory, filename);
    await writeFile(path, bytes); await utimes(path, new Date(at), new Date(at));
    return path;
  }
  async function clean() {
    assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert(basename(root).startsWith(prefix));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  return { root, data, pic, ori, cleanup, place, clean };
}

test('configured QQ data outside the project is cleaned without including extra read-only caches or the old data directory',async()=>{
  const f=await fixture();
  try {
    const old=await f.place(name('a'));
    const project=join(f.root,'project'),data=join(f.root,'moved-qq-data');await mkdir(project);
    const image=await f.place(name('b'),png,NOW-2*HOUR,join(data,account,'nt_qq/nt_data/Pic/2026-11/Ori'));
    const other=await f.place(name('c'),png,NOW-2*HOUR,join(f.root,'read-only',account,'nt_qq/nt_data/Pic/2026-11/Ori'));
    const cleanup=new SnowCatMediaCleanup({rootDir:project,dataDir:data,now:()=>NOW});
    const plan=await cleanup.preview(options());assert.equal(plan.candidateFiles,1);
    assert.equal((await cleanup.cleanup(plan,allowed)).deletedFiles,1);
    assert.equal(await exists(image),false);assert.equal(await exists(old),true);assert.equal(await exists(other),true);
  }finally{await f.clean();}
});

test('preview counts validated Ori images and only deletes old unprotected files, preserving unknown layouts and QQ state', async () => {
  const f = await fixture();
  try {
    const old = await f.place(name('a'));
    const boundary = await f.place(name('b'), png, NOW - HOUR);
    const recent = await f.place(name('c'), png, NOW - HOUR + 1);
    const protectedFile = await f.place(name('d'));
    const mismatched = await f.place(name('e', 'jpg'), png);
    const unknownFile = await f.place(name('f') + '.tmp');
    const unknownAccount = await f.place(name('1'), png, NOW - DAY, join(f.data, '54321/nt_qq/nt_data/Pic/2026-11/Ori'));
    const temp = await f.place(name('2'), png, NOW - DAY, join(f.pic, '2026-11/OriTemp'));
    const thumb = await f.place(name('3'), png, NOW - DAY, join(f.pic, '2026-11/Thumb'));
    const unknownMonth = await f.place(name('4'), png, NOW - DAY, join(f.pic, '2026-13/Ori'));
    const nested = await f.place(name('5'), png, NOW - DAY, join(f.ori, 'nested'));
    const login = await f.place('login.db', Buffer.from('leave login alone'), NOW - DAY, join(f.data, account));
    const qr = await f.place('qrcode.png', png, NOW - DAY, join(f.root, 'runtime/snowcat/data/cache'));
    const dailyQQ = await f.place(name('6'), png, NOW - DAY, join(f.root, 'ordinary-qq/Pic/2026-11/Ori'));
    const preview = await f.cleanup.preview(options(null, ['D'.repeat(32) + '.PNG']));
    assert.equal(preview.totalFiles, 4); assert.equal(preview.totalBytes, png.length * 4);
    assert.equal(preview.scannedFiles, 6); assert.equal(preview.protectedFiles, 1);
    assert.equal(preview.candidateFiles, 2); assert.equal(preview.candidateBytes, png.length * 2);
    assert.equal(preview.skippedDirectories, 5); assert.equal(preview.cutoff, NOW - HOUR);
    assert(Object.isFrozen(preview));
    assert(!JSON.stringify(preview).includes(f.root)); assert(!JSON.stringify(preview).includes(name('a')));
    const result = await f.cleanup.cleanup(preview, { ...allowed, protectedFiles: () => ['d'.repeat(32)] });
    assert.deepEqual(result, { deletedFiles: 2, deletedBytes: png.length * 2, skippedFiles: 0, failedFiles: 0 });
    assert.equal(await exists(old), false); assert.equal(await exists(boundary), false);
    for (const kept of [recent, protectedFile, mismatched, unknownFile, unknownAccount, temp, thumb, unknownMonth, nested, login, qr, dailyQQ]) assert.equal(await exists(kept), true);
    assert.equal(await exists(f.ori), true, 'Cleanup never removes QQ directories');
  } finally { await f.clean(); }
});

test('retention cutoff uses file mtime with an unconditional one-hour minimum, and all supported signatures are checked', async () => {
  const f = await fixture();
  try {
    const files = [await f.place(name('a', 'jpg'), jpeg, NOW - 3 * DAY), await f.place(name('b', 'jpeg'), jpeg, NOW - 2 * DAY),
      await f.place(name('c', 'gif'), gif, NOW - DAY), await f.place(name('d', 'webp'), webp, NOW - 2 * HOUR),
      await f.place(name('e'), png, NOW + HOUR)];
    const aged = await f.cleanup.preview(options(NOW - 2 * DAY));
    assert.equal(aged.totalFiles, 5); assert.equal(aged.candidateFiles, 2);
    const all = await f.cleanup.preview(options(NOW + DAY));
    assert.equal(all.cutoff, NOW - HOUR); assert.equal(all.candidateFiles, 4);
    const deleted = await f.cleanup.cleanup(aged, allowed);
    assert.equal(deleted.deletedFiles, 2);
    assert.equal(await exists(files[0]), false); assert.equal(await exists(files[1]), false);
    for (const kept of files.slice(2)) assert.equal(await exists(kept), true);
  } finally { await f.clean(); }
});

test('dynamic protected IDs added after preview are re-read before unlink', async () => {
  const f = await fixture();
  try {
    const file = await f.place(name('a'));
    const preview = await f.cleanup.preview(options());
    let checks = 0;
    const result = await f.cleanup.cleanup(preview, { guard: () => true, protectedFiles: () => ++checks === 1 ? [] : ['A'.repeat(32)] });
    assert.equal(checks, 2); assert.equal(result.deletedFiles, 0); assert.equal(result.skippedFiles, 1);
    assert.deepEqual(await readFile(file), png);
  } finally { await f.clean(); }
});

test('busy guard stops before the first unlink or before subsequent files without deleting the remainder', async () => {
  const f = await fixture();
  try {
    const first = await f.place(name('a')), second = await f.place(name('b'));
    const initial = await f.cleanup.cleanup(await f.cleanup.preview(options()), { ...allowed, guard: () => false });
    assert.equal(initial.deletedFiles, 0); assert.equal(initial.skippedFiles, 2);
    let checks = 0;
    const result = await f.cleanup.cleanup(await f.cleanup.preview(options()), { ...allowed, guard: () => ++checks <= 3 });
    assert.equal(result.deletedFiles, 1); assert.equal(result.skippedFiles, 1);
    assert.equal(await exists(first), false); assert.equal(await exists(second), true);
  } finally { await f.clean(); }
});

test('changes during the final guard cannot delete a replacement or a modified file', async () => {
  const f = await fixture();
  try {
    const original = await f.place(name('a'));
    const preview = await f.cleanup.preview(options());
    let guards = 0;
    const result = await f.cleanup.cleanup(preview, { protectedFiles: () => [], finalCheck: () => ({ allowed: true, protectedFiles: [] }), guard: async () => {
      if (++guards === 2) { await rename(original, original + '.saved'); await f.place(name('a')); }
      return true;
    } });
    assert.equal(result.deletedFiles, 0); assert.equal(result.skippedFiles, 1);
    assert.equal(await exists(original), true); assert.equal(await exists(original + '.saved'), true);
    const second = await f.cleanup.preview(options());
    await delay(5);
    await writeFile(original, Buffer.alloc(png.length, 1)); await utimes(original, new Date(NOW - 2 * HOUR), new Date(NOW - 2 * HOUR));
    const modified = await f.cleanup.cleanup(second, allowed);
    assert.equal(modified.deletedFiles, 0); assert.equal(await exists(original), true);
  } finally { await f.clean(); }
});

test('microtasks that change busy or protected state after the last awaited check are caught by a synchronous final gate', async () => {
  const f = await fixture();
  try {
    const file = await f.place(name('a'));
    let checks = 0, busy = false;
    const active = await f.cleanup.cleanup(await f.cleanup.preview(options()), { protectedFiles: () => [], guard: () => {
      if (++checks === 2) queueMicrotask(() => { busy = true; });
      return !busy;
    } });
    assert.equal(active.deletedFiles, 0); assert.equal(active.skippedFiles, 1); assert(checks >= 3);
    let reads = 0, protectedIds: string[] = [];
    const protectedResult = await f.cleanup.cleanup(await f.cleanup.preview(options()), { guard: () => true, protectedFiles: () => {
      if (++reads === 2) queueMicrotask(() => { protectedIds = ['a'.repeat(32)]; });
      return protectedIds;
    } });
    assert.equal(protectedResult.deletedFiles, 0); assert.equal(protectedResult.skippedFiles, 1); assert(reads >= 3);
    assert.deepEqual(await readFile(file), png);
  } finally { await f.clean(); }
});

test('asynchronous guards require an explicit synchronous finalCheck and otherwise fail closed', async () => {
  const f = await fixture();
  try {
    const file = await f.place(name('a'));
    const asyncOptions = { guard: async () => true, protectedFiles: async () => [] as string[] };
    const skipped = await f.cleanup.cleanup(await f.cleanup.preview(options()), asyncOptions);
    assert.equal(skipped.deletedFiles, 0); assert.equal(await exists(file), true);
    const result = await f.cleanup.cleanup(await f.cleanup.preview(options()), { ...asyncOptions,
      finalCheck: () => ({ allowed: true, protectedFiles: [] }) });
    assert.equal(result.deletedFiles, 1); assert.equal(await exists(file), false);
  } finally { await f.clean(); }
});

test('renaming and replacing an ancestor after preview invalidates the stored directory identity', async () => {
  const f = await fixture();
  try {
    const original = await f.place(name('a'));
    const preview = await f.cleanup.preview(options());
    await rename(f.ori, f.ori + '-old'); await f.place(name('a'));
    const result = await f.cleanup.cleanup(preview, allowed);
    assert.equal(result.deletedFiles, 0); assert.equal(result.skippedFiles, 1);
    assert.equal(await exists(original), true); assert.equal(await exists(join(f.ori + '-old', name('a'))), true);
  } finally { await f.clean(); }
});

test('junction replacement and hardlinks never redirect cleanup into another directory', async () => {
  const f = await fixture();
  try {
    await f.place(name('a'));
    const preview = await f.cleanup.preview(options());
    const outside = join(f.root, 'ordinary-qq');
    const target = await f.place(name('a'), png, NOW - DAY, outside);
    await rename(f.ori, f.ori + '-original');
    await symlink(outside, f.ori, process.platform === 'win32' ? 'junction' : 'dir');
    const result = await f.cleanup.cleanup(preview, allowed);
    assert.equal(result.deletedFiles, 0); assert.equal(result.skippedFiles, 1);
    assert.deepEqual(await readFile(target), png);
    const scan = await f.cleanup.preview(options());
    assert.equal(scan.candidateFiles, 0); assert(scan.skippedDirectories >= 1);
    await rm(f.ori); await mkdir(f.ori);
    await link(target, join(f.ori, name('b')));
    assert.equal((await f.cleanup.preview(options())).candidateFiles, 0, 'Hardlinks are not ordinary isolated cache files');
  } finally { await f.clean(); }
});

test('unsafe base/root paths, traversal accounts and forged/reused previews are rejected', async () => {
  const f = await fixture();
  try {
    await f.place(name('a'));
    for (const rootDir of ['relative', '//server/share', '\\\\server\\share', join(f.root, 'folder') + '/../../other'])
      assert.throws(() => new SnowCatMediaCleanup({ rootDir }), QQMediaCleanupError);
    for (const accountIds of [['../12345'], ['12345/extra'], ['12345:stream'], ['local']])
      await assert.rejects(f.cleanup.preview({ ...options(), accountIds }), QQMediaCleanupError);
    assert.equal((await f.cleanup.preview({ ...options(), accountIds: [] })).candidateFiles, 0);
    const preview = await f.cleanup.preview(options());
    await assert.rejects(f.cleanup.cleanup({ ...preview }, allowed), (error: unknown) => error instanceof QQMediaCleanupError && error.code === 'plan');
    const other = new SnowCatMediaCleanup({ rootDir: f.root, now: () => NOW });
    await assert.rejects(other.cleanup(preview, allowed), QQMediaCleanupError);
    await f.cleanup.cleanup(preview, { ...allowed, guard: () => false });
    await assert.rejects(f.cleanup.cleanup(preview, allowed), QQMediaCleanupError);
    const alias = join(f.root, 'project-alias');
    await symlink(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(new SnowCatMediaCleanup({ rootDir: alias, now: () => NOW }).preview(options()), QQMediaCleanupError);
    await rm(alias);
  } finally { await f.clean(); }
});

test('every directory level including qq-data rejects a junction before scanning or deleting', async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, 'outside-cache');
    const survivor = await f.place(name('a'), png, NOW - DAY, join(outside, `${account}/nt_qq/nt_data/Pic/2026-11/Ori`));
    await rename(f.data, f.data + '-original');
    await symlink(outside, f.data, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(f.cleanup.preview(options()), QQMediaCleanupError);
    assert.deepEqual(await readFile(survivor), png);
  } finally { await f.clean(); }
});
