import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Store, sessionKey } from '../src/store.js';
import type { DesktopBinding, Route } from '../src/types.js';

const missing = '11111111-1111-1111-1111-111111111111';
const route: Route = { selfId: '12345', kind: 'private', userId: '67890' };
const binding: DesktopBinding = { endpoint: 'http://127.0.0.1:9222', targetId: 'window', targetTitle: 'Window', conversationKey: 'id:original-conversation', conversationTitle: 'Original conversation' };

test('older databases migrate existing sessions to global persona without changing their binding, route key or timestamps', async () => {
  const prefix = 'agy-personas-migration-', directory = await mkdtemp(join(tmpdir(), prefix)), path = join(directory, 'store.sqlite');
  let store: Store | undefined;
  try {
    const old = new DatabaseSync(path);
    old.exec('CREATE TABLE sessions (key TEXT PRIMARY KEY,self_id TEXT NOT NULL,kind TEXT NOT NULL,peer_id TEXT NOT NULL,binding TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)');
    old.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)').run(sessionKey(route), route.selfId, route.kind, route.userId, JSON.stringify(binding), 100, 200); old.close();
    store = new Store(path);
    assert.deepEqual(store.getSession(sessionKey(route)), { key: sessionKey(route), selfId: route.selfId, kind: route.kind, peerId: route.userId, binding, personaId: null, createdAt: 100, updatedAt: 200 });
    assert.deepEqual(store.listPersonas(), []);
    const profile = store.createPersona('Saved persona', 'Saved content');
    const selected = store.setSessionPersona(sessionKey(route), profile.id);
    assert.deepEqual(selected.binding, binding); assert.equal(selected.key, sessionKey(route)); assert.equal(selected.createdAt, 100);
    store.close(); store = new Store(path);
    assert.deepEqual(store.getPersona(profile.id), profile); assert.equal(store.getSession(sessionKey(route))?.personaId, profile.id);
    assert.deepEqual(store.ensureSession(route).binding, binding); assert.equal(store.ensureSession(route).personaId, profile.id);
  } finally {
    store?.close(); assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('persona CRUD trims values, preserves IDs and creation times, enforces ASCII-insensitive names and rolls back invalid updates', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const first = store.createPersona('  Helpful  ', '  First content\nSecond line  ');
  assert.match(first.id, /^[a-f0-9-]{36}$/); assert.equal(first.name, 'Helpful'); assert.equal(first.content, 'First content\nSecond line');
  assert.equal(first.createdAt, 1000); assert.equal(first.updatedAt, 1000);
  assert.throws(() => store.createPersona('hELPFUL', 'Duplicate'), /名称已存在/);
  const second = store.createPersona('Other', 'Other content'); now = 2000;
  assert.throws(() => store.updatePersona(second.id, 'HELPFUL', 'Should not be saved'), /名称已存在/);
  assert.deepEqual(store.getPersona(second.id), second);
  const changed = store.updatePersona(first.id, ' HELPFUL ', ' Updated ');
  assert.deepEqual(changed, { ...first, name: 'HELPFUL', content: 'Updated', updatedAt: 2000 });
  assert.equal(store.listPersonas().length, 2);
  assert.equal(store.getPersona(missing), undefined);
  assert.throws(() => store.updatePersona(missing, 'Missing', 'Content'), /人设不存在/);
  assert.throws(() => store.deletePersona(missing), /人设不存在/);
  assert.equal(store.deletePersona(second.id), undefined); assert.equal(store.getPersona(second.id), undefined);
  assert.throws(() => store.deletePersona(second.id), /人设不存在/);
});

test('persona validation rejects empty content, oversized values, control characters and invalid reference types', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const first = store.createPersona('x'.repeat(60), '文'.repeat(20000));
  for (const name of ['', '  ', 'x'.repeat(61), '\nName', 'Name\t', 'Name\u0000', 'Name\u200b', 123, null, {}]) {
    assert.throws(() => store.createPersona(name, 'Content'), /人设名称/);
    assert.throws(() => store.updatePersona(first.id, name, 'Changed'), /人设名称/);
  }
  for (const content of ['', ' \n ', 'x'.repeat(20001), false, null, {}]) {
    assert.throws(() => store.createPersona('Name', content), /人设/);
    assert.throws(() => store.updatePersona(first.id, 'Changed', content), /人设/);
  }
  for (const id of ['', 'not-a-uuid', '../profile', undefined, 123]) {
    assert.throws(() => store.getPersona(id as string), /人设 ID/);
    assert.throws(() => store.updatePersona(id as string, 'Name', 'Content'), /人设 ID/);
    assert.throws(() => store.deletePersona(id as string), /人设 ID/);
  }
  assert.deepEqual(store.listPersonas(), [first]);
});

test('one hundred profiles is an atomic capacity limit while editing and releasing an entry still work', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const profiles = Array.from({ length: 100 }, (_, i) => store.createPersona('Persona ' + i, 'Content ' + i));
  assert.throws(() => store.createPersona('Overflow', 'Content'), /最多保存 100 条/); assert.equal(store.listPersonas().length, 100);
  assert.equal(store.updatePersona(profiles[0].id, 'Edited at capacity', 'New content').id, profiles[0].id);
  store.deletePersona(profiles[1].id); assert.ok(store.createPersona('Available again', 'Content'));
  assert.equal(store.listPersonas().length, 100);
});

test('session persona selection is isolated by account and private/group key, preserves bindings and prevents deleting any referenced profile', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const first = store.createPersona('First', 'First content'), second = store.createPersona('Second', 'Second content');
  const routes: Route[] = [route, { ...route, selfId: '54321' }, { ...route, kind: 'group', groupId: route.userId }, { ...route, kind: 'group', groupId: '99999' }];
  const originals = routes.map((item, index) => {
    store.bindSession(item, { ...binding, conversationKey: 'id:original-' + index }); return store.getSession(sessionKey(item))!;
  });
  for (const session of originals) assert.equal(session.personaId, null);
  store.setSessionPersona(originals[0].key, first.id); store.setSessionPersona(originals[1].key, second.id); store.setSessionPersona(originals[2].key, first.id);
  assert.equal(store.ensureSession({ ...routes[2], userId: '11111' }).personaId, first.id, 'Group members must share the group selection');
  assert.equal(store.getSession(originals[3].key)?.personaId, null);
  assert.throws(() => store.deletePersona(first.id), /仍被会话使用/);
  store.setSessionPersona(originals[0].key, ''); assert.equal(store.getSession(originals[0].key)?.personaId, '');
  assert.throws(() => store.deletePersona(first.id), /仍被会话使用/);
  store.setSessionPersona(originals[2].key, null); store.deletePersona(first.id);
  assert.equal(store.getSession(originals[2].key)?.personaId, null); assert.equal(store.getSession(originals[1].key)?.personaId, second.id);
  for (const session of originals) {
    const current = store.getSession(session.key)!; assert.deepEqual(current.binding, session.binding); assert.equal(current.createdAt, session.createdAt); assert.equal(current.key, session.key);
  }
  assert.throws(() => store.setSessionPersona('not-an-existing-session', second.id), /会话不存在/);
  assert.throws(() => store.setSessionPersona(originals[0].key, missing), /人设不存在/);
  for (const id of [undefined, false, {}, 'invalid']) assert.throws(() => store.setSessionPersona(originals[0].key, id as string), /人设 ID/);
  assert.equal(store.getSession(originals[0].key)?.personaId, '', 'Rejected changes must preserve the explicit no-persona choice');
});
