import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createDownloadProgress, downloadLength } from '../scripts/snowcat/download-progress.mjs';
import { download, hash } from '../scripts/snowcat/lib.mjs';

async function fixture(run: (cache: string) => Promise<void>) {
  const cache = await mkdtemp(join(tmpdir(), 'agy-download-progress-'));
  try { await run(cache); }
  finally {
    assert.equal(dirname(resolve(cache)), resolve(tmpdir()));
    assert.ok(basename(cache).startsWith('agy-download-progress-'));
    await rm(cache, {recursive:true, force:true});
  }
}
const asset = (payload: string) => ({name:'source.zip', url:'https://example.invalid/source.zip', sha256:hash(payload)});

test('download progress counts streamed UTF-8 bytes and finishes after a verified file is published', async () => fixture(async cache => {
  const chunks = [Buffer.from('正文'), Buffer.from('\nasset bytes')];
  const payload = Buffer.concat(chunks), path = join(cache, 'source.zip');
  const events: Array<unknown> = [];
  const saved = await download(asset(payload.toString()), cache, {
    log:()=>{},
    request:async () => new Response(new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
    }), {headers:{'Content-Length':String(payload.length)}}),
    progress:({total}: {total:number}) => {
      assert.equal(total, payload.length);
      return {
        update:(bytes:number)=>events.push(bytes),
        verifying:()=>events.push('verifying'),
        complete:()=>events.push('complete'),
        fail:()=>assert.fail('A valid download must not fail'),
      };
    },
  });
  const content = await readFile(saved, 'utf8');
  assert.equal(saved, path);
  assert.equal(content, payload.toString());
  assert.deepEqual(events, [chunks[0].length, payload.length, 'verifying', 'complete']);
  assert.deepEqual(await readdir(cache), ['source.zip']);
}));

test('only identity responses with safe Content-Length values supply a progress total', () => {
  assert.equal(downloadLength(new Response('', {headers:{'Content-Length':'1234'}})), 1234);
  assert.equal(downloadLength(new Response('', {headers:{'Content-Length':'0'}})), 0);
  assert.equal(downloadLength(new Response('', {headers:{'Content-Length':'9', 'Content-Encoding':'identity'}})), 9);
  for (const headers of [{}, {'Content-Length':'invalid'}, {'Content-Length':'-1'},
    {'Content-Length':'9007199254740992'}, {'Content-Length':'42', 'Content-Encoding':'gzip'},
    {'Content-Length':'42', 'Content-Encoding':'br'}]) {
    assert.equal(downloadLength(new Response('', {headers})), undefined);
  }
});

test('interactive progress rewrites a bounded console line with byte counts, rate and a final newline', () => {
  let time = 0;
  const output: string[] = [];
  const progress = createDownloadProgress({name:'source.zip', total:1024 * 1024, now:()=>time,
    output:{isTTY:true, columns:80, write:(value:string)=>output.push(value)}});
  time = 500; progress.update(512 * 1024);
  assert.match(output.at(-1)!, /50\.0%.*512\.0 KiB.*1\.0 MiB.*MiB\/s.*ETA/);
  time = 1000; progress.update(1024 * 1024); progress.verifying();
  assert.equal(output.join('').includes('100.0%'), false, 'Do not report success before verification');
  progress.complete();
  assert.match(output.at(-1)!, /100\.0%.*Done\s*\n$/);
  assert.equal(output.filter(line=>line.endsWith('\n')).length, 1);
  assert.ok(output.every(line=>line.startsWith('\r') && line.trimEnd().length <= 80));
  const count = output.length;
  progress.update(1); progress.fail();
  assert.equal(output.length, count, 'The completed progress line stays closed');
});

test('redirected progress is throttled, readable and contains no console control characters', () => {
  let time = 0;
  const lines: string[] = [];
  const progress = createDownloadProgress({name:'qq.exe', total:10_000, now:()=>time,
    log:(line:string)=>lines.push(line), output:{isTTY:false, write:()=>assert.fail('No terminal writes')}});
  for (let i=1; i<=100; i++) { time += 100; progress.update(i * 100); }
  progress.verifying(); progress.complete();
  assert.ok(lines.length < 12, 'Chunk events must not flood a redirected log');
  assert.ok(lines.every(line=>line.startsWith('qq.exe: ') && !/[\r\n\x1b]/.test(line)));
  assert.match(lines.at(-1)!, /100\.0%.*9\.8 KiB.*Done$/);
});

test('unknown download sizes show received bytes and speed without a fabricated percentage', async () => fixture(async cache => {
  const lines: string[] = [];
  await download(asset('unknown size'), cache, {log:(line:string)=>lines.push(line), request:async()=>new Response('unknown size')});
  assert.ok(lines.some(line=>line.includes('12 B / unknown')));
  assert.match(lines.at(-1)!, /Done$/);
  assert.equal(lines.some(line=>/%|NaN|Infinity/.test(line)), false);
}));

test('checksum failures close progress, retry without publishing, and remove partial files', async () => fixture(async cache => {
  const lines: string[] = [];
  let requests = 0;
  await assert.rejects(download(asset('expected'), cache, {log:(line:string)=>lines.push(line),
    request:async()=>{requests++; return new Response('corrupt', {headers:{'Content-Length':'7'}});}}), /SHA-256 mismatch/);
  assert.equal(requests, 2);
  assert.equal(lines.filter(line=>line.endsWith('Failed')).length, 2);
  assert.ok(lines.some(line=>line.includes('(retry)')));
  assert.equal(lines.some(line=>line.includes('100.0%') || line.endsWith('Done')), false);
  assert.deepEqual(await readdir(cache), []);
}));

test('assets checked later by the installer do not claim a download-time checksum verification', async () => fixture(async cache => {
  const lines: string[] = [];
  const path = await download({name:'qq.exe', url:'https://example.invalid/qq.exe'}, cache, {
    log:(line:string)=>lines.push(line), request:async()=>new Response('installer bytes'),
  });
  assert.equal(await readFile(path, 'utf8'), 'installer bytes');
  assert.equal(lines.some(line=>line.includes('Verifying')), false);
  assert.match(lines.at(-1)!, /Done$/);
}));

test('stream interruption closes the failed bar and the retry starts with fresh counters', async () => fixture(async cache => {
  let requests = 0;
  const attempts: Array<{total:number; updates:number[]; state:string}> = [];
  const payload = 'complete bytes';
  const path = await download(asset(payload), cache, {log:()=>{},
    request:async()=>{
      requests++;
      if (requests === 1) return new Response(new ReadableStream({pull(controller) {controller.error(Error('connection reset'));}}), {headers:{'Content-Length':'1000'}});
      return new Response(payload, {headers:{'Content-Length':String(Buffer.byteLength(payload))}});
    },
    progress:({total}:{total:number})=>{
      const attempt = {total, updates:[] as number[], state:'downloading'}; attempts.push(attempt);
      return {update:(n:number)=>attempt.updates.push(n), verifying:()=>attempt.state='verifying',
        complete:()=>attempt.state='complete', fail:()=>attempt.state='failed'};
    },
  });
  assert.equal(await readFile(path, 'utf8'), payload);
  assert.equal(requests, 2);
  assert.equal(attempts[0].state, 'failed');
  assert.equal(attempts[1].state, 'complete');
  assert.deepEqual(attempts[1].updates, [Buffer.byteLength(payload)]);
  assert.deepEqual(await readdir(cache), ['source.zip']);
}));

test('verified cached files remain usable offline without starting a download progress bar', async () => fixture(async cache => {
  await writeFile(join(cache, 'source.zip'), 'cached');
  const path = await download(asset('cached'), cache, {offline:true,
    request:()=>assert.fail('No request for a verified cache'), progress:()=>assert.fail('No progress for a cache hit')});
  assert.equal(await readFile(path, 'utf8'), 'cached');
}));
