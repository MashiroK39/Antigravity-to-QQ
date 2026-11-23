import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rename, rm, rmdir, symlink, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MediaCleanup, MediaCleanupError } from '../src/media-cleanup.js';
import { MediaStore } from '../src/media.js';
import { readdirSync, renameSync, symlinkSync } from 'node:fs';

const first='11111111-1111-1111-1111-111111111111';
const second='22222222-2222-2222-2222-222222222222';
const batch='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGJkAAAAASUVORK5CYII=','base64');
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done});return {promise,resolve}}
async function fixture(){
  const prefix='agy-media-cleanup-test-',root=await mkdtemp(join(tmpdir(),prefix));
  const mediaRoot=join(root,'data/media'),qqCache=join(root,'runtime/snowcat/qq-data');
  await mkdir(mediaRoot,{recursive:true});await mkdir(qqCache,{recursive:true});await writeFile(join(qqCache,'original.png'),png);
  const cleanup=new MediaCleanup({rootDir:root});
  async function generated(id=first,name='result.png',bytes=png){const directory=join(mediaRoot,id,'generated');await mkdir(directory,{recursive:true});await writeFile(join(directory,name),bytes);return join(directory,name)}
  async function clean(){assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith(prefix));await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50})}
  return {root,mediaRoot,qqCache,cleanup,generated,clean};
}

test('scan reports known, unknown and unsafe directories; default cleanup never authorizes unknown tasks',async()=>{
  const f=await fixture();
  try{
    await f.generated();await f.generated(second);await mkdir(join(f.mediaRoot,'unrelated'));
    await writeFile(join(f.mediaRoot,'unrelated','keep.txt'),'keep');
    const initial=await f.cleanup.scan();assert.equal(initial.tasks.length,3);assert.equal(initial.skippedCount,3);assert.equal(initial.totalBytes,0);
    const scan=await f.cleanup.scan([first]);
    assert.equal(scan.tasks.find(task=>task.taskId===first)?.safe,true);
    assert.equal(scan.tasks.find(task=>task.taskId===second)?.reason,'unknown-task');
    assert.equal(scan.totalBytes,png.length);assert.equal(scan.reclaimableBytes,png.length);assert.equal(scan.fileCount,1);
    let guards=0;const empty=await f.cleanup.cleanup({allowedTaskIds:[],guard:()=>{guards++;return true}});
    assert.equal(empty.deleted.length,0);assert.equal(guards,0);assert.equal(empty.skipped.length,3);
    assert.deepEqual(await readFile(join(f.qqCache,'original.png')),png);
  }finally{await f.clean()}
});

test('cleanup deletes only authorized task archives, generated files and partial batches while preserving QQ cache and other tasks',async()=>{
  const f=await fixture();
  try{
    const media=new MediaStore({rootDir:f.root,qqCacheRoots:[f.qqCache]});
    await media.cacheIncoming(first,{selfId:'12345',kind:'private',userId:'54321'},[{file:'image.png'}],async()=>({file:join(f.qqCache,'original.png')}));
    const generated=await media.createOutputDirectory(first);await writeFile(join(generated,'result.png'),png);await media.collectOutputs(first);
    await writeFile(join(generated,'failed.svg'),'<svg/>');
    const partial=join(f.mediaRoot,first,`.incoming-${batch}.partial`);await mkdir(partial);await writeFile(join(partial,'incoming-1.png'),png);
    await f.generated(second);
    const before=await f.cleanup.scan([first]);const expected=before.tasks.find(task=>task.taskId===first)!;assert.equal(expected.safe,true);assert.equal(expected.fileCount,7);
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:id=>id===first});
    assert.deepEqual(result.deleted,[{taskId:first,directoryName:first,bytes:expected.bytes,fileCount:7}]);
    assert.equal(result.deletedBytes,expected.bytes);assert.equal(result.deletedFiles,7);
    await assert.rejects(stat(join(f.mediaRoot,first)),{code:'ENOENT'});
    assert.deepEqual(await readFile(join(f.mediaRoot,second,'generated/result.png')),png);
    assert.deepEqual(await readFile(join(f.qqCache,'original.png')),png);
    assert.deepEqual(await readdir(f.mediaRoot),[second]);
  }finally{await f.clean()}
});

test('missing media directory is a no-op and cleanup never creates cache paths',async()=>{
  const f=await fixture();
  try{
    await rmdir(f.mediaRoot);await rmdir(join(f.root,'data'));
    assert.deepEqual(await f.cleanup.scan([first]),{tasks:[],totalBytes:0,fileCount:0,reclaimableBytes:0,skippedCount:0});
    assert.deepEqual(await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true}),{deleted:[],skipped:[],deletedBytes:0,deletedFiles:0});
    await assert.rejects(stat(join(f.root,'data')),{code:'ENOENT'});
  }finally{await f.clean()}
});

test('active or otherwise protected tasks are skipped under the shared task lock without renaming files',async()=>{
  const f=await fixture();
  try{
    const file=await f.generated();
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>false});
    assert.deepEqual(result.skipped,[{taskId:first,directoryName:first,reason:'guard'}]);
    assert.deepEqual(await readFile(file),png);assert.deepEqual(await readdir(f.mediaRoot),[first]);
  }finally{await f.clean()}
});

test('invalid task IDs and path traversal are rejected before filesystem mutation',async()=>{
  const f=await fixture();
  try{
    await f.generated();
    for(const taskId of ['../runtime',first+'/../../runtime','task-1','C:\\outside']){
      await assert.rejects(f.cleanup.cleanup({allowedTaskIds:[taskId],guard:()=>true}),error=>error instanceof MediaCleanupError&&error.code==='unsafe-path');
      await assert.rejects(f.cleanup.withReadLock(taskId,async()=>{}),error=>error instanceof MediaCleanupError&&error.code==='unsafe-path');
    }
    assert.throws(()=>new MediaCleanup({rootDir:'relative'}),MediaCleanupError);
    assert.throws(()=>new MediaCleanup({rootDir:'\\\\server\\share'}),MediaCleanupError);
    assert.deepEqual(await readdir(f.mediaRoot),[first]);
  }finally{await f.clean()}
});

test('junctions at task and media roots are never followed or removed',async()=>{
  const f=await fixture();
  try{
    const outside=join(f.root,'outside');await mkdir(outside);await writeFile(join(outside,'keep.png'),png);
    await symlink(outside,join(f.mediaRoot,first),process.platform==='win32'?'junction':'dir');
    const scan=await f.cleanup.scan([first]);assert.equal(scan.tasks[0].safe,false);assert.equal(scan.tasks[0].reason,'unsafe-path');
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true});assert.equal(result.deleted.length,0);
    assert.deepEqual(await readFile(join(outside,'keep.png')),png);
    await rm(join(f.mediaRoot,first));await rmdir(f.mediaRoot);
    await symlink(outside,f.mediaRoot,process.platform==='win32'?'junction':'dir');
    await assert.rejects(new MediaCleanup({rootDir:f.root}).scan([first]),error=>error instanceof MediaCleanupError&&error.code==='unsafe-path');
    assert.deepEqual(await readFile(join(outside,'keep.png')),png);
  }finally{await f.clean()}
});

test('unknown task structure, nested generated directories and child links cause the whole task to be skipped',async()=>{
  const f=await fixture();
  try{
    const file=await f.generated();await mkdir(join(f.mediaRoot,first,'generated','nested'));
    let result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true});assert.equal(result.deleted.length,0);assert.deepEqual(await readFile(file),png);
    await rmdir(join(f.mediaRoot,first,'generated','nested'));
    await symlink(f.qqCache,join(f.mediaRoot,first,'generated','escape'),process.platform==='win32'?'junction':'dir');
    result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true});assert.equal(result.deleted.length,0);assert.deepEqual(await readFile(join(f.qqCache,'original.png')),png);
    await rm(join(f.mediaRoot,first,'generated','escape'));
    await writeFile(join(f.mediaRoot,first,'unexpected.txt'),'keep');
    result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true});assert.equal(result.skipped[0].reason,'unknown-structure');assert.deepEqual(await readFile(file),png);
  }finally{await f.clean()}
});

test('an interrupted cleanup quarantine retains its task ownership and can be resumed only when authorized',async()=>{
  const f=await fixture();
  try{
    await f.generated();const quarantine=`.cleanup-${first}-${batch}`;await rename(join(f.mediaRoot,first),join(f.mediaRoot,quarantine));
    assert.equal((await f.cleanup.scan()).tasks[0].reason,'unknown-task');
    const scan=await f.cleanup.scan([first]);assert.equal(scan.tasks[0].safe,true);assert.equal(scan.tasks[0].taskId,first);
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true});assert.equal(result.deleted[0].directoryName,quarantine);assert.deepEqual(await readdir(f.mediaRoot),[]);
  }finally{await f.clean()}
});

test('directory identity replacement between authorization and deletion is detected without deleting either tree',async()=>{
  const f=await fixture();
  try{
    await f.generated();let guards=0;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:async()=>{
      if(++guards===2){await rename(join(f.mediaRoot,first),join(f.mediaRoot,'original-preserved'));await f.generated(first,'replacement.png',Buffer.from('new owned bytes'))}
      return true;
    }});
    assert.equal(result.deleted.length,0);assert.equal(result.skipped[0].reason,'changed');
    assert.deepEqual(await readFile(join(f.mediaRoot,'original-preserved/generated/result.png')),png);
    assert.equal(await readFile(join(f.mediaRoot,first,'generated/replacement.png'),'utf8'),'new owned bytes');
  }finally{await f.clean()}
});

test('new files added by the final guard are noticed before removing any staged content',async()=>{
  const f=await fixture();
  try{
    await f.generated();let guards=0;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:async()=>{
      if(++guards===3){const name=(await readdir(f.mediaRoot)).find(name=>name.startsWith('.cleanup-'))!;await writeFile(join(f.mediaRoot,name,'generated/late.png'),png)}
      return true;
    }});
    assert.equal(result.deleted.length,0);assert.equal(result.skipped[0].reason,'changed');
    assert.deepEqual(await readFile(join(f.mediaRoot,first,'generated/result.png')),png);
    assert.deepEqual(await readFile(join(f.mediaRoot,first,'generated/late.png')),png);
  }finally{await f.clean()}
});

test('a changed final guard restores an untouched renamed directory instead of removing protected images',async()=>{
  const f=await fixture();
  try{
    const file=await f.generated();let guards=0;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>++guards<3});
    assert.equal(result.deleted.length,0);assert.equal(result.skipped[0].reason,'guard');assert.deepEqual(await readFile(file),png);
    assert.deepEqual(await readdir(f.mediaRoot),[first]);
  }finally{await f.clean()}
});

test('preview read lock completes before cleanup checks authorization or deletes files',async()=>{
  const f=await fixture(),entered=deferred(),release=deferred();
  try{
    const file=await f.generated();let guards=0,finished=false;
    const reading=f.cleanup.withReadLock(first,async()=>{entered.resolve();await release.promise;assert.deepEqual(await readFile(file),png)});
    await entered.promise;
    const cleaning=f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>{guards++;return true}}).then(result=>{finished=true;return result});
    await delay(20);assert.equal(guards,0);assert.equal(finished,false);
    release.resolve();await reading;const result=await cleaning;assert.equal(result.deleted.length,1);
    await assert.rejects(f.cleanup.withReadLock(first,()=>readFile(file)),{code:'ENOENT'});
  }finally{release.resolve();await f.clean()}
});

test('concurrent cleanup calls serialize per task and cannot double-count a deletion',async()=>{
  const f=await fixture();
  try{
    await f.generated();const [a,b]=await Promise.all([f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true}),f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true})]);
    assert.equal(a.deleted.length+b.deleted.length,1);assert.equal(a.deletedBytes+b.deletedBytes,png.length);assert.deepEqual(await readdir(f.mediaRoot),[]);
  }finally{await f.clean()}
});

test('a previously observed media root cannot be silently replaced by another directory',async()=>{
  const f=await fixture();
  try{
    await f.generated();await f.cleanup.scan([first]);await rename(f.mediaRoot,join(f.root,'data/media-old'));await mkdir(f.mediaRoot);
    await assert.rejects(f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true}),error=>error instanceof MediaCleanupError&&error.code==='changed');
    assert.deepEqual(await readFile(join(f.root,'data/media-old',first,'generated/result.png')),png);
  }finally{await f.clean()}
});

test('preview fingerprints authorize only an unchanged tree, including exact directory ownership',async()=>{
  const f=await fixture();
  try{
    await f.generated();const preview=await f.cleanup.scan([first]);
    assert.match(preview.tasks[0].fingerprint,/^[a-f0-9]{64}$/);
    assert.equal((await f.cleanup.scan([first])).tasks[0].fingerprint,preview.tasks[0].fingerprint);
    const expected=new Map(preview.tasks.map(task=>[task.directoryName,task.fingerprint]));
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],expectedFingerprints:expected,guard:()=>true});
    assert.equal(result.deleted.length,1);assert.deepEqual(await readdir(f.mediaRoot),[]);
  }finally{await f.clean()}
});

test('adding a file after preview invalidates the entire approved directory and preserves all files',async()=>{
  const f=await fixture();
  try{
    const original=await f.generated(),preview=await f.cleanup.scan([first]);
    const expected=new Map(preview.tasks.map(task=>[task.directoryName,task.fingerprint]));
    const added=await f.generated(first,'added.png');
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],expectedFingerprints:expected,guard:()=>true});
    assert.equal(result.deleted.length,0);assert.equal(result.skipped[0].reason,'changed');
    assert.deepEqual(await readFile(original),png);assert.deepEqual(await readFile(added),png);
    assert.deepEqual(await readdir(f.mediaRoot),[first]);
  }finally{await f.clean()}
});

test('replacing a same-name same-size file after preview invalidates its identity even when content is identical',async()=>{
  const f=await fixture();
  try{
    const file=await f.generated(),preview=await f.cleanup.scan([first]);
    const expected=new Map(preview.tasks.map(task=>[task.directoryName,task.fingerprint]));
    await unlink(file);await writeFile(file,png);
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],expectedFingerprints:expected,guard:()=>true});
    assert.equal(result.deleted.length,0);assert.equal(result.skipped[0].reason,'changed');assert.deepEqual(await readFile(file),png);
  }finally{await f.clean()}
});

test('new directories for an approved task are outside the preview, and the caller cannot mutate the plan during an await',async()=>{
  const f=await fixture();
  try{
    await f.generated();const preview=await f.cleanup.scan([first]);
    const expected=new Map(preview.tasks.map(task=>[task.directoryName,task.fingerprint]));
    const extra=`.cleanup-${first}-${batch}`;await mkdir(join(f.mediaRoot,extra,'generated'),{recursive:true});await writeFile(join(f.mediaRoot,extra,'generated/extra.png'),png);
    const extraFingerprint=(await f.cleanup.scan([first])).tasks.find(task=>task.directoryName===extra)!.fingerprint;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],expectedFingerprints:expected,guard:async()=>{
      expected.set(extra,extraFingerprint);await Promise.resolve();return true;
    },finalCheck:()=>true});
    assert.equal(result.deleted.length,1);assert.equal(result.deleted[0].directoryName,first);
    assert.equal(result.skipped.find(task=>task.directoryName===extra)?.reason,'changed');
    assert.deepEqual(await readFile(join(f.mediaRoot,extra,'generated/extra.png')),png);
  }finally{await f.clean()}
});

test('a policy change queued after the last awaited guard prevents all unlink operations',async()=>{
  const f=await fixture();
  try{
    const path=await f.generated();let allowed=true,calls=0;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>{
      if(++calls===3)queueMicrotask(()=>{allowed=false});
      return allowed;
    }});
    assert.equal(result.deleted.length,0);assert.equal(result.deletedFiles,0);assert.equal(result.deletedBytes,0);assert.equal(result.skipped[0].reason,'guard');
    assert.deepEqual(await readFile(path),png);assert.deepEqual(await readdir(f.mediaRoot),[first]);
  }finally{await f.clean()}
});

test('asynchronous guards require a synchronous final gate and rejected final promises are handled safely',async()=>{
  const f=await fixture();
  try{
    const path=await f.generated();
    let result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:async()=>true});
    assert.equal(result.deletedFiles,0);assert.equal(result.skipped[0].reason,'guard');assert.deepEqual(await readFile(path),png);
    let calls=0;
    result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:async()=>{if(++calls===4)throw new Error('final async failure');return true}});
    assert.equal(result.deletedFiles,0);assert.equal(result.skipped[0].reason,'guard');assert.deepEqual(await readFile(path),png);
    result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:async()=>true,finalCheck:()=>true});
    assert.equal(result.deleted.length,1);assert.equal(result.deletedFiles,1);
  }finally{await f.clean()}
});

test('policy changes between individual files stop removal and partial byte/file totals remain accurate',async()=>{
  const f=await fixture();
  try{
    await f.generated(first,'a.png');await f.generated(first,'b.png');let allowed=true,checks=0;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true,finalCheck:()=>{
      if(++checks===1)setImmediate(()=>{allowed=false});
      return allowed;
    }});
    assert.equal(result.deleted.length,0);assert.equal(result.deletedFiles,1);assert.equal(result.deletedBytes,png.length);assert.equal(result.skipped[0].reason,'guard');
    const quarantine=result.skipped[0].directoryName;assert.match(quarantine,/^\.cleanup-/);
    assert.deepEqual(await readdir(join(f.mediaRoot,quarantine,'generated')),['b.png']);
    const preview=await f.cleanup.scan([first]);assert.equal(preview.tasks[0].safe,true);assert.equal(preview.tasks[0].fileCount,1);
    const resumed=await f.cleanup.cleanup({allowedTaskIds:[first],expectedFingerprints:new Map(preview.tasks.map(task=>[task.directoryName,task.fingerprint])),guard:()=>true});
    assert.equal(resumed.deleted.length,1);assert.equal(resumed.deletedFiles,1);assert.equal(resumed.deletedBytes,png.length);assert.deepEqual(await readdir(f.mediaRoot),[]);
  }finally{await f.clean()}
});

test('empty-directory removals also require the final guard and interrupted archive deletion can resume after its manifest is gone',async()=>{
  const f=await fixture();
  try{
    const media=new MediaStore({rootDir:f.root,qqCacheRoots:[f.qqCache]});
    await media.cacheIncoming(first,{selfId:'12345',kind:'private',userId:'54321'},[{file:'image.png'}],async()=>({file:join(f.qqCache,'original.png')}));
    const before=await f.cleanup.scan([first]);assert.equal(before.fileCount,2);let checks=0;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true,finalCheck:()=>++checks<=2});
    assert.equal(result.deleted.length,0);assert.equal(result.deletedFiles,2);assert.equal(result.deletedBytes,before.totalBytes);assert.equal(result.skipped[0].reason,'guard');
    const preview=await f.cleanup.scan([first]);assert.equal(preview.tasks[0].safe,true);assert.equal(preview.tasks[0].fileCount,0);
    const resumed=await f.cleanup.cleanup({allowedTaskIds:[first],expectedFingerprints:new Map(preview.tasks.map(task=>[task.directoryName,task.fingerprint])),guard:()=>true});
    assert.equal(resumed.deleted.length,1);assert.equal(resumed.deletedFiles,0);assert.equal(resumed.deletedBytes,0);assert.deepEqual(await readdir(f.mediaRoot),[]);
  }finally{await f.clean()}
});

test('the final synchronous path check rejects an ancestor junction replacement before unlink',async()=>{
  const f=await fixture();
  try{
    await f.generated(first,'original.png');let changed=false;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true,finalCheck:()=>{
      if(!changed){changed=true;const directory=readdirSync(f.mediaRoot).find(name=>name.startsWith('.cleanup-'))!;
        const root=join(f.mediaRoot,directory);renameSync(join(root,'generated'),join(root,'preserved'));
        symlinkSync(f.qqCache,join(root,'generated'),process.platform==='win32'?'junction':'dir');}
      return true;
    }});
    assert.equal(result.deletedFiles,0);assert.equal(result.skipped[0].reason,'changed');assert.deepEqual(await readFile(join(f.qqCache,'original.png')),png);
    assert.deepEqual(await readFile(join(f.mediaRoot,first,'preserved/original.png')),png);
  }finally{await f.clean()}
});

test('an error after deleting an outgoing image preserves its manifest and reports the completed deletion',async()=>{
  const f=await fixture();
  try{
    const originalArchive=join(f.mediaRoot,first,`outgoing-${batch}`);
    await mkdir(originalArchive,{recursive:true});
    await writeFile(join(originalArchive,'outgoing-1.png'),png);await writeFile(join(originalArchive,'manifest.json'),'{}');
    let checks=0;
    const result=await f.cleanup.cleanup({allowedTaskIds:[first],guard:()=>true,finalCheck:()=>{
      if(++checks===2)throw new Error('policy state unavailable');
      return true;
    }});
    assert.equal(result.deleted.length,0);assert.equal(result.deletedFiles,1);assert.equal(result.deletedBytes,png.length);assert.equal(result.skipped[0].reason,'io');
    const quarantine=join(f.mediaRoot,result.skipped[0].directoryName),archive=(await readdir(quarantine)).find(name=>name.startsWith('outgoing-'))!;
    assert.deepEqual(await readdir(join(quarantine,archive)),['manifest.json']);
    const preview=await f.cleanup.scan([first]);assert.equal(preview.tasks[0].safe,true);assert.equal(preview.tasks[0].fileCount,1);
    const resumed=await f.cleanup.cleanup({allowedTaskIds:[first],expectedFingerprints:new Map(preview.tasks.map(task=>[task.directoryName,task.fingerprint])),guard:()=>true});
    assert.equal(resumed.deleted.length,1);assert.equal(resumed.deletedFiles,1);assert.equal(resumed.deletedBytes,preview.totalBytes);assert.deepEqual(await readdir(f.mediaRoot),[]);
  }finally{await f.clean()}
});

test('missing manifests are allowed only for empty archives inside a task quarantine',async()=>{
  const f=await fixture();
  try{
    await mkdir(join(f.mediaRoot,first,`incoming-${batch}`),{recursive:true});
    const quarantine=`.cleanup-${second}-${batch}`,archive=join(f.mediaRoot,quarantine,`incoming-${batch}`);
    await mkdir(archive,{recursive:true});await writeFile(join(archive,'incoming-1.png'),png);
    const scan=await f.cleanup.scan([first,second]);assert.equal(scan.tasks.length,2);
    for(const task of scan.tasks){assert.equal(task.safe,false);assert.equal(task.reason,'unknown-structure')}
    const result=await f.cleanup.cleanup({allowedTaskIds:[first,second],guard:()=>true});
    assert.equal(result.deleted.length,0);assert.equal(result.deletedFiles,0);assert.deepEqual(await readFile(join(archive,'incoming-1.png')),png);
  }finally{await f.clean()}
});
