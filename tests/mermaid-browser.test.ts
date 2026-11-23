import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Browser, BrowserContext } from 'playwright-core';
import { MermaidBrowserPool, MERMAID_BROWSER_IDLE_MS } from '../src/mermaid-browser.js';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return {promise, resolve, reject};
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

class FakeContext {
  closes = 0;
  async close() { this.closes++; }
  asContext() { return this as unknown as BrowserContext; }
}
class FakeBrowser extends EventEmitter {
  connected = true;
  closes = 0;
  contexts: FakeContext[] = [];
  contextOptions: unknown[] = [];
  createContext = async () => { const context = new FakeContext(); this.contexts.push(context); return context.asContext(); };
  closeGate?: Promise<void>;
  isConnected() { return this.connected; }
  async newContext(options: unknown) { this.contextOptions.push(options); return this.createContext(); }
  disconnect() { this.connected = false; this.emit('disconnected'); }
  async close() { this.closes++; await this.closeGate; this.disconnect(); }
  asBrowser() { return this as unknown as Browser; }
}

test('Mermaid starts lazily, shares a pending launch, and isolates concurrent and later diagrams', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const launch = deferred<Browser>(), first = deferred<string>(), browser = new FakeBrowser();
  let starts = 0;
  const pool = new MermaidBrowserPool(() => { starts++; return launch.promise; });
  t.after(() => pool.close());
  assert.equal(starts, 0);
  const a = pool.run(async () => first.promise);
  const b = pool.run(async () => 'second');
  await flush();
  assert.equal(starts, 1);
  launch.resolve(browser.asBrowser());
  assert.equal(await b, 'second');
  assert.deepEqual(browser.contexts.map(context => context.closes), [0,1]);
  first.resolve('first');
  assert.equal(await a, 'first');
  assert.equal(await pool.run(async () => 'third'), 'third');
  assert.equal(starts, 1);
  assert.equal(browser.contexts.length, 3);
  assert.ok(browser.contexts.every(context => context.closes === 1));
  assert.deepEqual(browser.contextOptions, Array.from({length:3}, () => ({deviceScaleFactor:2,serviceWorkers:'block',acceptDownloads:false})));
  assert.equal(browser.closes, 0);
});

test('idle recycling waits three minutes after the last context is cleaned and a new request resets it', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const browsers: FakeBrowser[] = [];
  const pool = new MermaidBrowserPool(async () => { const browser = new FakeBrowser(); browsers.push(browser); return browser.asBrowser(); });
  t.after(() => pool.close());
  await pool.run(async () => 'first');
  t.mock.timers.tick(MERMAID_BROWSER_IDLE_MS - 1);
  assert.equal(browsers[0].closes, 0);
  await pool.run(async () => 'second');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(browsers[0].closes, 0, 'The old deadline must be cancelled');
  t.mock.timers.tick(MERMAID_BROWSER_IDLE_MS - 1);
  await flush();
  assert.equal(browsers[0].closes, 1);
  await pool.run(async () => 'after idle');
  assert.equal(browsers.length, 2);
});

test('idle recycling cannot close a context that is still cleaning up', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const browser = new FakeBrowser(), cleanup = deferred<void>(), cleaning = deferred<void>();
  browser.createContext = async () => {
    const context = new FakeContext(); browser.contexts.push(context);
    context.close = async () => { context.closes++; cleaning.resolve(); await cleanup.promise; };
    return context.asContext();
  };
  const pool = new MermaidBrowserPool(async () => browser.asBrowser());
  t.after(() => pool.close());
  const rendering = pool.run(async () => 'done');
  await cleaning.promise;
  t.mock.timers.tick(MERMAID_BROWSER_IDLE_MS * 2);
  await flush();
  assert.equal(browser.closes, 0);
  cleanup.resolve(); await rendering;
  t.mock.timers.tick(MERMAID_BROWSER_IDLE_MS);
  await flush();
  assert.equal(browser.closes, 1);
});

test('a request arriving during idle retirement waits for cleanup and shares the replacement launch', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const first = new FakeBrowser(), second = new FakeBrowser(), closing = deferred<void>();
  first.closeGate = closing.promise;
  let starts = 0;
  const pool = new MermaidBrowserPool(async () => (++starts === 1 ? first : second).asBrowser());
  t.after(() => pool.close());
  await pool.run(async () => 1);
  t.mock.timers.tick(MERMAID_BROWSER_IDLE_MS);
  await flush();
  assert.equal(first.closes, 1);
  const a = pool.run(async () => 2), b = pool.run(async () => 3);
  await flush(); assert.equal(starts, 1);
  closing.resolve();
  assert.deepEqual(await Promise.all([a,b]), [2,3]);
  assert.equal(starts, 2);
  assert.equal(second.closes, 0, 'An old browser disconnect must not invalidate the replacement');
});

test('a disconnected browser is replaced; a failed launch does not poison subsequent attempts', async t => {
  const first = new FakeBrowser(), second = new FakeBrowser(); let starts = 0;
  const pool = new MermaidBrowserPool(async () => {
    if (++starts === 1) throw new Error('launch failed');
    return (starts === 2 ? first : second).asBrowser();
  });
  t.after(() => pool.close());
  await assert.rejects(pool.run(async () => 'never'), /launch failed/);
  assert.equal(await pool.run(async () => 'first'), 'first');
  first.disconnect();
  assert.equal(await pool.run(async () => 'second'), 'second');
  assert.equal(starts, 3);
  assert.equal(second.contexts.length, 1);
});

test('render errors and deadlines close only their own context and keep another render usable', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const browser = new FakeBrowser(), blocked = deferred<void>(), working = deferred<string>();
  const pool = new MermaidBrowserPool(async () => browser.asBrowser());
  t.after(() => pool.close());
  await assert.rejects(pool.run(async () => { throw new Error('invalid diagram'); }), /invalid diagram/);
  const timeout = assert.rejects(pool.run(async () => blocked.promise), /timed out/);
  await flush();
  t.mock.timers.tick(10_000);
  const other = pool.run(async () => working.promise);
  await flush();
  t.mock.timers.tick(5000);
  await timeout;
  assert.deepEqual(browser.contexts.map(context => context.closes), [1,1,0]);
  assert.equal(browser.closes, 0);
  working.resolve('still working');
  assert.equal(await other, 'still working');
  blocked.resolve();
  assert.equal(await pool.run(async () => 'next'), 'next');
  assert.equal(browser.closes, 0);
});

test('late context creation after a deadline cleans the context without executing the diagram', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const browser = new FakeBrowser(), creating = deferred<BrowserContext>(), late = new FakeContext();
  browser.createContext = () => creating.promise;
  const pool = new MermaidBrowserPool(async () => browser.asBrowser());
  t.after(() => pool.close());
  let draws = 0;
  const timeout = assert.rejects(pool.run(async () => { draws++; }), /timed out/);
  await flush(); t.mock.timers.tick(15_000); await timeout;
  creating.resolve(late.asContext()); await flush();
  assert.equal(late.closes, 1);
  assert.equal(draws, 0);
  browser.createContext = async () => new FakeContext().asContext();
  await pool.run(async () => { draws++; });
  assert.equal(draws, 1);
});

test('shutdown closes the shared browser once, cancels idle recycling and rejects later renders', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const browser = new FakeBrowser(); let starts = 0;
  const pool = new MermaidBrowserPool(async () => { starts++; return browser.asBrowser(); });
  await pool.run(async () => 'done');
  await Promise.all([pool.close(),pool.close()]);
  t.mock.timers.tick(MERMAID_BROWSER_IDLE_MS); await flush();
  assert.equal(browser.closes, 1);
  await assert.rejects(pool.run(async () => 'never'), /closed/);
  assert.equal(starts, 1);
});

test('shutdown during a pending launch retires its result without creating a page', async () => {
  const launch = deferred<Browser>(), browser = new FakeBrowser();
  const pool = new MermaidBrowserPool(() => launch.promise);
  const rendering = assert.rejects(pool.run(async () => 'never'), /closed/);
  await flush();
  const closing = pool.close();
  launch.resolve(browser.asBrowser());
  await Promise.all([rendering,closing]);
  assert.equal(browser.closes, 1);
  assert.equal(browser.contexts.length, 0);
  await assert.rejects(pool.run(async () => 'never'), /closed/);
});

test('shutdown during context creation closes the late context without running a diagram', async () => {
  const creating = deferred<BrowserContext>(), browser = new FakeBrowser(), late = new FakeContext();
  browser.createContext = () => creating.promise;
  const pool = new MermaidBrowserPool(async () => browser.asBrowser());
  let draws = 0;
  const rendering = assert.rejects(pool.run(async () => { draws++; }), /cancelled/);
  await flush();
  await pool.close();
  creating.resolve(late.asContext());
  await rendering;
  assert.equal(browser.closes, 1);
  assert.equal(late.closes, 1);
  assert.equal(draws, 0);
});
