import { randomInt } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

export const SEND_JITTER_MS = { min: 500, max: 1200 } as const;
export type SendPacerOptions = {
  now?: () => number;
  interval?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

/** Serialize visible sends per bot account; API reads and typing events bypass this queue. */
export class SendPacer {
  private readonly accounts = new Map<string,{tail:Promise<void>;readyAt:number}>();
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private readonly interval: () => number;
  private readonly sleep: (ms:number,signal:AbortSignal) => Promise<void>;
  private waiting = 0;

  constructor(options: SendPacerOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.interval = options.interval ?? (() => randomInt(SEND_JITTER_MS.min,SEND_JITTER_MS.max+1));
    this.sleep = options.sleep ?? (async (ms,signal) => { await delay(ms,undefined,{signal}); });
  }
  get queued(): number { return this.waiting; }

  run<T>(account: string, send: () => Promise<T>): Promise<T> {
    if (this.abort.signal.aborted) return Promise.reject(new Error('QQ send queue is closed; message was not sent.'));
    let state = this.accounts.get(account);
    if (!state) { state = {tail:Promise.resolve(),readyAt:0}; this.accounts.set(account,state); }
    const queue = state;
    this.waiting++;
    let started = false;
    const job = queue.tail.then(async () => {
      this.abort.signal.throwIfAborted();
      const wait = Math.ceil(queue.readyAt-this.now());
      if (wait > 0) await this.sleep(wait,this.abort.signal);
      this.abort.signal.throwIfAborted();
      started = true; this.waiting--;
      try { return await send(); }
      finally {
        const sample = this.interval();
        const interval = Number.isFinite(sample) ? Math.max(SEND_JITTER_MS.min,Math.min(SEND_JITTER_MS.max,Math.round(sample))) : SEND_JITTER_MS.max;
        queue.readyAt = this.now()+interval;
      }
    });
    // A failed send is never retried and must not poison unrelated later messages.
    const result = job.finally(() => { if (!started) this.waiting--; });
    queue.tail = result.then(() => {},() => {});
    return result;
  }

  async close(): Promise<void> {
    this.abort.abort(new Error('QQ send queue closed before dispatch; message was not sent.'));
    await Promise.all([...this.accounts.values()].map(queue => queue.tail));
    this.accounts.clear();
  }
}
