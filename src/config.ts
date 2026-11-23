import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import type { DesktopBinding, GenerationSettings, GroupReplyPolicy } from './types.js';
import { normalizePersona } from './personas.js';
export { normalizePersona } from './personas.js';
import { normalizeGeneration } from './conversation-generation.js';
import { DEFAULT_PORT, DEFAULT_ONEBOT_PORT, DEFAULT_ENDPOINTS, normalizeQQAdapter, resolveRuntimeSettings, bridgeDataDir, type QQAdapterConfig } from './runtime-config.js';
export { normalizeGeneration } from './conversation-generation.js';

export interface Config {
  port: number; onebotPort: number; adminToken: string; onebotToken: string;
  allowedUserIds: string[]; allowedGroupIds: string[]; enabled: boolean;
  adminUserIds?:string[];
  endpoints: string[]; desktop?: DesktopBinding; timeoutMs: number;
  persona?: string;
  replyOnReceipt?: boolean;
  typingIndicator?: boolean;
  privateDebounceMs?: number;
  generation?: GenerationSettings;
  groupReply?: GroupReplyPolicy;
  groupOverrides?: Record<string, GroupReplyPolicy>;
  mediaRetention?: { enabled: boolean; days: number };
  qqAdapter?: QQAdapterConfig;
}
export const defaultGroupReply: GroupReplyPolicy = { probability: 0, cooldownSeconds: 60 };
export const defaultMediaRetention = { enabled: false, days: 30 };
export function normalizeMediaRetention(value: unknown): { enabled: boolean; days: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['enabled', 'days'].includes(key))) {
    throw new Error('图片缓存清理设置格式无效');
  }
  const { enabled, days } = value as { enabled?: unknown; days?: unknown };
  if (typeof enabled !== 'boolean') throw new Error('图片缓存自动清理开关必须为 boolean');
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 3650)
    throw new Error('图片缓存保留天数须为 1–3650 的整数');
  return { enabled, days };
}
export function normalizeReplyOnReceipt(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('收到消息后的排队提示开关必须为 boolean');
  return value;
}
export function normalizeTypingIndicator(value:unknown):boolean {
  if(typeof value!=='boolean')throw new Error('私聊输入状态开关必须为 boolean');
  return value;
}
export function normalizePrivateDebounce(value: unknown): number {
  if (typeof value !== 'number' || ![0,1500,2000,2500,3000,3500,4000,4500,5000,5500,6000].includes(value))
    throw new Error('私聊合并时间须选择关闭，或 1.5–6 秒（间隔 0.5 秒）');
  return value;
}
export function normalizeGroupReply(value: unknown): GroupReplyPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('群回复设置格式无效');
  const { probability, cooldownSeconds } = value as GroupReplyPolicy;
  if (typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 1
    || typeof cooldownSeconds !== 'number' || !Number.isFinite(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 86400)
    throw new Error('群回复概率须为 0–1，最短间隔须为 0–86400 秒');
  return { probability, cooldownSeconds };
}
export function normalizeGroupOverrides(value: unknown): Record<string, GroupReplyPolicy> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 500) throw new Error('各群回复设置格式无效（最多 500 个群）');
  const result: Record<string, GroupReplyPolicy> = {};
  for (const [key, policy] of Object.entries(value)) {
    if (!/^\d{5,20}$/.test(key)) throw new Error('群号必须是数字');
    result[key] = normalizeGroupReply(policy);
  }
  return result;
}
export function groupReplyPolicy(config: Config, groupId: string): GroupReplyPolicy {
  return config.groupOverrides?.[groupId] ?? config.groupReply ?? defaultGroupReply;
}
export const dataDir = bridgeDataDir(process.cwd());
export const configPath = resolve(dataDir, 'config.json');
export function localEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('CDP 地址必须是本机 HTTP 地址，例如 http://127.0.0.1:9222');
  }
  return url.origin;
}
export function qqIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !/^\d{5,20}$/.test(v))) {
    throw new Error('QQ 号码必须是数字字符串数组');
  }
  return [...new Set(value)];
}
export function saveConfig(config: Config): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmp = configPath + '.tmp';
  writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, configPath);
}
export function loadConfig(): Config {
  if (!existsSync(configPath)) {
    const config: Config = {
      port: DEFAULT_PORT, onebotPort: DEFAULT_ONEBOT_PORT,
      adminToken: randomBytes(32).toString('hex'), onebotToken: randomBytes(32).toString('hex'),
      allowedUserIds: [], allowedGroupIds: [], enabled: false,
      endpoints: [...DEFAULT_ENDPOINTS], qqAdapter: normalizeQQAdapter(undefined),
      timeoutMs: 600_000,
      persona: '', replyOnReceipt: false, typingIndicator: true, privateDebounceMs: 0, generation: {}, groupReply: { ...defaultGroupReply }, groupOverrides: {},
      mediaRetention: { ...defaultMediaRetention },
    };
    saveConfig(config); return config;
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')) as Config;
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535
      || !Number.isInteger(config.onebotPort) || config.onebotPort < 1024 || config.onebotPort > 65535
      || config.port === config.onebotPort
      || typeof config.adminToken !== 'string' || config.adminToken.length < 32 || /\s/.test(config.adminToken)
      || typeof config.onebotToken !== 'string' || config.onebotToken.length < 32 || /\s/.test(config.onebotToken)
      || typeof config.enabled !== 'boolean' || !Array.isArray(config.endpoints)
      || !Number.isFinite(config.timeoutMs) || config.timeoutMs < 10_000 || config.timeoutMs > 3_600_000) {
    throw new Error('data/config.json 配置无效');
  }
  config.allowedUserIds = qqIds(config.allowedUserIds);
  config.adminUserIds = qqIds(config.adminUserIds??[]);
  config.allowedGroupIds = qqIds(config.allowedGroupIds);
  config.endpoints = config.endpoints.map(localEndpoint);
  if (config.desktop) config.desktop.endpoint = localEndpoint(config.desktop.endpoint);
  config.persona = normalizePersona(config.persona ?? '');
  config.replyOnReceipt = normalizeReplyOnReceipt(config.replyOnReceipt === undefined ? false : config.replyOnReceipt);
  config.typingIndicator = normalizeTypingIndicator(config.typingIndicator === undefined ? true : config.typingIndicator);
  config.privateDebounceMs = normalizePrivateDebounce(config.privateDebounceMs === undefined ? 0 : config.privateDebounceMs);
  config.generation = normalizeGeneration(config.generation === undefined ? {} : config.generation);
  config.groupReply = normalizeGroupReply(config.groupReply ?? defaultGroupReply);
  config.groupOverrides = normalizeGroupOverrides(config.groupOverrides ?? {});
  config.mediaRetention = normalizeMediaRetention(config.mediaRetention === undefined ? defaultMediaRetention : config.mediaRetention);
  config.qqAdapter = normalizeQQAdapter(config.qqAdapter);
  resolveRuntimeSettings(config, process.cwd());
  return config;
}
