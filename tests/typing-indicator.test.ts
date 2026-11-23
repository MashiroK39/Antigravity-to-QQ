import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { TypingIndicator } from '../src/typing-indicator.js';
import type { OneBotServer } from '../src/onebot.js';
import type { Route } from '../src/types.js';
const route: Route = { selfId: '12345', kind: 'private', userId: '67890' };
class QQ extends EventEmitter {
    calls: Array<{
        route: Route;
        typing: boolean;
    }> = [];
    handler = async (_typing: boolean): Promise<void> => { };
    async setInputStatus(route: Route, typing: boolean) { this.calls.push({ route, typing }); await this.handler(typing); }
}
async function until(check: () => boolean) {
    const deadline = Date.now() + 1500;
    while (!check()) {
        assert.ok(Date.now() < deadline, 'Typing lifecycle did not settle');
        await delay(2);
    }
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { resolve, promise }; }
test('typing is private-only, renews while processing, and clears when disabled or stopped', async () => {
    const qq = new QQ();
    let enabled = true;
    const indicator = new TypingIndicator(qq as unknown as OneBotServer, () => enabled, 30);
    try {
        indicator.begin('group', { ...route, kind: 'group', groupId: '55555' });
        assert.equal(qq.calls.length, 0);
        indicator.begin('task', route);
        await until(() => qq.calls.filter(c => c.typing).length >= 2);
        enabled = false;
        indicator.sync();
        await until(() => qq.calls.at(-1)?.typing === false);
        const count = qq.calls.length;
        await delay(60);
        assert.equal(qq.calls.length, count);
    }
    finally {
        await indicator.close();
    }
});
test('a late old task cleanup cannot clear a newer task sharing the same QQ peer', async () => {
    const qq = new QQ(), hold = deferred();
    qq.handler = typing => typing ? hold.promise : Promise.resolve();
    const indicator = new TypingIndicator(qq as unknown as OneBotServer, () => true);
    indicator.begin('old', route);
    indicator.end('old');
    indicator.begin('new', route);
    hold.resolve();
    await delay(5);
    assert.deepEqual(qq.calls.map(c => c.typing), [true]);
    indicator.end('new');
    await indicator.close();
    assert.deepEqual(qq.calls.map(c => c.typing), [true, false]);
});
test('clearing an old task in flight is serialized before the next typing state', async () => {
    const qq = new QQ(), off = deferred();
    qq.handler = typing => typing ? Promise.resolve() : off.promise;
    const indicator = new TypingIndicator(qq as unknown as OneBotServer, () => true);
    indicator.begin('old', route);
    await delay(5);
    indicator.end('old');
    await until(() => qq.calls.length === 2);
    indicator.begin('new', route);
    off.resolve();
    await until(() => qq.calls.length === 3);
    assert.deepEqual(qq.calls.map(c => c.typing), [true, false, true]);
    await indicator.close();
    assert.equal(qq.calls.at(-1)?.typing, false);
});
test('resuming as the clear request settles immediately restores typing', async () => {
    const qq = new QQ(), indicator = new TypingIndicator(qq as unknown as OneBotServer, () => true);
    indicator.begin('task', route);
    await delay(3);
    indicator.end('task');
    await until(() => qq.calls.at(-1)?.typing === false);
    indicator.begin('task', route);
    await until(() => qq.calls.at(-1)?.typing === true);
    await indicator.close();
    assert.deepEqual(qq.calls.map(c => c.typing), [true, false, true, false]);
});
test('input-state failures never produce chat messages and cleanup is still attempted', async () => {
    const qq = new QQ();
    qq.handler = async () => { throw new Error('Adapter unsupported'); };
    const indicator = new TypingIndicator(qq as unknown as OneBotServer, () => true, 20);
    indicator.begin('task', route);
    await delay(50);
    assert.equal(qq.calls.length, 1, 'Do not repeatedly send a failed optional state');
    indicator.end('task');
    await indicator.close();
    assert.deepEqual(qq.calls.map(c => c.typing), [true, false]);
});
