import { randomUUID } from 'node:crypto';
import { defaultMediaRetention, type Config } from './config.js';
import { MediaCleanup } from './media-cleanup.js';
import { SnowCatMediaCleanup, type QQMediaCleanupPreview } from './qq-media-cleanup.js';
import type { Store } from './store.js';
import { qqAdapterPaths } from './runtime-config.js';

const DAY=86_400_000, UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
type RuntimeState={activeTaskId?:string;activeTaskIds?:string[];qqBusy:boolean;selfIds:string[]};
export type CleanupRun={at:number;automatic:boolean;deletedTasks:number;deletedFiles:number;freedBytes:number;skippedTasks:number;deletedQqFiles:number;skippedQqFiles:number;errors:number};
type Plan={id:string;mode:'expired'|'all';days:number;policy:string;epoch:number;expiresAt:number;cutoff:number|null;taskIds:string[];fingerprints:Map<string,string>;qq:QQMediaCleanupPreview};
type Options={rootDir?:string;now?:()=>number;initialDelayMs?:number;intervalMs?:number;bridge?:MediaCleanup;qq?:SnowCatMediaCleanup};

/** Coordinates only known, finished task media and the isolated QQ picture cache. */
export class MediaMaintenance {
  private readonly bridge:MediaCleanup;
  private readonly qq:SnowCatMediaCleanup;
  private readonly now:()=>number;
  private readonly plans=new Map<string,Plan>();
  private runningPromise?:Promise<CleanupRun>;
  private automaticPromise?:Promise<CleanupRun|undefined>;
  private timer?:NodeJS.Timeout;
  private timerEpoch=0;
  private started=false;
  private stopping=false;
  private qqMaintenance=false;
  private lastRun?:CleanupRun;
  constructor(private readonly config:Config,private readonly store:Store,private readonly runtime:()=>RuntimeState,private readonly options:Options={}){
    const rootDir=options.rootDir??process.cwd();this.bridge=options.bridge??new MediaCleanup({rootDir});
    this.qq=options.qq??new SnowCatMediaCleanup({rootDir,dataDir:qqAdapterPaths(rootDir,config.qqAdapter).dataDir,now:options.now});this.now=options.now??Date.now;
  }
  get running(){return !!this.runningPromise;}
  private policy(){return this.config.mediaRetention??defaultMediaRetention;}
  private policyKey(){return JSON.stringify(this.policy());}
  private inventory(){return this.store.mediaCleanupInventory();}
  private activeIds(){const state=this.runtime();return [...new Set([...(state.activeTaskIds??[]),...(state.activeTaskId?[state.activeTaskId]:[])])];}
  private protectedFiles(inventory:ReturnType<Store['mediaCleanupInventory']>,active=new Set(this.activeIds())){return inventory.filter(t=>t.protected||active.has(t.id)).flatMap(t=>t.input_images.map(i=>i.file));}
  private accounts(inventory:ReturnType<Store['mediaCleanupInventory']>){return [...new Set([...this.runtime().selfIds,...inventory.map(t=>t.selfId)].filter(id=>/^\d{5,20}$/.test(id)))];}
  private protectionReader(){
    let version='',activeKey='',inventory:ReturnType<Store['mediaCleanupInventory']>=[],files:readonly string[]=[];
    return ()=>{
      const next=this.store.mediaCleanupVersion(),active=this.activeIds().sort(),key=JSON.stringify(active),changed=next!==version;
      if(changed){inventory=this.inventory();version=next;}
      if(changed||key!==activeKey){files=Object.freeze(this.protectedFiles(inventory,new Set(active)));activeKey=key;}
      return files;
    };
  }
  private eligibilityReader(){
    let version='';const checked=new Map<string,boolean>();
    return (id:string,cutoff:number|null)=>{
      if(!UUID.test(id)||this.activeIds().includes(id))return false;
      const next=this.store.mediaCleanupVersion();if(next!==version){checked.clear();version=next;}
      const key=id+':'+cutoff;
      if(!checked.has(key))checked.set(key,this.store.mediaCleanupEligible(id,cutoff));
      return checked.get(key)!;
    };
  }
  setQqMaintenance(value:boolean){this.qqMaintenance=value;}
  withReadLock<T>(taskId:string,read:()=>Promise<T>){return this.bridge.withReadLock(taskId,read);}
  private assertAvailable(){if(this.stopping)throw new Error('服务正在停止，请稍后再清理');if(this.running)throw new Error('图片缓存正在清理，请稍后');}
  async status(){
    const inventory=this.inventory(),known=inventory.map(t=>t.id).filter(id=>UUID.test(id));
    const [scan,qq]=await Promise.all([this.bridge.scan(known),this.qq.preview({cutoff:this.now()-this.policy().days*DAY,protectedFiles:this.protectedFiles(inventory),accountIds:this.accounts(inventory)})]);
    const knownSet=new Set(known),active=new Set(this.activeIds()),present=new Set(scan.tasks.filter(t=>knownSet.has(t.taskId)).map(t=>t.taskId));
    return {bytes:scan.totalBytes+qq.totalBytes,fileCount:scan.fileCount+qq.totalFiles,taskCount:present.size,
      bridgeBytes:scan.totalBytes,qqBytes:qq.totalBytes,qqFileCount:qq.totalFiles,protectedQqFiles:qq.protectedFiles,
      protectedTaskCount:inventory.filter(t=>present.has(t.id)&&(t.protected||active.has(t.id))).length,
      unmanagedDirectories:scan.tasks.filter(t=>t.reason==='unknown-task').length,skippedDirectories:scan.skippedCount+qq.skippedDirectories,
      lastRun:this.lastRun,running:this.running};
  }
  async preview(mode:'expired'|'all'){
    this.assertAvailable();if(mode!=='expired'&&mode!=='all')throw new Error('图片清理模式无效');
    const policy=this.policyKey(),epoch=this.timerEpoch,days=this.policy().days,cutoff=mode==='expired'?this.now()-days*DAY:null;
    const inventory=this.inventory(),known=inventory.map(t=>t.id).filter(id=>UUID.test(id));
    const [scan,qq]=await Promise.all([this.bridge.scan(known),this.qq.preview({cutoff,protectedFiles:this.protectedFiles(inventory),accountIds:this.accounts(inventory)})]);
    this.assertAvailable();if(policy!==this.policyKey()||epoch!==this.timerEpoch)throw new Error('清理设置已改变，请重新预览');
    const candidates=this.store.mediaCleanupCandidates(cutoff,this.activeIds()),allowed=new Set(candidates.map(t=>t.id).filter(id=>UUID.test(id)));
    const safe=scan.tasks.filter(t=>allowed.has(t.taskId)&&t.safe&&(cutoff===null||t.mtimeMs<=cutoff));
    // If any directory for a task is unsafe, none of its directories are approved.
    const unsafe=new Set(scan.tasks.filter(t=>!t.safe).map(t=>t.taskId));
    const selected=safe.filter(t=>!unsafe.has(t.taskId));
    const present=new Set(scan.tasks.map(t=>t.taskId));
    // Existing metadata whose files were removed externally can still be marked unavailable.
    const absent=candidates.filter(t=>allowed.has(t.id)&&!present.has(t.id)&&(t.attachments.length||t.result_images.length||t.files?.length||t.result_files?.length));
    const taskIds=[...new Set([...selected.map(t=>t.taskId),...absent.map(t=>t.id)])];
    const now=this.now();for(const [id,p]of this.plans)if(p.expiresAt<=now)this.plans.delete(id);
    while(this.plans.size>=8)this.plans.delete(this.plans.keys().next().value!);
    const id=randomUUID(),expiresAt=now+120_000;
    this.plans.set(id,{id,mode,days,policy,epoch,cutoff,expiresAt,taskIds,fingerprints:new Map(selected.map(t=>[t.directoryName,t.fingerprint])),qq});
    return {planId:id,taskCount:taskIds.length,bridgeFileCount:selected.reduce((n,t)=>n+t.fileCount,0),qqFileCount:qq.candidateFiles,
      fileCount:selected.reduce((n,t)=>n+t.fileCount,0)+qq.candidateFiles,bytes:selected.reduce((n,t)=>n+t.bytes,0)+qq.candidateBytes,
      protectedTaskCount:inventory.filter(t=>t.protected||this.activeIds().includes(t.id)).length,days,expiresAt};
  }
  async cleanup(planId:string,automatic=false):Promise<CleanupRun>{
    this.assertAvailable();const plan=this.plans.get(planId);
    if(!plan||plan.expiresAt<=this.now())throw new Error('清理预览已失效，请重新预览并确认');
    if(plan.policy!==this.policyKey())throw new Error('清理设置已改变，请重新预览');
    if(automatic&&(!this.policy().enabled||plan.mode!=='expired'))throw new Error('自动清理尚未启用');
    this.plans.clear();
    const work=this.execute(plan,automatic);this.runningPromise=work;
    try{return await work;}finally{this.runningPromise=undefined;}
  }
  private async execute(plan:Plan,automatic:boolean):Promise<CleanupRun>{
    const valid=()=>!this.stopping&&plan.epoch===this.timerEpoch&&plan.policy===this.policyKey()&&(!automatic||this.policy().enabled);
    const eligible=this.eligibilityReader(),protectedFiles=this.protectionReader();
    const outcome:CleanupRun={at:this.now(),automatic,deletedTasks:0,deletedFiles:0,freedBytes:0,skippedTasks:0,deletedQqFiles:0,skippedQqFiles:0,errors:0};
    try{
      const result=await this.bridge.cleanup({allowedTaskIds:plan.taskIds,expectedFingerprints:plan.fingerprints,guard:id=>valid()&&eligible(id,plan.cutoff)});
      outcome.deletedFiles+=result.deletedFiles;outcome.freedBytes+=result.deletedBytes;
      const selected=new Set(plan.taskIds),skipped=result.skipped.filter(t=>selected.has(t.taskId));
      outcome.errors+=skipped.filter(t=>['io','unsafe-path','unknown-structure','changed'].includes(t.reason)).length;
      const remaining=await this.bridge.scan(plan.taskIds),present=new Set(remaining.tasks.map(t=>t.taskId)),marked=new Set<string>();
      const removed=new Set(result.deleted.map(t=>t.taskId));
      for(const id of plan.taskIds){
        // A policy change stops further deletion, but already removed files must
        // still be marked unavailable. Recheck live task/delivery safety either way.
        if(!present.has(id)&&(valid()||removed.has(id))&&eligible(id,null)&&this.store.markMediaCleaned(id,this.now())){outcome.deletedTasks++;marked.add(id);}
      }
      outcome.skippedTasks=new Set(skipped.filter(t=>!marked.has(t.taskId)).map(t=>t.taskId)).size;
    }catch{outcome.errors++;outcome.skippedTasks=plan.taskIds.length;}
    try{
      const result=await this.qq.cleanup(plan.qq,{guard:()=>{const state=this.runtime();return valid()&&!this.qqMaintenance&&!this.activeIds().length&&!state.qqBusy;},protectedFiles});
      outcome.deletedQqFiles=result.deletedFiles;outcome.deletedFiles+=result.deletedFiles;outcome.freedBytes+=result.deletedBytes;
      outcome.skippedQqFiles=result.skippedFiles;outcome.errors+=result.failedFiles;
    }catch{outcome.errors++;outcome.skippedQqFiles=plan.qq.candidateFiles;}
    outcome.at=this.now();this.lastRun=outcome;return outcome;
  }
  start(){if(this.started)return;this.started=true;this.stopping=false;this.schedule(this.options.initialDelayMs??10_000);}
  settingsChanged(){this.timerEpoch++;this.plans.clear();if(this.timer)clearTimeout(this.timer);this.timer=undefined;if(this.started)this.schedule(this.options.initialDelayMs??10_000);}
  private schedule(delay:number){
    if(!this.started||this.stopping||!this.policy().enabled)return;
    const epoch=this.timerEpoch;
    this.timer=setTimeout(()=>{this.timer=undefined;void this.runAutomatic().finally(()=>{if(epoch===this.timerEpoch)this.schedule(this.options.intervalMs??3_600_000);});},delay);this.timer.unref();
  }
  async runAutomatic():Promise<CleanupRun|undefined>{
    if(this.stopping||!this.policy().enabled||this.running||this.automaticPromise)return;
    const policy=this.policyKey();
    const work=(async()=>{
      try{const plan=await this.preview('expired');return await this.cleanup(plan.planId,true);}
      catch{if(!this.stopping&&!this.running&&policy===this.policyKey())this.lastRun={at:this.now(),automatic:true,deletedTasks:0,deletedFiles:0,freedBytes:0,skippedTasks:0,deletedQqFiles:0,skippedQqFiles:0,errors:1};}
    })();
    this.automaticPromise=work;try{return await work;}finally{this.automaticPromise=undefined;}
  }
  async stop(){this.stopping=true;this.started=false;this.timerEpoch++;if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.plans.clear();await Promise.all([this.runningPromise,this.automaticPromise]);}
}
