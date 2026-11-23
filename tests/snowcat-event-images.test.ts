import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
// @ts-expect-error Plain ESM deployment utility; the fixture is executable bundle code.
import { patchCapturedEventBlock, sha256 } from '../scripts/patch-snowcat-local-images.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/snowcat-event-images-audited.json', import.meta.url), 'utf8'));
const normalize = (value: unknown) => JSON.parse(JSON.stringify(value));
const message = () => ({ msgType: 1, senderUin: '555', peerUin: '666', chatType: 1, msgId: 'message-1', peerUid: 'peer-1',
  elements: [{ elementId: 'element-1', picElement: { fileUuid: 'file-uuid', fileName: 'opaque.jpg', fileSize: 119341, summary: 'image summary', picSubType: 0 } }] });

function harness(flag?: string, getUrl: () => Promise<string> = async () => 'https://example.invalid/image') {
  const calls = { url: 0, encode: [] as unknown[][], errors: [] as unknown[] };
  const events: any[] = [];
  const [pic, parse, segments, event] = patchCapturedEventBlock(fixture.combined).split('\n/* CAPTURED_PART_BOUNDARY */\n');
  const logger = { logDebug() {}, logError(...values: unknown[]) { calls.errors.push(values); } };
  const context = {
    Ke: { image: 'image' }, ke: { KCHATTYPEC2C: 1, KCHATTYPEGROUP: 2, KCHATTYPETEMPC2CFROMGROUP: 3 }, us: { KMSGTYPENULL: 0 },
    on: { encode(...args: unknown[]) { calls.encode.push(args); } },
    vbe: (key: string, parsers: object) => Object.hasOwn(parsers, key), cbe: () => '[CQ:image]', structuredClone,
    process: { env: flag === undefined ? {} : { AGY_QQ_EVENT_LOCAL_IMAGES: flag } },
  };
  const { Api, Adapter } = runInNewContext(`class Api { rawToOb11Converters = { ${pic} }; ${parse} ${segments} }
    class Adapter { ${event} } ({Api,Adapter});`, context, { timeout: 1000 });
  const api = new Api();
  Object.assign(api, {
    core: { selfInfo: { uin: '999' }, context: { logger }, apis: { FileApi: { async getImageUrl() { calls.url++; return getUrl(); } } } },
    initializeMessage: () => ({ user_id: 555 }), async handlePrivateMessage() {}, async handleGroupMessage() {},
    async handleTempGroupMessage() {}, async convertArrayToStringMessage(value: unknown) { return structuredClone(value); },
  });
  const adapter = new Adapter();
  Object.assign(adapter, { apis: { MsgApi: api }, context: { logger }, configLoader: { configData: { parseMultMsg: false } },
    isSelfMessage: () => false, networkManager: {
      adapters: new Map([['local-test', { name: 'local-test', isActive: true, config: { messagePostFormat: 'array' } }]]),
      emitEventByNames(values: Map<string, unknown>) { events.push(...values.values()); }, hasActiveAdapters: () => true,
    } });
  return { api, adapter, calls, events };
}
async function promptly<T>(operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(Error('Event waited for the intentionally unresolved URL service.')), 200);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

test('event fixture is captured from the already audited V1 bundle', () => {
  assert.equal(fixture.bundleV1Sha256, 'f922b4eef2ee0f512ae124e5b27f8645c279eabb2a903c5cf3c9ccc7bcadf79b');
  assert.equal(sha256(fixture.combined), '18d0e18d71b92c1eea03b02e6d5c52be7ac8fd42906ca62b97f04d6080c3faaf');
  assert.throws(() => patchCapturedEventBlock(fixture.combined.replace('  async handleMsg(e) {', '  async changed(e) {').replace('this.configLoader.configData.parseMultMsg);', 'this.configLoader.unknown);')), /Unrecognized/);
});

test('enabled event pipeline completes without a never-returning URL service, retaining identity and all image metadata', async () => {
  const { adapter, calls, events } = harness('1', () => new Promise(() => {}));
  await promptly(adapter.handleMsg(message()));
  assert.equal(calls.url, 0); assert.equal(events.length, 1); assert.equal(calls.encode.length, 1);
  assert.deepEqual(normalize(calls.encode[0]), [{ chatType: 1, peerUid: 'peer-1', guildId: '' }, 'message-1', 'element-1', 'file-uuid', 'opaque.jpg']);
  assert.deepEqual(normalize(events[0].message), [{ type: 'image', data: {
    summary: 'image summary', file: 'opaque.jpg', sub_type: 0, url: '', file_size: 119341,
  } }]);
  assert.equal(calls.errors.length, 0);
});

test('throwing URL service is also bypassed, and existing native filePath remains metadata only', async () => {
  const { adapter, calls, events } = harness('1', async () => { throw Error('URL lookup must not run'); });
  const incoming = message();
  Object.assign(incoming.elements[0].picElement, { filePath: '/native-cache/opaque.jpg' });
  await promptly(adapter.handleMsg(incoming));
  assert.equal(calls.url, 0); assert.equal(calls.encode.length, 1);
  assert.equal(events[0].message[0].data.file, 'opaque.jpg');
  assert.equal(events[0].message[0].data.url, '/native-cache/opaque.jpg');
});

test('unset/0/non-1 environment keeps the original event URL lookup', async () => {
  for (const flag of [undefined, '0', 'true', '01']) {
    const { adapter, calls, events } = harness(flag);
    await adapter.handleMsg(message());
    assert.equal(calls.url, 1);
    assert.equal(events[0].message[0].data.url, 'https://example.invalid/image');
  }
});

test('ordinary parseMessage/parseMessageV2 API calls still fetch URLs even when the event opt-in is enabled', async () => {
  const { api, calls } = harness('1');
  const direct = await api.parseMessageV2(message(), false);
  const history = await api.parseMessage(message(), 'array', false);
  const string = await api.parseMessage(message(), 'string', false);
  assert.equal(calls.url, 3);
  for (const result of [direct.arrayMsg, history, string]) assert.equal(result.message[0].data.url, 'https://example.invalid/image');
  const disabled = await api.parseMessage(message(), 'array', false, true);
  assert.equal(calls.url, 3); assert.equal(disabled.message[0].data.url, '');
});

test('event flag does not set shared disableGetUrl for video/file/record converters', async () => {
  const { api, adapter, calls, events } = harness('1');
  const seen: unknown[] = [];
  for (const key of ['videoElement', 'fileElement', 'pttElement']) {
    api.rawToOb11Converters[key] = async (_element: unknown, _message: unknown, _wrapper: unknown, context: { disableGetUrl: boolean; localImages: boolean }) => {
      seen.push({ key, ...context });
      assert.equal(context.disableGetUrl, false);
      return { type: key, data: { url: 'https://example.invalid/original-other-media-behavior' } };
    };
  }
  const incoming = message();
  for (const key of ['videoElement', 'fileElement', 'pttElement']) (incoming.elements as unknown[]).push({ elementId: key, [key]: { fileName: key } });
  await adapter.handleMsg(incoming);
  assert.equal(calls.url, 0); assert.equal(seen.length, 3); assert.equal(events[0].message.length, 4);
  assert(events[0].message.slice(1).every((part: any) => part.data.url === 'https://example.invalid/original-other-media-behavior'));
});
