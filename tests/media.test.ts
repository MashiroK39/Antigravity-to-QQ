import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, rmdir, symlink, utimes, writeFile,rename,link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { inspect } from 'node:util';
import { MEDIA_LIMITS, MediaError, MediaStore } from '../src/media.js';
import type { Route } from '../src/types.js';

const route: Route = { selfId: '12345', kind: 'private', userId: '54321' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGJkAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from([255, 216, 255, 224, 0, 2, 255, 217]);
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBPVP8L'), Buffer.from([4, 0, 0, 0, 47, 0, 0, 0])]);
const hasCode = (code: string) => (error: unknown) => error instanceof MediaError && error.code === code;

async function fixture(timeoutMs = 30_000) {
  const root = await mkdtemp(join(tmpdir(), 'agy-media-test-'));
  const cache = join(root, 'qq-cache');
  await mkdir(cache);
  const media = new MediaStore({ rootDir: root, qqCacheRoots: [cache], timeoutMs });
  const file = async (name: string, bytes = png) => { const path = join(cache, name); await writeFile(path, bytes); return path; };
  // The only recursively removed path is the exact fresh mkdtemp result, never a supplied media path.
  const clean = async () => { assert.ok(root.startsWith(join(tmpdir(), 'agy-media-test-'))); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); };
  return { root, cache, media, file, clean };
}

test('incoming uses only get_image local cache and stages binary-signature types with hashes in task directory', async () => {
  const f = await fixture();
  try {
    const bytes = [png, jpeg, gif, webp];
    const sources = await Promise.all(bytes.map((value, index) => f.file(`source-${index}.anything`, value)));
    const calls: string[] = [];
    const images = await f.media.cacheIncoming('task-1', route, sources.map((_path, index) => ({ file: `qq-${index}`, url: 'http://127.0.0.1/private-token' })), async (actualRoute, file) => {
      assert.deepEqual(actualRoute, route);
      calls.push(file);
      return { file: sources[Number(file.slice(-1))], url: 'https://example.invalid/signed-secret', file_size: '0', file_name: '../../outside.svg' };
    });
    assert.deepEqual(calls, ['qq-0', 'qq-1', 'qq-2', 'qq-3']);
    assert.deepEqual(images.map(image => image.mimeType), ['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    for (const [index, image] of images.entries()) {
      assert.ok(!relative(join(f.root, 'data/media/task-1'), image.path).startsWith('..'));
      assert.equal(image.sha256, createHash('sha256').update(bytes[index]).digest('hex'));
      assert.equal(image.size, bytes[index].length);
      assert.deepEqual(await readFile(image.path), bytes[index]);
      assert.match(image.name, /^incoming-\d\.(png|jpg|gif|webp)$/);
    }
  } finally { await f.clean(); }
});

test('sender paths and URL identifiers are rejected before calling QQ; remote-only metadata is never fetched', async () => {
  const f = await fixture();
  try {
    let calls = 0;
    for (const file of ['../secret.png', 'C:\\secret.png', 'file:///secret.png', 'http://localhost/image.png', '//server/share.png', '..', 'bad\u0000.png']) {
      await assert.rejects(f.media.cacheIncoming('task-2', route, [{ file }], async () => { calls++; return {}; }), hasCode('identifier'));
    }
    assert.equal(calls, 0);
    await assert.rejects(f.media.cacheIncoming('task-2', route, [{ file: 'picture.png', url: 'https://qq.com/' }], async () => ({ url: 'http://127.0.0.1/secret' })), hasCode('path'));
    assert.deepEqual(await readdir(f.root), ['qq-cache']);
  } finally { await f.clean(); }
});

test('outside paths, prefix lookalikes and symlink escapes cannot be imported', async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, 'outside.png');
    await writeFile(outside, png);
    const lookalike = join(f.root, 'qq-cache-other');
    await mkdir(lookalike);
    const lookalikeFile = join(lookalike, 'outside.png');
    await writeFile(lookalikeFile, png);
    for (const file of [outside, lookalikeFile, 'https://127.0.0.1/image.png', '\\\\localhost\\share\\image.png']) {
      await assert.rejects(f.media.cacheIncoming('task-3', route, [{ file: 'image.png' }], async () => ({ file })), hasCode('path'));
    }
    const escape = join(f.cache, 'escape');
    await symlink(lookalike, escape, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(f.media.cacheIncoming('task-3', route, [{ file: 'image.png' }], async () => ({ file: join(escape, 'outside.png') })), hasCode('path'));
  } finally { await f.clean(); }
});

test('SVG, HTML and truncated or trailing-content images fail by bytes despite image extension', async () => {
  const f = await fixture();
  try {
    for (const [index, bytes] of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('<html>private</html>'), png.subarray(0, 20), Buffer.concat([png, Buffer.from('<script>bad()</script>')])].entries()) {
      const file = await f.file(`invalid-${index}.png`, bytes);
      await assert.rejects(f.media.cacheIncoming('task-4', route, [{ file: 'file.png' }], async () => ({ file })), hasCode('format'));
    }
  } finally { await f.clean(); }
});

test('count and metadata limits fail before reading; actual file size cannot bypass dishonest metadata', async () => {
  const f = await fixture();
  try {
    let calls = 0;
    await assert.rejects(f.media.cacheIncoming('task-5', route, Array.from({ length: 5 }, () => ({ file: 'image.png' })), async () => { calls++; return {}; }), hasCode('count'));
    assert.equal(calls, 0);
    await assert.rejects(f.media.cacheIncoming('task-5', route, [{ file: 'image.png' }], async () => ({ file_size: MEDIA_LIMITS.perImage + 1 })), hasCode('size'));
    await assert.rejects(f.media.cacheIncoming('task-5', route, [{ file: 'image.png' }], async () => ({ file_size: 'NaN' })), hasCode('metadata'));
    const oversized = await f.file('large.png', Buffer.alloc(MEDIA_LIMITS.perImage + 1));
    await assert.rejects(f.media.cacheIncoming('task-5', route, [{ file: 'image.png' }], async () => ({ file: oversized, file_size: '1' })), hasCode('size'));
  } finally { await f.clean(); }
});

test('25 MiB aggregate limit rejects whole batch without retaining partially staged input', async () => {
  const f = await fixture();
  try {
    const bytes = Buffer.alloc(9 * 1024 * 1024);
    png.copy(bytes);
    png.subarray(-12).copy(bytes, bytes.length - 12);
    const file = await f.file('large.png', bytes);
    await assert.rejects(f.media.cacheIncoming('task-6', route, Array.from({ length: 3 }, () => ({ file: 'image.png' })), async () => ({ file })), hasCode('total'));
    assert.deepEqual(await readdir(f.root), ['qq-cache']);
  } finally { await f.clean(); }
});

test('later download failure leaves no partial batch and does not expose signed URL or error details', async () => {
  const f = await fixture();
  try {
    const file = await f.file('image.png');
    await assert.rejects(f.media.cacheIncoming('task-7', route, [{ file: 'one.png' }, { file: 'two.png' }], async (_route, name) => {
      if (name === 'two.png') throw new Error('https://private.qq.com/?signed-secret=yes');
      return { file };
    }), error => error instanceof MediaError && error.code === 'download' && !error.message.includes('secret'));
    assert.deepEqual(await readdir(f.root), ['qq-cache']);
  } finally { await f.clean(); }
});

test('get_image timeout has a distinct safe message and structured cause without retaining private error details', async () => {
  const f = await fixture();
  try {
    const upstream = Object.assign(new Error('C:\\private-cache\\image.png https://qq.invalid/?signed-secret'), { code: 'ONEBOT_GET_IMAGE_TIMEOUT' });
    await assert.rejects(f.media.cacheIncoming('timeout-diagnostic', route, [{ file: 'image.png' }], async () => { throw upstream; }), error => {
      assert.ok(error instanceof MediaError);
      assert.equal(error.code, 'download-timeout');
      assert.match(error.message, /get_image 响应超时/);
      assert.deepEqual(error.cause, { operation: 'get_image', code: 'ONEBOT_GET_IMAGE_TIMEOUT' });
      assert.doesNotMatch(inspect(error), /signed-secret|private-cache|qq.invalid/);
      return true;
    });
    assert.deepEqual(await readdir(f.root), ['qq-cache']);
  } finally { await f.clean(); }
});

test('generic get_image failures retain only a fixed diagnostic code and never pretend to be an API timeout', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.media.cacheIncoming('failure-diagnostic', route, [{ file: 'image.png' }], async () => {
      throw Object.assign(new Error('upstream timeout https://qq.invalid/?signed-secret'), { code: 'PRIVATE_SIGNED_SECRET' });
    }), error => {
      assert.ok(error instanceof MediaError);
      assert.equal(error.code, 'download');
      assert.doesNotMatch(error.message, /响应超时/);
      assert.deepEqual(error.cause, { operation: 'get_image', code: 'ONEBOT_GET_IMAGE_FAILED' });
      assert.doesNotMatch(inspect(error), /signed-secret|PRIVATE_SIGNED_SECRET|qq.invalid/);
      return true;
    });
  } finally { await f.clean(); }
});

test('pending QQ download is bounded by timeout and external cancellation without late cache writes', async () => {
  const f = await fixture(20);
  try {
    let complete: ((value: { file: string }) => void) | undefined;
    const pending = new Promise<{ file: string }>(resolve => { complete = resolve; });
    await assert.rejects(f.media.cacheIncoming('task-8', route, [{ file: 'image.png' }], async () => pending), hasCode('aborted'));
    const controller = new AbortController();
    const action = f.media.cacheIncoming('task-9', route, [{ file: 'image.png' }], async () => pending, { signal: controller.signal });
    controller.abort();
    await assert.rejects(action, hasCode('aborted'));
    complete!({ file: await f.file('image.png') });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(await readdir(f.root), ['qq-cache']);
  } finally { await f.clean(); }
});

test('task path traversal and symlinked destination directory are rejected', async () => {
  const f = await fixture();
  try {
    const file = await f.file('image.png');
    await assert.rejects(f.media.cacheIncoming('../escape', route, [{ file: 'image.png' }], async () => ({ file })), hasCode('task'));
    const outside = join(f.root, 'other');
    await mkdir(outside);
    await symlink(outside, join(f.root, 'data'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(f.media.cacheIncoming('task-10', route, [{ file: 'image.png' }], async () => ({ file })), hasCode('path'));
    assert.deepEqual(await readdir(outside), []);
  } finally { await f.clean(); }
});

test('collect outputs reads only newly created task directory, verifies bytes, and retains generated originals', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.media.collectOutputs('task-11'), hasCode('output-directory'));
    const directory = await f.media.createOutputDirectory('task-11');
    assert.equal(directory, join(f.root, 'data/media/task-11/generated'));
    assert.deepEqual(await f.media.collectOutputs('task-11'), []);
    await writeFile(join(directory, 'image.untrusted'), png);
    const [image] = await f.media.collectOutputs('task-11');
    assert.equal(image.mimeType, 'image/png');
    assert.match(image.name, /^outgoing-1\.png$/);
    assert.deepEqual(await readFile(image.path), png);
    assert.deepEqual(await readFile(join(directory, 'image.untrusted')), png);
    await assert.rejects(f.media.createOutputDirectory('task-11'), hasCode('output-directory'));
    const restarted = new MediaStore({ rootDir: f.root, qqCacheRoots: [f.cache] });
    await assert.rejects(restarted.collectOutputs('task-11'), hasCode('output-directory'));
  } finally { await f.clean(); }
});

test('stageOutputs cannot read QQ inputs, other tasks or nested paths but accepts explicit delivery with an old mtime', async () => {
  const f = await fixture();
  try {
    const generated = await f.media.createOutputDirectory('task-12');
    const other = await f.media.createOutputDirectory('task-other');
    const file = await f.file('input.png');
    await writeFile(join(other, 'other.png'), png);
    for (const candidate of [file, join(other, 'other.png'), join(generated, 'nested/image.png')]) {
      await assert.rejects(f.media.stageOutputs('task-12', [candidate]), hasCode('output-file'));
    }
    const stale = join(generated, 'stale.png');
    await writeFile(stale, png);
    await utimes(stale, new Date(1000), new Date(1000));
    const [image]=await f.media.collectOutputs('task-12');assert.deepEqual(await readFile(image.path),png);assert.deepEqual(await f.media.readStoredImage(image),png);
  } finally { await f.clean(); }
});

test('atomic image saves with preserved timestamps succeed while hardlinks and replaced ancestors are rejected',async()=>{
  const f=await fixture();try{
    const path=await f.media.createOutputDirectory('atomic'),temp=join(path,'save.tmp');await writeFile(temp,png);await utimes(temp,new Date(1000),new Date(1000));await rename(temp,join(path,'final.png'));
    assert.equal((await f.media.collectOutputs('atomic')).length,1);
    const hard=await f.media.createOutputDirectory('hardlink'),source=await f.file('linked.png');await link(source,join(hard,'linked.png'));await assert.rejects(f.media.collectOutputs('hardlink'),hasCode('path'));
    const ancestor=await f.media.createOutputDirectory('ancestor');await writeFile(join(ancestor,'ok.png'),png);const task=dirname(ancestor);await rename(task,task+'-old');await mkdir(task);await rename(join(task+'-old','generated'),ancestor);
    await assert.rejects(f.media.collectOutputs('ancestor'),hasCode('output-directory'));
  }finally{await f.clean();}
});

test('changes to an image or output entries after reading cannot be archived as a completed batch',async()=>{
  for(const change of ['content','entry','directory','archive']){
    const f=await fixture();try{
      const path=await f.media.createOutputDirectory('changed');await writeFile(join(path,'one.png'),png);
      const media=f.media as any,read=media.readImage.bind(media);let injected=false;
      media.readImage=async(...args:any[])=>{const value=await read(...args);if(!injected&&change!=='archive'){injected=true;if(change==='content')await writeFile(join(path,'one.png'),gif);else if(change==='entry')await writeFile(join(path,'late.png'),png);else{await rename(path,path+'-old');await mkdir(path);await writeFile(join(path,'one.png'),png);}}return value;};
      if(change==='archive'){const commit=media.commit.bind(media);media.commit=async(...args:any[])=>{await writeFile(join(path,'one.png'),gif);return commit(...args);};}
      await assert.rejects(f.media.collectOutputs('changed'));assert.equal((await readdir(dirname(path))).some(name=>name.startsWith('outgoing-')),false);
    }finally{await f.clean();}
  }
});

test('output directories reject child directories, excess files and partial format failures', async () => {
  const f = await fixture();
  try {
    const nested = await f.media.createOutputDirectory('nested');
    await mkdir(join(nested, 'folder'));
    await assert.rejects(f.media.collectOutputs('nested'), hasCode('output-file'));
    const many = await f.media.createOutputDirectory('many');
    await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(join(many, `${index}.png`), png)));
    await assert.rejects(f.media.collectOutputs('many'), hasCode('count'));
    const mixed = await f.media.createOutputDirectory('mixed');
    await writeFile(join(mixed, '1.png'), png);
    await writeFile(join(mixed, '2.svg'), Buffer.from('<svg/>'));
    await assert.rejects(f.media.collectOutputs('mixed'), hasCode('format'));
    assert.deepEqual(await readdir(join(f.root, 'data/media/mixed')), ['generated']);
  } finally { await f.clean(); }
});

test('pre-existing generated directory and symlink replacement cannot be adopted', async () => {
  const f = await fixture();
  try {
    const historical = join(f.root, 'data/media/history/generated');
    await mkdir(historical, { recursive: true });
    await writeFile(join(historical, 'old.png'), png);
    await assert.rejects(f.media.createOutputDirectory('history'), hasCode('output-directory'));
    const current = await f.media.createOutputDirectory('current');
    await rmdir(current);
    await symlink(historical, current, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(f.media.collectOutputs('current'), hasCode('output-directory'));
  } finally { await f.clean(); }
});

test('already aborted output collection leaves generated files intact and no outgoing batch', async () => {
  const f = await fixture();
  try {
    const directory = await f.media.createOutputDirectory('cancel');
    await writeFile(join(directory, 'image.png'), png);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.media.collectOutputs('cancel', { signal: controller.signal }), hasCode('aborted'));
    assert.deepEqual(await readdir(join(f.root, 'data/media/cancel')), ['generated']);
  } finally { await f.clean(); }
});

test('stored image reads verify manifest and content, including after creating a new MediaStore instance', async () => {
  const f = await fixture();
  try {
    const file = await f.file('image.png');
    const [image] = await f.media.cacheIncoming('stored', route, [{ file: 'image.png' }], async () => ({ file }));
    assert.deepEqual(await f.media.readStoredImage(image), png);
    const restarted = new MediaStore({ rootDir: f.root, qqCacheRoots: [f.cache] });
    assert.deepEqual(await restarted.readStoredImage(image), png);
    await assert.rejects(f.media.readStoredImage({ ...image, sha256: 'f'.repeat(64) }), hasCode('manifest'));
    await assert.rejects(f.media.readStoredImage({ ...image, name: 'other.png' }), hasCode('manifest'));
    const altered = Buffer.from(png);
    altered[30] ^= 1;
    await writeFile(image.path, altered);
    await assert.rejects(f.media.readStoredImage(image), hasCode('manifest'));
    await writeFile(image.path, png);
    await writeFile(join(dirname(image.path), 'manifest.json'), '{"version":1,"images":[]}');
    await assert.rejects(f.media.readStoredImage(image), hasCode('manifest'));
  } finally { await f.clean(); }
});

test('stored image endpoint cannot read generated or otherwise supplied local files', async () => {
  const f = await fixture();
  try {
    const generated = await f.media.createOutputDirectory('preview');
    const path = join(generated, 'image.png');
    await writeFile(path, png);
    const image = { path, name: 'image.png', mimeType: 'image/png', sha256: createHash('sha256').update(png).digest('hex'), size: png.length };
    await assert.rejects(f.media.readStoredImage(image), hasCode('manifest'));
    await assert.rejects(f.media.readStoredImage({ ...image, path: await f.file('image.png') }), hasCode('manifest'));
  } finally { await f.clean(); }
});
