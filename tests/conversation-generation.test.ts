import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { Store, sessionKey, switchSessionNumber } from '../src/store.js';
import { Coordinator } from '../src/coordinator.js';
import { modelCommand } from '../src/conversation-generation.js';
import type { Config } from '../src/config.js';
import type { DesktopBridge, RunOptions, GenerationOptions } from '../src/desktop.js';
import type { OneBotServer } from '../src/onebot.js';
import type { DesktopBinding, DesktopResult, IncomingMessage, Route } from '../src/types.js';
const route: Route = { selfId: '12345', kind: 'private', userId: '67890' };
const binding = (title: string): DesktopBinding => ({ endpoint: 'http://127.0.0.1:9222', targetId: 'window', targetTitle: 'AGY', conversationKey: 'id:' + randomUUID(), conversationTitle: title });
const catalog: GenerationOptions = { current: { model: 'Fast', label: 'Fast' }, models: [
        { id: 'Fast', label: 'Fast', available: true, defaultThinkingLevel: 'low', thinkingLevels: [{ id: 'low', label: 'Low', available: true }] },
        { id: 'Power', label: 'Power', available: true, defaultThinkingLevel: 'high', thinkingLevels: [{ id: 'high', label: 'High', available: true }, { id: 'extra', label: 'Extra', available: true }] },
        { id: 'Unavailable', label: 'Unavailable', available: false, thinkingLevels: [] },
    ] };
async function eventually(check: () => boolean) {
    const until = Date.now() + 2000;
    while (!check()) {
        assert.ok(Date.now() < until, 'Expected model workflow did not finish');
        await delay(2);
    }
}
class QQ extends EventEmitter {
    texts: string[] = [];
    async send(_route: Route, text: string) { this.texts.push(text); return String(this.texts.length); }
}
class Desktop {
    calls: Array<{
        saved: DesktopBinding | undefined;
        options: RunOptions;
    }> = [];
    reads = 0;
    handler?: () => Promise<DesktopResult>;
    async getGenerationOptions() { this.reads++; return catalog; }
    async resolveWindow() { return binding('base'); }
    async openConversation(_base: DesktopBinding, saved: DesktopBinding) { return saved; }
    async runConversation(base: DesktopBinding, saved: DesktopBinding | undefined, _label: string, _prompt: string, options: RunOptions): Promise<DesktopResult> {
        this.calls.push({ saved, options });
        await options.onBinding?.(saved ?? base);
        return this.handler ? this.handler() : { status: 'completed', text: 'answer' };
    }
}
function fixture() {
    const first = binding('Translation'), second = { ...binding('Code'), project: { id: randomUUID(), name: 'Project' } };
    const db = new Store(':memory:'), qq = new QQ(), desktop = new Desktop();
    db.ensureSession(route);
    db.bindSession(route, first);
    db.replaceSessionBinding(route, second, first);
    const config: Config = { port: 0, onebotPort: 18301, adminToken: 'fixture', onebotToken: 'fixture', allowedUserIds: ['67890', '67891'], allowedGroupIds: ['55555'],
        enabled: true, replyOnReceipt: false, endpoints: [first.endpoint], desktop: first, timeoutMs: 10000, generation: { model: 'Global' } };
    const c = new Coordinator(config, db, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge);
    const send = (text: string, overrides: Partial<IncomingMessage> = {}) => c.receive({ ...route, text, messageId: randomUUID(), segments: [], ...overrides });
    return { db, qq, desktop, config, c, first, second, send, idle: () => eventually(() => !c.getStatus().activeTaskId && !db.next()),
        async close() { await c.shutdown(); db.close(); } };
}
test('per-conversation model, thought level, project and persona follow both switch aliases', async (t) => {
    const f = fixture();
    t.after(() => f.close());
    const p1 = f.db.createPersona('Translator', 'Translate'), p2 = f.db.createPersona('Coder', 'Write code');
    f.db.setConversationPersona(sessionKey(route), 1, p1.id);
    f.db.setConversationPersona(sessionKey(route), 2, p2.id);
    f.db.setConversationGeneration(sessionKey(route), 1, { model: 'Fast', thinkingLevel: 'low' });
    f.db.setConversationGeneration(sessionKey(route), 2, { model: 'Power', thinkingLevel: 'extra' });
    for (const [command, model, thinking, persona] of [['/sw 1', 'Fast', 'low', 'Translate'], ['/switch 2', 'Power', 'extra', 'Write code']]) {
        await f.send(command);
        await f.idle();
        await f.send('question');
        await f.idle();
        const call = f.desktop.calls.at(-1)!;
        assert.deepEqual(call.options.generation, { model, thinkingLevel: thinking });
        assert.equal(call.options.persona?.content, persona);
        if (model === 'Power')
            assert.equal(call.saved?.project?.name, 'Project');
    }
    assert.deepEqual(f.config.generation, { model: 'Global' });
});
test('QQ model commands list real choices, configure the current conversation, and never call a model', async (t) => {
    const f = fixture();
    t.after(() => f.close());
    const id = randomUUID();
    await f.send('/model', { messageId: id });
    await f.idle();
    await f.send('/model', { messageId: id });
    await f.idle();
    assert.equal(f.desktop.reads, 1);
    assert.ok(f.qq.texts.some(text => text.includes('2. Power') && text.includes('2=Extra')));
    await f.send('/model 2 2');
    await f.idle();
    assert.deepEqual(f.db.effectiveGeneration(f.db.getSession(sessionKey(route)), {}), { model: 'Power', thinkingLevel: 'extra' });
    await f.send('/model 3');
    await f.idle();
    assert.ok(f.qq.texts.some(text => text.includes('不可用')));
    assert.deepEqual(f.db.effectiveGeneration(f.db.getSession(sessionKey(route)), {}), { model: 'Power', thinkingLevel: 'extra' });
    await f.send('/model desktop');
    await f.idle();
    assert.deepEqual(f.db.effectiveGeneration(f.db.getSession(sessionKey(route)), f.config.generation!), {});
    await f.send('/model default');
    await f.idle();
    assert.deepEqual(f.db.effectiveGeneration(f.db.getSession(sessionKey(route)), f.config.generation!), f.config.generation);
    await f.send('/model bad');
    await f.idle();
    await f.send('/model', { kind: 'group', groupId: '55555', mentioned: true });
    await f.idle();
    assert.equal(f.desktop.calls.length, 0);
    assert.equal(f.desktop.reads, 1);
});
test('queued model commands target the conversation selected ahead of them and preserve running-task settings', async (t) => {
    const f = fixture();
    t.after(() => f.close());
    f.db.setConversationGeneration(sessionKey(route), 2, { model: 'Power', thinkingLevel: 'extra' });
    let finish!: (result: DesktopResult) => void;
    const running = new Promise<DesktopResult>(resolve => { finish = resolve; });
    f.desktop.handler = () => running;
    await f.send('first');
    await eventually(() => f.desktop.calls.length === 1);
    f.db.setConversationGeneration(sessionKey(route), 2, { model: 'Fast', thinkingLevel: 'low' });
    await f.send('/sw 1');
    await f.send('/model');
    await f.send('/model 2 1');
    await f.send('second');
    assert.equal(f.desktop.calls.length, 1);
    assert.deepEqual(f.desktop.calls[0].options.generation, { model: 'Power', thinkingLevel: 'extra' });
    f.desktop.handler = undefined;
    finish({ status: 'completed', text: 'first answer' });
    await f.idle();
    assert.equal(f.desktop.calls.length, 2);
    assert.equal(f.desktop.calls[1].saved?.conversationKey, f.first.conversationKey);
    assert.deepEqual(f.desktop.calls[1].options.generation, { model: 'Power', thinkingLevel: 'high' });
    assert.deepEqual(f.db.listConversationGenerations().find(row => row.number === 2)?.generation, { model: 'Fast', thinkingLevel: 'low' });
});
test('model settings preserve global inheritance, account boundaries and explicit desktop mode across restart', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'agy-model-test-')), file = join(root, 'store.sqlite');
    let db = new Store(file);
    t.after(async () => { db.close(); assert.equal(dirname(root), resolve(tmpdir())); assert.ok(basename(root).startsWith('agy-model-test-')); await rm(root, { recursive: true, force: true }); });
    const other = { ...route, selfId: '54321' };
    for (const r of [route, other]) {
        db.ensureSession(r);
        db.bindSession(r, binding('First'));
    }
    assert.deepEqual(db.effectiveGeneration(db.getSession(sessionKey(route)), { model: 'Global' }), { model: 'Global' });
    db.setConversationGeneration(sessionKey(route), 1, {});
    db.close();
    db = new Store(file);
    assert.deepEqual(db.effectiveGeneration(db.getSession(sessionKey(route)), { model: 'Global' }), {});
    assert.deepEqual(db.effectiveGeneration(db.getSession(sessionKey(other)), { model: 'Global' }), { model: 'Global' });
    assert.deepEqual(db.effectiveGeneration(db.getSession(sessionKey(route)), { model: 'Global' }, true), { model: 'Global' });
    assert.throws(() => db.setConversationGeneration(sessionKey(route), 2, { model: 'Fast' }), /不存在/);
    assert.throws(() => db.setConversationGeneration(sessionKey(route), 1, { thinkingLevel: 'low' }), /必须同时选择模型/);
    db.setConversationGeneration(sessionKey(route), 1, null);
    assert.equal(db.listConversationGenerations().length, 0);
    assert.equal(switchSessionNumber('/sw 2'), 2);
    assert.equal(modelCommand('/model 2 0'), undefined);
});
test('generation overrides survive proven missing-conversation recovery', async (t) => {
    const f = fixture();
    t.after(() => f.close());
    f.db.setConversationGeneration(sessionKey(route), 2, { model: 'Power', thinkingLevel: 'high' });
    const replacement = binding('Recovered');
    f.db.recoverMissingSessionBinding(route, replacement, f.second);
    assert.deepEqual(f.db.effectiveGeneration(f.db.getSession(sessionKey(route)), {}), { model: 'Power', thinkingLevel: 'high' });
});
