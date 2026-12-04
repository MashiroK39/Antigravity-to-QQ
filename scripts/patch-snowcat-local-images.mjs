// Patches only this audited SnowCat build. It never starts/stops QQ.
// Usage: node scripts/patch-snowcat-local-images.mjs [--check] [--root <project>]
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const originalBundleSha256 = '20b7ec9630e9e1970b3efb3cdeba2e9702c69bc72261a593c4674c5fce64e4a7';
// Public, LF bundle shipped by the pinned SnowCat commit e465fbaf. Its image
// conversion blocks are identical, but it is not the previous local build.
export const publicBundleSha256 = '413fe4b95b4bc6e4c580f1103039d1a336793f920d646f65b3682b00d3af0c02';
export const isolatedPublicBundleSha256 = '4d71dd7b6c1d2f64400c2825e477efe450f0cef71b2816c2df0dc898ae3b4d83';
const dataPathHunks = [
  ['let e = this.context.wrapper.NodeQQNTWrapperUtil.getNTUserDataInfoConfig();',
    'let e = process.env.NAPCAT_QQ_DATA_PATH || this.context.wrapper.NodeQQNTWrapperUtil.getNTUserDataInfoConfig();'],
  ['let e = t.NodeQQNTWrapperUtil.getNTUserDataInfoConfig();',
    'let e = process.env.NAPCAT_QQ_DATA_PATH || t.NodeQQNTWrapperUtil.getNTUserDataInfoConfig();'],
];
export const originalSourceSha256 = 'b052789ec273758773aa0071e9cf2e2b20c445560334e8f84b23138f63ccdfcf';
export const originalMessageSourceSha256 = 'cd1dbbc1620c59e2f5472e64845ac1695f025a9a592169df125b2671593f0231';
export const originalAdapterSourceSha256 = 'efff0d721dbd75d74ed48e69dc8545bd1280c8a583d2e10f51b9184db52a444e';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
const sourceHunks = [
  ['export type GetFilePayload = Static<typeof GetFilePayloadSchema>;', `export type GetFilePayload = Static<typeof GetFilePayloadSchema> & { local_only?: boolean };

// AGY_QQ_LOCAL_IMAGES_V1: opt-in only; retain the original schemas for other actions.
const GetImageLocalPayloadSchema = Type.Object({
  ...GetFilePayloadSchema.properties,
  local_only: Type.Optional(Type.Boolean({ description: '仅获取本地图片，跳过可选下载 URL' })),
});`],
  ['  async _handle (payload: GetFilePayload): Promise<GetFileResponse> {', `  protected override async check (payload: GetFilePayload) {
    if (this.actionName === ActionName.GetImage) {
      // TypeBox Value.Parse coerces strings/numbers; reject them before parsing.
      if (payload && typeof payload === 'object' && payload.local_only !== undefined && typeof payload.local_only !== 'boolean') {
        return { valid: false, message: 'local_only must be a boolean' };
      }
      this.payloadSchema = GetImageLocalPayloadSchema;
    }
    return super.check(payload);
  }

  async _handle (payload: GetFilePayload): Promise<GetFileResponse> {`],
  ['      if (mixElement?.picElement && rawMessage) {', '      if (mixElement?.picElement && rawMessage && !(this.actionName === ActionName.GetImage && payload.local_only === true)) {'],
];
const bundleHunks = [
  ['class w3 extends ie {\n  payloadSchema = Gve;', `// AGY_QQ_LOCAL_IMAGES_V1: strict, opt-in local-only get_image.
const agyQQGetImageLocalSchema = l.Object({
  ...Gve.properties,
  local_only: l.Optional(l.Boolean({ description: "仅获取本地图片，跳过可选下载 URL" }))
});
class w3 extends ie {
  payloadSchema = Gve;`],
  ['  actionTags = ["文件接口"];\n  async _handle(e) {\n    e.file ||= e.file_id || "";', `  actionTags = ["文件接口"];
  async check(e) {
    if (this.actionName === re.GetImage) {
      if (e && typeof e === "object" && e.local_only !== void 0 && typeof e.local_only !== "boolean")
        return { valid: false, message: "local_only must be a boolean" };
      this.payloadSchema = agyQQGetImageLocalSchema;
    }
    return super.check(e);
  }
  async _handle(e) {
    e.file ||= e.file_id || "";`],
  ['      d?.picElement && u && (h = (await this.obContext.apis.MsgApi.rawToOb11Converters.picElement?.',
    '      d?.picElement && u && !(this.actionName === re.GetImage && e.local_only === !0) && (h = (await this.obContext.apis.MsgApi.rawToOb11Converters.picElement?.'],
];
const eventSourceHunks = [
  ['  quick_reply: boolean;\n};', '  quick_reply: boolean;\n  localImages?: boolean; // AGY_QQ_LOCAL_IMAGES_V2: event-only, top-level image conversion.\n};'],
  ['    picElement: async (element, msg, elementWrapper, { disableGetUrl }) => {',
    '    picElement: async (element, msg, elementWrapper, { disableGetUrl, localImages }) => {'],
  ["            url: disableGetUrl ? (element.filePath ?? '') : await this.core.apis.FileApi.getImageUrl(element),",
    "            url: (disableGetUrl || localImages) ? (element.filePath ?? '') : await this.core.apis.FileApi.getImageUrl(element),"],
  ['  async parseMessageV2 (\n    msg: RawMessage,\n    parseMultMsg: boolean = true,\n    disableGetUrl: boolean = false,\n    quick_reply: boolean = false\n',
    '  async parseMessageV2 (\n    msg: RawMessage,\n    parseMultMsg: boolean = true,\n    disableGetUrl: boolean = false,\n    quick_reply: boolean = false,\n    localImages: boolean = false\n'],
  ['    const validSegments = await this.parseMessageSegments(msg, parseMultMsg, disableGetUrl, quick_reply);',
    '    const validSegments = await this.parseMessageSegments(msg, parseMultMsg, disableGetUrl, quick_reply, localImages);'],
  ['  private async parseMessageSegments (msg: RawMessage, parseMultMsg: boolean, disableGetUrl: boolean = false, quick_reply: boolean = false): Promise<OB11MessageData[]> {',
    '  private async parseMessageSegments (msg: RawMessage, parseMultMsg: boolean, disableGetUrl: boolean = false, quick_reply: boolean = false, localImages: boolean = false): Promise<OB11MessageData[]> {'],
  ['              { parseMultMsg, disableGetUrl, quick_reply }', '              { parseMultMsg, disableGetUrl, quick_reply, localImages }'],
];
const adapterSourceHunks = [
  ['      const ob11Msg = await this.apis.MsgApi.parseMessageV2(message, this.configLoader.configData.parseMultMsg);',
    "      // AGY_QQ_LOCAL_IMAGES_V2: ordinary API calls do not inherit this event flag.\n      const ob11Msg = await this.apis.MsgApi.parseMessageV2(message, this.configLoader.configData.parseMultMsg, false, false, process.env.AGY_QQ_EVENT_LOCAL_IMAGES === '1');"],
];
const eventBundleHunks = [
  ['    picElement: async (e, n, r, { disableGetUrl: i }) => {',
    '    picElement: async (e, n, r, { disableGetUrl: i, localImages: agyLocalImages }) => {'],
  ['            url: i ? e.filePath ?? "" : await this.core.apis.FileApi.getImageUrl(e),',
    '            url: i || agyLocalImages ? e.filePath ?? "" : await this.core.apis.FileApi.getImageUrl(e),'],
  ['  async parseMessageV2(e, n = !0, r = !1, i = !1) {',
    '  async parseMessageV2(e, n = !0, r = !1, i = !1, agyLocalImages = !1) {'],
  ['    const a = await this.parseMessageSegments(e, n, r, i);',
    '    const a = await this.parseMessageSegments(e, n, r, i, agyLocalImages);'],
  ['  async parseMessageSegments(e, n, r = !1, i = !1) {',
    '  async parseMessageSegments(e, n, r = !1, i = !1, agyLocalImages = !1) {'],
  ['              { parseMultMsg: n, disableGetUrl: r, quick_reply: i }',
    '              { parseMultMsg: n, disableGetUrl: r, quick_reply: i, localImages: agyLocalImages }'],
  ['        const n = await this.apis.MsgApi.parseMessageV2(e, this.configLoader.configData.parseMultMsg);',
    '// AGY_QQ_LOCAL_IMAGES_V2: event-only opt-in; no change to normal API callers.\n        const n = await this.apis.MsgApi.parseMessageV2(e, this.configLoader.configData.parseMultMsg, !1, !1, process.env.AGY_QQ_EVENT_LOCAL_IMAGES === "1");'],
];
function replaceExact(input, before, after) {
  const eol = input.includes('\r\n') ? '\r\n' : '\n';
  const oldText = before.replace(/\n/g, eol), newText = after.replace(/\n/g, eol);
  if (input.split(oldText).length !== 2) throw Error('Unrecognized or ambiguous SnowCat patch context; no files changed.');
  return input.replace(oldText, newText);
}
function transform(input, hunks, reverse = false) {
  return (reverse ? [...hunks].reverse() : hunks).reduce((text, [before, after]) =>
    replaceExact(text, reverse ? after : before, reverse ? before : after), input);
}
function auditedPatch(input, versions, expectedHash) {
  for (const [version, hunks] of [...versions].reverse()) {
    try {
      const originalText = transform(input, hunks, true);
      if (sha256(originalText) !== expectedHash) continue;
      const text = transform(originalText, versions.at(-1)[1]);
      return { text, changed: text !== input, originalHash: expectedHash, originalText, fromVersion: version, toVersion: versions.at(-1)[0] };
    } catch { /* Every complete known version is considered; partial/unknown builds are rejected. */ }
  }
  throw Error('Unknown SnowCat build/hash or partially modified patch; no files changed.');
}
export const patchBundle = input => {
  const versions = [['V0', []], ['V1', bundleHunks], ['V2', [...bundleHunks, ...eventBundleHunks]]];
  for(const digest of [originalBundleSha256,publicBundleSha256,isolatedPublicBundleSha256]) {
    try { return auditedPatch(input,versions,digest); } catch { }
  }
  throw Error('Unknown SnowCat build/hash or partially modified patch; no files changed.');
};
// The native engine's global path and login session's account path both come
// from the shell helper; Core must read the same root for media and database APIs.
export function isolatePublicBundle(input) {
  if(sha256(input)===isolatedPublicBundleSha256)return input;
  if(sha256(input)!==publicBundleSha256)throw Error('Unknown public SnowCat bundle; data-directory patch was not applied.');
  const text=transform(input,dataPathHunks);
  if(sha256(text)!==isolatedPublicBundleSha256)throw Error('Unexpected isolated SnowCat bundle hash.');
  return text;
}
// Captured-block helper for VM behavior tests; installer uses the full-file
// isolatePublicBundle hash check, never this helper on unverified input.
export const patchCapturedDataPaths = input => transform(input,dataPathHunks);
export const patchSource = input => auditedPatch(input, [['V0', []], ['V1', sourceHunks]], originalSourceSha256);
export const patchMessageSource = input => auditedPatch(input, [['V0', []], ['V2', eventSourceHunks]], originalMessageSourceSha256);
export const patchAdapterSource = input => auditedPatch(input, [['V0', []], ['V2', adapterSourceHunks]], originalAdapterSourceSha256);
// Used by tests against an exact captured block from the audited bundle; installation
// always uses patchBundle and its full-file hash, never this fragment-only helper.
export const patchCapturedGetFileBlock = input => transform(input, bundleHunks);
export const patchCapturedEventBlock = input => transform(input, eventBundleHunks);

export function applyPatch(rootDir, { check = false } = {}) {
  const root = resolve(rootDir);
  const targets = [
    { relative: 'runtime/snowcat/qq/napcat.mjs', patch: patchBundle },
    { relative: 'runtime/snowcat-source/packages/snowcat-onebot/action/file/GetFile.ts', patch: patchSource },
    { relative: 'runtime/snowcat-source/packages/snowcat-onebot/api/msg.ts', patch: patchMessageSource },
    { relative: 'runtime/snowcat-source/packages/snowcat-onebot/index.ts', patch: patchAdapterSource },
  ].map(item => {
    const path = join(root, item.relative), before = readFileSync(path, 'utf8');
    return { ...item, path, before, ...item.patch(before) };
  });
  const records = targets.map(item => ({ file: item.relative, changed: item.changed, originalSha256: item.originalHash,
    currentSha256: sha256(item.before), patchedSha256: sha256(item.text), fromVersion: item.fromVersion, toVersion: item.toVersion }));
  if (check) return { check: true, files: records, restartRequired: true };
  const backupDir = join(root, 'runtime/snowcat/patch-backups/local-images');
  mkdirSync(backupDir, { recursive: true });
  for (const [index, item] of targets.entries()) {
    const suffix = item.relative.split('/').at(-1);
    const backup = join(backupDir, `${item.originalHash}-${suffix}`);
    const pristine = item.originalText;
    if (existsSync(backup)) {
      if (sha256(readFileSync(backup)) !== item.originalHash) throw Error('Existing SnowCat backup hash mismatch; no files changed.');
    } else writeFileSync(backup, pristine, { flag: 'wx' });
    records[index].backup = backup;
    const previousBackup = join(backupDir, `${sha256(item.before)}-${suffix}`);
    if (existsSync(previousBackup)) {
      if (sha256(readFileSync(previousBackup)) !== sha256(item.before)) throw Error('Existing SnowCat upgrade backup hash mismatch; no files changed.');
    } else writeFileSync(previousBackup, item.before, { flag: 'wx' });
    records[index].previousBackup = previousBackup;
  }
  // Prepare and validate every target and backup before replacing either file.
  for (const item of targets) {
    if (!item.changed) continue;
    const temporary = `${item.path}.local-images-${randomUUID()}.tmp`;
    writeFileSync(temporary, item.text, { flag: 'wx' });
    renameSync(temporary, item.path);
  }
  const receipt = { patch: 'AGY_QQ_LOCAL_IMAGES_V2', appliedAt: new Date().toISOString(), files: records, restartRequired: true,
    environmentFlag: 'AGY_QQ_EVENT_LOCAL_IMAGES=1',
    behavior: 'V1 strict get_image local_only remains; V2 opts top-level incoming event images out of URL conversion. Normal API callers and other media retain prior behavior. Nested forwards are not covered.' };
  const receiptPath = join(root, 'runtime/snowcat/patches/local-images.json');
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let root = fileURLToPath(new URL('..', import.meta.url)), check = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') check = true;
    else if (args[i] === '--root' && args[i + 1]) root = args[++i];
    else throw Error('Usage: patch-snowcat-local-images.mjs [--check] [--root <project>]');
  }
  const result = applyPatch(root, { check });
  console.log(JSON.stringify({ check, files: result.files.map(({ file, changed, patchedSha256 }) => ({ file, changed, patchedSha256 })), restartRequired: true }));
}
