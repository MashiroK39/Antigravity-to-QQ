import { mkdir, mkdtemp, writeFile, open, lstat, realpath, readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { dataDir } from './config.js';
import type { Store } from './store.js';

const owner = 'agy-to-qq database export v1\n';
const ownedName = /^export-[a-zA-Z0-9]{6}$/;
const ownedFiles = new Set(['.owner','snapshot.sqlite','snapshot.sqlite-wal','snapshot.sqlite-shm','snapshot.sqlite-journal']);
const samePath = (a:string,b:string) => process.platform==='win32' ? a.toLowerCase()===b.toLowerCase() : a===b;
const missing = (error:unknown) => (error as NodeJS.ErrnoException).code==='ENOENT';
export class DatabaseBackupError extends Error {
  constructor(message:string,readonly status=500) { super(message);this.name='DatabaseBackupError'; }
}
export type DatabaseSnapshot = {path:string;name:string;size:number};

/** Only the finished copy is checked and converted to a standalone file. */
async function verifySnapshot(path:string,signal:AbortSignal):Promise<void> {
  signal.throwIfAborted();
  const worker=new Worker(`
    const {parentPort,workerData}=require('node:worker_threads');
    const {DatabaseSync}=require('node:sqlite');
    let db;
    try {
      db=new DatabaseSync(workerData.path);
      db.exec('PRAGMA journal_mode=DELETE');
      const rows=db.prepare('PRAGMA integrity_check').all();
      const valid=rows.length===1&&rows[0].integrity_check==='ok';
      db.close();db=undefined;parentPort.postMessage(valid);
    } catch { try{db?.close();}catch{}parentPort.postMessage(false); }
  `,{eval:true,execArgv:[],workerData:{path}});
  let abort:()=>void=()=>{};
  try {
    await new Promise<void>((done,fail)=>{
      abort=()=>fail(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted)return abort();
      worker.once('message',valid=>valid===true?done():fail(new DatabaseBackupError('数据库快照未通过完整性检查，未提供下载。')));
      worker.once('error',()=>fail(new DatabaseBackupError('数据库快照完整性检查失败，请重试。')));
      worker.once('exit',()=>fail(new DatabaseBackupError('数据库快照完整性检查中断，请重试。')));
    });
  } finally { signal.removeEventListener('abort',abort);await worker.terminate(); }
}

/** One snapshot/download at a time; never accepts a destination from HTTP. */
export class DatabaseBackups {
  private readonly directory:string;
  private readonly now:()=>number;
  private readonly timeoutMs:number;
  private active?:{controller:AbortController;done:Promise<unknown>;directory?:string};
  private timer?:NodeJS.Timeout;
  private pruning?:Promise<void>;
  private stopping=false;
  constructor(private readonly store:Pick<Store,'backupTo'>, options:{directory?:string;now?:()=>number;timeoutMs?:number}={}) {
    this.directory=resolve(options.directory??join(dataDir,'.backup-exports'));
    this.now=options.now??Date.now;this.timeoutMs=options.timeoutMs??5*60_000;
  }
  get busy(){return !!this.active;}
  private async root(create=false):Promise<boolean> {
    if(create)await mkdir(this.directory,{recursive:true,mode:0o700});
    let stat;
    try{stat=await lstat(this.directory);}catch(error){if(missing(error))return false;throw error;}
    if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(await realpath(this.directory),this.directory))
      throw new DatabaseBackupError('备份临时目录不可用，请检查本机目录权限。');
    return true;
  }
  private async owned(directory:string):Promise<boolean> {
    if(!samePath(dirname(resolve(directory)),this.directory)||!ownedName.test(basename(directory)))return false;
    if(!await this.root())return false;
    let stat;
    try{stat=await lstat(directory);}catch(error){if(missing(error))return false;throw error;}
    if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(await realpath(directory),directory))return false;
    const marker=await lstat(join(directory,'.owner')).catch(()=>undefined);
    if(!marker?.isFile()||marker.isSymbolicLink()||marker.nlink!==1||marker.size!==Buffer.byteLength(owner))return false;
    if(await readFile(join(directory,'.owner'),'utf8')!==owner)return false;
    const entries=await readdir(directory,{withFileTypes:true});
    return entries.every(entry=>ownedFiles.has(entry.name)&&entry.isFile()&&!entry.isSymbolicLink());
  }
  private async remove(directory:string):Promise<void> {
    if(await this.owned(directory))await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  }
  /** Only expired, marked export folders are eligible; other files are untouched. */
  async start():Promise<void> {
    if(this.stopping||this.timer)return;
    this.timer=setInterval(()=>{void this.prune().catch(()=>console.warn('[backup] Temporary snapshot cleanup is unavailable.'));},60*60_000);
    this.timer.unref();await this.prune();
  }
  prune():Promise<void> {
    if(this.stopping)return Promise.resolve();
    if(this.pruning)return this.pruning;
    this.pruning=this.pruneExpired().finally(()=>{this.pruning=undefined;});
    return this.pruning;
  }
  private async pruneExpired():Promise<void> {
    if(!await this.root())return;
    for(const entry of await readdir(this.directory,{withFileTypes:true})) {
      if(!ownedName.test(entry.name)||!entry.isDirectory()||entry.isSymbolicLink())continue;
      const directory=join(this.directory,entry.name);
      if(this.active?.directory===directory)continue;
      try {
        const stat=await lstat(directory);
        if(this.now()-stat.mtimeMs>=24*60*60_000)await this.remove(directory);
      } catch(error) {if(!missing(error))console.warn('[backup] An expired temporary snapshot could not be cleaned.');}
    }
  }
  async useSnapshot<T>(use:(snapshot:DatabaseSnapshot,signal:AbortSignal)=>Promise<T>,signal?:AbortSignal):Promise<T> {
    if(this.stopping)throw new DatabaseBackupError('服务正在停止，暂不能导出快照。',503);
    if(this.active)throw new DatabaseBackupError('已有数据库快照正在导出，请稍候再试。',409);
    const controller=new AbortController();
    const cancel=()=>controller.abort(new DatabaseBackupError('数据库快照导出已取消。',499));
    signal?.addEventListener('abort',cancel,{once:true});
    if(signal?.aborted)cancel();
    const timer=setTimeout(()=>controller.abort(new DatabaseBackupError('数据库快照导出超时，请重试。',504)),this.timeoutMs);
    timer.unref();
    const job={controller,done:undefined as unknown as Promise<T>,directory:undefined as string|undefined};
    job.done=Promise.resolve().then(async()=>{
      let directory:string|undefined;
      try {
        controller.signal.throwIfAborted();
        await this.root(true);await this.prune();controller.signal.throwIfAborted();
        directory=await mkdtemp(join(this.directory,'export-'));job.directory=directory;
        await writeFile(join(directory,'.owner'),owner,{flag:'wx',mode:0o600});
        const path=join(directory,'snapshot.sqlite');
        const reserved=await open(path,'wx',0o600);await reserved.close();
        await this.store.backupTo(path,controller.signal);
        await verifySnapshot(path,controller.signal);controller.signal.throwIfAborted();
        const stat=await lstat(path);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size<100||!Number.isSafeInteger(stat.size))
          throw new DatabaseBackupError('数据库快照文件无效，未提供下载。');
        const stamp=new Date(this.now()).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
        return await use({path,name:`agy-qq-${stamp}-${randomUUID().slice(0,8)}.sqlite`,size:stat.size},controller.signal);
      } catch(error) {
        if(controller.signal.aborted)throw controller.signal.reason;
        if(error instanceof DatabaseBackupError)throw error;
        throw new DatabaseBackupError('数据库快照导出失败，请重试并检查本机磁盘空间和目录权限。');
      } finally {
        if(directory)try{await this.remove(directory);}catch{console.warn('[backup] Temporary snapshot cleanup failed; a later cleanup will retry.');}
      }
    }).finally(()=>{
      clearTimeout(timer);signal?.removeEventListener('abort',cancel);
      if(this.active===job)this.active=undefined;
    });
    this.active=job;
    return job.done;
  }
  async close():Promise<void> {
    this.stopping=true;
    clearInterval(this.timer);this.timer=undefined;
    const active=this.active;
    active?.controller.abort(new DatabaseBackupError('服务正在停止，快照导出已取消。',503));
    await active?.done.catch(()=>{});
    await this.pruning?.catch(()=>{});
  }
}
