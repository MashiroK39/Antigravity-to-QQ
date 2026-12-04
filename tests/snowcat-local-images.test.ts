import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
// This script intentionally also works without TypeScript or a running bridge.
// @ts-expect-error The opt-in installation utility is plain ESM.
import { applyPatch, originalBundleSha256, originalSourceSha256, patchBundle, patchSource, patchCapturedGetFileBlock, patchMessageSource, patchAdapterSource, sha256 } from '../scripts/patch-snowcat-local-images.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/snowcat-get-file-audited.json', import.meta.url), 'utf8'));
const normalize = (value: unknown) => JSON.parse(JSON.stringify(value));

function harness({ action = 'get_image', video = false, downloadError, missingElement = false, urlError }: {
  action?: string; video?: boolean; downloadError?: Error; missingElement?: boolean; urlError?: Error;
} = {}) {
  const calls = { download: 0, picUrl: 0, videoUrl: 0, validate: 0 };
  const picture = { fileSize: 119341, fileName: 'opaque.jpg' };
  const element = { elementId: 'element-1', ...(video ? { videoElement: picture } : { picElement: picture }) };
  const core = { apis: {
    FileApi: { async downloadMedia(...args: unknown[]) {
      calls.download++; assert.deepEqual(args, ['msg-1', 1, 'peer-1', 'element-1', '', '']);
      if (downloadError) throw downloadError;
      return '/verified-qq-cache/opaque.jpg';
    } },
    MsgApi: { async getMsgsByMsgId() { return { msgList: [{ msgId: 'msg-1', elements: missingElement ? [] : [element] }] }; } },
  } };
  const obContext = { configLoader: { configData: { enableLocalFile2Url: false } }, apis: { MsgApi: { rawToOb11Converters: {
    async picElement() { calls.picUrl++; if (urlError) throw urlError; return { data: { url: 'https://example.invalid/picture' } }; },
    async videoElement() { calls.videoUrl++; return { data: { url: 'https://example.invalid/video' } }; },
  } } } };
  class BaseAction {
    core = core;
    obContext = obContext;
    async check(payload: Record<string, unknown>) {
      calls.validate++;
      // Reproduce the relevant upstream Value.Parse coercion. The new check must
      // reject non-booleans before this conversion is reached, not after it.
      if (payload.local_only === 'true') payload.local_only = true;
      return { valid: true };
    }
  }
  const l = { Object: (properties: object) => ({ properties }), Optional: (schema: object) => ({ ...schema, optional: true }),
    String: () => ({ type: 'string' }), Boolean: () => ({ type: 'boolean' }) };
  const block = patchCapturedGetFileBlock(fixture.block).replace(/^Gve =/, 'const Gve =');
  const classes = runInNewContext(`${block}\n({ GetFileBase:w3, GetFile:zve, GetImage:Hve, originalSchema:Gve });`, {
    ie: BaseAction, l, re: { GetImage: 'get_image', GetFile: 'get_file' }, na: { GetImage: {}, GetFile: {} },
    on: { decode: () => ({ peer: { chatType: 1, peerUid: 'peer-1' }, msgId: 'msg-1', elementId: 'element-1' }) },
  }, { timeout: 1000 });
  const instance = new (action === 'get_image' ? classes.GetImage : classes.GetFile)();
  return { instance, calls, originalSchema: classes.originalSchema };
}

test('captured get_image implementation is pinned to the audited bundle and source', () => {
  assert.equal(fixture.bundleSha256, originalBundleSha256);
  assert.equal(fixture.sourceSha256, originalSourceSha256);
  assert.equal(sha256(fixture.source), originalSourceSha256);
  assert.equal(sha256(fixture.block), 'a4ca4ea6aafe36c50363b82d52acf91322a2b49a7facddaa9856aad2328c1f8c');
  const result = patchSource(fixture.source);
  assert.equal(result.changed, true);
  assert.match(result.text, /payload\.local_only === true/);
  assert.equal(patchSource(result.text).changed, false);
  assert.throws(() => patchSource(fixture.source + '// unrelated modification'), /Unknown SnowCat/);
  assert.throws(() => patchCapturedGetFileBlock(fixture.block.replace('class w3 extends ie', 'class unknown extends ie')), /Unrecognized/);
});

test('real bundled get_image local_only=true downloads and returns metadata without asking for an optional URL', async () => {
  const { instance, calls } = harness({ urlError: Error('Rkey service must not be reached') });
  assert.equal((await instance.check({ file: 'opaque.jpg', local_only: true })).valid, true);
  assert.equal(instance.payloadSchema.properties.local_only.type, 'boolean');
  const result = await instance._handle({ file: 'opaque.jpg', local_only: true });
  assert.deepEqual(normalize(result), { file: '/verified-qq-cache/opaque.jpg', url: '/verified-qq-cache/opaque.jpg', file_size: '119341', file_name: 'opaque.jpg' });
  assert.deepEqual(calls, { download: 1, picUrl: 0, videoUrl: 0, validate: 1 });
});

test('local_only false/omitted and other actions retain their original URL behavior and schema', async () => {
  for (const payload of [{ file: 'opaque.jpg' }, { file: 'opaque.jpg', local_only: false }]) {
    const { instance, calls } = harness();
    assert.equal((await instance.check(payload)).valid, true);
    assert.equal((await instance._handle(payload)).url, 'https://example.invalid/picture');
    assert.equal(calls.picUrl, 1);
  }
  const { instance, calls, originalSchema } = harness({ action: 'get_file' });
  assert.equal((await instance.check({ file: 'opaque.jpg', local_only: true })).valid, true);
  assert.equal(instance.payloadSchema, originalSchema);
  assert.equal((await instance._handle({ file: 'opaque.jpg', local_only: true })).url, 'https://example.invalid/picture');
  assert.equal(calls.picUrl, 1);
});

test('strict boolean local_only rejects coercible strings/numbers/null before upstream parsing or download', async () => {
  for (const local_only of ['true', 'false', 1, 0, null, {}, []]) {
    const { instance, calls } = harness();
    assert.equal((await instance.check({ file: 'opaque.jpg', local_only })).valid, false);
    assert.deepEqual(calls, { download: 0, picUrl: 0, videoUrl: 0, validate: 0 });
  }
});

test('local_only does not suppress native download or element errors, and does not bypass video URL conversion', async () => {
  const failure = Error('native media download failed');
  const download = harness({ downloadError: failure });
  await assert.rejects(download.instance._handle({ file: 'opaque.jpg', local_only: true }), error => error === failure);
  assert.equal(download.calls.download, 1); assert.equal(download.calls.picUrl, 0);
  const absent = harness({ missingElement: true });
  await assert.rejects(absent.instance._handle({ file: 'opaque.jpg', local_only: true }), /element not found/);
  const video = harness({ video: true });
  assert.equal((await video.instance._handle({ file: 'opaque.jpg', local_only: true })).url, 'https://example.invalid/video');
  assert.equal(video.calls.videoUrl, 1);
  const normalError = harness({ urlError: failure });
  await assert.rejects(normalError.instance._handle({ file: 'opaque.jpg' }), error => error === failure);
});

test('installation rejects unknown full bundles before modifying source', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-local-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'runtime/snowcat-source/packages/snowcat-onebot/action/file/GetFile.ts');
  const bundle = join(root, 'runtime/snowcat/qq/napcat.mjs');
  mkdirSync(dirname(source), { recursive: true }); mkdirSync(dirname(bundle), { recursive: true });
  writeFileSync(source, fixture.source); writeFileSync(bundle, fixture.block);
  assert.throws(() => applyPatch(root), /Unknown SnowCat/);
  assert.equal(readFileSync(source, 'utf8'), fixture.source);
  assert.equal(readFileSync(bundle, 'utf8'), fixture.block);
  assert.equal(existsSync(join(root, 'runtime/snowcat/patches/local-images.json')), false);
});

test('available audited full bundle applies with verified backups and is idempotent in an isolated directory', t => {
  const actualBundle = resolve('runtime/snowcat/qq/napcat.mjs');
  if (!existsSync(actualBundle)) { t.skip('Optional full deployment artifact is not distributed in source-only checkouts.'); return; }
  const text = readFileSync(actualBundle, 'utf8');
  let patched;
  try { patched = patchBundle(text); } catch { t.skip('Local deployment is not the pinned SnowCat build.'); return; }
  assert.equal(patchBundle(patched.originalText).fromVersion, 'V0');
  const versionOne = patchCapturedGetFileBlock(patched.originalText);
  assert.equal(sha256(versionOne), patched.originalHash === originalBundleSha256
    ? 'f922b4eef2ee0f512ae124e5b27f8645c279eabb2a903c5cf3c9ccc7bcadf79b'
    : patched.originalHash === '413fe4b95b4bc6e4c580f1103039d1a336793f920d646f65b3682b00d3af0c02'
      ? '4f03a4ec67a9066be8c8f7ccc83d11634c890c9322e6b70e82fb48284f515f7f'
      : '1f959f65d2dd8a93e9bbaefda10df6bf3f888450df3dd48e6cf5baaec78a6cad');
  assert.equal(patchBundle(versionOne).fromVersion, 'V1');
  assert.equal(patchBundle(versionOne).text, patched.text);
  assert.equal(patchBundle(patched.text).changed, false);
  assert.equal(patchBundle(patched.text).fromVersion, 'V2');
  assert.throws(() => patchBundle(patched.text.replace('AGY_QQ_EVENT_LOCAL_IMAGES === "1"', 'AGY_QQ_EVENT_LOCAL_IMAGES === "0"')), /Unknown SnowCat/);
  if (!existsSync('runtime/snowcat-source/packages/snowcat-onebot/api/msg.ts') ||
      !existsSync('runtime/snowcat-source/packages/snowcat-onebot/index.ts')) {
    // The one-click installer deploys the audited bundle without retaining an
    // editable upstream source tree. Full-source backup tests require that tree.
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'agy-local-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'runtime/snowcat-source/packages/snowcat-onebot/action/file/GetFile.ts');
  const bundle = join(root, 'runtime/snowcat/qq/napcat.mjs');
  mkdirSync(dirname(source), { recursive: true }); mkdirSync(dirname(bundle), { recursive: true });
  writeFileSync(source, fixture.source); writeFileSync(bundle, text);
  for (const [relative, patch] of [
    ['runtime/snowcat-source/packages/snowcat-onebot/api/msg.ts', patchMessageSource],
    ['runtime/snowcat-source/packages/snowcat-onebot/index.ts', patchAdapterSource],
  ] as const) {
    const original = patch(readFileSync(relative, 'utf8')).originalText;
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, original);
  }
  const check = applyPatch(root, { check: true });
  assert.equal(check.check, true); assert.equal(readFileSync(source, 'utf8'), fixture.source);
  const result = applyPatch(root);
  assert.equal(sha256(readFileSync(bundle)), sha256(patched.text));
  for (const file of result.files) {
    assert.equal(sha256(readFileSync(file.backup)), file.originalSha256);
    assert.equal(sha256(readFileSync(file.previousBackup)), file.currentSha256);
    assert.equal(sha256(readFileSync(join(root, file.file))), file.patchedSha256);
  }
  assert.equal(applyPatch(root).files.every((file: { changed: boolean }) => !file.changed), true);
  assert.equal(existsSync(join(root, 'runtime/snowcat/patches/local-images.json')), true);
});
