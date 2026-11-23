import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, writeFile, readdir, stat, rm, utimes, symlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.js';
import { DatabaseBackups, DatabaseBackupError } from '../src/database-backup.js';

function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
const message=(id:string)=>({selfId:'12345',kind:'private' as const,userId:'67890',messageId:id,text:'测试 '+id,segments:[]});
async function fixture(t:any){
  const prefix='agy-database-backup-',root=await mkdtemp(join(tmpdir(),prefix));
  const path=join(root,'source.sqlite'),store=new Store(path),directory=join(root,'exports');
  const backups=new DatabaseBackups(store,{directory});
  t.after(async()=>{await backups.close();store.close();assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith(prefix));await rm(root,{recursive:true,force:true});});
  return {root,path,store,directory,backups};
}
async function until(check:()=>Promise<boolean>){const end=Date.now()+3000;while(!await check()){if(Date.now()>end)assert.fail('timed out waiting for backup cleanup');await delay(5);}}
const empty=async(directory:string)=>readdir(directory).then(rows=>rows.length===0,error=>error.code==='ENOENT');

test('a live WAL store exports a verified standalone snapshot, preserves rowids and does not change task states',async t=>{
  const f=await fixture(t),first=f.store.enqueue(message('one'))!;
  f.store.update(first.id,'running');f.store.enqueue(message('deleted'));const last=f.store.enqueue(message('three'))!;
  const profile=f.store.createPersona('测试人设','完整的人设正文');
  // Keep committed pages in WAL while the main connection stays open.
  const source=new DatabaseSync(f.path);source.exec("DELETE FROM tasks WHERE prompt='测试 deleted'");
  const order=source.prepare('SELECT rowid,id FROM tasks ORDER BY rowid').all();
  source.close();assert.ok((await stat(f.path+'-wal')).size>0);
  await f.backups.useSnapshot(async snapshot=>{
    assert.match(snapshot.name,/^agy-qq-[A-Za-z0-9-]+\.sqlite$/);assert.ok(snapshot.size>100);
    assert.equal((await readFile(snapshot.path)).subarray(0,16).toString(),'SQLite format 3\0');
    const db=new DatabaseSync(snapshot.path,{readOnly:true});
    try{
      assert.deepEqual(db.prepare('SELECT rowid,id FROM tasks ORDER BY rowid').all(),order);
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
      assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode,'delete');
      assert.equal(db.prepare('SELECT content FROM persona_profiles WHERE id=?').get(profile.id)?.content,profile.content);
      assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(first.id)?.status,'running');
      assert.equal(db.prepare('SELECT id FROM tasks WHERE id=?').get(last.id)?.id,last.id);
    }finally{db.close();}
  });
  assert.equal(f.store.get(first.id)?.status,'running');assert.equal(f.backups.busy,false);assert.ok(await empty(f.directory));
  assert.ok(f.store.enqueue(message('after-export')));
});

test('one export slot covers download and concurrent writes remain available without pausing the bridge',async t=>{
  const f=await fixture(t),entered=deferred(),release=deferred();t.after(()=>release.resolve());
  const exporting=f.backups.useSnapshot(async()=>{entered.resolve();await release.promise;return 'downloaded';});
  await entered.promise;
  assert.equal(f.backups.busy,true);
  await assert.rejects(f.backups.useSnapshot(async()=>{}),error=>error instanceof DatabaseBackupError&&error.status===409);
  assert.ok(f.store.enqueue(message('during-download')));assert.equal(f.store.list().length,1);
  release.resolve();assert.equal(await exporting,'downloaded');assert.ok(await empty(f.directory));
});

test('copy failures and corrupt exports are redacted, never downloaded and always cleaned',async t=>{
  const f=await fixture(t);let downloaded=0;
  for(const copy of [async()=>{throw Error('SECRET /private/full/path disk error');},async(path:string)=>{await writeFile(path,'not sqlite');}]){
    const backups=new DatabaseBackups({backupTo:copy},{directory:f.directory});
    await assert.rejects(backups.useSnapshot(async()=>{downloaded++;}),error=>{
      assert.ok(error instanceof DatabaseBackupError);assert.doesNotMatch(error.message,/SECRET|private|full\/path/);return true;
    });
    assert.equal(downloaded,0);assert.ok(await empty(f.directory));await backups.close();
  }
  await f.backups.useSnapshot(async()=>{downloaded++;});assert.equal(downloaded,1);
});

test('disconnect or shutdown cancels an in-flight copy, waits for it to stop and releases temporary files',async t=>{
  const f=await fixture(t);
  for(const shutdown of [false,true]){
    const entered=deferred(),aborting=new AbortController();
    const backups=new DatabaseBackups({backupTo:async(_path,signal)=>{
      entered.resolve();signal!.throwIfAborted();await new Promise<void>((_,reject)=>signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true}));
    }},{directory:f.directory});
    const job=assert.rejects(backups.useSnapshot(async()=>assert.fail('Cancelled file cannot be downloaded'),aborting.signal),DatabaseBackupError);
    await entered.promise;
    if(shutdown)await backups.close();else aborting.abort();
    await job;assert.equal(backups.busy,false);assert.ok(await empty(f.directory));
    await backups.close();await assert.rejects(backups.useSnapshot(async()=>{}),/停止/);
  }
});

test('the native incremental copy can be cancelled without closing or corrupting the source',async t=>{
  const f=await fixture(t),db=new DatabaseSync(f.path);
  db.exec('CREATE TABLE filler(x); INSERT INTO filler VALUES(randomblob(8000000))');db.close();
  const abort=new AbortController(),copy=f.store.backupTo(join(f.root,'cancelled.sqlite'),abort.signal);
  abort.abort(new Error('cancelled native copy'));await assert.rejects(copy,/cancelled native copy/);
  assert.ok(f.store.enqueue(message('still-writable')));
  await f.backups.useSnapshot(async()=>{});
});

test('timeout is bounded and leaves no downloadable partial snapshot',async t=>{
  const f=await fixture(t),keepAlive=setTimeout(()=>{},1000);t.after(()=>clearTimeout(keepAlive));
  const backups=new DatabaseBackups({backupTo:async(_path,signal)=>{
    signal!.throwIfAborted();await new Promise<void>((_,reject)=>signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true}));
  }},{directory:f.directory,timeoutMs:15});
  await assert.rejects(backups.useSnapshot(async()=>assert.fail('Timed out copy cannot be downloaded')),error=>error instanceof DatabaseBackupError&&error.status===504);
  assert.ok(await empty(f.directory));await backups.close();
});

test('expired orphan cleanup is limited to marked export folders and preserves fresh, unknown and linked data',async t=>{
  const f=await fixture(t),now=Date.now(),marker='agy-to-qq database export v1\n';
  const make=async(name:string,old:boolean,owned=true,extra=false)=>{
    const dir=join(f.directory,name);await mkdir(dir,{recursive:true});await writeFile(join(dir,'snapshot.sqlite'),'partial snapshot');
    if(owned)await writeFile(join(dir,'.owner'),marker);
    if(extra)await writeFile(join(dir,'keep.txt'),'user file');
    if(old)await utimes(dir,new Date(now-25*60*60_000),new Date(now-25*60*60_000));return dir;
  };
  await make('export-old123',true);await make('export-new123',false);
  await make('export-user12',true,false);await make('export-extra1',true,true,true);
  const outside=join(f.root,'outside');await mkdir(outside);await writeFile(join(outside,'keep.txt'),'keep');
  let linked=false;try{await symlink(outside,join(f.directory,'export-link12'),process.platform==='win32'?'junction':'dir');linked=true;}catch{}
  await f.backups.prune();
  const entries=await readdir(f.directory);assert.ok(!entries.includes('export-old123'));
  for(const name of ['export-new123','export-user12','export-extra1',...(linked?['export-link12']:[])])assert.ok(entries.includes(name));
  assert.equal(await readFile(join(outside,'keep.txt'),'utf8'),'keep');
});

test('a linked temporary root is refused and no output is created in its target',async t=>{
  const f=await fixture(t),outside=join(f.root,'outside');await mkdir(outside);
  try{await symlink(outside,f.directory,process.platform==='win32'?'junction':'dir');}catch{return t.skip('Creating directory links is unavailable');}
  await assert.rejects(f.backups.useSnapshot(async()=>{}),DatabaseBackupError);assert.deepEqual(await readdir(outside),[]);
});

test('hourly cleanup removes expired owned exports and stops with the backup service',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const f=await fixture(t);await f.backups.start();
  const create=async(name:string)=>{
    const directory=join(f.directory,name);await mkdir(directory,{recursive:true});
    await writeFile(join(directory,'.owner'),'agy-to-qq database export v1\n');await writeFile(join(directory,'snapshot.sqlite'),'partial');
    const old=new Date(Date.now()-25*60*60_000);await utimes(directory,old,old);
  };
  await create('export-hourly');t.mock.timers.tick(60*60_000);await until(()=>empty(f.directory));
  await f.backups.close();await create('export-keep12');t.mock.timers.tick(60*60_000);await delay(10);
  assert.ok((await readdir(f.directory)).includes('export-keep12'));
});
