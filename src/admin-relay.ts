import {createHash,randomBytes} from 'node:crypto';
import type {Config} from './config.js';
import {messageKey,sessionKey,Store,type Task} from './store.js';
import type {DesktopBridge,Locator} from './desktop.js';
import type {IncomingMessage,DesktopBinding} from './types.js';
import type {RecoveryState} from './admin-dom.js';
type Desktop=Pick<DesktopBridge,'resolveAdminWindow'|'recoveryState'|'captureAdminPage'|'clearAdminComposer'>;
type Proof={action:'clear'|'resolve';taskId:string;actor:string;selfId:string;expires:number;revision:string;state:RecoveryState;binding:DesktopBinding;routing:string};
type Hooks={available:()=>boolean;assertIdle:(taskId?:string)=>void;lease:<T>(work:()=>Promise<T>)=>Promise<T>;status:()=>{activeTaskId?:string;activeTaskIds?:string[];parallelLimit?:number};send:(route:IncomingMessage,text:string,png?:Buffer)=>Promise<unknown>;now?:()=>number};
const usage='运维指令（仅运维控制者私聊）：\n/admin status\n/admin screenshot [任务编号]\n/admin clear <任务编号> [确认码]\n/admin resolve <任务编号> [确认码]\nclear / resolve 先不带确认码查看现场，再携带返回的确认码执行；确认码两分钟有效。';
const fingerprint=(state:RecoveryState)=>createHash('sha256').update(JSON.stringify(state)).digest('hex');
export class AdminRelay {
  private proofs=new Map<string,Proof>();
  private screenshots=new Map<string,number>();
  private working?:Promise<unknown>;
  private stopping=false;
  constructor(private config:Config,private store:Store,private desktop:Desktop,private hooks:Hooks){}
  private now(){return this.hooks.now?.()??Date.now();}
  private check(message:IncomingMessage){
    if(this.stopping||!this.hooks.available()||message.kind!=='private'||!this.config.allowedUserIds.includes(message.userId)||!this.config.adminUserIds?.includes(message.userId))throw Error('此功能仅限运维控制者私聊使用。');
  }
  handle(message:IncomingMessage):false|Promise<boolean>{
    if(!/^\/admin(?:\s|$)/i.test(message.text.trim()))return false;
    return this.receive(message);
  }
  private async receive(message:IncomingMessage):Promise<boolean>{
    if(message.kind==='group'){
      if(message.mentioned&&!this.store.seen(messageKey(message)))await this.hooks.send(message,'运维指令仅支持控制者私聊，群内不可用。');return true;
    }
    try{this.check(message);}catch{return true;}
    if(this.store.seen(messageKey(message)))return true;
    const words=message.text.trim().split(/\s+/),action=words[1]?.toLowerCase();
    if(message.images?.length||message.files?.length||!['status','screenshot','clear','resolve'].includes(action)||words.length>(action==='status'?2:action==='screenshot'?3:4)){
      await this.hooks.send(message,usage);return true;
    }
    if(this.working){await this.hooks.send(message,'正在处理一条运维指令，请稍后重试。');return true;}
    const work=this.execute(message,action,words.slice(2)).catch(async error=>{await this.hooks.send(message,error instanceof Error?error.message:'运维操作失败，请查看本地日志。');});
    this.working=work;try{await work;}finally{if(this.working===work)this.working=undefined;}
    return true;
  }
  private routing(){return JSON.stringify([this.config.desktop,this.config.endpoints]);}
  private binding(task:Task):DesktopBinding {
    const binding=this.store.taskDesktopBinding(task.id)??this.store.questionRuns().find(run=>run.task.id===task.id)?.binding??this.store.replyWatches().find(run=>run.task.id===task.id)?.binding;
    if(!binding?.conversationKey.startsWith('id:'))throw Error('任务没有可核对的桌面会话，不能远程清理或恢复。');
    return binding;
  }
  private async base(binding?:Locator){return this.desktop.resolveAdminWindow(this.config.endpoints,binding??this.config.desktop);}
  private safeState(state:RecoveryState,binding:DesktopBinding){
    if(state.conversationKey!==binding.conversationKey)throw Error('当前窗口不是目标任务的会话，未修改现场。请先查看 /admin screenshot。');
    if(!state.nativeIdle||state.busy||state.waiting)throw Error('桌面仍在运行、等待人工交互或无法确认原生空闲，不能清理或标记已处理。可先截图核对，必要时用 /stop 停止原会话任务。');
    if(state.untrackedAttachments||state.attachments.some(item=>!item.ready))throw Error('存在未完成上传或无法识别的附件，不能自动清理。');
  }
  private ownsDraft(task:Task,state:RecoveryState){
    if(state.draft){
      const expected=task.submitted_prompt;
      const label=`【QQ 会话：QQ ${task.route.kind==='group'?'群聊 '+task.route.groupId:'私聊 '+task.route.userId}】\n`;
      if(!expected||![expected.trim(),(label+expected).trim()].includes(state.draft.trim()))throw Error('草稿与本任务的提交内容不一致，可能是手动输入，未清理。');
    }
    const names=new Set(task.attachments.map(item=>item.path.replace(/\\/g,'/').split('/').at(-1)));
    if(state.attachments.some(item=>!names.has(item.name)))throw Error('附件不属于本任务，未清理。');
    if(state.rules.some(rule=>{
      try{return !task.persona_rule||decodeURIComponent(rule).replace(/^rule:/,'').split(/[\\/]/).at(-1)!==task.persona_rule.fileName;}catch{return true;}
    }))throw Error('规则标签不属于本任务，未清理。');
  }
  private async execute(message:IncomingMessage,action:string,args:string[]){
    this.check(message);
    if(action==='status'){
      const status=this.hooks.status(),blockers=this.store.blockers(),active=(status.activeTaskIds??(status.activeTaskId?[status.activeTaskId]:[])).map(id=>id.slice(0,8)).join('、');
      const lines=[`桥接：${this.config.enabled?'启用':'暂停'}；当前执行：${active||'无'}；阻塞任务：${blockers.length}${status.parallelLimit&&status.parallelLimit>1?'\n最多 '+status.parallelLimit+' 个独立主窗口并行；待核对仅隔离对应 QQ 会话和窗口。':''}`];
      for(const task of blockers.slice(0,10))lines.push(`${task.id.slice(0,8)} · ${task.status} · ${task.route.kind==='group'?'群 '+task.route.groupId:'私聊 '+task.route.userId}\n${(task.error??'').slice(0,160)}`);
      try{const state=await this.desktop.recoveryState(await this.base(this.store.getSession(sessionKey(message))?.binding));lines.push(`桌面：${state.conversationTitle}\n运行 ${state.busy?'是':'否'}；等待确认 ${state.waiting?'是':'否'}；原生空闲 ${state.nativeIdle?'已确认':'未确认'}；草稿 ${state.draft.length} 字；附件 ${state.attachments.length}；规则 ${state.rules.length}`);}catch{lines.push('桌面状态暂不可读；请检查 Antigravity 调试服务。');}
      this.check(message);await this.hooks.send(message,lines.join('\n\n'));return;
    }
    if(action==='screenshot'){
      const key=message.selfId+':'+message.userId,last=this.screenshots.get(key);
      if(last!==undefined&&this.now()-last<5000)throw Error('截图请求过于频繁，请间隔 5 秒再试。');
      this.screenshots.set(key,this.now());
      const task=args[0]?this.store.adminTask(args[0]):undefined;
      const shot=await this.desktop.captureAdminPage(await this.base(task?this.store.taskWorker(task.id)??this.binding(task):this.store.getSession(sessionKey(message))?.binding));
      this.check(message);
      const id=this.store.beginAdminAudit('screenshot',message.userId,message.selfId,task?.id,{title:shot.title});
      try{await this.hooks.send(message,`Antigravity 当前页面：${shot.title}${task?'\n关联任务 '+task.id.slice(0,8)+'；本图是该窗口当前页面，未切换会话。':''}\n${shot.restored?'已临时恢复窗口并尝试还原最小化。':'直接截图。'}${shot.restoreWarning?'\n'+shot.restoreWarning:''}\n截图不包含 Windows 原生对话框。`,shot.png);this.store.finishAdminAudit(id,'completed',{bytes:shot.png.length});}
      catch(error){this.store.finishAdminAudit(id,'uncertain',{},'QQ 截图发送结果不明，未重发。');throw error;}
      return;
    }
    if(!args[0]){await this.hooks.send(message,usage);return;}
    const task=this.store.adminTask(args[0]);
    if(!['uncertain','waiting'].includes(task.status))throw Error('仅能处理待核对或等待确认的任务；已结束和排队任务不会被修改。');
    await this.hooks.lease(async()=>{
      this.check(message);this.hooks.assertIdle(task.id);
      const binding=this.binding(task),base=await this.base(binding),state=await this.desktop.recoveryState(base);
      this.check(message);this.hooks.assertIdle(task.id);this.safeState(state,binding);
      if(action==='clear')this.ownsDraft(task,state);
      else if(state.draft||state.rules.length||state.attachments.length)throw Error('输入框仍有草稿、规则或附件，请先用 /admin clear 核对并清理。');
      const revision=this.store.adminRevision(task.id),routing=this.routing();
      if(!args[1]){
        for(const [key,proof]of this.proofs)if(proof.expires<this.now()||proof.actor===message.userId&&proof.selfId===message.selfId)this.proofs.delete(key);
        const code='C'+randomBytes(5).toString('hex').toUpperCase();
        this.proofs.set(code,{action:action as Proof['action'],taskId:task.id,actor:message.userId,selfId:message.selfId,expires:this.now()+120000,revision,state,binding:{...binding,...base},routing});
        await this.hooks.send(message,`现场核对：${task.id.slice(0,8)} · ${state.conversationTitle}\n草稿 ${state.draft.length} 字，附件 ${state.attachments.length}，规则 ${state.rules.length}。${state.draft?'\n草稿预览：'+state.draft.slice(0,240):''}\n${action==='clear'?'将备份并删除本任务残留输入，不发送消息，也不解除待核对。':'将关闭旧任务追踪并放弃不明回传，不重发原请求或旧回复。'}\n确认后发送：/admin ${action} ${task.id.slice(0,8)} ${code}\n确认码两分钟有效，现场变化会拒绝操作。`);return;
      }
      const code=args[1].toUpperCase(),proof=this.proofs.get(code);this.proofs.delete(code);
      if(!proof||proof.expires<this.now()||proof.actor!==message.userId||proof.selfId!==message.selfId||proof.action!==action||proof.taskId!==task.id||proof.revision!==revision||proof.routing!==routing||fingerprint(proof.state)!==fingerprint(state))throw Error('确认码失效、来源不符或现场已变化，请重新不带确认码查看现场。');
      const finalCheck=()=>{this.check(message);this.hooks.assertIdle(task.id);if(this.store.adminRevision(task.id)!==revision||this.routing()!==routing)throw Error('任务或连接设置已变化，停止操作。');};
      finalCheck();
      const audit=this.store.beginAdminAudit(action,message.userId,message.selfId,task.id,{state,revision});
      try{
        if(action==='clear'){
          await this.desktop.clearAdminComposer(base,state,finalCheck);
          this.store.finishAdminAudit(audit,'completed',{cleared:true});
          await this.hooks.send(message,'残留输入已清理并保留审计备份。任务仍待核对；确认无需补发后，可用 /admin resolve '+task.id.slice(0,8)+' 查看恢复操作。');
        }else{
          // Re-read immediately before the synchronous transaction.
          const latest=await this.desktop.recoveryState(base);finalCheck();
          if(fingerprint(latest)!==fingerprint(state))throw Error('提交前桌面现场已变化，未恢复队列。');
          this.store.resolveAdminTask(task.id,revision,audit);
          await this.hooks.send(message,'任务已标记已处理，旧请求和旧回复不会补发。'+(this.config.enabled?(this.store.blockers().length?'仍有其他阻塞任务，请用 /admin status 查看。':'队列将继续运行。'):'桥接保持暂停。'));
        }
      }catch(error){this.store.finishAdminAudit(audit,'uncertain',{},error instanceof Error?error.message:'恢复结果待核对');throw error;}
    });
  }
  async close(){this.stopping=true;this.proofs.clear();await this.working?.catch(()=>{});}
}
