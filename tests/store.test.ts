import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Store, messageKey, taskMessageId, sessionKey } from '../src/store.js';
import type { DesktopImage, IncomingMessage } from '../src/types.js';

function message(id: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { selfId: '12345', kind: 'private', userId: '67890', messageId: id, text: `prompt ${id}`, segments: [], ...overrides };
}

test('the triggering QQ message ID survives restart and never comes from the quoted history or another route', t => {
  const directory=mkdtempSync(join(tmpdir(),'agy-reply-target-')),path=join(directory,'bridge.sqlite');
  let store=new Store(path);t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  const task=store.enqueue(message('-42',{kind:'group',groupId:'55555',replyToId:'19'}))!;
  store.close();store=new Store(path);
  const saved=store.get(task.id)!;
  assert.equal(saved.reply_to_id,'19');assert.equal(taskMessageId(saved),'-42');
  for(const route of [{...saved.route,selfId:'99999'},{...saved.route,groupId:'66666'},{...saved.route,userId:'88888'},{...saved.route,kind:'private' as const,groupId:undefined}])
    assert.equal(taskMessageId({...saved,route}),undefined);
  assert.equal(taskMessageId({...saved,source:'local'}),undefined);
  for(const id of ['0','-0','abc','42:99','42\n','1'.repeat(21)])
    assert.equal(taskMessageId({...saved,dedupe_key:messageKey(message(id,saved.route))}),undefined);
});

test('store deduplicates message identity while preserving account, sender and group boundaries', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const input = message('1');
  assert.equal(store.seen(messageKey(input)), false);
  assert.equal(store.seen(messageKey(input)), true);
  const first = store.enqueue(input)!;
  assert.equal(first.status, 'queued');
  assert.equal(first.prompt, 'prompt 1');
  assert.equal(store.enqueue({ ...input, text: 'duplicate changed text' }), undefined);
  const distinct = [
    message('1', { selfId: '22222' }),
    message('1', { userId: '33333' }),
    message('1', { kind: 'group', groupId: '44444' }),
    message('1', { kind: 'group', groupId: '55555' }),
  ];
  assert.equal(new Set([input, ...distinct].map(messageKey)).size, 5);
  for (const candidate of distinct) assert.ok(store.enqueue(candidate));
  assert.equal(store.list().length, 5);
  assert.deepEqual(store.get(first.id)?.route, { selfId: '12345', kind: 'private', userId: '67890' });
});

test('private debounce persists the sliding deadline and replay keys, respecting session, quote and size boundaries', t => {
  const directory=mkdtempSync(join(tmpdir(),'agy-private-batch-')), path=join(directory,'tasks.sqlite');
  let store=new Store(path);
  t.after(()=>{ store.close(); rmSync(directory,{recursive:true,force:true}); });
  const add=(id:string,at:number,props:Partial<IncomingMessage>={})=>store.enqueuePrivate(message(id,props),'message',2000,at);
  const first=add('1',1000)!;
  add('2',2700);
  store.close(); store=new Store(path); store.recover();
  assert.equal(store.nextMergeDeadline(),4700);
  assert.equal(add('2',4500),undefined);
  assert.equal(store.nextMergeDeadline(),4700,'replay must not extend the window');
  const other=add('2',2000,{selfId:'88888'})!;
  assert.equal(store.next(4100)?.id,other.id,'independent ready chat can run first');
  store.update(other.id,'completed');
  assert.equal(store.next(4699),undefined);
  assert.equal(store.next(4700)?.id,first.id);
  assert.equal(store.get(first.id)?.prompt,'prompt 1\nprompt 2');
  // An expired task still in the queue must not absorb a late message.
  const next=add('3',4700)!;
  const quote=add('quoted',4701,{replyToId:'-10'})!;
  const after=add('4',4702)!;
  assert.equal(store.get(quote.id)?.reply_to_id,'-10');
  assert.equal(store.get(next.id)?.prompt,'prompt 3');
  assert.equal(store.get(after.id)?.prompt,'prompt 4');
  const full=add('long',4703,{text:'x'.repeat(20_000)})!;
  assert.equal(store.get(full.id)?.prompt.length,20_000);
  const imgs=add('5',4704,{images:['a','b','c','d'].map(file=>({file}))})!;
  const fifth=add('6',4705,{images:[{file:'e'}]})!;
  assert.equal(store.get(imgs.id)?.input_images.length,4);
  assert.deepEqual(store.get(fifth.id)?.input_images,[{file:'e'}]);
  const switched=store.enqueuePrivate(message('switch',{text:'/switch 1'}),'switch_session',2000,4706)!;
  const following=add('after-switch',4707)!;
  assert.equal(switched.operation,'switch_session');
  assert.notEqual(following.id,fifth.id);
  assert.equal(store.get(fifth.id)?.prompt.includes('after-switch'),false);
  store.closePrivateWindows();
  assert.equal(store.nextMergeDeadline(),null);
  assert.equal(store.enqueuePrivate(message('2'),'message',0,4800),undefined,'replay still ignored after switching off');
});

test('queued messages retain arrival order when enqueued in the same millisecond', t => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tasks = Array.from({ length: 12 }, (_, index) => store.enqueue(message(String(index)))!);
  const actual: string[] = [];
  for (const _task of tasks) {
    const next = store.next()!;
    actual.push(next.id);
    store.update(next.id, 'completed');
  }
  assert.deepEqual(actual, tasks.map(task => task.id));
});

test('delivery reservation is persistent and never implicitly retries sent or ambiguous parts', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const task = store.enqueue(message('1'))!;
  const first = store.beginDelivery(task.id, 0, 'first')!;
  assert.ok(first);
  assert.equal(store.beginDelivery(task.id, 0, 'duplicate'), undefined);
  store.deliveryDone(first, '88888');
  assert.equal(store.beginDelivery(task.id, 0, 'retry after success'), undefined);
  const second = store.beginDelivery(task.id, 1, 'second')!;
  store.deliveryFailed(second, 'timeout; delivery is unknown');
  assert.equal(store.beginDelivery(task.id, 1, 'retry after timeout'), undefined);
  assert.deepEqual(store.deliveries(task.id).map(row => ({ ...(row as object) })), [
    { part: 0, status: 'sent', message_id: '88888', error: null },
    { part: 1, status: 'uncertain', message_id: null, error: 'timeout; delivery is unknown' },
  ]);
});

test('restart recovery persists dedupe and holds in-flight tasks and sends for review', t => {
  const tempRoot = resolve(tmpdir());
  const directory = mkdtempSync(join(tempRoot, 'agy-qq-store-test-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(() => {
    store.close();
    const target = resolve(directory);
    assert.equal(dirname(target), tempRoot);
    assert.ok(target.startsWith(join(tempRoot, 'agy-qq-store-test-')));
    rmSync(target, { recursive: true, force: true });
  });
  const running = store.enqueue(message('1'))!;
  const waiting = store.enqueue(message('2'))!;
  const queued = store.enqueue(message('3'))!;
  const completed = store.enqueue(message('4'))!;
  const binding={endpoint:'http://127.0.0.1:9222',targetId:'target',targetTitle:'Antigravity',conversationKey:'id:private',conversationTitle:'QQ 私聊'};
  store.bindSession(message('4'),binding);
  const group=message('sampled-out',{kind:'group',groupId:'55555'});
  let decisions=0;
  assert.equal(store.enqueueGroup(group,()=>{decisions++;return false}),undefined);
  store.recordGroupReply(group,123456);
  store.update(running.id, 'running');
  store.update(waiting.id, 'waiting');
  store.update(completed.id, 'completed', 'answer');
  store.seen(messageKey(message('1')));
  const sent = store.beginDelivery(completed.id, 0, 'answer')!;
  store.deliveryDone(sent, '123');
  store.beginDelivery(completed.id, 1, 'unfinished send');
  store.close();
  store = new Store(path);
  assert.deepEqual(store.getSession(sessionKey(message('4')))?.binding,binding);
  assert.equal(store.enqueueGroup(group,()=>{decisions++;return true}),undefined);
  assert.equal(decisions,1);
  store.enqueueGroup({...group,messageId:'after-restart'},state=>{assert.equal(state.lastReplyAt,123456);return false});
  assert.equal(store.recover(), 2);
  assert.equal(store.recover(), 0);
  assert.equal(store.get(running.id)?.status, 'uncertain');
  assert.equal(store.get(waiting.id)?.status, 'uncertain');
  assert.equal(store.get(queued.id)?.status, 'queued');
  assert.equal(store.get(completed.id)?.status, 'completed');
  assert.equal(store.seen(messageKey(message('1'))), true);
  assert.equal(store.enqueue(message('1')), undefined);
  assert.deepEqual(new Set(store.blockers().map(task => task.id)), new Set([running.id, waiting.id]));
  const deliveries = store.deliveries(completed.id) as Array<{ status: string }>;
  assert.deepEqual(deliveries.map(item => item.status), ['sent', 'uncertain']);
  assert.equal(store.beginDelivery(completed.id, 1, 'unsafe retry'), undefined);
});

test('session identity separates private users, group numbers and bot accounts and rejects binding collisions',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const privateMessage=message('1');
  const groupMessage=message('2',{kind:'group',groupId:'67890'});
  assert.notEqual(sessionKey(privateMessage),sessionKey(groupMessage));
  assert.equal(sessionKey(groupMessage),sessionKey({...groupMessage,userId:'22222'}));
  assert.notEqual(sessionKey(privateMessage),sessionKey({...privateMessage,selfId:'54321'}));
  const binding={endpoint:'http://127.0.0.1:9222',targetId:'target',targetTitle:'Antigravity',conversationKey:'id:private',conversationTitle:'QQ 私聊'};
  store.bindSession(privateMessage,binding);
  assert.throws(()=>store.bindSession(groupMessage,binding),/串线/);
  store.bindSession(groupMessage,{...binding,conversationKey:'id:group'});
  assert.equal(store.listSessions().length,2);
  assert.throws(()=>store.bindSession(privateMessage,{...binding,conversationKey:'id:other'}),/拒绝覆盖/);
});

test('group decision transaction rolls back an interrupted acceptance and does not consume the message',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const incoming=message('1',{kind:'group',groupId:'55555'});
  assert.throws(()=>store.enqueueGroup(incoming,()=>{throw new Error('interrupted')}));
  assert.ok(store.enqueueGroup(incoming,()=>true));
  assert.equal(store.enqueueGroup(incoming,()=>{throw new Error('must not redraw')}),undefined);
  assert.equal(store.list().length,1);
});

test('old task and delivery schemas migrate to empty image arrays while preserving existing messages and receipts', t => {
  const temporary = resolve(tmpdir());
  const directory = mkdtempSync(join(temporary, 'agy-qq-store-migration-'));
  const path = join(directory, 'state.sqlite');
  let store: Store | undefined;
  t.after(() => {
    store?.close();
    assert.equal(dirname(resolve(directory)), temporary);
    assert.ok(directory.startsWith(join(temporary, 'agy-qq-store-migration-')));
    rmSync(directory, { recursive: true, force: true });
  });
  const legacy = new DatabaseSync(path);
  const input = message('legacy');
  try {
    legacy.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, source TEXT NOT NULL,
      route TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
      result TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ); CREATE TABLE deliveries (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL,
      status TEXT NOT NULL, message_id TEXT, error TEXT, UNIQUE(task_id,part)
    );`);
    legacy.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?)').run('legacy-task', messageKey(input), 'qq', JSON.stringify({ selfId: input.selfId, kind: input.kind, userId: input.userId }), input.text, 'completed', 'old answer', null, 1, 2);
    legacy.prepare('INSERT INTO deliveries VALUES (?,?,?,?,?,?,?)').run('legacy-delivery', 'legacy-task', 0, 'old answer', 'sent', 'old-qq-message', null);
  } finally { legacy.close(); }
  store = new Store(path);
  const restored = store.get('legacy-task')!;
  assert.equal(restored.prompt, input.text);
  assert.equal(restored.result, 'old answer');
  assert.equal(restored.session_key, sessionKey(input));
  assert.deepEqual(restored.input_images, []);
  assert.deepEqual(restored.attachments, []);
  assert.deepEqual(restored.result_images, []);
  assert.equal(restored.media_cleaned_at, null);
  assert.deepEqual(store.mediaCleanupCandidates(2, []).map(task => task.id), ['legacy-task']);
  assert.deepEqual(store.deliveries('legacy-task'), [{ part: 0, status: 'sent', message_id: 'old-qq-message', error: null }]);
  const newTask = store.enqueue(message('after-migration', { images: [{ file: 'new.png' }] }))!;
  const output: DesktopImage = { path: join(directory, 'new.png'), name: 'new.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: 123 };
  assert.deepEqual(newTask.input_images, [{ file: 'new.png' }]);
  assert.equal(newTask.media_cleaned_at, null);
  assert.ok(store.beginImageDelivery(newTask.id, 0, output), 'The migrated delivery table must accept images');
});

test('incoming images, prepared attachments and generated-image metadata retain their order after reopening', t => {
  const temporary = resolve(tmpdir());
  const directory = mkdtempSync(join(temporary, 'agy-qq-store-images-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(() => {
    store.close();
    assert.equal(dirname(resolve(directory)), temporary);
    assert.ok(directory.startsWith(join(temporary, 'agy-qq-store-images-')));
    rmSync(directory, { recursive: true, force: true });
  });
  const input = message('images', { images: [
    { file: 'second.png', url: 'https://example.invalid/image', summary: '第二张先发' },
    { file: 'first.png' },
  ] });
  const task = store.enqueue(input)!;
  const attachments: DesktopImage[] = [
    { path: join(directory, 'incoming-2.png'), name: 'incoming-2.png', mimeType: 'image/png', sha256: '2'.repeat(64), size: 222 },
    { path: join(directory, 'incoming-1.jpg'), name: 'incoming-1.jpg', mimeType: 'image/jpeg', sha256: '1'.repeat(64), size: 111 },
  ];
  const outputs: DesktopImage[] = [{ path: join(directory, 'result.webp'), name: 'result.webp', mimeType: 'image/webp', sha256: '3'.repeat(64), size: 333 }];
  store.setAttachments(task.id, attachments);
  store.setResultImages(task.id, outputs);
  store.setSubmittedPrompt(task.id, 'prompt with task-specific generated directory');
  store.update(task.id, 'completed', 'result');
  store.close(); store = new Store(path);
  const restored = store.get(task.id)!;
  assert.deepEqual(restored.input_images, input.images);
  assert.deepEqual(restored.attachments, attachments);
  assert.deepEqual(restored.result_images, outputs);
  assert.equal(restored.submitted_prompt, 'prompt with task-specific generated directory');
  assert.equal(store.enqueue({ ...input, images: [{ file: 'changed-on-replay.png' }] }), undefined);
  assert.deepEqual(store.get(task.id)?.input_images, input.images, 'Replay must not overwrite the original image batch');
  const receipt = store.beginImageDelivery(task.id, 0, outputs[0])!;
  store.deliveryDone(receipt, 'image-receipt');
  const beforeCleanup = store.get(task.id)!;
  const deliveryBeforeCleanup = store.deliveries(task.id);
  const cleanedAt = Date.now();
  assert.equal(store.markMediaCleaned(task.id, cleanedAt), true);
  assert.equal(store.markMediaCleaned(task.id, cleanedAt + 100), false, 'A cleanup marker is written only once');
  store.close(); store = new Store(path);
  assert.deepEqual(store.get(task.id), { ...beforeCleanup, media_cleaned_at: cleanedAt });
  assert.deepEqual(store.deliveries(task.id), deliveryBeforeCleanup);
  assert.equal(store.enqueue(input), undefined, 'Cleaning media must retain inbound deduplication');
  assert.equal(store.beginImageDelivery(task.id, 0, outputs[0]), undefined, 'Cleaning media must retain delivery reservations');
  assert.equal(store.mediaCleanupCandidates(null, []).length, 0);
});

test('media cleanup includes only terminal tasks and protects excluded IDs and every sending or uncertain delivery', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = new Store(':memory:'); t.after(() => store.close());
  const ids = new Map<string, string>();
  for (const status of ['queued', 'running', 'waiting', 'uncertain', 'completed', 'failed', 'cancelled'] as const) {
    const task = store.enqueue(message(status))!;
    store.update(task.id, status); ids.set(status, task.id);
  }
  const completed = ids.get('completed')!, failed = ids.get('failed')!, cancelled = ids.get('cancelled')!;
  const sent = store.beginDelivery(completed, 0, 'sent text')!; store.deliveryDone(sent, '123');
  const ambiguous = store.beginDelivery(failed, 0, 'ambiguous text')!; store.deliveryFailed(ambiguous, 'timeout');
  const image: DesktopImage = { path: '/unused/test.png', name: 'test.png', mimeType: 'image/png', size: 10, sha256: 'a'.repeat(64) };
  const sending = store.beginImageDelivery(cancelled, 0, image)!;
  assert.deepEqual(store.mediaCleanupCandidates(null, []).map(task => task.id), [completed]);
  assert.deepEqual(store.mediaCleanupCandidates(null, [completed, 'nonexistent']).map(task => task.id), []);
  assert.equal(store.mediaCleanupCandidates(999, []).length, 0);
  assert.equal(store.mediaCleanupCandidates(1000, []).length, 1, 'Cutoff includes exactly equal task age');
  for (const id of [...ids.values()].filter(id => id !== completed)) assert.equal(store.markMediaCleaned(id, 2000), false);
  assert.equal(store.markMediaCleaned('missing-task', 2000), false);
  store.deliveryDone(sending, 'image-id');
  assert.deepEqual(new Set(store.mediaCleanupCandidates(1000, []).map(task => task.id)), new Set([completed, cancelled]));
  now = 2000;
  store.update(cancelled, 'cancelled');
  assert.deepEqual(store.mediaCleanupCandidates(1000, []).map(task => task.id), [completed], 'A later manual status update conservatively restarts retention age');
  assert.equal(store.markMediaCleaned(completed, 2500), true);
  assert.equal(store.get(completed)?.updated_at, 1000, 'The cleanup marker must not change retention age');
});

test('media cleanup rechecks status and delivery safety after candidates were selected', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const first = store.enqueue(message('change-status'))!, second = store.enqueue(message('new-delivery'))!;
  for (const task of [first, second]) store.update(task.id, 'completed');
  assert.equal(store.mediaCleanupCandidates(null, []).length, 2);
  store.update(first.id, 'running');
  assert.equal(store.markMediaCleaned(first.id, 1000), false);
  const delivery = store.beginDelivery(second.id, 0, 'not yet acknowledged')!;
  assert.equal(store.markMediaCleaned(second.id, 1000), false);
  store.deliveryFailed(delivery, 'unknown result');
  assert.equal(store.markMediaCleaned(second.id, 1000), false);
  assert.equal(store.get(second.id)?.media_cleaned_at, null);
  assert.throws(() => store.mediaCleanupCandidates(NaN, []), /截止时间/);
  assert.throws(() => store.markMediaCleaned(second.id, NaN), /清理时间/);
});

test('media cleanup queries all tasks beyond the UI limit, sorted by updated time then stable ID', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = new Store(':memory:'); t.after(() => store.close());
  const tasks = Array.from({ length: 84 }, (_, index) => {
    now = 1000 + index % 4;
    const task = store.enqueue(message(`old-${index}`))!;
    store.update(task.id, 'completed');
    return store.get(task.id)!;
  });
  assert.equal(store.list().length, 50);
  assert.equal(store.mediaCleanupCandidates(null, []).length, 84);
  const excluded = tasks[1].id, cleaned = tasks[0].id;
  assert.equal(store.markMediaCleaned(cleaned, 9000), true);
  const expected = tasks.filter(task => task.id !== excluded && task.id !== cleaned && task.updated_at <= 1002)
    .sort((a, b) => a.updated_at - b.updated_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const actual = store.mediaCleanupCandidates(1002, [excluded]);
  assert(actual.length > 50);
  assert.deepEqual(actual.map(task => task.id), expected.map(task => task.id));
  assert.deepEqual(store.mediaCleanupCandidates(1002, [excluded]).map(task => task.id), expected.map(task => task.id));
});

test('image delivery recovery preserves sent and uncertain reservations and never permits implicit replay', t => {
  const temporary = resolve(tmpdir());
  const directory = mkdtempSync(join(temporary, 'agy-qq-store-image-delivery-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(() => {
    store.close();
    assert.equal(dirname(resolve(directory)), temporary);
    assert.ok(directory.startsWith(join(temporary, 'agy-qq-store-image-delivery-')));
    rmSync(directory, { recursive: true, force: true });
  });
  const input = message('delivery');
  const task = store.enqueue(input)!;
  const outputs: DesktopImage[] = [1, 2, 3].map(index => ({ path: join(directory, `${index}.png`), name: `${index}.png`, mimeType: 'image/png', sha256: String(index).repeat(64), size: index * 100 }));
  store.setResultImages(task.id, outputs);
  store.update(task.id, 'completed', 'answer');
  const text = store.beginDelivery(task.id, 0, 'answer')!;
  store.deliveryDone(text, 'text-id');
  const sent = store.beginImageDelivery(task.id, 1, outputs[0])!;
  store.deliveryDone(sent, 'image-id');
  store.beginImageDelivery(task.id, 2, outputs[1]);
  const timedOut = store.beginImageDelivery(task.id, 3, outputs[2])!;
  store.deliveryFailed(timedOut, 'timeout; delivery is unknown');
  store.close(); store = new Store(path);
  assert.equal(store.recover(), 0, 'Completed generation is not resubmitted merely because delivery was interrupted');
  const deliveries = store.deliveries(task.id) as { part: number; status: string; kind?: string; image?: object }[];
  assert.deepEqual(deliveries.map(row => row.status), ['sent', 'sent', 'uncertain', 'uncertain']);
  assert.deepEqual(deliveries.slice(1).map(row => row.kind), ['image', 'image', 'image']);
  assert.deepEqual(deliveries[2].image, { name: '2.png', mimeType: 'image/png', sha256: '2'.repeat(64), size: 200 });
  for (let index = 0; index < outputs.length; index++) assert.equal(store.beginImageDelivery(task.id, index + 1, outputs[index]), undefined);
  assert.equal(store.beginDelivery(task.id, 2, 'replace uncertain image with text'), undefined);
  assert.equal(store.enqueue(input), undefined);
  assert.equal(store.next(), undefined);
  assert.deepEqual(store.get(task.id)?.result_images, outputs);
});
