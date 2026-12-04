import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, utimes,rename,link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { FileStore, fileName, FILE_LIMITS } from '../src/files.js';
import { MediaStore } from '../src/media.js';
import { MediaCleanup } from '../src/media-cleanup.js';
import { OneBotServer } from '../src/onebot.js';
import { Store } from '../src/store.js';
import { Coordinator } from '../src/coordinator.js';
import type { DesktopBridge, RunOptions } from '../src/desktop.js';
import type { Config } from '../src/config.js';
import type { DesktopBinding, DesktopResult, Route } from '../src/types.js';
const route: Route = { selfId: '12345', kind: 'private', userId: '23456' };
async function fixture(t: import('node:test').TestContext) {
    const root = await mkdtemp(join(tmpdir(), 'agy-file-tests-')), cache = join(root, 'qq-cache');
    await mkdir(cache);
    t.after(async () => {
        assert.equal(dirname(root), resolve(tmpdir()));
        assert.ok(basename(root).startsWith('agy-file-tests-'));
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    });
    return { root, cache, files: new FileStore(root, [cache]) };
}
test('QQ documents retain their filenames and bytes in task-owned batches, including duplicate names', async (t) => {
    const f = await fixture(t), data = Buffer.from('timestamp,error\n1,测试失败');
    await writeFile(join(f.cache, 'cache.bin'), data);
    const id = randomUUID(), input = [{ id: 'qq-token', name: '错误记录.csv' }, { id: 'other-token', name: '错误记录.csv' }];
    const got = await f.files.cacheIncoming(id, route, input, async () => ({ file: join(f.cache, 'cache.bin') }));
    assert.deepEqual(got.map(i => i.name), ['1-错误记录.csv', '2-错误记录.csv']);
    assert.ok(got.every(i => i.path.startsWith(join(f.root, 'data/media', id, 'incoming-files'))));
    for (const item of got)
        assert.deepEqual(await readFile(item.path), data);
    assert.equal(got[0].sha256, got[1].sha256);
    const cleaner = new MediaCleanup({ rootDir: f.root });
    assert.equal((await cleaner.scan([id])).tasks[0].safe, true, 'incoming file batches are recognized by cleanup');
    for (const name of ['app.log', 'readme.txt', 'test.py', 'data.json', 'data.csv', 'doc.pdf', 'code.zip'])
        assert.equal(fileName(name), name);
    for (const name of ['../secret.txt', 'a.exe', 'a.LNK', 'CON.txt', 'ADS:stream', 'a.ps1', 'a.txt.'])
        assert.throws(() => fileName(name));
});
test('file limits and local path validation reject the whole input batch before model submission', async (t) => {
    const f = await fixture(t);
    let fetched = 0;
    await assert.rejects(f.files.cacheIncoming(randomUUID(), route, [{ id: 'x', name: 'x.log', size: FILE_LIMITS.perFile + 1 }], async () => { fetched++; return {}; }), /20 MiB/);
    assert.equal(fetched, 0);
    const outside = join(f.root, 'secret.txt');
    await writeFile(outside, 'secret');
    for (const path of [outside, 'https://example.invalid/a.txt']) {
        await assert.rejects(f.files.cacheIncoming(randomUUID(), route, [{ id: 'x', name: 'x.txt' }], async () => ({ file: path })), /目录|网址/);
    }
    const outsideDir = join(f.root, 'outside');
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, 'secret.txt'), 'secret');
    await symlink(outsideDir, join(f.cache, 'alias'), 'junction');
    await assert.rejects(f.files.cacheIncoming(randomUUID(), route, [{ id: 'x', name: 'x.txt' }], async () => ({ file: join(f.cache, 'alias', 'secret.txt') })), /超出允许目录/);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(f.files.cacheIncoming(randomUUID(), route, [{ id: 'x', name: 'x.txt' }], async () => ({}), { signal: abort.signal }));
});
test('generated files coexist with images, are revalidated on sending and participate in cache cleanup', async (t) => {
    const f = await fixture(t), id = randomUUID(), media = new MediaStore({ rootDir: f.root, qqCacheRoots: [f.cache] });
    await media.createOutputDirectory(id);
    const out = await f.files.createOutputDirectory(id);
    await writeFile(join(out, 'result.csv'), 'a,b\n1,2');
    await writeFile(join(out, 'readme.txt'), '处理完毕');
    assert.deepEqual(await media.collectOutputs(id), []);
    const files = await f.files.collectOutputs(id);
    assert.equal(files.length, 2);
    for (const file of files)
        await f.files.readStored(file);
    await writeFile(files[0].path, 'changed');
    await assert.rejects(f.files.readStored(files[0]), /发生变化/);
    const cleaner = new MediaCleanup({ rootDir: f.root });
    const scan = await cleaner.scan([id]);
    assert.equal(scan.tasks[0].safe, true);
    const result = await cleaner.cleanup({ allowedTaskIds: [id], guard: () => true });
    assert.equal(result.deleted.length, 1);
    assert.deepEqual(await readdir(join(f.root, 'data/media')), []);
});
test('output folders, oversized batches and reserved manifest names produce an explicit error', async (t) => {
    const f = await fixture(t);
    for (const kind of ['nested', 'too-many', 'manifest']) {
        const id = randomUUID(), out = await f.files.createOutputDirectory(id);
        if (kind === 'nested')
            await mkdir(join(out, 'src'));
        else if (kind === 'manifest')
            await writeFile(join(out, 'manifest.json'), '{}');
        else
            for (let i = 0; i < 5; i++)
                await writeFile(join(out, i + '.txt'), 'x');
        await assert.rejects(f.files.collectOutputs(id));
    }
});

test('generated documents preserve old mtimes and support atomic saves without adopting historical directories',async t=>{
  const f=await fixture(t),id=randomUUID(),path=await f.files.createOutputDirectory(id),temp=join(path,'save.tmp');
  const cancelled=new AbortController();cancelled.abort();await assert.rejects(f.files.collectOutputs(id,{signal:cancelled.signal}));
  await writeFile(temp,'report data');await utimes(temp,new Date(1000),new Date(1000));await rename(temp,join(path,'report.csv'));
  const [file]=await f.files.collectOutputs(id);assert.equal(await readFile(file.path,'utf8'),'report data');await f.files.readStored(file);
  await assert.rejects(f.files.createOutputDirectory(id));await assert.rejects(new FileStore(f.root,[f.cache]).collectOutputs(id),/没有创建/);
});

test('generated documents reject hardlinks, ancestor replacement, and source changes after reading',async t=>{
  const f=await fixture(t);
  for(const change of ['hardlink','ancestor','content','entry']){
    const id=randomUUID(),path=await f.files.createOutputDirectory(id),file=join(path,'one.txt');await writeFile(file,'original');
    if(change==='hardlink'){await link(file,join(path,'linked.txt'));}
    else if(change==='ancestor'){const parent=dirname(path);await rename(parent,parent+'-old');await mkdir(parent);await rename(join(parent+'-old','files'),path);}
    else{
      const files=f.files as any,read=files.read.bind(files);let injected=false;
      files.read=async(...args:any[])=>{const value=await read(...args);if(!injected){injected=true;await writeFile(change==='content'?file:join(path,'late.txt'),'changed');}return value;};
    }
    await assert.rejects(f.files.collectOutputs(id));
    const batches=await readdir(join(f.root,'data/media',id));assert.equal(batches.includes('outgoing-files'),false);
  }
});

test('documents changed during archive staging fail without publishing or retaining a partial batch',async t=>{
  const f=await fixture(t),id=randomUUID(),path=await f.files.createOutputDirectory(id);await writeFile(join(path,'one.txt'),'original');
  const files=f.files as any,commit=files.commit.bind(files);files.commit=async(...args:any[])=>{await writeFile(join(path,'one.txt'),'changed');return commit(...args);};
  await assert.rejects(f.files.collectOutputs(id));assert.deepEqual(await readdir(join(f.root,'data/media',id,'outgoing-files')),[]);
});
test('private debounce keeps ordinary files in order and a replay cannot append the same file twice', () => {
    const db = new Store(':memory:');
    try {
        const base = { ...route, segments: [], text: '分析这个报错', messageId: 'a' };
        const task = db.enqueuePrivate(base, 'message', 2000, 1000)!;
        const next = { ...base, text: '请查看并分析这些文件。', messageId: 'b', files: [{ id: 'native-id', name: 'crash.log', size: 10 }] };
        assert.equal(db.enqueuePrivate(next, 'message', 2000, 1500), undefined);
        assert.equal(db.enqueuePrivate(next, 'message', 2000, 1600), undefined);
        const saved = db.get(task.id)!;
        assert.deepEqual(saved.input_files, next.files);
        assert.match(saved.prompt, /分析这个报错[\s\S]*crash\.log/);
        assert.equal(db.next(3499), undefined);
        assert.equal(db.next(3500)?.id, task.id);
    }
    finally {
        db.close();
    }
});
for (const project of [undefined,{id:'project-files',name:'文件项目'}]) test(`real loopback OneBot input, desktop file read and result upload run once with durable delivery records (${project?'project':'ordinary'})`, async (t) => {
    const f = await fixture(t), db = new Store(':memory:'), qq = new OneBotServer({ host: '127.0.0.1', port: 0, token: 'file-test-token' });
    await writeFile(join(f.cache, 'crash.bin'), 'ERROR: example');
    const base: DesktopBinding = { endpoint: 'http://127.0.0.1:9222', targetId: 'fixture', targetTitle: 'test', conversationKey: 'id:fixture', conversationTitle: 'test',...(project?{project}:{}) };
    if(project)db.bindSession(route,base);
    const config: Config = { port: 18300, onebotPort: 18301, adminToken: 'fixture', onebotToken: 'fixture', allowedUserIds: ['23456'], allowedGroupIds: ['34567'], enabled: true, endpoints: [], desktop: base, timeoutMs: 10000, replyOnReceipt: false, typingIndicator: false };
    let calls = 0;
    const desktop = { async runConversation(_base: DesktopBinding, _saved: DesktopBinding | undefined, _label: string, prompt: string, options: RunOptions): Promise<DesktopResult> {
            calls++;
            assert.match(prompt, /crash\.log/);
            assert.match(prompt, /\[本轮 QQ 文件\]/);
            if(project)assert.doesNotMatch(prompt,/\[当前聊天\]|\[本轮消息\]|\[图片回传约定\]|\[文件回传约定\]/);
            else assert.match(prompt,/\[图片回传约定\][\s\S]*\[文件回传约定\]/);
            assert.equal(options.images, undefined, 'documents use file tools rather than image uploads');
            const task = db.list()[0];
            assert.ok(prompt.includes(JSON.stringify(task.files![0].path)),'The model receives the verified input file path');
            assert.equal(await readFile(task.files![0].path, 'utf8'), 'ERROR: example');
            const report=join(f.root, 'data/media', task.id, 'generated/files', 'report.txt');
            await writeFile(report, 'fixed');
            const written=new Date(Date.now()+1000);
            await utimes(report,written,written);
            await options.onBinding?.(base);
            return { status: 'completed', text: '分析完成' };
        } };
    const c = new Coordinator(config, db, qq, desktop as unknown as DesktopBridge, { files: f.files, media: new MediaStore({ rootDir: f.root, qqCacheRoots: [f.cache] }) });
    await qq.start();
    const ws = new WebSocket('ws://127.0.0.1:' + qq.getStatus().port + '/onebot', { headers: { Authorization: 'Bearer file-test-token', 'X-Self-ID': '12345' } });
    await once(ws, 'open');
    t.after(async () => { await c.shutdown(); ws.terminate(); await qq.close(); db.close(); });
    const actions: string[] = [];
    ws.on('message', raw => {
        const req = JSON.parse(raw.toString());
        actions.push(req.action);
        if (req.action === 'upload_private_file') {
            assert.equal(req.params.name, 'report.txt');
            assert.equal(req.params.user_id, '23456');
        }
        const data = req.action === 'get_file' ? { file: join(f.cache, 'crash.bin') } :
            req.action === 'upload_private_file' ? { file_id: 'uploaded-file-id' } : { message_id: 100 + actions.length };
        ws.send(JSON.stringify({ echo: req.echo, status: 'ok', retcode: 0, data }));
    });
    const event = (user = 23456) => JSON.stringify({ post_type: 'message', message_type: 'private', self_id: 12345, user_id: user, message_id: 101, message: [{ type: 'file', data: { file_id: 'opaque-file-id', file: 'crash.log', file_size: 14 } }] });
    ws.send(event(99999));
    await delay(20);
    assert.equal(actions.length, 0);
    ws.send(event());
    ws.send(event());
    for (let i = 0; i < 200 && !db.list().some(task => db.deliveries(task.id).length === 2 && (db.deliveries(task.id)[1] as {
        status: string;
    }).status === 'sent'); i++)
        await delay(10);
    assert.equal(calls, 1);
    assert.equal(db.list().length, 1);
    assert.equal(db.list()[0].error,null);
    assert.deepEqual(actions, ['get_file', 'send_private_msg', 'upload_private_file']);
    assert.equal((db.deliveries(db.list()[0].id)[1] as {
        kind: string;
    }).kind, 'file');
});
