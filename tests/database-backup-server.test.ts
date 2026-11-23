import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { DatabaseBackups } from '../src/database-backup.js';
import { managementServer } from '../src/server.js';
import type { Coordinator } from '../src/coordinator.js';
import type { Config } from '../src/config.js';

function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
async function until(check:()=>Promise<boolean>){const end=Date.now()+3000;while(!await check()){if(Date.now()>end)assert.fail('Backup did not settle');await delay(5);}}
async function fixture(t:any){
  const prefix='agy-backup-api-',root=await mkdtemp(join(tmpdir(),prefix));
  const store=new Store(join(root,'source.sqlite')),directory=join(root,'exports'),backups=new DatabaseBackups(store,{directory});
  const config:Config={port:0,onebotPort:18301,adminToken:'a'.repeat(64),onebotToken:'b'.repeat(64),allowedUserIds:['12345'],allowedGroupIds:[],enabled:true,endpoints:['http://127.0.0.1:9222'],timeoutMs:10000};
  let qqActions=0;
  const coordinator={config,store,qq:{getStatus:()=>({connectionCount:1,pendingRequests:0,selfIds:['12345']}),send:()=>{qqActions++;}},desktop:{},getStatus:()=>({blockers:[],hasUnfinishedTasks:true}),pump:async()=>{}} as unknown as Coordinator;
  const server=managementServer(config,coordinator,undefined,undefined,undefined,undefined,backups);
  server.listen(0,'127.0.0.1');await once(server,'listening');config.port=(server.address() as {port:number}).port;
  t.after(async()=>{await backups.close();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));store.close();assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith(prefix));await rm(root,{recursive:true,force:true});});
  const url=`http://127.0.0.1:${config.port}/api/backups/database`,headers={Authorization:`Bearer ${config.adminToken}`,'Content-Type':'application/json'};
  const post=(body:unknown={},extra:RequestInit={})=>fetch(url,{method:'POST',headers,body:JSON.stringify(body),...extra});
  const cleaned=()=>until(async()=>!backups.busy&&(await readdir(directory).catch(()=>[])).length===0);
  return {root,store,directory,backups,config,server,url,headers,post,cleaned,qqActions:()=>qqActions};
}

test('authenticated export works with a running task and streams only a valid standalone database',async t=>{
  const f=await fixture(t);
  const task=f.store.enqueue({selfId:'12345',kind:'private',userId:'67890',messageId:'1',text:'test snapshot',segments:[]})!;f.store.update(task.id,'running');
  const response=await f.post();assert.equal(response.status,200);
  assert.equal(response.headers.get('content-type'),'application/octet-stream');assert.equal(response.headers.get('cache-control'),'no-store');
  assert.match(response.headers.get('content-disposition')!,/^attachment; filename="agy-qq-[A-Za-z0-9-]+\.sqlite"$/);
  const bytes=Buffer.from(await response.arrayBuffer());assert.equal(bytes.length,Number(response.headers.get('content-length')));
  assert.equal(bytes.subarray(0,16).toString(),'SQLite format 3\0');
  await writeFile(join(f.root,'downloaded.sqlite'),bytes);const copy=new DatabaseSync(join(f.root,'downloaded.sqlite'),{readOnly:true});
  try{assert.equal(copy.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');assert.equal(copy.prepare('SELECT status FROM tasks WHERE id=?').get(task.id)?.status,'running');}finally{copy.close();}
  await f.cleaned();assert.equal(f.config.enabled,true);assert.equal(f.store.get(task.id)?.status,'running');assert.equal(f.qqActions(),0);
});

test('export enforces authentication, loopback Host, same Origin and an empty request without accepting output paths',async t=>{
  const f=await fixture(t);
  assert.equal((await f.post({}, {headers:{'Content-Type':'application/json'}})).status,401);
  assert.equal((await f.post({}, {headers:{...f.headers,Origin:'https://attacker.invalid'}})).status,403);
  const wrongHost=await new Promise<number|undefined>((done,fail)=>{
    const request=httpRequest(f.url,{method:'POST',headers:{...f.headers,Host:'attacker.invalid'}},res=>{res.resume();done(res.statusCode);});request.on('error',fail);request.end('{}');
  });assert.equal(wrongHost,403);
  for(const body of [{path:'../source.sqlite'},{filename:'overwrite.sqlite'},{includeConfig:true}])assert.equal((await f.post(body)).status,400);
  assert.equal((await fetch(f.url+'?path=x',{method:'POST',headers:f.headers,body:'{}'})).status,400);
  assert.equal((await fetch(f.url,{headers:f.headers})).status,404);
  assert.equal(f.backups.busy,false);assert.deepEqual(await readdir(f.directory).catch(()=>[]),[]);
});

test('a second request is rejected without duplicate export and disconnect cleans a partially created copy',async t=>{
  const f=await fixture(t),entered=deferred(),release=deferred();let calls=0,disconnect=true;
  const copy=f.store.backupTo.bind(f.store);
  f.store.backupTo=async(path,signal)=>{
    calls++;entered.resolve();
    if(disconnect){signal!.throwIfAborted();await new Promise<void>((_,reject)=>signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true}));}
    else {await release.promise;await copy(path,signal);}
  };
  const abort=new AbortController(),first=assert.rejects(f.post({}, {signal:abort.signal}));
  await entered.promise;
  const second=await f.post();assert.equal(second.status,409);assert.match((await second.json() as any).error,/正在导出/);assert.equal(calls,1);
  abort.abort();await first;await f.cleaned();
  disconnect=false;release.resolve();const retry=await f.post();assert.equal(retry.status,200);await retry.arrayBuffer();await f.cleaned();assert.equal(calls,2);
});

test('failed exports never return SQLite bytes or internal errors and a subsequent request can succeed',async t=>{
  const f=await fixture(t),copy=f.store.backupTo.bind(f.store);
  f.store.backupTo=async()=>{throw Error('SQLITE SECRET /private/path');};
  const failed=await f.post();assert.equal(failed.status,500);const text=await failed.text();assert.doesNotMatch(text,/SQLITE|SECRET|private/);
  assert.equal(failed.headers.get('content-disposition'),null);await f.cleaned();
  f.store.backupTo=copy;const retry=await f.post();assert.equal(retry.status,200);await retry.arrayBuffer();await f.cleaned();
});
