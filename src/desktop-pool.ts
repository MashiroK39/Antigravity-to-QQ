import {readFileSync,writeFileSync,renameSync,mkdirSync,existsSync,lstatSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {DesktopBridge,Locator} from './desktop.js';
import {WorkerWindowCreationUncertain} from './desktop.js';
import type {Store,Task} from './store.js';
import {switchSessionNumber,renameSessionArgs} from './store.js';

export type WorkerWindow=Locator&{marker:string};
export type WindowLease={worker:WorkerWindow;release:()=>void};
export interface TaskWindowPool {
  readonly limit:number;
  acquire(task:Task,endpoints:string[],preferred?:Locator):Promise<WindowLease|undefined>;
  getStatus():Array<{targetId:string;taskId?:string;blockedTaskIds:string[]}>;
  locators?():Locator[];
  close?():Promise<void>;
}

/** Only marker-owned native windows are reusable. A blocked task quarantines its window across restarts. */
export class DesktopWindowPool implements TaskWindowPool {
  readonly limit=4;
  private windows:WorkerWindow[]=[];
  private leases=new Map<string,string>();
  private anchor?:Locator;
  private creating?:Promise<WorkerWindow>;
  private failedCreation?:{at:number;message:string};
  private unavailableUntil=new Map<string,number>();
  private checkedBlockedAt=new Map<string,number>();
  private abort=new AbortController();
  private acquisitions=new Set<Promise<WindowLease|undefined>>();
  constructor(private desktop:Pick<DesktopBridge,'openWorkerWindow'|'inspectWorkerWindow'|'resolveAdminWindow'|'hasWorkerWindow'>,private store:Store,private path:string){
    if(existsSync(path)){
      const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>20000)throw Error('工作窗口记录不是有效普通文件。');
      const saved=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
      if(saved.version!==1||!Array.isArray(saved.windows)||saved.windows.length>8)throw Error('工作窗口记录格式无效。');
      this.windows=saved.windows.map((value:WorkerWindow)=>{
        const endpoint=new URL(value.endpoint);
        if(endpoint.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname)||endpoint.pathname!=='/'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||typeof value.targetId!=='string'||!/^[a-z0-9-]{1,100}$/i.test(value.targetId)||!/^agy-qq-worker:[a-f0-9-]{36}$/.test(value.marker))throw Error('工作窗口记录包含无效身份。');
        return {endpoint:endpoint.origin,targetId:value.targetId,marker:value.marker};
      });
      if(new Set(this.windows.map(w=>w.endpoint+'/'+w.targetId)).size!==this.windows.length)throw Error('工作窗口身份重复。');
    }
  }
  private save(){mkdirSync(dirname(this.path),{recursive:true});const tmp=this.path+'.tmp';writeFileSync(tmp,JSON.stringify({version:1,windows:this.windows},null,2)+'\n',{mode:0o600});renameSync(tmp,this.path);}
  private blocked(worker:WorkerWindow){return [...new Map([...this.store.blockers(),...this.store.questionRuns().map(run=>run.task)].map(task=>[task.id,task])).values()].filter(task=>{const saved=this.store.taskWorker(task.id);return saved?.endpoint===worker.endpoint&&saved.targetId===worker.targetId;}).map(task=>task.id);}
  getStatus(){return this.windows.map(worker=>({targetId:worker.targetId,taskId:this.leases.get(worker.marker),blockedTaskIds:this.blocked(worker)}));}
  locators(){return this.windows.map(({endpoint,targetId})=>({endpoint,targetId}));}
  acquire(task:Task,endpoints:string[],preferred?:Locator):Promise<WindowLease|undefined>{
    const work=this.acquireInner(task,endpoints,preferred);this.acquisitions.add(work);
    return work.finally(()=>{this.acquisitions.delete(work);});
  }
  private async acquireInner(task:Task,endpoints:string[],preferred?:Locator):Promise<WindowLease|undefined>{
    this.abort.signal.throwIfAborted();
    const origins=new Set(endpoints.map(endpoint=>new URL(endpoint).origin));
    const number=task.operation==='switch_session'?switchSessionNumber(task.prompt):task.operation==='rename_session'?renameSessionArgs(task.prompt)?.number:undefined;
    const expected=task.operation==='new_session'||task.operation==='project_session'?undefined:task.attach_binding?.conversationKey??(number?this.store.listPrivateConversations(task.route).find(row=>row.number===number)?.binding.conversationKey:this.store.getSession(task.session_key)?.binding?.conversationKey);
    let eligible=this.windows.filter(worker=>origins.has(worker.endpoint));
    for(const worker of eligible){
      this.abort.signal.throwIfAborted();
      if(this.leases.has(worker.marker))continue;
      if(this.blocked(worker).length){
        if(Date.now()-(this.checkedBlockedAt.get(worker.marker)??0)>=1500){
          this.checkedBlockedAt.set(worker.marker,Date.now());
          try{if(!await this.desktop.hasWorkerWindow(worker)){this.windows=this.windows.filter(item=>item.marker!==worker.marker);this.save();}}catch{}
        }
        continue;
      }
      if((this.unavailableUntil.get(worker.marker)??0)>Date.now())continue;
      try{
        const dom=await this.desktop.inspectWorkerWindow(worker,worker.marker);
        this.abort.signal.throwIfAborted();
        if(this.leases.has(worker.marker)||this.blocked(worker).length)continue;
        if(dom.error||!dom.ready||dom.draft||dom.rules?.length||dom.attachments.length||dom.untrackedAttachments||dom.waiting){this.unavailableUntil.set(worker.marker,Date.now()+1500);continue;}
        if(dom.busy&&dom.conversationKey!==expected)continue;
        return this.reserve(task,worker);
      }catch(error){
        if(this.abort.signal.aborted)throw error;
        this.unavailableUntil.set(worker.marker,Date.now()+1500);
        try{if(!await this.desktop.hasWorkerWindow(worker)){this.windows=this.windows.filter(item=>item.marker!==worker.marker);this.save();}}
        catch{/* An unreachable endpoint is not proof that the window was closed. */}
      }
    }
    eligible=this.windows.filter(worker=>origins.has(worker.endpoint));
    if(eligible.length>=this.limit)return;
    if(this.failedCreation)throw Error(this.failedCreation.message);
    if(!this.creating)this.creating=(async()=>{
      let base:Locator|undefined;
      for(const candidate of [preferred,this.anchor,eligible[0]]){
        if(!candidate)continue;
        try{base=await this.desktop.resolveAdminWindow(endpoints,candidate);break;}catch{}
      }
      base??=await this.desktop.resolveAdminWindow(endpoints);this.anchor=base;
      this.abort.signal.throwIfAborted();
      const marker='agy-qq-worker:'+randomUUID(),locator=await this.desktop.openWorkerWindow(base,marker,this.abort.signal);
      const worker={...locator,marker};this.windows.push(worker);this.save();return worker;
    })().catch(error=>{if(error instanceof WorkerWindowCreationUncertain){this.failedCreation={at:Date.now(),message:error.message+' 已停止自动新建；请检查桌面后重启 Bridge。'};throw Error(this.failedCreation.message);}throw error;}).finally(()=>{this.creating=undefined;});
    const worker=await this.creating;
    this.abort.signal.throwIfAborted();
    if(this.leases.has(worker.marker)||this.blocked(worker).length)return;
    return this.reserve(task,worker);
  }
  async close(){this.abort.abort();await Promise.allSettled([...this.acquisitions]);await this.creating?.catch(()=>{});}
  private reserve(task:Task,worker:WorkerWindow):WindowLease {
    this.leases.set(worker.marker,task.id);this.store.setTaskWorker(task.id,worker);
    let released=false;
    return {worker,release:()=>{if(!released&&this.leases.get(worker.marker)===task.id){released=true;this.leases.delete(worker.marker);}}};
  }
}
