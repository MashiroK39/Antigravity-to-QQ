import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { qqAdapterPaths, type QQAdapterConfig } from './runtime-config.js';

export interface QQLoginControl {
  available(): boolean;
  logout(): Promise<void>;
}

export interface SnowCatLoginIO {
  exists(path: string): boolean;
  readText(path: string): Promise<string>;
  fileInfo(path: string): Promise<{ mtimeMs: number; size: number } | undefined>;
  fetch: typeof fetch;
  restart(root: string, timeoutMs?: number): Promise<void>;
  startupProbe(): Promise<{ identity: string; injected: boolean | undefined }>;
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}

/** Wait for the launcher itself, not pipes inherited by its detached descendants. */
export function runLogoutProcess(command: string, args: string[], options: {
  cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number;
}): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = Buffer.alloc(0);
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const capture = (chunk: Buffer) => {
      if (stderr.length < 10_000) stderr = Buffer.concat([stderr, chunk.subarray(0, 10_000 - stderr.length)]);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      let buffered: Buffer | null;
      while ((buffered = child.stderr.read() as Buffer | null) !== null) capture(buffered);
      child.stderr.destroy();
      if (error) reject(Object.assign(error, { stderr: stderr.toString('utf8') }));
      else resolvePromise();
    };
    child.stderr.on('data', capture);
    child.stderr.on('error', () => { /* Destroying an inherited pipe must not keep the launcher pending. */ });
    child.once('error', error => finish(error));
    child.once('exit', (code, signal) => {
      if (code === 0) finish();
      else finish(Object.assign(new Error('Local QQ launcher exited unsuccessfully'), { code, signal }));
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* Reject the timeout even if the parent already exited. */ }
      finish(Object.assign(new Error('Local QQ launcher timed out'), { code: 'ETIMEDOUT' }));
    }, Math.max(1, Math.min(45_000, options.timeoutMs)));
  });
}

const failures = {
  prepare: '本机 SnowCat 登录控制尚未安装完整，请检查运行文件和本地管理凭据。',
  disable: '未能关闭并确认 QQ 自动登录，尚未执行退出。',
  offlineDisable: 'QQ 本地管理服务未启动，无法确认自动登录已关闭，尚未执行退出。请检查专用接入端 webui.json 中的 autoLoginAccount 是否为空字符串，再重试“退出 QQ 登录”。',
  restart: '未能重新启动本机隔离 QQ 接入端，请检查本地进程和日志。',
  wait: 'QQ 接入端已响应，但未能确认已退出并生成新二维码，请检查本地日志。',
  unavailable: 'QQ 接入端的本地管理服务未启动，未能确认已退出并生成新二维码，请检查本地注入日志。',
};
function connectionRefused(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth++) {
    if ('code' in current && current.code === 'ECONNREFUSED') return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}
function restartFailure(error: unknown): string {
  const stderr = error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  // Only translate known helper failures. Never expose raw process output or credentials.
  const reasons: [string, string][] = [
    ['Cannot verify the recorded isolated QQ process identity.', '桥接专用 QQ 的进程记录已失效，请重新启动该接入端后再试。'],
    ['Unexpected isolated QQ executable record.', '桥接专用 QQ 的进程记录指向了其他程序，已拒绝退出。'],
    ['A QQ child process changed during identity verification.', '桥接专用 QQ 子进程发生变化，请稍后重试。'],
    ['The isolated QQ process changed during identity verification.', '桥接专用 QQ 进程发生变化，请稍后重试。'],
    ['Another instance of the isolated QQ executable is running;', '检测到另一个桥接专用 QQ 实例，请先处理重复实例后重试。'],
    ['An isolated QQ process remains;', '桥接专用 QQ 仍有进程未结束，请检查接入端状态后重试。'],
  ];
  return reasons.find(([marker]) => stderr.includes(marker))?.[1] ?? failures.restart;
}

/** Controls only the isolated SnowCat deployment, never a user's other QQ installation. */
export class SnowCatLoginControl implements QQLoginControl {
  private readonly base: string;
  private readonly root: string;
  private readonly io: SnowCatLoginIO;
  private busy = false;

  constructor(root = process.cwd(), io: Partial<SnowCatLoginIO> = {}, adapter?: QQAdapterConfig) {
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
      restart: async (projectRoot, timeoutMs = 45_000) => {
        const env = { ...process.env };
        // Windows environment names are case insensitive. A configured account in
        // the parent shell must not override the deliberately empty WebUI account.
        for (const name of Object.keys(env)) {
          if (/^NAPCAT_QUICK_(ACCOUNT|PASSWORD|PASSWORD_MD5)$/i.test(name)) delete env[name];
        }
        await runLogoutProcess('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', resolve(projectRoot, 'scripts/qq-logout.ps1'), '-ProjectRoot', projectRoot,
        ], { cwd: projectRoot, timeoutMs, env });
      },
      startupProbe: async () => {
        const runtime = resolve(this.root, 'runtime/snowcat');
        const record: unknown = JSON.parse((await readFile(resolve(runtime, 'process.json'), 'utf8')).replace(/^\uFEFF/, ''));
        if (!record || typeof record !== 'object') throw new Error('Incomplete startup record');
        const saved = record as Record<string, unknown>;
        if (!Number.isSafeInteger(saved.pid) || Number(saved.pid) <= 0 || typeof saved.exe !== 'string' ||
            resolve(saved.exe).toLowerCase() !== resolve(runtime, 'qq/QQ.exe').toLowerCase() ||
            typeof saved.started !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,7}Z$/.test(saved.started) ||
            !Number.isFinite(Date.parse(saved.started))) throw new Error('Invalid startup identity');
        // Preserve all seven fractional digits. Node Date milliseconds must never
        // be used to compare a PowerShell process creation-time identity.
        const identity = JSON.stringify([saved.pid, resolve(saved.exe).toLowerCase(), saved.started]);
        const lines = (await readFile(resolve(runtime, 'logs/_index.txt'), 'utf8')).split(/\r?\n/);
        const prefix = `${saved.pid}\t`;
        const lastConfig = lines.findLastIndex(line => line.startsWith(prefix + 'CFG\t'));
        if (lastConfig < 0) return { identity, injected: undefined };
        return { identity, injected: lines.slice(lastConfig + 1).some(line => line.startsWith(prefix + 'PATCHED\t')) };
      },
      now: Date.now,
      sleep: delay,
      ...io,
    };
  }

  available(): boolean {
    return [
      'scripts/qq-logout.ps1', 'runtime/snowcat/logs', 'runtime/snowcat/process.json',
      'runtime/snowcat/qq/QQ.exe', 'runtime/snowcat/qq/napcat.mjs',
      'runtime/snowcat/qq/winmm.dll', 'runtime/snowcat/qq/snowcat-boot.js',
      'runtime/snowcat/data/webui-token.txt',
    ].every(path => this.io.exists(resolve(this.root, path)));
  }

  async logout(): Promise<void> {
    if (this.busy) throw new Error('QQ 正在退出登录，请稍候。');
    this.busy = true;
    let stage: keyof typeof failures = 'prepare';
    let credential: string | undefined;
    let disableResponseSeen = false;
    let waitDeadline = Infinity;
    let sawResponse = false;
    let recoveryBlocked = false;
    let refusedSince: number | undefined;
    const post = async (route: string, body: object = {}, authenticated = true): Promise<unknown> => {
      let response: Response;
      try {
        response = await this.io.fetch(this.base + route, {
          method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: `Bearer ${credential}` } : {}) },
          body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, waitDeadline - this.io.now()))),
        });
      } catch (error) {
        if (stage === 'wait') {
          if (connectionRefused(error)) refusedSince ??= this.io.now();
          else recoveryBlocked = true;
        }
        throw error;
      }
      // Even malformed JSON, authentication failure or HTTP 500 proves that the
      // service is running. Never restart after any response from the new process.
      if (stage === 'disable') disableResponseSeen = true;
      if (stage === 'wait') { sawResponse = true; recoveryBlocked = true; }
      const value: unknown = await response.json();
      if (!response.ok || !value || typeof value !== 'object' || !('code' in value) || value.code !== 0 || !('data' in value)) {
        throw new Error('Local management operation failed');
      }
      return value.data;
    };
    const releaseCredential = async () => {
      if (credential) await post('/auth/logout').catch(() => {});
      credential = undefined;
    };
    try {
      if (!this.available()) throw new Error('Deployment unavailable');
      const password = (await this.io.readText(resolve(this.root, 'runtime/snowcat/data/webui-token.txt'))).trim();
      if (!password || password.length > 16_384) throw new Error('Invalid local credential');
      const hash = createHash('sha256').update(password + '.napcat').digest('hex');
      const authenticate = async () => {
        const auth = await post('/auth/login', { hash }, false);
        if (!auth || typeof auth !== 'object' || !('Credential' in auth) || typeof auth.Credential !== 'string' || !auth.Credential) {
          throw new Error('Missing management credential');
        }
        credential = auth.Credential;
      };

      stage = 'disable';
      let offlineDisableVerified = false;
      try { await authenticate(); }
      catch (error) {
        // This fallback belongs only to the user's explicit logout action. An
        // unavailable WebUI does not prove that native QQ is currently logged out.
        // Do not use it after any response, authentication error or timeout, and
        // never rewrite/infer the remembered account from an absent local field.
        if (!connectionRefused(error) || disableResponseSeen) throw error;
        stage = 'offlineDisable';
        const text = await this.io.readText(resolve(this.root, 'runtime/snowcat/data/config/webui.json'));
        const config: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
        if (!config || typeof config !== 'object' || Array.isArray(config) ||
            !Object.hasOwn(config, 'autoLoginAccount') || (config as Record<string, unknown>).autoLoginAccount !== '') {
          throw new Error('Automatic login is not explicitly disabled');
        }
        offlineDisableVerified = true;
      }
      if (!offlineDisableVerified) {
        await post('/QQLogin/SetQuickLoginQQ', { uin: '' });
        if (await post('/QQLogin/GetQuickLoginQQ') !== '') throw new Error('Auto login is still configured');
        await releaseCredential();
      }

      stage = 'restart';
      let restartedAt = this.io.now();
      await this.io.restart(this.root);
      stage = 'wait';
      waitDeadline = this.io.now() + 60_000;
      let startup: { identity: string; injected: boolean | undefined } | undefined;
      try {
        startup = await this.io.startupProbe();
        if (!startup.identity || startup.injected === true) recoveryBlocked = true;
      } catch { recoveryBlocked = true; }
      let recovered = false;
      const freshQr = async () => {
        try {
          const qr = await this.io.fileInfo(resolve(this.root, 'runtime/snowcat/data/cache/qrcode.png'));
          if (qr && qr.mtimeMs >= restartedAt) {
            recoveryBlocked = true;
            return qr.size > 0;
          }
        } catch { recoveryBlocked = true; }
        return false;
      };
      const sameUninjectedStartup = async () => {
        try {
          const current = await this.io.startupProbe();
          if (!startup || current.identity !== startup.identity || current.injected === true) recoveryBlocked = true;
          // A valid process record may precede its CFG log. Pending evidence is
          // neither permission to restart nor proof that recovery is unsafe.
          return !recoveryBlocked && current.injected === false;
        } catch { recoveryBlocked = true; }
        return false;
      };
      while (this.io.now() < waitDeadline) {
        let status: unknown;
        try {
          if (!credential) await authenticate();
          status = await post('/QQLogin/CheckLoginStatus');
        } catch {
          // During startup the WebUI may be unavailable or rotate its signing key.
          // Never return server response/error text, which could contain credentials.
          await releaseCredential();
        }
        const qrReady = await freshQr();
        if (status && typeof status === 'object') {
          const value = status as Record<string, unknown>;
          if (value.isLogin === false && value.isOffline === false && value.qrLoginAccepted === false &&
              value.coreReady === false && value.loginPhase === 'waiting_qrcode' &&
              typeof value.qrcodeurl === 'string' && value.qrcodeurl.trim() && qrReady) return;
        }
        if (!recovered && !recoveryBlocked && refusedSince !== undefined &&
            this.io.now() - refusedSince >= 15_000 && this.io.now() < waitDeadline && await sameUninjectedStartup()) {
          // Recheck HTTP and the QR immediately before the only permitted retry.
          // Any evidence of a running/login-initializing service vetoes it forever.
          try { await authenticate(); } catch { /* post records the exact failure kind */ }
          await freshQr();
          if (!recoveryBlocked && await sameUninjectedStartup() && this.io.now() < waitDeadline) {
            recovered = true;
            stage = 'restart';
            restartedAt = this.io.now();
            await this.io.restart(this.root, waitDeadline - this.io.now());
            stage = 'wait';
          }
        }
        if (this.io.now() < waitDeadline) await this.io.sleep(Math.min(500, waitDeadline - this.io.now()));
      }
      throw new Error('QR login state did not become ready');
    } catch (error) {
      throw new Error(stage === 'restart' ? restartFailure(error) : stage === 'wait' && !sawResponse ? failures.unavailable : failures[stage]);
    } finally {
      await releaseCredential();
      this.busy = false;
    }
  }
}
