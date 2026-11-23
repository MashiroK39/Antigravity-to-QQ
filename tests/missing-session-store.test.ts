import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Store, sessionKey } from '../src/store.js';
import type { DesktopBinding, Route } from '../src/types.js';

const privateRoute: Route = { selfId: '12345', kind: 'private', userId: '67890' };
const groupRoute: Route = { ...privateRoute, kind: 'group', groupId: '55555' };
const binding = (): DesktopBinding => ({ endpoint: 'http://127.0.0.1:9222', targetId: 'window', targetTitle: 'Window', conversationKey: 'id:' + randomUUID(), conversationTitle: 'Conversation ' + randomUUID() });

async function fixture() {
  const prefix = 'agy-missing-session-', directory = await mkdtemp(join(tmpdir(), prefix)), path = join(directory, 'bridge.sqlite');
  let store = new Store(path);
  return { get store() { return store; }, reopen() { store.close(); store = new Store(path); }, async close() {
    store.close(); assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  } };
}

test('recreating a deleted private dialogue carries its override to the replacement UUID only',async()=>{
  const f=await fixture();
  try{
    const first=binding(),old=binding(),replacement=binding(),key=sessionKey(privateRoute);
    f.store.bindSession(privateRoute,first);f.store.replaceSessionBinding(privateRoute,old,first);
    const profile=f.store.createPersona('For this dialogue','Keep this role');
    f.store.setConversationPersona(key,2,profile.id);
    f.store.recoverMissingSessionBinding(privateRoute,replacement,old);f.reopen();
    assert.deepEqual(f.store.listConversationPersonas(),[{sessionKey:key,number:3,personaId:profile.id}]);
    assert.throws(()=>f.store.setConversationPersona(key,2,''),/已删除/);
    f.store.setConversationPersona(key,3,null);f.store.deletePersona(profile.id);
  }finally{await f.close();}
});

test('confirmed-missing recovery replaces private and group bindings while preserving the latest persona, identity and creation time', async () => {
  const f = await fixture();
  try {
    const oldPersona = f.store.createPersona('Before detection', 'Old content'), newPersona = f.store.createPersona('Changed during detection', 'New content');
    const unrelated = { ...privateRoute, selfId: '54321' }, unrelatedBinding = binding(); f.store.bindSession(unrelated, unrelatedBinding);
    for (const route of [privateRoute, groupRoute]) {
      const old = binding(), fresh = binding(); f.store.bindSession(route, old); f.store.setSessionPersona(sessionKey(route), oldPersona.id);
      const before = f.store.getSession(sessionKey(route))!;
      f.store.setSessionPersona(before.key, newPersona.id);
      f.store.recoverMissingSessionBinding(route, fresh, before.binding!);
      const after = f.store.getSession(before.key)!;
      assert.deepEqual(after.binding, fresh); assert.equal(after.personaId, newPersona.id);
      assert.equal(after.key, before.key); assert.equal(after.selfId, before.selfId); assert.equal(after.kind, before.kind); assert.equal(after.peerId, before.peerId); assert.equal(after.createdAt, before.createdAt);
      assert.ok(after.updatedAt >= before.updatedAt);
      if (route.kind === 'group') assert.deepEqual(f.store.ensureSession({ ...route, userId: '99999' }).binding, fresh, 'Other members of the same group share its recovered conversation');
    }
    assert.deepEqual(f.store.ensureSession(unrelated).binding, unrelatedBinding); assert.equal(f.store.listSessions().length, 3); assert.deepEqual(f.store.list(), []);
  } finally { await f.close(); }
});

test('recovery requires a valid explicit old binding and never creates missing sessions or fills previously unbound sessions', async () => {
  const f = await fixture();
  try {
    const old = binding(), fresh = binding(); f.store.bindSession(privateRoute, old);
    const before = f.store.getSession(sessionKey(privateRoute))!;
    for (const expected of [undefined, null, '', {}, { ...old, conversationKey: '' }, { ...old, conversationKey: 'id:invalid' }]) {
      assert.throws(() => f.store.recoverMissingSessionBinding(privateRoute, fresh, expected as DesktopBinding), /明确且有效的原会话绑定/);
      assert.deepEqual(f.store.getSession(before.key), before);
    }
    const absent = { ...privateRoute, userId: '67891' }, unbound = { ...privateRoute, userId: '67892' };
    assert.throws(() => f.store.recoverMissingSessionBinding(absent, fresh, old), /绑定已发生变化/); assert.equal(f.store.getSession(sessionKey(absent)), undefined);
    const blank = f.store.ensureSession(unbound);
    assert.throws(() => f.store.recoverMissingSessionBinding(unbound, fresh, old), /绑定已发生变化/); assert.deepEqual(f.store.getSession(blank.key), blank);
    assert.throws(() => f.store.recoverMissingSessionBinding(privateRoute, { ...fresh, conversationKey: 'home:temporary' }, old), /有效 UUID/);
    assert.deepEqual(f.store.getSession(before.key), before);
  } finally { await f.close(); }
});

test('recovery rejects the old UUID and another QQ source UUID, including alternate casing, without loosening explicit new-session or ordinary-bind rules', async () => {
  const f = await fixture();
  try {
    const old = binding(), used = binding(), fresh = binding(); f.store.bindSession(groupRoute, old); f.store.bindSession(privateRoute, used);
    f.store.setSessionPersona(sessionKey(groupRoute), ''); const before = f.store.getSession(sessionKey(groupRoute))!;
    for (const candidate of [old, { ...old, endpoint: 'http://127.0.0.1:9223' }, { ...old, conversationKey: old.conversationKey.toUpperCase() }])
      assert.throws(() => f.store.recoverMissingSessionBinding(groupRoute, candidate, old), /原会话/);
    for (const candidate of [used, { ...used, conversationKey: used.conversationKey.toUpperCase() }])
      assert.throws(() => f.store.recoverMissingSessionBinding(groupRoute, candidate, old), /另一个 QQ 来源|串线/);
    assert.deepEqual(f.store.getSession(before.key), before);
    assert.throws(() => f.store.replaceSessionBinding(groupRoute, fresh, old), /仅私聊/);
    assert.throws(() => f.store.bindSession(groupRoute, fresh), /拒绝覆盖/);
    f.store.recoverMissingSessionBinding(groupRoute, fresh, old); assert.equal(f.store.getSession(before.key)?.personaId, '');
    const firstPrivate = { ...privateRoute, userId: '67891' }; f.store.ensureSession(firstPrivate);
    f.store.setSessionPersona(sessionKey(firstPrivate), '');
    const firstBinding = binding(); f.store.replaceSessionBinding(firstPrivate, firstBinding, undefined);
    assert.deepEqual(f.store.getSession(sessionKey(firstPrivate))?.binding, firstBinding, 'An explicitly requested private first session still supports an undefined previous binding');
  } finally { await f.close(); }
});

test('CAS rejects a binding or metadata replacement made after the missing-conversation snapshot', async () => {
  const f = await fixture();
  try {
    const old = binding(), winner = binding(), staleAttempt = binding(); f.store.bindSession(groupRoute, old);
    f.store.recoverMissingSessionBinding(groupRoute, winner, old);
    const committed = f.store.getSession(sessionKey(groupRoute))!;
    assert.throws(() => f.store.recoverMissingSessionBinding(groupRoute, staleAttempt, old), /绑定已发生变化/);
    assert.deepEqual(f.store.getSession(committed.key), committed);
    const privateOld = binding(); f.store.bindSession(privateRoute, privateOld);
    f.store.bindSession(privateRoute, { ...privateOld, targetTitle: 'Updated target metadata', conversationTitle: 'Updated conversation metadata' });
    const edited = f.store.getSession(sessionKey(privateRoute))!;
    assert.throws(() => f.store.recoverMissingSessionBinding(privateRoute, binding(), privateOld), /绑定已发生变化/);
    assert.deepEqual(f.store.getSession(edited.key), edited);
  } finally { await f.close(); }
});

test('recovered private and group bindings persist across database reopen without changing persona choices, existing tasks or history', async () => {
  const f = await fixture();
  try {
    const profile = f.store.createPersona('Persisted selection', 'Persisted content');
    const originalPrivate = binding(), originalGroup = binding(), recoveredPrivate = binding(), recoveredGroup = binding();
    f.store.bindSession(privateRoute, originalPrivate); f.store.bindSession(groupRoute, originalGroup);
    f.store.setSessionPersona(sessionKey(privateRoute), profile.id); f.store.setSessionPersona(sessionKey(groupRoute), null);
    const task = f.store.enqueue({ ...privateRoute, messageId: 'historical', text: 'Historical prompt', segments: [] })!; f.store.update(task.id, 'completed', 'Historical result');
    const historical = f.store.get(task.id)!;
    f.store.recoverMissingSessionBinding(privateRoute, recoveredPrivate, originalPrivate); f.store.recoverMissingSessionBinding(groupRoute, recoveredGroup, originalGroup);
    const sessions = f.store.listSessions(); f.reopen();
    assert.deepEqual(f.store.listSessions(), sessions); assert.deepEqual(f.store.get(task.id), historical); assert.equal(f.store.list().length, 1);
    assert.equal(f.store.getSession(sessionKey(privateRoute))!.personaId, profile.id); assert.equal(f.store.getSession(sessionKey(groupRoute))!.personaId, null);
    assert.deepEqual(f.store.getPersona(profile.id), profile);
    assert.throws(() => f.store.recoverMissingSessionBinding(privateRoute, binding(), originalPrivate), /绑定已发生变化/);
    assert.deepEqual(f.store.getSession(sessionKey(privateRoute))!.binding, recoveredPrivate);
  } finally { await f.close(); }
});
