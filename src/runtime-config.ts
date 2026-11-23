import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, isAbsolute, relative, parse, sep } from 'node:path';

export const DEFAULT_PORT = 18300;
export const DEFAULT_ONEBOT_PORT = 18301;
export const DEFAULT_ENDPOINTS = [9222, 9000, 9001, 9223].map(port => `http://127.0.0.1:${port}`);
const defaultDataDir = 'runtime/snowcat/qq-data';
const defaultCacheDir = 'runtime/snowcat/data/cache';
export type QQAdapterConfig = { webuiPort: number; dataDir: string; cacheRoots: string[] };

function port(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1024 || value > 65535)
    throw new Error('运行端口必须是 1024–65535 的整数');
  return value;
}
function pathSetting(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value) ||
      (process.platform === 'win32' && /[<>"|?*]/.test(value)) ||
      /^[\\/]{2}/.test(value) || value.split(/[\\/]/).includes('..') || /^[a-z]:[^\\/]/i.test(value) ||
      value.slice(/^[a-z]:[\\/]/i.test(value) ? 3 : 0).includes(':'))
    throw new Error('QQ 缓存目录须为本机路径，不能包含上级目录、网络路径或控制字符');
  return value.trim();
}
export function normalizeQQAdapter(value: unknown): QQAdapterConfig {
  if (value === undefined) value = {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['webuiPort','dataDir','cacheRoots'].includes(key)))
    throw new Error('QQ 接入端配置无效');
  const input = value as Partial<QQAdapterConfig>;
  const dataDir = pathSetting(input.dataDir === undefined ? defaultDataDir : input.dataDir);
  const roots = input.cacheRoots === undefined ? [dataDir, defaultCacheDir] : input.cacheRoots;
  if (!Array.isArray(roots) || !roots.length || roots.length > 8) throw new Error('QQ 缓存读取目录须为 1–8 项的数组');
  return { webuiPort: port(input.webuiPort === undefined ? 18304 : input.webuiPort), dataDir,
    cacheRoots: [...new Set(roots.map(pathSetting))] };
}
export function qqAdapterPaths(root: string, value?: QQAdapterConfig) {
  const adapter = normalizeQQAdapter(value), project = resolve(root);
  const dataDir = resolve(project, adapter.dataDir), cacheRoots = adapter.cacheRoots.map(path => resolve(project, path));
  const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  // A dedicated data directory must not be the project, its ancestor, a volume
  // root or the whole home directory. Read-only roots never become delete roots.
  const rel = relative(dataDir, project);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) ||
      key(dataDir) === key(parse(dataDir).root) || key(dataDir) === key(resolve(homedir())))
    throw new Error('QQ 数据目录必须是专用目录，不能使用项目根目录、上级目录或用户主目录');
  if (!cacheRoots.some(path => key(path) === key(dataDir)))
    throw new Error('QQ 缓存读取目录必须包含 QQ 数据目录');
  return { dataDir, cacheRoots, apiBase: `http://127.0.0.1:${adapter.webuiPort}/api` };
}
export function bridgeDataDir(root: string): string { return resolve(root, process.env.AGY_QQ_DATA_DIR || 'data'); }
export function resolveRuntimeSettings(input: {port?:number;onebotPort?:number;endpoints?:string[];qqAdapter?:QQAdapterConfig}, root: string) {
  const managementPort = port(input.port === undefined ? DEFAULT_PORT : input.port);
  const onebotPort = port(input.onebotPort === undefined ? DEFAULT_ONEBOT_PORT : input.onebotPort);
  const adapter = normalizeQQAdapter(input.qqAdapter);
  const endpoints = input.endpoints === undefined ? [...DEFAULT_ENDPOINTS] : input.endpoints;
  if (!Array.isArray(endpoints) || endpoints.length > 10 || endpoints.some(endpoint => typeof endpoint !== 'string'))
    throw new Error('Antigravity 调试地址配置无效');
  const normalized = endpoints.map(endpoint => {
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new Error('Antigravity 调试地址配置无效'); }
    if (url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      throw new Error('Antigravity 调试地址必须为本机 HTTP 地址');
    port(Number(url.port || 80));
    return url.origin;
  });
  const servicePorts = [managementPort, onebotPort, adapter.webuiPort];
  if (new Set(servicePorts).size !== servicePorts.length || normalized.some(endpoint => servicePorts.includes(Number(new URL(endpoint).port))))
    throw new Error('管理页面、OneBot、QQ 管理端和 Antigravity 调试端口不能冲突');
  const paths = qqAdapterPaths(root, adapter);
  return { port: managementPort, onebotPort, endpoints: normalized,
    defaultDebugPort: normalized.length ? Number(new URL(normalized[0]).port) : null,
    qqAdapter: adapter, qqDataDir: paths.dataDir,
    qqCacheRoots: paths.cacheRoots, qqApiBase: paths.apiBase,
    dataDir: bridgeDataDir(root), configPath: resolve(bridgeDataDir(root), 'config.json') };
}
/** Safe for the PowerShell bridge: the returned object contains no credentials. */
export function readRuntimeSettings(root: string) {
  const path = resolve(bridgeDataDir(root), 'config.json');
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolveRuntimeSettings({},root);
    throw new Error('Cannot read configuration as UTF-8 JSON. Configuration contents are omitted.');
  }
  let input;
  try { input = JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch { throw new Error('Cannot read configuration as UTF-8 JSON. Configuration contents are omitted.'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('运行配置必须是 JSON 对象');
  return resolveRuntimeSettings(input, root);
}
