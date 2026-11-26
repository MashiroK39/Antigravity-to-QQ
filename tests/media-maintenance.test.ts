import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {performance} from 'node:perf_hooks';
import type { Config } from '../src/config.js';
import { MediaCleanup } from '../src/media-cleanup.js';
import { MediaMaintenance } from '../src/media-maintenance.js';
import { MediaStore } from '../src/media.js';
import { Store } from '../src/store.js';
import type { TaskStatus } from '../src/types.js';

const HOUR=3_600_000,DAY=24*HOUR,NOW=Date.UTC(2026,10,20,12);
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGJkAAAAASUVORK5CYII=','base64');
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done});return {promise,resolve}}
async function exists(path:string){try{await stat(path);return true}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error}}
async function eventually(check:()=>boolean,message:string){const until=Date.now()+2000;while(!check()){if(Date.now()>until)assert.fail(message);await delay(2)}}
async function ageTree(path:string,at:number){for(const entry of await readdir(path,{withFileTypes:true})){const child=join(path,entry.name);if(entry.isDirectory())await ageTree(child,at);else await utimes(child,new Date(at),new Date(at))}await utimes(path,new Date(at),new Date(at))}

async function fixture(options:{defaultPolicy?:boolean;enabled?:boolean;days?:number;gated?:boolean}={}){
  const prefix='agy-media-maintenance-test-',root=await mkdtemp(join(tmpdir(),prefix));
  const source=join(root,'source-cache');await mkdir(source);await writeFile(join(source,'source.png'),png);
  const state={activeTaskId:undefined as string|undefined,activeTaskIds:undefined as string[]|undefined,qqBusy:false,selfIds:['12345']};
  const config=(options.defaultPolicy?{}:{mediaRetention:{enabled:options.enabled??false,days:options.days??7}}) as Config;
  let clock=NOW,serial=0;
  const dbPath=join(root,'fixture.sqlite'),store=new Store(dbPath),aging=new DatabaseSync(dbPath);
  const media=new MediaStore({rootDir:root,qqCacheRoots:[source]});
  const gate=deferred(),entered=deferred();let gateNext=options.gated??false;
  class Bridge extends MediaCleanup {
    override async scan(known:readonly string[]=[]){if(gateNext){gateNext=false;entered.resolve();await gate.promise}return super.scan(known)}
  }
  const bridge=new Bridge({rootDir:root});
  const service=new MediaMaintenance(config,store,()=>state,{rootDir:root,now:()=>clock,bridge,initialDelayMs:10,intervalMs:40});
  async function task(options:{status?:TaskStatus;taskAgeDays?:number;treeAgeDays?:number;delivery?:'sent'|'sending'|'uncertain';file?:string}={}){
    const imageId=options.file??'source.png';
    const value=store.enqueue({selfId:'12345',kind:'private',userId:'54321',messageId:String(++serial),text:'fixture '+serial,segments:[],images:[{file:imageId}]})!;
    const attachments=await media.cacheIncoming(value.id,value.route,value.input_images,async()=>({file:join(source,'source.png')}));
    store.setAttachments(value.id,attachments);await media.createOutputDirectory(value.id);
    store.update(value.id,options.status??'completed','fixture result');
    if(options.delivery){const delivery=store.beginDelivery(value.id,0,'fixture reply')!;if(options.delivery==='sent')store.deliveryDone(delivery,'123');else if(options.delivery==='uncertain')store.deliveryFailed(delivery,'uncertain fixture')}
    const taskAt=clock-(options.taskAgeDays??10)*DAY;
    aging.prepare('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?').run(taskAt,taskAt,value.id);
    const directory=join(root,'data/media',value.id);await ageTree(directory,clock-(options.treeAgeDays??10)*DAY);
    return {task:store.get(value.id)!,directory,image:attachments[0]};
  }
  async function raw(stem:string,ageMs:number){const directory=join(root,'runtime/snowcat/qq-data/12345/nt_qq/nt_data/Pic/2026-11/Ori');await mkdir(directory,{recursive:true});const path=join(directory,stem.repeat(32)+'.png');await writeFile(path,png);await utimes(path,new Date(clock-ageMs),new Date(clock-ageMs));return path}
  async function close(){gate.resolve();await service.stop();aging.close();store.close();assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith(prefix));await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50})}
  return {root,state,config,store,media,bridge,service,task,raw,gate,entered,close,advance:(ms:number)=>{clock+=ms},now:()=>clock};
}

function scheduler(t:TestContext){
  type Timer={id:number;ms:number;callback:()=>void;unref:()=>Timer};let sequence=0;
  const pending=new Map<number,Timer>();
  t.mock.method(globalThis,'setTimeout',((callback:()=>void,ms=0)=>{const timer:Timer={id:++sequence,ms,callback,unref(){return this}};pending.set(timer.id,timer);return timer}) as any);
  t.mock.method(globalThis,'clearTimeout',((timer:Timer|undefined)=>{if(timer)pending.delete(timer.id)}) as any);
  return {pending,fire(ms:number){const timer=[...pending.values()].find(timer=>timer.ms===ms);assert.ok(timer,'No scheduled timer with delay '+ms);pending.delete(timer.id);timer.callback();return timer},count:()=>pending.size};
}

test('manual preview never deletes; confirmation removes staged images and marks cleanup without changing task history or receipts',async()=>{
  const f=await fixture();
  try{
    const item=await f.task({delivery:'sent'}),before=f.store.get(item.task.id)!,receipts=f.store.deliveries(item.task.id);
    const plan=await f.service.preview('all');assert.equal(plan.taskCount,1);assert.equal(plan.bridgeFileCount,2);assert.ok(plan.bytes>png.length);
    assert.deepEqual(await f.media.readStoredImage(item.image),png);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,null);
    const result=await f.service.cleanup(plan.planId);assert.equal(result.deletedTasks,1);assert.equal(result.deletedFiles,2);assert.equal(result.errors,0);assert.equal(result.skippedTasks,0);
    assert.equal(await exists(item.directory),false);
    const after=f.store.get(item.task.id)!;assert.equal(after.media_cleaned_at,f.now());assert.equal(after.updated_at,before.updated_at);assert.equal(after.prompt,before.prompt);assert.equal(after.result,before.result);assert.equal(after.status,before.status);assert.deepEqual(f.store.deliveries(item.task.id),receipts);
    await assert.rejects(f.service.cleanup(plan.planId),/预览已失效/);
  }finally{await f.close()}
});

test('expired cleanup requires both task and tree age while all includes recent terminal media',async()=>{
  const f=await fixture({days:7});
  try{
    const old=await f.task(),newTask=await f.task({taskAgeDays:1}),newFiles=await f.task({treeAgeDays:1});
    const expired=await f.service.preview('expired');assert.equal(expired.taskCount,1);
    const all=await f.service.preview('all');assert.equal(all.taskCount,3);
    const outcome=await f.service.cleanup(expired.planId);assert.equal(outcome.deletedTasks,1);
    assert.equal(await exists(old.directory),false);assert.equal(await exists(newTask.directory),true);assert.equal(await exists(newFiles.directory),true);
    assert.equal(f.store.get(newTask.task.id)!.media_cleaned_at,null);assert.equal(f.store.get(newFiles.task.id)!.media_cleaned_at,null);
  }finally{await f.close()}
});

test('files already deleted remain marked unavailable if retention changes before metadata is committed',async()=>{
  const f=await fixture({enabled:true});
  try{
    const item=await f.task();
    const cleanup=f.bridge.cleanup.bind(f.bridge);
    f.bridge.cleanup=async options=>{const result=await cleanup(options);f.config.mediaRetention={enabled:false,days:30};f.service.settingsChanged();return result};
    const plan=await f.service.preview('expired');
    const result=await f.service.cleanup(plan.planId,true);
    assert.equal(await exists(item.directory),false);
    assert.equal(f.store.get(item.task.id)!.media_cleaned_at,f.now());
    assert.equal(result.deletedTasks,1);assert.equal(result.deletedFiles,2);
    assert.equal(f.config.mediaRetention.enabled,false);
  }finally{await f.close()}
});

test('active, queued, running, waiting, uncertain and unresolved sends are protected even in all mode',async()=>{
  const f=await fixture();
  try{
    const protectedItems=[];
    for(const status of ['queued','running','waiting','uncertain'] as const)protectedItems.push(await f.task({status}));
    protectedItems.push(await f.task({delivery:'sending'}),await f.task({delivery:'uncertain'}));
    const active=await f.task();protectedItems.push(active);f.state.activeTaskId=active.task.id;
    const safe=[await f.task({status:'completed',delivery:'sent'}),await f.task({status:'failed'}),await f.task({status:'cancelled'})];
    const plan=await f.service.preview('all');assert.equal(plan.taskCount,3);assert.equal(plan.protectedTaskCount,7);
    const outcome=await f.service.cleanup(plan.planId);assert.equal(outcome.deletedTasks,3);assert.equal(outcome.skippedTasks,0,'Protected tasks outside this plan are not attempted/skipped deletions');
    for(const item of protectedItems){assert.equal(await exists(item.directory),true);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,null)}
    for(const item of safe){assert.equal(await exists(item.directory),false);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,f.now())}
  }finally{await f.close()}
});

test('task protection is rechecked at confirmation, including newly active work and ambiguous delivery',async()=>{
  const f=await fixture();
  try{
    const active=await f.task(),ambiguous=await f.task();const plan=await f.service.preview('all');assert.equal(plan.taskCount,2);
    f.state.activeTaskId=active.task.id;const receipt=f.store.beginDelivery(ambiguous.task.id,0,'new pending send')!;f.store.deliveryFailed(receipt,'unknown');
    const outcome=await f.service.cleanup(plan.planId);assert.equal(outcome.deletedTasks,0);assert.equal(outcome.skippedTasks,2);
    for(const item of [active,ambiguous]){assert.equal(await exists(item.directory),true);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,null)}
  }finally{await f.close()}
});

test('all concurrent task archives remain protected even after model completion while replies are being rendered',async()=>{
  const f=await fixture();
  try{
    const a=await f.task(),b=await f.task(),safe=await f.task();
    f.state.activeTaskId=a.task.id;f.state.activeTaskIds=[a.task.id,b.task.id];
    const plan=await f.service.preview('all');assert.equal(plan.taskCount,1);assert.equal(plan.protectedTaskCount,2);
    const result=await f.service.cleanup(plan.planId);assert.equal(result.deletedTasks,1);
    assert.equal(await exists(a.directory),true);assert.equal(await exists(b.directory),true);assert.equal(await exists(safe.directory),false);
    f.state.activeTaskId=undefined;f.state.activeTaskIds=[];assert.equal((await f.service.preview('all')).taskCount,2);
  }finally{await f.close();}
});

test('confirmation cannot expand its fingerprint preview after new files or another task appear',async()=>{
  const f=await fixture();
  try{
    const original=await f.task();const plan=await f.service.preview('all');
    await writeFile(join(original.directory,'generated/new.png'),png);const later=await f.task();
    const outcome=await f.service.cleanup(plan.planId);assert.equal(outcome.deletedTasks,0);assert.equal(outcome.skippedTasks,1);assert.equal(outcome.errors,1);
    assert.equal(await exists(original.directory),true);assert.equal(await exists(later.directory),true);assert.equal(f.store.get(original.task.id)!.media_cleaned_at,null);assert.equal(f.store.get(later.task.id)!.media_cleaned_at,null);
  }finally{await f.close()}
});

test('plans expire, are invalidated by policy changes, and cannot be reused or repurposed as an automatic all cleanup',async()=>{
  const f=await fixture();
  try{
    const item=await f.task();let plan=await f.service.preview('all');f.advance(120_001);await assert.rejects(f.service.cleanup(plan.planId),/预览已失效/);
    plan=await f.service.preview('all');f.config.mediaRetention={enabled:false,days:8};await assert.rejects(f.service.cleanup(plan.planId),/设置已改变/);
    plan=await f.service.preview('all');f.service.settingsChanged();await assert.rejects(f.service.cleanup(plan.planId),/预览已失效/);
    f.config.mediaRetention={enabled:true,days:8};plan=await f.service.preview('all');await assert.rejects(f.service.cleanup(plan.planId,true),/自动清理尚未启用/);
    assert.equal(await exists(item.directory),true);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,null);
    const expired=await f.service.preview('expired');assert.equal((await f.service.cleanup(expired.planId,true)).deletedTasks,1);
    await assert.rejects(f.service.cleanup(expired.planId),/预览已失效/);
  }finally{await f.close()}
});

test('preview read lock finishes before confirmed deletion and media_cleaned_at is set only after success',async()=>{
  const f=await fixture(),entered=deferred(),release=deferred();
  try{
    const item=await f.task(),plan=await f.service.preview('all');
    const reading=f.service.withReadLock(item.task.id,async()=>{entered.resolve();await release.promise;assert.deepEqual(await f.media.readStoredImage(item.image),png)});await entered.promise;
    const removing=f.service.cleanup(plan.planId);await delay(20);assert.equal(f.service.running,true);assert.equal(await exists(item.directory),true);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,null);
    await assert.rejects(f.service.preview('all'),/正在清理/);
    release.resolve();await reading;const outcome=await removing;assert.equal(outcome.deletedTasks,1);assert.equal(f.service.running,false);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,f.now());
  }finally{release.resolve();await f.close()}
});

test('automatic cleanup defaults off, then runs at startup and each interval after opt-in and stops cleanly',async t=>{
  const f=await fixture({defaultPolicy:true});
  try{
    const first=await f.task({taskAgeDays:40,treeAgeDays:40});const timers=scheduler(t);f.service.start();assert.equal(timers.count(),0);assert.equal(await f.service.runAutomatic(),undefined);assert.equal(await exists(first.directory),true);
    f.config.mediaRetention={enabled:true,days:7};f.service.settingsChanged();assert.equal(timers.count(),1);timers.fire(10);
    await eventually(()=>f.store.get(first.task.id)!.media_cleaned_at!==null&&timers.count()===1&&!f.service.running,'Startup automatic cleanup did not finish');
    assert.equal([...timers.pending.values()][0].ms,40);
    const next=await f.task();timers.fire(40);await eventually(()=>f.store.get(next.task.id)!.media_cleaned_at!==null&&timers.count()===1&&!f.service.running,'Periodic automatic cleanup did not run');
    await f.service.stop();assert.equal(timers.count(),0);const kept=await f.task();assert.equal(await f.service.runAutomatic(),undefined);assert.equal(await exists(kept.directory),true);
  }finally{await f.close()}
});

test('settings changed during an automatic preview replace the schedule without leaving duplicate timers',async t=>{
  const f=await fixture({enabled:true,gated:true});
  try{
    const item=await f.task();const timers=scheduler(t);f.service.start();timers.fire(10);await f.entered.promise;
    f.config.mediaRetention={enabled:true,days:8};f.service.settingsChanged();assert.equal(timers.count(),1);assert.equal([...timers.pending.values()][0].ms,10);
    f.gate.resolve();await delay(30);assert.equal(timers.count(),1,'The old automatic run must not add a second timer chain');assert.equal([...timers.pending.values()][0].ms,10);assert.equal(await exists(item.directory),true);
    timers.fire(10);await eventually(()=>f.store.get(item.task.id)!.media_cleaned_at!==null&&timers.count()===1,'New policy did not run');assert.equal([...timers.pending.values()][0].ms,40);
    await f.service.stop();assert.equal(timers.count(),0);
  }finally{f.gate.resolve();await f.close()}
});

test('stop waits for an in-flight automatic preview and prevents its eventual deletion or rescheduling',async t=>{
  const f=await fixture({enabled:true,gated:true});
  try{
    const item=await f.task(),timers=scheduler(t);f.service.start();timers.fire(10);await f.entered.promise;
    let stopped=false;const stopping=f.service.stop().then(()=>{stopped=true});await delay(10);assert.equal(stopped,false);
    f.gate.resolve();await stopping;await delay(5);assert.equal(timers.count(),0);assert.equal(await exists(item.directory),true);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,null);
  }finally{f.gate.resolve();await f.close()}
});

test('combined cleanup includes only known-account old QQ images and dynamically protects pending task images',async()=>{
  const f=await fixture();
  try{
    const old=await f.raw('a',2*HOUR),recent=await f.raw('b',HOUR/2),protectedPath=await f.raw('c',2*HOUR);
    const pending=await f.task({status:'queued',file:'C'.repeat(32)+'.PNG'}),finished=await f.task();
    const plan=await f.service.preview('all');assert.equal(plan.taskCount,1);assert.equal(plan.qqFileCount,1);
    const outcome=await f.service.cleanup(plan.planId);assert.equal(outcome.deletedTasks,1);assert.equal(outcome.deletedQqFiles,1);assert.equal(outcome.errors,0);
    assert.equal(await exists(old),false);assert.equal(await exists(recent),true);assert.equal(await exists(protectedPath),true);assert.equal(await exists(pending.directory),true);assert.equal(await exists(finished.directory),false);
    assert.equal(f.store.get(pending.task.id)!.media_cleaned_at,null);
  }finally{await f.close()}
});

test('QQ login maintenance and pending adapter work block raw-cache deletion at confirmation',async()=>{
  const f=await fixture();
  try{
    const file=await f.raw('a',2*HOUR);let plan=await f.service.preview('all');assert.equal(plan.qqFileCount,1);
    f.service.setQqMaintenance(true);assert.equal((await f.service.cleanup(plan.planId)).deletedQqFiles,0);assert.equal(await exists(file),true);
    f.service.setQqMaintenance(false);plan=await f.service.preview('all');f.state.qqBusy=true;assert.equal((await f.service.cleanup(plan.planId)).deletedQqFiles,0);assert.equal(await exists(file),true);
    f.state.qqBusy=false;plan=await f.service.preview('all');assert.equal((await f.service.cleanup(plan.planId)).deletedQqFiles,1);assert.equal(await exists(file),false);
  }finally{await f.close()}
});

test('cleanup revision observes local writes, rollback and external commits without persistent triggers',async()=>{
  const f=await fixture();let external:DatabaseSync|undefined;
  try{
    const before=f.store.mediaCleanupVersion(),item=await f.task();assert.notEqual(f.store.mediaCleanupVersion(),before);
    const db=(f.store as any).db as DatabaseSync,v=f.store.mediaCleanupVersion();
    db.exec('BEGIN');db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(item.task.id);db.exec('ROLLBACK');
    assert.notEqual(f.store.mediaCleanupVersion(),v,'Rollbacks may invalidate conservatively');assert.equal(f.store.mediaCleanupEligible(item.task.id,null),true);
    external=new DatabaseSync(join(f.root,'fixture.sqlite'));const local=f.store.mediaCleanupVersion();external.prepare("UPDATE tasks SET status='running' WHERE id=?").run(item.task.id);
    assert.notEqual(f.store.mediaCleanupVersion(),local);assert.equal(f.store.mediaCleanupEligible(item.task.id,null),false);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'agy_cleanup_%'").all(),[]);
  }finally{external?.close();await f.close();}
});

test('warm eligibility cannot survive local or external task and delivery changes before deletion',async()=>{
  for(const mutation of ['local-task','external-task','external-delivery']){
    const f=await fixture();let external:DatabaseSync|undefined;
    try{
      const item=await f.task({delivery:'sent'}),plan=await f.service.preview('all'),cleanup=f.bridge.cleanup.bind(f.bridge);let checks=0;
      f.bridge.cleanup=options=>cleanup({...options,guard:id=>{
        const ok=options.guard(id);
        if(++checks===2){
          if(mutation==='local-task')f.store.update(id,'running');
          else{external=new DatabaseSync(join(f.root,'fixture.sqlite'));external.prepare(mutation==='external-task'?"UPDATE tasks SET status='running' WHERE id=?":"UPDATE deliveries SET status='uncertain' WHERE task_id=?").run(id);}
        }
        return ok;
      }});
      const result=await f.service.cleanup(plan.planId);assert.equal(result.deletedFiles,0,mutation);assert.equal(await exists(item.directory),true);assert.equal(f.store.get(item.task.id)!.media_cleaned_at,null);
    }finally{external?.close();await f.close();}
  }
});

test('new queued image references invalidate a warm QQ protection snapshot before unlink',async t=>{
  const f=await fixture();try{
    const file=await f.raw('a',2*HOUR),other=await f.raw('b',2*HOUR),plan=await f.service.preview('all'),qq=(f.service as any).qq,inspect=qq.inspect.bind(qq);let injected=false;
    t.mock.method(qq,'inspect',async(...args:any[])=>{const result=await inspect(...args);if(!injected){injected=true;f.store.enqueue({selfId:'12345',kind:'private',userId:'54321',messageId:'new-reference',text:'queued',segments:[],images:[{file:'A'.repeat(32)+'.PNG'}]});}return result;});
    const result=await f.service.cleanup(plan.planId);assert.equal(result.deletedQqFiles,1);assert.equal(await exists(file),true);assert.equal(await exists(other),false);
  }finally{await f.close();}
});

test('same-policy settings notifications stop a cleanup with warm eligibility',async()=>{
  const f=await fixture();try{
    const item=await f.task(),plan=await f.service.preview('all'),cleanup=f.bridge.cleanup.bind(f.bridge);let checks=0;
    f.bridge.cleanup=options=>cleanup({...options,guard:id=>{const result=options.guard(id);if(++checks===2)f.service.settingsChanged();return result;}});
    assert.equal((await f.service.cleanup(plan.planId)).deletedFiles,0);assert.equal(await exists(item.directory),true);
  }finally{await f.close();}
});

test('1000-image cleanup with 2000 historical tasks avoids repeated inventories and measures scan and event-loop cost',async t=>{
  const f=await fixture();let timer:NodeJS.Timeout|undefined;
  try{
    const item=await f.task(),directory=join(item.directory,'generated');
    for(let i=0;i<499;i++)await writeFile(join(directory,i+'.png'),png);
    const ori=join(f.root,'runtime/snowcat/qq-data/12345/nt_qq/nt_data/Pic/2026-11/Ori');await mkdir(ori,{recursive:true});
    for(let i=1;i<=500;i++){const path=join(ori,i.toString(16).padStart(32,'0')+'.png');await writeFile(path,png);await utimes(path,new Date(NOW-2*HOUR),new Date(NOW-2*HOUR));}
    for(let i=0;i<2000;i++){const task=f.store.enqueue({selfId:'12345',kind:'private',userId:'54321',messageId:'history-'+i,text:'history',segments:[]})!;f.store.update(task.id,'completed');}
    const db=(f.store as any).db as DatabaseSync,prepare=db.prepare;let selects=0,versions=0,scans=0,trees=0,qqInspections=0;
    t.mock.method(db,'prepare',function(sql:string){if(/^\s*SELECT\b/i.test(sql))selects++;if(sql==='PRAGMA data_version')versions++;return prepare.call(db,sql);});
    const scan=f.bridge.scan.bind(f.bridge),bridge=f.bridge as any,inspect=bridge.inspect.bind(bridge),qq=(f.service as any).qq,qi=qq.inspect.bind(qq);
    t.mock.method(f.bridge,'scan',async(...args:any[])=>{scans++;return scan(...args);});
    t.mock.method(bridge,'inspect',async(...args:any[])=>{trees++;return inspect(...args);});t.mock.method(qq,'inspect',async(...args:any[])=>{qqInspections++;return qi(...args);});
    let last=performance.now(),maxDelay=0,heartbeats=0;timer=setInterval(()=>{const now=performance.now();maxDelay=Math.max(maxDelay,now-last-5);last=now;heartbeats++;},5);
    const start=performance.now(),plan=await f.service.preview('all'),result=await f.service.cleanup(plan.planId),elapsed=performance.now()-start;
    assert.equal(result.deletedFiles,1001,'1000 images plus the archived input manifest');assert.equal(result.deletedQqFiles,500);assert.equal(result.deletedTasks,1);assert.equal(result.errors,0);
    assert.ok(selects<=8,'Only inventory, candidate and indexed target reads should remain: '+selects);assert.equal(scans,2);assert.ok(heartbeats>0);
    t.diagnostic(JSON.stringify({images:1000,historicalTasks:2000,selects,versionChecks:versions,bridgeScans:scans,bridgeTreeInspections:trees,qqFileInspections:qqInspections,elapsedMs:Math.round(elapsed),maxEventLoopDelayMs:Math.round(maxDelay),heartbeats}));
  }finally{if(timer)clearInterval(timer);await f.close();}
});
