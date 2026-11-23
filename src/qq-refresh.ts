import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { qqAdapterPaths, type QQAdapterConfig } from './runtime-config.js';

export interface QQRefreshControl {
  available(): boolean;
  refresh(): Promise<void>;
}

export class QQRefreshError extends Error {
  override name = 'QQRefreshError';
}

export interface SnowCatRefreshIO {
  exists(path: string): boolean;
  readText(path: string): Promise<string>;
  fileInfo(path: string): Promise<{ mtimeMs: number; size: number } | undefined>;
  fetch: typeof fetch;
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}

const messages = {
  prepare: '本机 SnowCat 二维码控制尚未安装完整，请检查接入端文件。',
  unavailable: 'QQ 接入端管理服务未启动，无法刷新二维码。可点击“退出 QQ 登录”重建接入端，再刷新二维码。',
  network: 'QQ 接入端管理服务请求失败或超时，请稍后重试并检查接入端状态。',
  auth: '无法验证 QQ 接入端的本地管理凭据，请检查接入端配置。',
  state: 'QQ 当前未处于可刷新二维码的待扫码状态，请等待登录完成或先退出 QQ。',
  refresh: 'QQ 接入端未能刷新登录二维码，请稍后重试。',
  wait: 'QQ 接入端未在规定时间内返回新的待扫码二维码，请稍后重试。',
};
class RefreshFailure extends Error {}
class AuthenticationFailure extends RefreshFailure {}

function connectionRefused(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth++) {
    if ('code' in current && current.code === 'ECONNREFUSED') return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

function waitingForScan(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const status = value as Record<string, unknown>;
  return status.isLogin === false && status.isOffline === false && status.qrLoginAccepted === false &&
    status.coreReady === false && status.loginPhase === 'waiting_qrcode';
}

/** Refreshes the local login QR only; it never restarts a process or logs into QQ. */
export class SnowCatRefreshControl implements QQRefreshControl {
  private readonly base: string;
  private readonly root: string;
  private readonly io: SnowCatRefreshIO;
  private busy = false;

  constructor(root = process.cwd(), io: Partial<SnowCatRefreshIO> = {}, adapter?: QQAdapterConfig) {
    this.root = resolve(root);
    this.base = qqAdapterPaths(this.root,adapter).apiBase;
    this.io = {
      exists: existsSync,
      readText: path => readFile(path, 'utf8'),
      fileInfo: async path => {
        try { const value = await stat(path); return { mtimeMs: value.mtimeMs, size: value.size }; }
        catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
          throw error;
        }
      },
      fetch: globalThis.fetch,
      now: Date.now,
      sleep: delay,
      ...io,
    };
  }

  available(): boolean {
    return ['runtime/snowcat/data/webui-token.txt', 'runtime/snowcat/qq/napcat.mjs']
      .every(path => this.io.exists(resolve(this.root, path)));
  }

  async refresh(): Promise<void> {
    if (this.busy) throw new QQRefreshError('QQ 登录二维码正在刷新，请稍候。');
    this.busy = true;
    let credential: string | undefined;
    let stage: keyof typeof messages = 'prepare';
    const post = async (route: string, body: object = {}, timeoutMs = 5000): Promise<unknown> => {
      let response: Response;
      try {
        response = await this.io.fetch(this.base + route, {
          method: 'POST', redirect: 'error', headers: {
            'Content-Type': 'application/json', ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
          },
          body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
        });
      } catch (error) { throw new RefreshFailure(connectionRefused(error) ? messages.unavailable : messages.network); }
      if (response.status === 401 || response.status === 403) throw new AuthenticationFailure(messages.auth);
      let value: unknown;
      try { value = await response.json(); }
      catch { throw new RefreshFailure(messages[stage]); }
      if (value && typeof value === 'object' && 'message' in value &&
          (value.message === 'Unauthorized' || value.message === 'Token has been revoked')) {
        throw new AuthenticationFailure(messages.auth);
      }
      if (!response.ok || !value || typeof value !== 'object' || !('code' in value) || value.code !== 0 || !('data' in value)) {
        throw new RefreshFailure(response.status === 401 || response.status === 403 ? messages.auth : messages[stage]);
      }
      return value.data;
    };
    const releaseCredential = async () => {
      if (credential) await post('/auth/logout').catch(() => {});
      credential = undefined;
    };
    try {
      if (!this.available()) throw new RefreshFailure(messages.prepare);
      const password = (await this.io.readText(resolve(this.root, 'runtime/snowcat/data/webui-token.txt'))).trim();
      if (!password || password.length > 16_384) throw new RefreshFailure(messages.prepare);
      const hash = createHash('sha256').update(password + '.napcat').digest('hex');
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          stage = 'auth';
          const auth = await post('/auth/login', { hash });
          if (!auth || typeof auth !== 'object' || !('Credential' in auth) || typeof auth.Credential !== 'string' || !auth.Credential) {
            throw new RefreshFailure(messages.auth);
          }
          credential = auth.Credential;
          stage = 'state';
          if (!waitingForScan(await post('/QQLogin/CheckLoginStatus'))) throw new RefreshFailure(messages.state);
          break;
        } catch (error) {
          if (!(error instanceof AuthenticationFailure) || attempt !== 0) throw error;
          // SnowCat signs credentials with second-resolution creation times. A
          // just-revoked credential can be minted again within the same second.
          // Retry authentication only, before any refresh mutation is submitted.
          await releaseCredential();
          await this.io.sleep(1100);
        }
      }
      const qrPath = resolve(this.root, 'runtime/snowcat/data/cache/qrcode.png');
      const previous = await this.io.fileInfo(qrPath);
      const requestedAt = this.io.now();
      const deadline = requestedAt + 20_000;
      stage = 'refresh';
      const refreshed = await post('/QQLogin/RefreshQRcode', {}, 15_000);
      if (!refreshed || typeof refreshed !== 'object' || !('qrcodeurl' in refreshed) ||
          typeof refreshed.qrcodeurl !== 'string' || !refreshed.qrcodeurl.trim() ||
          ('restarting' in refreshed && refreshed.restarting === true)) throw new RefreshFailure(messages.refresh);

      stage = 'wait';
      while (this.io.now() < deadline) {
        const status = await post('/QQLogin/CheckLoginStatus', {}, Math.min(5000, deadline - this.io.now()));
        // A scan/login in progress must never cause another QR request or retry.
        if (!waitingForScan(status)) throw new RefreshFailure(messages.state);
        const current = await this.io.fileInfo(qrPath);
        if (typeof status.qrcodeurl === 'string' && status.qrcodeurl.trim() &&
            current && current.size > 0 && current.mtimeMs >= requestedAt &&
            (!previous || current.mtimeMs > previous.mtimeMs)) return;
        if (this.io.now() < deadline) await this.io.sleep(Math.min(250, deadline - this.io.now()));
      }
      throw new RefreshFailure(messages.wait);
    } catch (error) {
      throw new QQRefreshError(error instanceof RefreshFailure ? error.message : messages[stage]);
    } finally {
      await releaseCredential();
      this.busy = false;
    }
  }
}
