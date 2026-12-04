import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { Config } from '../src/config.js';
import { Coordinator } from '../src/coordinator.js';
import type { DesktopBridge, RunOptions } from '../src/desktop.js';
import type { GetImage, MediaOperationOptions } from '../src/media.js';
import type { OneBotServer } from '../src/onebot.js';
import { Store } from '../src/store.js';
import type { DesktopBinding, DesktopImage, DesktopResult, IncomingImage, IncomingMessage, QuotedMessage, Route } from '../src/types.js';

function image(name: string, index = 1): DesktopImage {
  return { path: resolve('test-only-media', name), name, mimeType: 'image/png', sha256: index.toString(16).padStart(64, '0'), size: 100 + index };
}
type CacheCall = { taskId: string; route: Route; images: IncomingImage[]; getImage: GetImage; options: MediaOperationOptions };
class MockMedia {
  cacheCalls: CacheCall[] = [];
  created: { taskId: string; directory: string }[] = [];
  collected: { taskId: string; options: MediaOperationOptions }[] = [];
  outputImages: DesktopImage[] = [];
  readHandler = async (_image: DesktopImage): Promise<Buffer> => Buffer.alloc(0);
  async readStoredImage(image: DesktopImage) { return this.readHandler(image); }
  cacheHandler = async (call: CacheCall): Promise<DesktopImage[]> => {
    const images: DesktopImage[] = [];
    for (const [index, input] of call.images.entries()) {
      await call.getImage(call.route, input.file);
      images.push(image(input.file, index + 1));
    }
    return images;
  };
  async cacheIncoming(taskId: string, route: Route, images: IncomingImage[], getImage: GetImage, options: MediaOperationOptions = {}) {
    const call = { taskId, route, images, getImage, options };
    this.cacheCalls.push(call);
    return this.cacheHandler(call);
  }
  async createOutputDirectory(taskId: string) {
    const directory = resolve('test-only-media', taskId, 'generated');
    this.created.push({ taskId, directory });
    return directory;
  }
  async collectOutputs(taskId: string, options: MediaOperationOptions = {}) {
    this.collected.push({ taskId, options });
    return this.outputImages;
  }
}
class MockQQ extends EventEmitter {
  texts: { route: Route; text: string }[] = [];
  images: { route: Route; path: string }[] = [];
  fetched: { route: Route; file: string }[] = [];
  quoted: string[] = [];
  quoteHandler = async ():Promise<QuotedMessage> => ({senderId:'99999',text:'/new_session\n之前的图〔引用图 1〕',images:[{file:'quoted.png'}]});
  async getQuotedMessage(_route:Route,id:string) { this.quoted.push(id); return this.quoteHandler(); }
  sequence: string[] = [];
  getHandler = async (_route: Route, file: string) => ({ file: resolve('test-only-qq-cache', file) });
  imageHandler = async (_route: Route, _path: string) => `image-${this.images.length}`;
  async getImage(route: Route, file: string) { this.fetched.push({ route, file }); return this.getHandler(route, file); }
  async send(route: Route, text: string) { this.texts.push({ route, text }); this.sequence.push('text'); return `text-${this.texts.length}`; }
  async sendImage(route: Route, path: string) { this.images.push({ route, path }); this.sequence.push('image'); return this.imageHandler(route, path); }
}
type RunCall = { binding: DesktopBinding; prompt: string; options: RunOptions };
class MockDesktop {
  calls: RunCall[] = [];
  stops: DesktopBinding[] = [];
  handler = async (_call: RunCall): Promise<DesktopResult> => ({ status: 'completed', text: 'answer' });
  async runConversation(base: DesktopBinding, saved: DesktopBinding | undefined, label: string, prompt: string, options: RunOptions) {
    const binding = saved ?? { ...base, conversationKey: `id:images-${this.calls.length + 1}`, conversationTitle: label };
    const call = { binding, prompt, options };
    this.calls.push(call);
    await options.onBinding?.(binding);
    return this.handler(call);
  }
  async stop(binding: DesktopBinding) { this.stops.push(binding); }
}
function incoming(id: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { selfId: '12345', kind: 'private', userId: '67890', messageId: id, text: '看看这些图', segments: [], images: [{ file: 'first.png' }], ...overrides };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 1500;
  while (!predicate()) { if (Date.now() > deadline) assert.fail('Expected image workflow state was not reached'); await delay(2); }
}
function fixture() {
  const config: Config = {
    port: 18300, onebotPort: 18301, adminToken: 'fixture-admin', onebotToken: 'fixture-onebot',
    allowedUserIds: ['67890'], allowedGroupIds: ['55555'], enabled: true, replyOnReceipt: false,
    endpoints: ['http://127.0.0.1:9222'], timeoutMs: 10000,
    desktop: { endpoint: 'http://127.0.0.1:9222', targetId: 'fixture', targetTitle: 'Antigravity', conversationKey: 'id:base', conversationTitle: 'Base' },
    groupReply: { probability: 0, cooldownSeconds: 60 }, groupOverrides: {},
  };
  const store = new Store(':memory:'), qq = new MockQQ(), desktop = new MockDesktop(), media = new MockMedia();
  const coordinator = new Coordinator(config, store, qq as unknown as OneBotServer, desktop as unknown as DesktopBridge, { media, now: () => 100_000, random: () => 0.9 });
  return { config, store, qq, desktop, media, coordinator,
    idle: () => until(() => !coordinator.getStatus().activeTaskId && !store.next()),
    async close() { await coordinator.shutdown(); store.close(); },
  };
}

test('authorization and group lurking decisions happen before any image lookup or download', async t => {
  const f = fixture(); t.after(() => f.close());
  await f.coordinator.receive(incoming('denied-private', { userId: '99999' }));
  await f.coordinator.receive(incoming('denied-group', { kind: 'group', groupId: '44444', mentioned: true }));
  await f.coordinator.receive(incoming('lurk', { kind: 'group', groupId: '55555', userId: '99999', mentioned: false }));
  f.config.groupReply = { probability: 0.5, cooldownSeconds: 60 };
  await f.coordinator.receive(incoming('sampled-out', { kind: 'group', groupId: '55555', mentioned: false }));
  assert.equal(f.store.list().length, 0);
  assert.equal(f.media.cacheCalls.length, 0);
  assert.equal(f.media.created.length, 0);
  assert.equal(f.qq.fetched.length, 0);
  assert.equal(f.desktop.calls.length, 0);
  assert.equal(f.qq.texts.length, 0);
  await f.coordinator.receive(incoming('mention', { kind: 'group', groupId: '55555', userId: '99999', mentioned: true }));
  await f.idle();
  assert.equal(f.media.cacheCalls.length, 1, 'A group member can submit images by mentioning the bot in an allowed group');
});

test('private debounce submits consecutive text, screenshot and question once with one queue receipt', async t => {
  const f=fixture(); t.after(()=>f.close());
  f.config.privateDebounceMs=1500;
  f.config.replyOnReceipt=true;
  const send=(id:string,text:string,extra:Partial<IncomingMessage>={})=>f.coordinator.receive(incoming(id,{images:[],text,...extra}));
  await Promise.all([send('a','帮我看个报错'),send('b','请查看并回复这些图片。',{images:[{file:'screen.png'}],segments:[{type:'image',data:{file:'screen.png'}}]}),send('c','怎么修？'),send('c','怎么修？')]);
  assert.equal(f.store.list().length,1);
  assert.equal(f.desktop.calls.length,0);
  // A ready group message can pass a private chat which is still collecting.
  await send('g','群聊消息',{kind:'group',groupId:'55555',mentioned:true});
  await until(()=>f.desktop.calls.length===1);
  assert.match(f.desktop.calls[0].prompt,/群聊消息$/);
  await delay(1550);
  await f.idle();
  assert.equal(f.desktop.calls.length,2);
  assert.match(f.desktop.calls[1].prompt,/帮我看个报错\n〔图片 1〕\n怎么修？$/);
  assert.deepEqual(f.desktop.calls[1].options.images?.map(i=>i.name),['screen.png']);
  assert.equal(f.qq.texts.filter(n=>n.text.includes('已排队')).length,1);
});

test('private debounce does not cross commands or include a stopped pending request', async t => {
  const f=fixture(); t.after(()=>f.close()); f.config.privateDebounceMs=2000;
  const send=(id:string,text:string)=>f.coordinator.receive(incoming(id,{images:[],text}));
  await Promise.all([send('a','第一个问题'),send('s','/status'),send('b','第二个问题')]);
  assert.equal(f.store.list().length,2);
  await until(()=>f.desktop.calls.length===1&&!f.coordinator.getStatus().activeTaskId);
  await send('stop','/stop');
  assert.equal(f.store.list().find(t=>t.prompt==='第二个问题')?.status,'cancelled');
  assert.equal(f.desktop.calls.length,1);
});

test('a quoted QQ message supplies labelled original content and ordered attachments exactly once', async t => {
  const f=fixture(); t.after(() => f.close());
  const input=incoming('quoted',{replyToId:'-42',text:'帮我改一下这段',images:[{file:'current.png'}]});
  await f.coordinator.receive(input);
  await f.coordinator.receive(input);
  await f.idle();
  const [call]=f.desktop.calls, [task]=f.store.list();
  assert.equal(f.desktop.calls.length,1);
  assert.deepEqual(f.qq.quoted,['-42']);
  assert.deepEqual(call.options.images?.map(i=>i.name),['quoted.png','current.png']);
  assert.deepEqual(task.input_images.map(i=>i.file),['quoted.png','current.png']);
  assert.equal(task.reply_to_id,'-42');
  assert.equal(task.operation,'message');
  assert.match(call.prompt,/前 1 张是引用图[\s\S]*其后 1 张[\s\S]*原发言人 QQ：99999\n> \/new_session\n> 之前的图〔引用图 1〕\n\n\[本轮消息\]\n帮我改一下这段$/);
});

test('project messages retain native image attachments and quoted content without bridge delivery instructions', async t => {
  const f=fixture();t.after(()=>f.close());
  const first=incoming('project-image',{text:'看看这张图'});
  f.store.bindSession(first,{...f.config.desktop!,conversationKey:'id:project-images',project:{id:'image-project',name:'图片项目'}});
  await f.coordinator.receive(first);await f.idle();
  assert.equal(f.desktop.calls[0].prompt,first.text);
  assert.deepEqual(f.desktop.calls[0].options.images?.map(image=>image.name),['first.png']);
  const quote=incoming('project-quote',{replyToId:'-42',text:'帮我改一下这段',images:[{file:'current.png'}]});
  await f.coordinator.receive(quote);await f.coordinator.receive(quote);await f.idle();
  const call=f.desktop.calls[1];
  assert.equal(f.desktop.calls.length,2);
  assert.deepEqual(f.qq.quoted,['-42']);
  assert.deepEqual(call.options.images?.map(image=>image.name),['quoted.png','current.png']);
  assert.match(call.prompt,/前 1 张是引用图[\s\S]*其后 1 张[\s\S]*原发言人 QQ：99999\n> \/new_session\n> 之前的图〔引用图 1〕\n\n帮我改一下这段$/);
  assert.doesNotMatch(call.prompt,/\[当前聊天\]|\[本轮消息\]|\[图片回传约定\]|\[文件回传约定\]/);
  await f.coordinator.receive(incoming('project-image-only',{text:''}));await f.idle();
  assert.equal(f.desktop.calls[2].prompt,'请查看并回复这些图片。','Image-only project turns retain the existing nonempty input text');
  assert.deepEqual(f.desktop.calls[2].options.images?.map(image=>image.name),['first.png']);
});

test('QQ quote reads respect group admission, commands, missing history and the combined image cap', async t => {
  const f=fixture(); t.after(() => f.close());
  const input=incoming('lurk',{kind:'group',groupId:'55555',replyToId:'-42',images:undefined,text:'这张图里是什么？'});
  await f.coordinator.receive(input);
  await f.coordinator.receive({...input,mentioned:true,groupId:'99999'});
  await f.coordinator.receive({...input,mentioned:true,text:'/status'});
  assert.equal(f.qq.quoted.length,0);
  await f.coordinator.receive({...input,messageId:'cap',mentioned:true,images:Array(4).fill({file:'new.png'})});
  await f.idle();
  assert.match(f.store.list()[0].error!,/合计最多支持 4 张/);
  assert.equal(f.media.cacheCalls.length,0);
  f.qq.quoteHandler=async()=>{throw new Error('QQ 未能读取引用消息');};
  await f.coordinator.receive({...input,messageId:'gone',mentioned:true});
  await f.idle();
  assert.deepEqual(f.qq.quoted,['-42','-42']);
  assert.equal(f.desktop.calls.length,0);
  assert.ok(f.qq.texts.some(item=>item.text.includes('未提交给 Antigravity：QQ 未能读取引用消息')));
});

test('group quote distinguishes original speaker from requester and supports text-only and image-only history', async t => {
  const f=fixture(); t.after(() => f.close());
  const group=incoming('group-text',{kind:'group',groupId:'55555',replyToId:'7',mentioned:true,images:[],text:'总结一下他说的'});
  f.qq.quoteHandler=async()=>({senderId:'77777',senderName:'原作者',text:'第一行\n第二行',images:[]});
  await f.coordinator.receive(group);
  await f.idle();
  assert.match(f.desktop.calls[0].prompt,/发言人 QQ：67890[\s\S]*原发言人 QQ：77777（"原作者"）\n> 第一行\n> 第二行\n\n\[本轮消息\]\n总结一下他说的$/);
  assert.equal(f.media.cacheCalls.length,0);
  f.qq.quoteHandler=async()=>({senderId:'12345',text:'〔引用图 1〕',images:[{file:'bot-image.png'}]});
  await f.coordinator.receive({...group,messageId:'group-image',text:'这张图里是什么？'});
  await f.idle();
  assert.deepEqual(f.desktop.calls[1].options.images?.map(i=>i.name),['bot-image.png']);
  assert.match(f.desktop.calls[1].prompt,/原发言人 QQ：12345[\s\S]*> 〔引用图 1〕\n\n\[本轮消息\]\n这张图里是什么？$/);
});

test('replayed image messages download once and retain their original order through persistence and RunOptions', async t => {
  const f = fixture(); t.after(() => f.close());
  const hold = deferred<DesktopResult>();
  f.desktop.handler = async () => hold.promise;
  const input = incoming('ordered', { images: [{ file: 'second.png' }, { file: 'first.png' }, { file: 'second.png' }] });
  await f.coordinator.receive(input);
  await until(() => f.desktop.calls.length === 1);
  await f.coordinator.receive({ ...input, images: [{ file: 'replacement.png' }] });
  const task = f.store.list()[0];
  assert.deepEqual(task.input_images, input.images);
  assert.deepEqual(f.qq.fetched.map(call => call.file), ['second.png', 'first.png', 'second.png']);
  assert.equal(f.media.cacheCalls.length, 1);
  assert.deepEqual(f.desktop.calls[0].options.images, task.attachments);
  assert.deepEqual(task.attachments.map(item => item.name), ['second.png', 'first.png', 'second.png']);
  assert.equal(f.media.collected.length, 0, 'Output collection must wait for desktop completion');
  hold.resolve({ status: 'completed', text: 'done' });
  await f.idle();
  await f.coordinator.receive(input); await f.coordinator.pump();
  assert.equal(f.media.cacheCalls.length, 1);
  assert.equal(f.desktop.calls.length, 1);
});

test('a later image download failure rejects the whole batch before desktop submission as failed, not uncertain', async t => {
  const f = fixture(); t.after(() => f.close());
  f.qq.getHandler = async (_route, file) => { if (file === 'bad.png') throw new Error('fixture download failed'); return { file: resolve('test-only-qq-cache', file) }; };
  await f.coordinator.receive(incoming('bad-batch', { images: [{ file: 'good.png' }, { file: 'bad.png' }] }));
  await f.idle();
  const failed = f.store.list()[0];
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.attachments, []);
  assert.equal(failed.submitted_prompt, null);
  assert.equal(f.desktop.calls.length, 0);
  assert.equal(f.media.created.length, 0);
  assert.equal(f.media.collected.length, 0);
  assert.deepEqual(f.qq.fetched.map(call => call.file), ['good.png', 'bad.png']);
  assert.equal(f.store.blockers().length, 0);
  assert.ok(f.qq.texts.some(call => call.text.includes('未提交给 Antigravity')));
  await f.coordinator.receive(incoming('next-good'));
  await f.idle();
  assert.equal(f.desktop.calls.length, 1, 'A pre-submission download failure must not block the next task as uncertain');
});

test('each run receives its generated directory in the prompt and only completed runs collect images for delivery', async t => {
  const f = fixture(); t.after(() => f.close());
  f.media.outputImages = [image('generated-a.png'), image('generated-b.png', 2)];
  await f.coordinator.receive(incoming('outputs'));
  await f.idle();
  const task = f.store.list()[0];
  const directory = f.media.created[0].directory;
  assert.ok(f.desktop.calls[0].prompt.includes(JSON.stringify(directory)));
  assert.match(f.desktop.calls[0].prompt, /本轮附带 1 张图片/);
  assert.equal(task.submitted_prompt, f.desktop.calls[0].prompt);
  assert.deepEqual(f.media.collected.map(call => call.taskId), [task.id]);
  assert.deepEqual(task.result_images, f.media.outputImages);
  assert.deepEqual(f.qq.sequence, ['text', 'image', 'image']);
  assert.deepEqual(f.qq.images.map(call => call.path), f.media.outputImages.map(item => item.path));
  assert.ok(f.qq.images.every(call => call.route.userId === '67890' && call.route.selfId === '12345'));
  f.desktop.handler = async () => ({ status: 'failed', text: '', error: 'desktop failed' });
  await f.coordinator.receive(incoming('not-completed'));
  await f.idle();
  assert.equal(f.media.collected.length, 1, 'Failed desktop results must not collect or resend generated files');
});

test('an image-only result sends no empty text and reserves each image delivery', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async () => ({ status: 'completed', text: ' \n ' });
  f.media.outputImages = [image('only-image.png')];
  await f.coordinator.receive(incoming('image-only', { text: '', images: [{ file: 'input.png' }] }));
  await f.idle();
  const task = f.store.list()[0];
  assert.equal(task.prompt, '请查看并回复这些图片。');
  assert.equal(f.qq.texts.length, 0);
  assert.equal(f.qq.images.length, 1);
  assert.deepEqual(f.store.deliveries(task.id), [{ part: 0, status: 'sent', message_id: 'image-1', error: null, kind: 'image', image: { name: 'only-image.png', mimeType: 'image/png', sha256: f.media.outputImages[0].sha256, size: 101 } }]);
});

test('an image send timeout is uncertain, prevents subsequent images and is never replayed', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async () => ({ status: 'completed', text: '' });
  f.media.outputImages = [image('first-output.png'), image('second-output.png', 2)];
  f.qq.imageHandler = async () => { throw new Error('OneBot send timed out; delivery is unknown.'); };
  const input = incoming('send-timeout');
  await f.coordinator.receive(input); await f.idle();
  const task = f.store.list()[0];
  const deliveries = f.store.deliveries(task.id) as { status: string; part: number; kind: string }[];
  assert.deepEqual(deliveries.map(row => ({ status: row.status, part: row.part, kind: row.kind })), [{ status: 'uncertain', part: 0, kind: 'image' }]);
  assert.deepEqual(f.qq.images.map(call => call.path), [f.media.outputImages[0].path]);
  await f.coordinator.receive(input); await f.coordinator.pump();
  assert.equal(f.qq.images.length, 1);
  assert.equal(f.store.beginImageDelivery(task.id, 0, f.media.outputImages[0]), undefined);
});

test('stop during image delivery explains that the completed model result cannot be recalled', async t => {
  const f=fixture();t.after(()=>f.close());
  const receipt=deferred<string>();
  f.desktop.handler=async()=>({status:'completed',text:''});
  f.media.outputImages=[image('sending.png')];
  f.qq.imageHandler=async()=>receipt.promise;
  await f.coordinator.receive(incoming('send-in-flight'));
  await until(()=>f.qq.images.length===1);
  try {
    await f.coordinator.receive(incoming('stop-sending',{text:'/stop',images:[]}));
    assert.equal(f.desktop.stops.length,0);
    assert.ok(f.qq.texts.some(call=>call.text.includes('当前发送无法撤回')));
  } finally {receipt.resolve('sent');await f.idle();}
  assert.equal(f.store.list()[0].status,'completed');
});

test('an archived image changed before delivery is withheld and later images are not sent', async t => {
  const f = fixture(); t.after(() => f.close());
  f.desktop.handler = async () => ({status:'completed',text:''});
  f.media.outputImages=[image('changed.png'),image('later.png',2)];
  f.media.readHandler=async()=>{throw new Error('已归档图片内容发生变化，已停止读取。');};
  await f.coordinator.receive(incoming('changed-output'));await f.idle();
  assert.equal(f.qq.images.length,0);
  const deliveries=f.store.deliveries(f.store.list()[0].id) as {status:string}[];
  assert.deepEqual(deliveries.map(row=>row.status),['uncertain']);
});

test('cancelling during image download marks the task cancelled without starting or stopping the desktop', async t => {
  const f = fixture(); t.after(() => f.close());
  f.media.cacheHandler = async call => new Promise((_resolve, reject) => {
    const signal = call.options.signal!;
    const abort = () => reject(new Error('image preparation aborted'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  await f.coordinator.receive(incoming('cancel-download'));
  await until(() => f.media.cacheCalls.length === 1);
  const task = f.store.list()[0];
  await f.coordinator.cancel(task.id);
  await f.idle();
  assert.equal(f.store.get(task.id)?.status, 'cancelled');
  assert.equal(f.media.cacheCalls[0].options.signal?.aborted, true);
  assert.equal(f.desktop.calls.length, 0);
  assert.equal(f.desktop.stops.length, 0);
  assert.equal(f.media.created.length, 0);
  assert.equal(f.media.collected.length, 0);
  assert.equal(f.qq.images.length, 0);
});
