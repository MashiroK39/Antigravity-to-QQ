import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {resolve,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DesktopWindowPool} from '../src/desktop-pool.js';
import {Store} from '../src/store.js';
import type {Locator} from '../src/desktop.js';
import {WorkerWindowCreationUncertain} from '../src/desktop.js';
import type {DomSnapshot} from '../src/desktop-dom.js';

const endpoint='http://127.0.0.1:9222';
const idle=():DomSnapshot=>({supported:true,conversationKey:'home:app',conversationTitle:'Home',draft:'',busy:false,waiting:false,ready:true,submitReady:false,attachments:[],untrackedAttachments:false,messages:[]});
function fixture(t:any){
  const prefix='agy-qq-window-pool-',directory=mkdtempSync(resolve(tmpdir(),prefix)),path=resolve(directory,'workers.json'),store=new Store(':memory:');
  const windows=new Map<string,{marker:string;dom:DomSnapshot}>();let opened=0,offline=false,failCreate=false;
  const desktop={
    async resolveAdminWindow(_endpoints:string[],preferred?:Locator){if(offline)throw Error('Discovery temporarily offline');return preferred??{endpoint,targetId:'personal'};},
    async openWorkerWindow(_base:Locator,marker:string){opened++;if(failCreate)throw new WorkerWindowCreationUncertain('Native window acknowledgement lost');const targetId='worker-'+opened;windows.set(targetId,{marker,dom:idle()});return {endpoint,targetId};},
    async inspectWorkerWindow(base:Locator,marker:string){if(offline)throw Error('Offline');const win=windows.get(base.targetId);if(!win||win.marker!==marker)throw Error('Missing or changed');return win.dom;},
    async hasWorkerWindow(base:Locator){if(offline)throw Error('Offline');return windows.has(base.targetId);},
  };
  const create=()=>new DesktopWindowPool(desktop,store,path),pool=create();
  const task=(user='11111')=>store.enqueue({selfId:'12345',kind:'private',userId:user,messageId:randomUUID(),text:'Pool task',segments:[]})!;
  t.after(()=>{store.close();assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(basename(directory).startsWith(prefix));rmSync(directory,{recursive:true,force:true});});
  return {pool,store,windows,path,task,create,opened:()=>opened,offline:(value:boolean)=>{offline=value;},failCreate:()=>{failCreate=true;}};
}

test('window pool creates lazily, never adopts the personal window, and caps leases at four native windows',async t=>{
  const f=fixture(t);assert.equal(f.opened(),0);
  const a=f.task(),c=f.task('55555'),leases=[];
  for(const task of [a,f.task('22222'),f.task('33333'),f.task('44444')])leases.push((await f.pool.acquire(task,[endpoint]))!);
  const one=leases[0];assert.equal(f.pool.limit,4);assert.equal(f.opened(),4);assert.equal(new Set(leases.map(lease=>lease.worker.targetId)).size,4);assert.ok(leases.every(lease=>lease.worker.targetId!=='personal'));
  assert.equal(await f.pool.acquire(c,[endpoint]),undefined);assert.deepEqual(f.store.taskWorker(a.id),one.worker);
  one.release();one.release();const next=await f.pool.acquire(c,[endpoint]);assert.equal(next!.worker.targetId,one.worker.targetId);assert.equal(f.opened(),4);leases.forEach(lease=>lease.release());next!.release();
});

test('uncertain worker assignment survives restart and a sibling window remains available',async t=>{
  const f=fixture(t),a=f.task(),one=await f.pool.acquire(a,[endpoint]);f.store.update(a.id,'uncertain',undefined,'Review');one!.release();
  const restarted=f.create(),b=f.task('22222'),two=await restarted.acquire(b,[endpoint]);assert.ok(two);assert.notEqual(two.worker.targetId,one!.worker.targetId);
  assert.equal(restarted.getStatus().find(row=>row.targetId===one!.worker.targetId)!.blockedTaskIds[0],a.id);
  const siblings=[two];for(const user of ['33333','44444'])siblings.push((await restarted.acquire(f.task(user),[endpoint]))!);
  const c=f.task('55555');assert.equal(await restarted.acquire(c,[endpoint]),undefined);assert.equal(f.opened(),4);
  f.store.update(a.id,'cancelled');const next=await restarted.acquire(c,[endpoint]);assert.equal(next!.worker.targetId,one!.worker.targetId);siblings.forEach(lease=>lease.release());next!.release();
});

test('foreign drafts, attachments, rules and waiting state are not removed or overwritten',async t=>{
  const f=fixture(t),one=await f.pool.acquire(f.task(),[endpoint]);one!.release();
  const win=f.windows.get(one!.worker.targetId)!;win.dom.draft='Manual draft';win.dom.rules=['rule:user.md'];win.dom.attachments=[{key:'manual',name:'mine.png',ready:true}];
  const before=structuredClone(win.dom),two=await f.pool.acquire(f.task('22222'),[endpoint]);assert.ok(two);assert.notEqual(one!.worker.targetId,two.worker.targetId);assert.deepEqual(win.dom,before);
  two.release();f.windows.get(two.worker.targetId)!.dom.waiting=true;
  for(const user of ['33333','44444']){const lease=(await f.pool.acquire(f.task(user),[endpoint]))!;f.windows.get(lease.worker.targetId)!.dom.waiting=true;lease.release();}
  assert.equal(await f.pool.acquire(f.task('55555'),[endpoint]),undefined);assert.equal(f.opened(),4);assert.deepEqual(win.dom,before);
});

test('a definitively closed blocked window frees physical capacity without clearing the old logical blocker',async t=>{
  const f=fixture(t),a=f.task(),one=await f.pool.acquire(a,[endpoint]);f.store.update(a.id,'uncertain');one!.release();f.windows.delete(one!.worker.targetId);
  const b=f.task('22222'),two=await f.pool.acquire(b,[endpoint]);assert.ok(two);assert.notEqual(two.worker.targetId,one!.worker.targetId);assert.equal(f.store.get(a.id)!.status,'uncertain');assert.equal(f.pool.getStatus().length,1);two.release();
});

test('an unreachable endpoint is not treated as a closed window and never triggers replacement storms',async t=>{
  const f=fixture(t);for(const user of ['11111','22222','33333','44444']){const lease=(await f.pool.acquire(f.task(user),[endpoint]))!;f.windows.get(lease.worker.targetId)!.dom.waiting=true;lease.release();}
  const before=readFileSync(f.path,'utf8');f.offline(true);
  assert.equal(await f.pool.acquire(f.task('55555'),[endpoint]),undefined);assert.equal(readFileSync(f.path,'utf8'),before);assert.equal(f.opened(),4);
});

test('concurrent acquisition creates a single window per acknowledgement and cannot double-reserve it',async t=>{
  const f=fixture(t),leases=await Promise.all([f.pool.acquire(f.task(),[endpoint]),f.pool.acquire(f.task('22222'),[endpoint])]);
  assert.equal(f.opened(),1);assert.equal(leases.filter(Boolean).length,1);leases.forEach(lease=>lease?.release());
});

test('uncertain native creation stops automatic retries until an explicit service restart',async t=>{
  const f=fixture(t);f.failCreate();await assert.rejects(()=>f.pool.acquire(f.task(),[endpoint]),/停止自动新建/);
  await assert.rejects(()=>f.pool.acquire(f.task('22222'),[endpoint]),/停止自动新建/);assert.equal(f.opened(),1);
});

test('temporary discovery failure before any native shortcut remains retryable',async t=>{
  const f=fixture(t);f.offline(true);await assert.rejects(()=>f.pool.acquire(f.task(),[endpoint]),/temporarily offline/);assert.equal(f.opened(),0);
  f.offline(false);const lease=await f.pool.acquire(f.task('22222'),[endpoint]);assert.ok(lease);assert.equal(f.opened(),1);lease.release();
});

test('invalid persisted identity fails closed before opening or inspecting any native window',t=>{
  const f=fixture(t);writeFileSync(f.path,JSON.stringify({version:1,windows:[{endpoint:'http://attacker.invalid:9222',targetId:'target',marker:'agy-qq-worker:'+randomUUID()}]}));
  assert.throws(f.create,/无效身份/);assert.equal(f.opened(),0);
});
