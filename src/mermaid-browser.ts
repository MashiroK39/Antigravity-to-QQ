import type { Browser, BrowserContext } from 'playwright-core';

export const MERMAID_BROWSER_IDLE_MS = 3 * 60_000;
const renderTimeoutMs = 15_000;

/** One renderer process, with a fresh isolated context for every diagram. */
export class MermaidBrowserPool {
  private browser?: Browser;
  private launching?: Promise<Browser>;
  private idleTimer?: NodeJS.Timeout;
  private readonly retiring = new Set<Promise<void>>();
  private active = 0;
  private closed = false;
  private stopping?: Promise<void>;

  constructor(private readonly launch: () => Promise<Browser>) {}

  private cancelIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private retire(browser: Browser): Promise<void> {
    const job = Promise.resolve().then(() => browser.close()).catch(() => {}).finally(() => {
      this.retiring.delete(job);
    });
    this.retiring.add(job);
    return job;
  }

  private async getBrowser(): Promise<Browser> {
    // An idle browser may already be closing when a new request arrives.
    await Promise.all(this.retiring);
    if (this.closed) throw new Error('Mermaid renderer is closed');
    if (this.browser?.isConnected()) return this.browser;
    if (!this.launching) {
      this.launching = Promise.resolve().then(this.launch).then(async browser => {
        if (this.closed || !browser.isConnected()) {
          await this.retire(browser);
          throw new Error(this.closed ? 'Mermaid renderer is closed' : 'Mermaid browser disconnected');
        }
        this.browser = browser;
        browser.once('disconnected', () => {
          if (this.browser === browser) {
            this.browser = undefined;
            this.cancelIdle();
          }
        });
        return browser;
      });
    }
    const pending = this.launching;
    try { return await pending; }
    finally { if (this.launching === pending) this.launching = undefined; }
  }

  private scheduleIdle(): void {
    const browser = this.browser;
    if (this.closed || this.active || !browser) return;
    this.cancelIdle();
    const timer = setTimeout(() => {
      if (this.idleTimer !== timer) return;
      this.idleTimer = undefined;
      if (this.closed || this.active || this.browser !== browser) return;
      this.browser = undefined;
      void this.retire(browser);
    }, MERMAID_BROWSER_IDLE_MS);
    timer.unref();
    this.idleTimer = timer;
  }

  async run<T>(draw: (context: BrowserContext) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Mermaid renderer is closed');
    this.cancelIdle();
    this.active++;
    let context: BrowserContext | undefined, timer: NodeJS.Timeout | undefined;
    let finished = false;
    try {
      const browser = await this.getBrowser();
      if (this.closed) throw new Error('Mermaid renderer is closed');
      const work = (async () => {
        const created = await browser.newContext({deviceScaleFactor:2,serviceWorkers:'block',acceptDownloads:false});
        // Context creation can finish after its timeout or after shutdown.
        if (finished || this.closed) {
          await created.close().catch(() => {});
          throw new Error('Mermaid render cancelled');
        }
        context = created;
        return draw(created);
      })();
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Mermaid render timed out')), renderTimeoutMs);
      })]);
    } finally {
      finished = true;
      clearTimeout(timer);
      try { await context?.close(); }
      catch { /* A disconnected browser may have already closed this context. */ }
      this.active--;
      this.scheduleIdle();
    }
  }

  close(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closed = true;
    this.cancelIdle();
    this.stopping = (async () => {
      // A launch that finishes during shutdown retires its own browser.
      await this.launching?.catch(() => {});
      const browser = this.browser;
      this.browser = undefined;
      if (browser) await this.retire(browser);
      await Promise.all(this.retiring);
    })();
    return this.stopping;
  }
}
