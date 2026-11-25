import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { OneBotServer, type UnsupportedMessage } from '../src/onebot.js';
import type { IncomingMessage, Route } from '../src/types.js';
import type { SendPacerOptions } from '../src/send-pacer.js';

const token = 'test-token-onebot';
const route: Route = { selfId: '12345', kind: 'private', userId: '67890' };
const event = (overrides: Record<string, unknown> = {}) => ({
  post_type: 'message', message_type: 'private', self_id: 12345, user_id: 67890,
  message_id: 101, message: [{ type: 'text', data: { text: '你好' } }], ...overrides,
});

async function setup(timeout = 500, pacing?: SendPacerOptions) {
  const server = new OneBotServer({ host: '127.0.0.1', port: 0, token, requestTimeoutMs: timeout },pacing);
  await server.start();
  const url = `ws://127.0.0.1:${server.getStatus().port}/onebot/v11/ws`;
  const clients: WebSocket[] = [];
  return {
    server, url,
    async connect(role = 'Universal', selfId = '12345') {
      const client = new WebSocket(url, { headers: { Authorization: `Bearer ${token}`, 'X-Self-ID': selfId, 'X-Client-Role': role } });
      clients.push(client);
      await once(client, 'open');
      return client;
    },
    async close() {
      for (const client of clients) client.terminate();
      await server.close();
    },
  };
}

test('native group quotes precede text and images, preserve negative IDs and stay on the receiving account', async t => {
  const f=await setup(500,{interval:()=>0});t.after(()=>f.close());
  const ws=await f.connect(),other=await f.connect('Universal','54321'),requests:any[]=[],otherRequests:any[]=[];
  other.on('message',raw=>otherRequests.push(JSON.parse(raw.toString())));
  ws.on('message',raw=>{const req=JSON.parse(raw.toString());requests.push(req);ws.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:{message_id:requests.length}}));});
  const group={...route,kind:'group' as const,groupId:'43210'},options={quoteMessageId:'-42'};
  let dispatched=false;
  await f.server.send(group,'answer [CQ:reply,id=999]',{...options,onDispatch:()=>{dispatched=true;}});
  await f.server.sendFormulaMessage(group,[{text:'before'},{png:Buffer.from('png')},{text:'after'}],options);
  await f.server.sendImage(group,resolve('only-test/image.png'),options);
  assert.equal(dispatched,true);assert.equal(otherRequests.length,0);
  for(const req of requests){
    assert.equal(req.action,'send_group_msg');assert.equal(req.params.group_id,43210);
    assert.deepEqual(req.params.message[0],{type:'reply',data:{id:'-42'}});
    assert.equal(req.params.message.filter((part:any)=>part.type==='reply').length,1);
  }
  assert.deepEqual(requests[0].params.message[1],{type:'text',data:{text:'answer [CQ:reply,id=999]'}});
  assert.deepEqual(requests[1].params.message.slice(1),[{type:'text',data:{text:'before'}},{type:'image',data:{file:'base64://cG5n'}},{type:'text',data:{text:'after'}}]);
  assert.deepEqual(requests[2].params.message[1],{type:'image',data:{file:pathToFileURL(resolve('only-test/image.png')).href}});
  await f.server.send(route,'private',options);
  await f.server.send(group,'unquoted');
  assert.deepEqual(requests[3].params.message,[{type:'text',data:{text:'private'}}]);
  assert.deepEqual(requests[4].params.message,[{type:'text',data:{text:'unquoted'}}]);
});

test('invalid group quote IDs are rejected before dispatch; a rejected quote is never resent without its reference', async t => {
  const f=await setup(500,{interval:()=>0});t.after(()=>f.close());
  const ws=await f.connect(),requests:any[]=[];
  ws.on('message',raw=>{const req=JSON.parse(raw.toString());requests.push(req);ws.send(JSON.stringify({status:'failed',retcode:100,echo:req.echo,data:null}));});
  const group={...route,kind:'group' as const,groupId:'43210'};
  for(const id of ['', '0','-0','01',' 12','12:34','1][CQ:at,qq=all]','1'.repeat(21)])
    await assert.rejects(f.server.send(group,'never sent',{quoteMessageId:id}),/引用.*ID/);
  await assert.rejects(f.server.sendFormulaMessage(group,[{png:Buffer.from('png')}],{quoteMessageId:'0'}),/引用.*ID/);
  await assert.rejects(f.server.sendImage(group,resolve('only-test/image.png'),{quoteMessageId:'0'}),/引用.*ID/);
  assert.equal(requests.length,0);assert.equal(f.server.getStatus().pendingRequests,0);
  await assert.rejects(f.server.send(group,'answer',{quoteMessageId:'123456'}));
  assert.equal(requests.length,1);assert.equal(requests[0].params.message[0].data.id,'123456');
  assert.equal(f.server.getStatus().pendingRequests,0);
});

test('text, image, rendered blocks and files share one account send queue with independent API reads',async t=>{
  let clock=0;const waits:number[]=[],actions:string[]=[];
  const f=await setup(80,{now:()=>clock,interval:()=>731,sleep:async ms=>{waits.push(ms);clock+=ms;}});t.after(()=>f.close());
  const ws=await f.connect();
  ws.on('message',raw=>{
    const req=JSON.parse(raw.toString());actions.push(req.action);
    const data=req.action==='get_image'?{file:'/cache/image.png'}:req.action==='set_input_status'?{}:
      req.action.startsWith('upload_')?{file_id:'file-id'}:{message_id:actions.length};
    ws.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data}));
  });
  const results=await Promise.all([
    f.server.send(route,'first'),
    f.server.sendImage(route,resolve('only-test/image.png')),
    f.server.sendFormulaMessage(route,[{text:'formula '},{png:Buffer.from('test-png')}]),
    f.server.sendFile(route,{path:resolve('only-test/report.txt'),name:'report.txt',size:1,sha256:'test'}),
    f.server.send({...route,kind:'group',groupId:'43210'},'group final'),
  ]);
  assert.equal(results.length,5);
  assert.deepEqual(actions,['send_private_msg','send_private_msg','send_private_msg','upload_private_file','send_group_msg']);
  assert.deepEqual(waits,[731,731,731,731]);
  const before=waits.length;
  assert.deepEqual(await f.server.getImage(route,'image'),{file:'/cache/image.png'});
  await f.server.setInputStatus(route,true);await f.server.setInputStatus(route,false);
  assert.equal(waits.length,before);
  assert.equal(f.server.getStatus().pendingRequests,0);
});

test('jitter waiting counts as busy, starts no API timeout, and shutdown cancels unsent messages',async t=>{
  let waiting!:()=>void;const waitStarted=new Promise<void>(resolve=>{waiting=resolve;});
  const f=await setup(30,{now:()=>0,interval:()=>500,sleep:async(_ms,signal)=>{
    waiting();await new Promise<void>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});t.after(()=>f.close());
  const ws=await f.connect(),actions:string[]=[];
  ws.on('message',raw=>{const req=JSON.parse(raw.toString());actions.push(req.action);ws.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:req.action==='set_input_status'?{}:{message_id:1}}));});
  await f.server.send(route,'first');
  const rejected=assert.rejects(f.server.send(route,'never sent'),/closed|abort/i);
  await waitStarted;await delay(60);
  assert.equal(f.server.getStatus().pendingRequests,1,'Waiting time must not consume the 30ms API timeout');
  await f.server.setInputStatus(route,true);
  assert.deepEqual(actions,['send_private_msg','set_input_status']);
  await f.server.close();await rejected;
  assert.equal(f.server.getStatus().pendingRequests,0);assert.equal(actions.length,2);
});

test('receipt recall uses the originating account and accepts an empty delete_msg success response',async t=>{
  const f=await setup(100,{sleep:async()=>{}});t.after(()=>f.close());const ws=await f.connect();const other=await f.connect('API','55555');let foreign=0;other.on('message',()=>foreign++);
  const actions:any[]=[];let origin='';
  ws.on('message',raw=>{const req=JSON.parse(raw.toString());actions.push(req);ws.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:req.action==='delete_msg'?null:{message_id:-42}}));});
  const id=await f.server.send(route,'queued',{onDispatch:connectionId=>{origin=connectionId;}});assert.ok(origin);
  await f.server.deleteMessage(route,id,{connectionId:origin,deadline:Date.now()+120000,valid:()=>true});
  assert.deepEqual(actions.map(a=>a.action),['send_private_msg','delete_msg']);assert.deepEqual(actions[1].params,{message_id:-42});assert.equal(foreign,0);assert.equal(f.server.getStatus().pendingRequests,0);
  for(const invalid of ['0','abc','2147483648','-2147483649','9007199254740993'])await assert.rejects(f.server.deleteMessage(route,invalid),/消息 ID/);
  await assert.rejects(f.server.deleteMessage({...route,selfId:'99999'},'42'),/No OneBot/);
  await assert.rejects(f.server.deleteMessage(route,'42',{deadline:Date.now()-1,valid:()=>true}),/撤回窗口/);assert.equal(actions.length,2);
});

test('receipt recall rejects a replacement connection and rechecks eligibility after pacing',async t=>{
  let release!:()=>void,started!:()=>void;const sleeping=new Promise<void>(r=>{started=r;});const gate=new Promise<void>(r=>{release=r;});
  const f=await setup(100,{sleep:async()=>{started();await gate;}});t.after(()=>f.close());const first=await f.connect();const received:string[]=[];let origin='';
  first.on('message',raw=>{const req=JSON.parse(raw.toString());received.push(req.action);first.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:{message_id:42}}));});
  await f.server.send(route,'queued',{onDispatch:id=>{origin=id;}});
  let valid=true;const rejected=assert.rejects(f.server.deleteMessage(route,'42',{connectionId:origin,deadline:Date.now()+120000,valid:()=>valid}),/撤回窗口/);
  await sleeping;valid=false;release();await rejected;assert.deepEqual(received,['send_private_msg']);
  const replacement=await f.connect();replacement.on('message',()=>received.push('WRONG-CONNECTION'));
  await assert.rejects(f.server.deleteMessage(route,'42',{connectionId:origin,deadline:Date.now()+120000,valid:()=>true}),/连接已更换/);
  assert.deepEqual(received,['send_private_msg']);assert.equal(f.server.getStatus().pendingRequests,0);
});

test('recall rejection, timeout and disconnect never retry or require a message id in the response',async t=>{
  const f=await setup(40,{sleep:async()=>{}});t.after(()=>f.close());const ws=await f.connect();let requests=0;
  ws.on('message',()=>requests++);
  let frame=once(ws,'message');const denied=assert.rejects(f.server.deleteMessage(route,'42'),/未确认撤回/);let req=JSON.parse((await frame)[0].toString());
  ws.send(JSON.stringify({status:'failed',retcode:100,echo:req.echo,data:null}));await denied;
  await assert.rejects(f.server.deleteMessage(route,'42'),/回执超时/);
  frame=once(ws,'message');const disconnected=assert.rejects(f.server.deleteMessage(route,'42'),/断开连接/);await frame;ws.terminate();await disconnected;
  assert.equal(requests,3);assert.equal(f.server.getStatus().pendingRequests,0);
});

test('requires loopback and a nonempty token; rejects invalid token, missing self ID and role', async t => {
  assert.throws(() => new OneBotServer({ host: '0.0.0.0', port: 3456, token }), /127.0.0.1/);
  assert.throws(() => new OneBotServer({ host: '127.0.0.1', port: 3456, token: '' }), /token/);
  const fixture = await setup();
  t.after(() => fixture.close());
  for (const headers of [
    { Authorization: 'Bearer wrong', 'X-Self-ID': '12345' },
    { Authorization: `Bearer ${token}` },
    { Authorization: `Bearer ${token}`, 'X-Self-ID': '12345', 'X-Client-Role': 'invalid' },
  ]) {
    const client = new WebSocket(fixture.url, { headers });
    await assert.rejects(once(client, 'open'), /401/);
  }
  assert.equal(fixture.server.getStatus().connectionCount, 0);
});

test('normalizes array and CQ text, validates self ID, ignores self echoes and rejects unsupported media', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const client = await fixture.connect();
  const messages: IncomingMessage[] = [];
  const unsupported: UnsupportedMessage[] = [];
  const warnings: unknown[] = [];
  fixture.server.on('message', message => messages.push(message));
  fixture.server.on('unsupported', message => unsupported.push(message));
  fixture.server.on('warning', warning => warnings.push(warning));
  client.send(JSON.stringify(event()));
  client.send(JSON.stringify(event({ message_id: 102, message: '[CQ:reply,id=10][CQ:at,qq=12345]你好&#91;测试&#93;&amp;' })));
  client.send(JSON.stringify(event({ message_id: 103, self_id: 99999 })));
  client.send(JSON.stringify(event({ message_id: 104, user_id: 12345 })));
  client.send(JSON.stringify(event({ message_id: 105, post_type: 'message_sent' })));
  client.send(JSON.stringify(event({ message_id: 106, message: [{ type: 'text', data: { text: '听语音' } }, { type: 'record', data: { file: '/private/file' } }] })));
  client.send(JSON.stringify(event({ message_id: 107, message: '[CQ:video,file=anything]' })));
  client.send(JSON.stringify(event({ message_id: 108, message_type: 'group', group_id: 43210 })));
  client.send('{invalid json');
  await delay(40);
  assert.deepEqual(messages.map(message => message.text), ['你好', '你好[测试]&', '你好']);
  assert.deepEqual(messages[2], { ...route, kind: 'group', groupId: '43210', messageId: '108', text: '你好', segments: [{ type: 'text', data: { text: '你好' } }], mentioned: false });
  assert.equal(messages[1].mentioned, true);
  assert.equal(messages[1].replyToId, '10');
  assert.deepEqual(unsupported.map(message => message.types), [['record'], ['video']]);
  assert.equal(warnings.length, 2);
  assert.equal(fixture.server.getStatus().selfId, '12345');
  assert.equal(JSON.stringify(fixture.server.getStatus()).includes(token), false);
});

test('mentions require an exact at segment for the connected bot, including unsupported messages', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const client = await fixture.connect();
  const text = { type: 'text', data: { text: 'hello @12345 [CQ:at,qq=12345]' } };
  const group = { message_type: 'group', group_id: 43210 };
  for (const [qq, expected] of [['12345', true], [12345, true], ['all', false], ['67890', false], ['012345', false], [12345.1, false], [Number.MAX_SAFE_INTEGER + 1, false], [{ value: '12345' }, false]] as const) {
    const received = once(fixture.server, 'message');
    client.send(JSON.stringify(event({ ...group, message: [{ type: 'at', data: { qq } }, text] })));
    assert.equal((await received)[0].mentioned, expected, `at qq=${String(qq)}`);
  }
  for (const message of [[text], '&#91;CQ:at,qq=12345&#93;hello']) {
    const received = once(fixture.server, 'message');
    client.send(JSON.stringify(event({ ...group, message })));
    assert.equal((await received)[0].mentioned, false);
  }
  for (const [message, expected] of [
    [[{ type: 'at', data: { qq: '12345' } }, { type: 'record', data: { file: 'unfetched' } }], true],
    [[{ type: 'at', data: { qq: 'all' } }, { type: 'record', data: { file: 'unfetched' } }], false],
    [[{ type: 'at', data: { qq: '12345' } }, { type: 'text', data: null }], false],
  ] as const) {
    const received = once(fixture.server, 'unsupported');
    client.send(JSON.stringify(event({ ...group, message })));
    assert.equal((await received)[0].mentioned, expected);
  }
});

test('sender names prefer a cleaned group card, fall back to nickname, and cannot change identity', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const client = await fixture.connect();
  for (const [sender, expected] of [
    [{ card: '  群\u0000\n\u202e名  ', nickname: '昵称', user_id: 99999 }, '群名'],
    [{ card: ' \u0000\u200b ', nickname: ' 昵称\t ' }, '昵称'],
    [{ card: '😀'.repeat(100) }, '😀'.repeat(80)],
    [{ card: 123, nickname: {} }, undefined],
  ] as const) {
    const received = once(fixture.server, 'message');
    client.send(JSON.stringify(event({ sender })));
    const message: IncomingMessage = (await received)[0];
    assert.equal(message.senderName, expected);
    assert.equal(message.userId, '67890');
    assert.equal(message.selfId, '12345');
  }
});

test('a group mention without text produces a brief-response prompt while empty messages without a bot mention stay silent', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const client = await fixture.connect();
  const messages: IncomingMessage[] = [];
  fixture.server.on('message', message => messages.push(message));
  const group = { message_type: 'group', group_id: 43210 };
  client.send(JSON.stringify(event({ ...group, message_id: 1, message: [{ type: 'at', data: { qq: '12345' } }] })));
  client.send(JSON.stringify(event({ ...group, message_id: 2, message: [{ type: 'text', data: { text: ' \n ' } }] })));
  for (const qq of ['all', '67890']) {
    client.send(JSON.stringify(event({ ...group, message: [{ type: 'at', data: { qq } }] })));
  }
  client.send(JSON.stringify(event({ message: [{ type: 'at', data: { qq: '12345' } }] })));
  // A later event on the same socket is a deterministic barrier for the silent events.
  const barrier = once(fixture.server, 'warning');
  client.send('{invalid json');
  await barrier;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].mentioned, true);
  assert.equal(messages[0].text, '（对方艾特了你，没有附加文字，请简短回应。）');
  assert.equal(messages[0].groupId, '43210');
});

test('array and CQ images preserve their order, captions and opaque metadata without interpreting local paths', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const client = await fixture.connect();
  const first = once(fixture.server, 'message');
  const segments = [
    { type: 'text', data: { text: '比较：' } },
    { type: 'image', data: { file: 'first.png', url: 'https://example.invalid/1?r=abc', summary: '图\u0000一' } },
    { type: 'image', data: { file: '/untrusted/local/path' } },
    { type: 'text', data: { text: '哪个更清晰？' } },
    { type: 'image', data: { file: 'third.png', url: '' } },
    { type: 'image', data: { file: 'fourth.png' } },
  ];
  client.send(JSON.stringify(event({ message: segments })));
  const incoming: IncomingMessage = (await first)[0];
  assert.equal(incoming.text, '比较：哪个更清晰？');
  assert.deepEqual(incoming.segments, segments);
  assert.deepEqual(incoming.images, [
    { file: 'first.png', url: 'https://example.invalid/1?r=abc', summary: '图一' },
    { file: '/untrusted/local/path' }, { file: 'third.png' }, { file: 'fourth.png' },
  ]);
  const second = once(fixture.server, 'message');
  client.send(JSON.stringify(event({ message: '[CQ:at,qq=12345][CQ:image,file=first&#44;image.png,url=https://example.invalid/a?x=1&amp;y=2][CQ:image,file=second.png]' })));
  const cq: IncomingMessage = (await second)[0];
  assert.equal(cq.text, '请查看并回复这些图片。');
  assert.equal(cq.mentioned, true);
  assert.deepEqual(cq.images, [{ file: 'first,image.png', url: 'https://example.invalid/a?x=1&y=2' }, { file: 'second.png' }]);
});

test('invalid or oversized images and mixed unsupported media reject the entire message', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const client = await fixture.connect();
  const messages: IncomingMessage[] = [];
  fixture.server.on('message', value => messages.push(value));
  for (const data of [{}, { file: '' }, { file: 123 }, { file: 'a\n.png' }, { file: 'a'.repeat(4097) }, { file: 'a', url: 123 }, { file: 'a', url: 'x'.repeat(8193) }, { file: 'a', summary: 'x'.repeat(513) }]) {
    const rejected = once(fixture.server, 'unsupported');
    client.send(JSON.stringify(event({ message: [{ type: 'text', data: { text: '不可只转发我' } }, { type: 'image', data }] })));
    assert.deepEqual((await rejected)[0].types, ['image']);
  }
  const tooMany = once(fixture.server, 'unsupported');
  client.send(JSON.stringify(event({ message: Array.from({ length: 5 }, (_, index) => ({ type: 'image', data: { file: `${index}.png` } })) })));
  assert.match((await tooMany)[0].reason, /最多支持 4 张/);
  for (const type of ['record', 'video', 'file']) {
    const rejected = once(fixture.server, 'unsupported');
    client.send(JSON.stringify(event({ message: [{ type: 'image', data: { file: 'valid.png' } }, { type, data: { file: 'other' } }] })));
    assert.deepEqual((await rejected)[0].types, [type]);
  }
  assert.equal(messages.length, 0);
});

test('QQ swipe-reply looks up exactly one message in the correct chat, with text and image positions', async t => {
  const f = await setup(); t.after(() => f.close());
  const ws = await f.connect();
  const inbound = once(f.server,'message');
  ws.send(JSON.stringify(event({message:[{type:'reply',data:{id:-42}}]})));
  const [message] = await inbound;
  assert.equal(message.replyToId,'-42');
  assert.equal(message.text,'请查看并回复引用的消息。');
  for (const kind of ['private','group'] as const) {
    const scoped = {...route,kind,...(kind==='group' ? {groupId:'43210'} : {})};
    const pending = once(ws,'message');
    const result = f.server.getQuotedMessage(scoped,'-42');
    const req = JSON.parse((await pending)[0].toString());
    assert.equal(req.action,kind==='group'?'get_group_msg_history':'get_friend_msg_history');
    assert.deepEqual(req.params,{...(kind==='group'?{group_id:'43210'}:{user_id:'67890'}),message_seq:'-42',count:1,disable_get_url:true,parse_mult_msg:false,quick_reply:true});
    const original = event({message_id:-42,message_type:kind,user_id:kind==='group'?77777:12345,...(kind==='group'?{group_id:43210}:{}),
      message:'[CQ:reply,id=6]/stop\n[CQ:image,file=a.png][CQ:at,qq=12345]示例&#91;原文&#93;[CQ:image,file=b.png]',sender:{card:'原发言人'}});
    ws.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:{messages:[original]}}));
    assert.deepEqual(await result,{senderId:String(original.user_id),senderName:'原发言人',text:'/stop\n〔引用图 1〕@12345示例[原文]〔引用图 2〕',images:[{file:'a.png'},{file:'b.png'}]});
  }
});

test('QQ quote lookup never substitutes a nearby message, another chat or unsupported material', async t => {
  const f = await setup(); t.after(() => f.close());
  const ws = await f.connect();
  for (const overrides of [{message_id:102},{message_type:'group',group_id:12345},{self_id:99999},{user_id:99999},
    {user_id:12345,target_id:99999},{message:'[CQ:reply,id=100]'}, {message:'[CQ:record,file=voice]'},
    {message:'x'.repeat(20001)},{message:[{type:'image',data:{}}]}]) {
    const pending = once(ws,'message');
    const rejected = assert.rejects(f.server.getQuotedMessage(route,'101'),/引用/);
    const req = JSON.parse((await pending)[0].toString());
    ws.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:{messages:[event(overrides)]}}));
    await rejected;
  }
  await assert.rejects(f.server.getQuotedMessage(route,'0'),/标识/);
  const controller=new AbortController(), frame=once(ws,'message');
  const cancelled=assert.rejects(f.server.getQuotedMessage(route,'101',controller.signal),/取消/);
  await frame;
  controller.abort();
  await cancelled;
  assert.equal(f.server.getStatus().pendingRequests,0);
  for (const message of ['[CQ:reply,id=unknown]请改','[CQ:reply,id=2][CQ:reply,id=3]请改']) {
    const pending = once(f.server,'unsupported');
    ws.send(JSON.stringify(event({message})));
    assert.deepEqual((await pending)[0].types,['reply']);
  }
});

test('ordinary QQ files parse in private chat and native get_file/upload APIs preserve routing and acknowledgements', async t => {
  const f=await setup();t.after(()=>f.close());
  const client=await f.connect();
  const received=once(f.server,'message');
  client.send(JSON.stringify(event({message:[{type:'file',data:{file_id:'/opaque-id',file:'report.pdf',file_size:'100'}}]})));
  const incoming=(await received)[0] as IncomingMessage;
  assert.deepEqual(incoming.files,[{id:'/opaque-id',name:'report.pdf',size:100}]);
  assert.equal(incoming.text,'请查看并分析这些文件。');
  for(const data of [{file_id:'x',file:'unsafe.exe'},{file_id:'x',file:'x.pdf',file_size:21*1024*1024}]) {
    const unsupported=once(f.server,'unsupported');
    client.send(JSON.stringify(event({message:[{type:'file',data}]})));
    assert.deepEqual((await unsupported)[0].types,['file']);
  }
  const rejected=once(f.server,'unsupported');
  client.send(JSON.stringify(event({message_type:'group',group_id:34567,message:[{type:'file',data:{file_id:'x',file:'report.pdf'}}]})));
  assert.match((await rejected)[0].reason,/仅对私聊白名单/);
  const request=once(client,'message'),getting=f.server.getFile(route,'/opaque-id');
  const get=JSON.parse((await request)[0].toString());
  assert.deepEqual({action:get.action,params:get.params},{action:'get_file',params:{file_id:'/opaque-id'}});
  client.send(JSON.stringify({status:'ok',retcode:0,echo:get.echo,data:{file:'/cache/report.pdf',file_size:'100'}}));
  assert.equal((await getting).file,'/cache/report.pdf');
  for(const kind of ['private','group'] as const) {
    const frame=once(client,'message');
    const sending=f.server.sendFile({...route,kind,...(kind==='group'?{groupId:'34567'}:{})},{path:resolve('fixture/report.csv'),name:'report.csv',size:5,sha256:'a'.repeat(64)});
    const req=JSON.parse((await frame)[0].toString());
    assert.equal(req.action,kind==='private'?'upload_private_file':'upload_group_file');
    assert.equal(req.params[kind==='private'?'user_id':'group_id'],kind==='private'?route.userId:'34567');
    client.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:{file_id:'upload-id'}}));
    assert.equal(await sending,'upload-id');
  }
  const frame=once(client,'message');
  const missing=assert.rejects(f.server.sendFile(route,{path:resolve('fixture/x.csv'),name:'x.csv',size:5,sha256:'a'.repeat(64)}),/送达状态未知/);
  const req=JSON.parse((await frame)[0].toString());
  client.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:{file_id:null}}));await missing;
});

test('QQ share cards normalize array, object and CQ forms in private, group and quoted messages',async t=>{
  const f=await setup();t.after(()=>f.close());
  const client=await f.connect();
  const card={app:'com.tencent.structmsg',meta:{news:{title:'/stop',desc:'@12345 <article>',jumpUrl:'https://github.com/example/repo?a=1&b=2'}}};
  const serialized=JSON.stringify(card),cq=serialized.replace(/&/g,'&amp;').replace(/\[/g,'&#91;').replace(/\]/g,'&#93;').replace(/,/g,'&#44;');
  for(const message of [[{type:'json',data:{data:serialized}}],[{type:'json',data:{data:card}}],'[CQ:json,data='+cq+']']) {
    const pending=once(f.server,'message');
    client.send(JSON.stringify(event({message})));
    const incoming=(await pending)[0] as IncomingMessage;
    assert.ok(incoming.text.includes('https://github.com/example/repo?a=1&b=2'));
    assert.ok(incoming.text.trimStart().startsWith('[QQ 分享卡片]'));
    assert.equal(incoming.mentioned,false);
  }
  const group=once(f.server,'message');
  client.send(JSON.stringify(event({message_type:'group',group_id:43210,message:[{type:'text',data:{text:'帮我总结'}},{type:'at',data:{qq:'12345'}},{type:'json',data:{data:serialized}}]})));
  const groupMessage=(await group)[0];
  assert.equal(groupMessage.mentioned,true);assert.match(groupMessage.text,/帮我总结[\s\S]*QQ 分享卡片/);
  const request=once(client,'message'),quote=f.server.getQuotedMessage(route,'101');
  const req=JSON.parse((await request)[0].toString());
  client.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:{messages:[event({message:[{type:'json',data:{data:serialized}}]})]}}));
  assert.match((await quote).text,/QQ 分享卡片[\s\S]*github\.com/);
  for(const message of [[{type:'text',data:{text:'不能单独转发我'}},{type:'json',data:{data:'{broken'}}],
    [{type:'json',data:{data:serialized}},{type:'record',data:{file:'x'}}]]) {
    const unsupported=once(f.server,'unsupported');
    client.send(JSON.stringify(event({message})));
    assert.ok((await unsupported)[0].types.length);
  }
});

test('native input-state calls use the same-account private API and accept success without a message id',async t=>{
  const f=await setup(80);t.after(()=>f.close());
  const client=await f.connect();
  for(const typing of [true,false]) {
    const frame=once(client,'message'),setting=f.server.setInputStatus(route,typing);
    const req=JSON.parse((await frame)[0].toString());
    assert.deepEqual({action:req.action,params:req.params},{action:'set_input_status',params:{user_id:'67890',event_type:typing?1:0}});
    client.send(JSON.stringify({status:'ok',retcode:0,echo:req.echo,data:null}));
    await setting;
  }
  await assert.rejects(f.server.setInputStatus({...route,kind:'group',groupId:'43210'},true),/私聊/);
  const frame=once(client,'message'),rejected=assert.rejects(f.server.setInputStatus(route,true),/未确认输入状态/);
  const req=JSON.parse((await frame)[0].toString());
  client.send(JSON.stringify({status:'failed',retcode:1404,echo:req.echo}));await rejected;
  await assert.rejects(f.server.setInputStatus(route,true),/超时/);
  assert.equal(f.server.getStatus().pendingRequests,0);
});

test('get_image requests local_only on the same-account API and only its matching echo resolves metadata', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const universal = await fixture.connect();
  const api = await fixture.connect('API');
  const otherAccount = await fixture.connect('Universal', '55555');
  const request = once(universal, 'message');
  const getting = fixture.server.getImage(route, 'opaque-image.png');
  const payload = JSON.parse((await request)[0].toString());
  assert.equal(payload.action, 'get_image');
  assert.deepEqual(payload.params, { file: 'opaque-image.png', local_only: true });
  for (const wrong of [api, otherAccount]) wrong.send(JSON.stringify({ status: 'ok', retcode: 0, echo: payload.echo, data: { file: '/wrong-connection' } }));
  universal.send(JSON.stringify({ status: 'ok', retcode: 0, echo: payload.echo, data: { file: '/untrusted-adapter-cache/image.png', url: 'https://example.invalid/qq', file_size: '1234', file_name: 'image.png', base64: 'ignored' } }));
  assert.deepEqual(await getting, { file: '/untrusted-adapter-cache/image.png', url: 'https://example.invalid/qq', file_size: '1234', file_name: 'image.png' });
  assert.equal(fixture.server.getStatus().pendingRequests, 0);
  await assert.rejects(fixture.server.getImage({ ...route, selfId: '99999' }, 'x'), /No OneBot/);
});

test('get_image rejects invalid metadata, upstream errors, timeout and disconnect without issuing another request', async t => {
  const fixture = await setup(80);
  t.after(() => fixture.close());
  const client = await fixture.connect('API');
  let requests = 0;
  client.on('message', () => requests++);
  for (const data of [{}, { file: 12 }, { file: '/cache/a', file_size: -1 }, { url: 'x'.repeat(8193) }]) {
    const request = once(client, 'message');
    const rejected = assert.rejects(fixture.server.getImage(route, 'image.png'), /valid image information/);
    const payload = JSON.parse((await request)[0].toString());
    client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: payload.echo, data }));
    await rejected;
  }
  client.once('message', raw => client.send(JSON.stringify({ status: 'failed', retcode: 100, echo: JSON.parse(raw.toString()).echo })));
  await assert.rejects(fixture.server.getImage(route, 'image.png'), /rejected get_image/);
  await assert.rejects(fixture.server.getImage(route, 'image.png'), { message: 'OneBot get_image timed out.', code: 'ONEBOT_GET_IMAGE_TIMEOUT' });
  const request = once(client, 'message');
  const disconnected = assert.rejects(fixture.server.getImage(route, 'image.png'), /disconnected while fetching image/);
  await request;
  client.terminate();
  await disconnected;
  assert.equal(requests, 7);
  assert.equal(fixture.server.getStatus().pendingRequests, 0);
});

test('sendImage emits a file URI and retains send acknowledgement, timeout and no-retry behavior', async t => {
  const fixture = await setup(80);
  t.after(() => fixture.close());
  const client = await fixture.connect();
  const filePath = resolve('test-only-media/image with spaces.png');
  const request = once(client, 'message');
  const sending = fixture.server.sendImage({ ...route, kind: 'group', groupId: '43210' }, filePath);
  const payload = JSON.parse((await request)[0].toString());
  assert.equal(payload.action, 'send_group_msg');
  assert.equal(payload.params.group_id, 43210);
  assert.deepEqual(payload.params.message, [{ type: 'image', data: { file: pathToFileURL(filePath).href } }]);
  assert.deepEqual(Object.keys(payload.params).sort(), ['group_id', 'message'], 'Local-only retrieval must not change image sending parameters');
  client.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 222 }, echo: payload.echo }));
  assert.equal(await sending, '222');
  let requests = 0;
  client.on('message', () => requests++);
  await assert.rejects(fixture.server.sendImage(route, filePath), /timed out; delivery is unknown.*Do not retry/);
  assert.equal(requests, 1);
  await assert.rejects(fixture.server.sendImage(route, 'relative.png'), /absolute validated local file path/);
  await assert.rejects(fixture.server.sendImage(route, 'https://example.invalid/a.png'), /absolute validated local file path/);
  assert.equal(fixture.server.getStatus().pendingRequests, 0);
});

test('code, prose, a formula and a math table travel in order in one acknowledged QQ message', async t => {
  const fixture = await setup(1500);
  t.after(() => fixture.close());
  const client = await fixture.connect();
  const { formatReply } = await import('../src/reply-math.js');
  const parts = await formatReply('before\n```python\nif x:\n    print(x)\n```\n' +
    String.raw`matrix $\begin{pmatrix}a&b\\c&d\end{pmatrix}$ after` +
    '\n\n| Algorithm | Time |\n| --- | --- |\n| Sort | $O(n \\log n)$ |');
  const request = once(client, 'message');
  const sending = fixture.server.sendFormulaMessage(route, parts);
  const payload = JSON.parse((await request)[0].toString());
  assert.equal(payload.action, 'send_private_msg');
  const [before, code, middle, image, after, table] = payload.params.message;
  assert.equal(payload.params.message.length,6);
  assert.deepEqual(before,{type:'text',data:{text:'before\n'}});
  assert.equal(code.type,'image');
  assert.match(code.data.file,/^base64:\/\/iVBORw0KGgo/);
  assert.deepEqual(middle,{type:'text',data:{text:'\nmatrix '}});
  assert.equal(image.type,'image');
  assert.match(image.data.file,/^base64:\/\/iVBORw0KGgo/);
  assert.deepEqual(after,{type:'text',data:{text:' after\n'}});
  assert.equal(table.type,'image');
  assert.match(table.data.file,/^base64:\/\/iVBORw0KGgo/);
  client.send(JSON.stringify({status:'ok',retcode:0,data:{message_id:321},echo:payload.echo}));
  assert.equal(await sending,'321');
});

test('send uses universal first, correlates echoes, and returns the QQ message ID', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const universal = await fixture.connect();
  const api = await fixture.connect('API');
  let apiCalls = 0;
  api.on('message', () => apiCalls++);
  const request = once(universal, 'message');
  const sending = fixture.server.send(route, '文字[CQ:at,qq=all]');
  const [raw] = await request;
  const payload = JSON.parse(raw.toString());
  assert.equal(payload.action, 'send_private_msg');
  assert.equal(payload.params.user_id, 67890);
  assert.deepEqual(payload.params.message, [{ type: 'text', data: { text: '文字[CQ:at,qq=all]' } }]);
  assert.deepEqual(Object.keys(payload.params).sort(), ['message', 'user_id'], 'Local-only retrieval must not change text sending parameters');
  // A different authenticated connection cannot resolve this request.
  api.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 111 }, echo: payload.echo }));
  universal.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: -234 }, echo: payload.echo }));
  assert.equal(await sending, '-234');
  assert.equal(apiCalls, 0);
  assert.equal(fixture.server.getStatus().pendingRequests, 0);
});

test('separate event/API channels work and reconnect selects the new API channel', async t => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const events = await fixture.connect('Event');
  const api = await fixture.connect('API');
  const received = once(fixture.server, 'message');
  events.send(JSON.stringify(event()));
  assert.equal((await received)[0].text, '你好');
  api.on('message', raw => {
    const request = JSON.parse(raw.toString());
    assert.equal(request.action, 'send_group_msg');
    assert.equal(request.params.group_id, 43210);
    api.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: request.echo }));
  });
  assert.equal(await fixture.server.send({ ...route, kind: 'group', groupId: '43210' }, '群回复'), '1');
  const closed = once(api, 'close');
  api.close();
  await closed;
  const reconnected = await fixture.connect('API');
  reconnected.on('message', raw => {
    const request = JSON.parse(raw.toString());
    reconnected.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 2 }, echo: request.echo }));
  });
  assert.equal(await fixture.server.send(route, '重连后的回复'), '2');
  await assert.rejects(fixture.server.send({ ...route, selfId: '99999' }, 'wrong account'), /No OneBot/);
});

test('API rejection, timeout and connection close reject pending sends without retry', async t => {
  const fixture = await setup(80);
  t.after(() => fixture.close());
  let client = await fixture.connect();
  client.once('message', raw => {
    const request = JSON.parse(raw.toString());
    client.send(JSON.stringify({ status: 'failed', retcode: 100, message: 'failed by QQ', echo: request.echo }));
  });
  await assert.rejects(fixture.server.send(route, '失败'), /retcode 100/);
  await assert.rejects(fixture.server.send(route, '超时'), /timed out; delivery is unknown/);
  assert.equal(fixture.server.getStatus().pendingRequests, 0);
  const sent = once(client, 'message');
  const disconnected = assert.rejects(fixture.server.send(route, '断线'), /disconnected; delivery is unknown/);
  await sent;
  client.terminate();
  await disconnected;
  client = await fixture.connect();
  const nextSent = once(client, 'message');
  const shutdown = assert.rejects(fixture.server.send(route, '关闭'), /server closed; delivery is unknown/);
  await nextSent;
  await fixture.server.close();
  await shutdown;
  assert.equal(fixture.server.getStatus().pendingRequests, 0);
});
