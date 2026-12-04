import type { Config } from './config.js';
import type { DesktopBridge } from './desktop.js';
import { Store, sessionKey, messageKey, type QuestionRun, type SavedQuestion, type SavedApproval } from './store.js';
import type { IncomingMessage, Route } from './types.js';
import type { QuestionAnswer, QuestionRunSnapshot } from './desktop-questions.js';
import { ANSWER_USAGE, parseAnswer, questionAnswer } from './question-commands.js';
import {APPROVAL_USAGE,approvalCommand,permissionForDecision,approvalLabels} from './approvals.js';
import { GROUP_APPROVAL_DISABLED, GROUP_TOOL_DENIED } from './group-guard-policy.js';
import type {Locator} from './desktop.js';

type Hooks={available:()=>boolean;authorized:(route:Route)=>boolean;send:(route:Route,text:string,task?:QuestionRun['task'])=>Promise<void>;
  finish:(run:QuestionRun,snapshot:QuestionRunSnapshot)=>Promise<void>;error:(error:unknown)=>void;now?:()=>number;
  activity?:(task:QuestionRun['task'],active:boolean)=>void;resolveBase?:(binding:QuestionRun['binding'])=>Promise<Locator>};
export class QuestionRelay {
  get busy(){return this.working.size>0;}
  busyFor(taskId:string){return this.working.has(taskId);}
  private polling?:Promise<void>;
  private working=new Set<string>();
  private operations=new Set<Promise<unknown>>();
  private currentWork=new Map<string,Promise<unknown>>();
  private stable=new Map<string,{key:string;at:number}>();
  private errors=new Map<string,string>();
  private stopping=false;
  constructor(private config:Config,private store:Store,private desktop:DesktopBridge,private hooks:Hooks){}
  private now(){return this.hooks.now?.()??Date.now();}
  private async exclusive<T>(taskId:string,work:()=>Promise<T>):Promise<T|undefined>{
    if(this.stopping||this.working.has(taskId))return;
    this.working.add(taskId);
    const operation=work();this.operations.add(operation);this.currentWork.set(taskId,operation);
    try{return await operation;}finally{this.operations.delete(operation);this.currentWork.delete(taskId);this.working.delete(taskId);}
  }
  private belongs(run:QuestionRun):boolean {
    return this.hooks.authorized(run.task.route) && (run.task.route.kind==='private'
      ?this.store.listPrivateConversations(run.task.route).some(row=>!row.missing&&row.binding.conversationKey===run.binding.conversationKey)
      :this.store.getSession(run.task.session_key)?.binding?.conversationKey===run.binding.conversationKey);
  }
  private async base(run:QuestionRun){return this.hooks.resolveBase?this.hooks.resolveBase(run.binding):this.desktop.resolveWindow(this.config.endpoints,this.config.desktop??run.binding,{signal:AbortSignal.timeout(4000)});}
  private async read(run:QuestionRun){
    if(!this.belongs(run))throw new Error('提问所属 QQ 会话或白名单已变化，未提交答案。');
    const base=await this.base(run);
    const snapshot=await this.desktop.readQuestions(base,run.binding.conversationKey,run.turn,run.prompt);
    if(snapshot.trajectoryId!==run.trajectoryId||snapshot.ended){
      this.store.closeQuestionRun(run.task.id);
      this.store.update(run.task.id,'uncertain',undefined,'提问所属执行轨迹或原消息已变化，请核对桌面；未提交答案。');
      throw new Error('原提问已经失效，请核对桌面。');
    }
    return {base,snapshot};
  }
  private format(saved:SavedQuestion,run:QuestionRun):string {
    const {id,question,answers,status}=saved;
    const rows=[`Antigravity 提问 [Q${id}]${run.task.route.kind==='group'?`\n仅发起人 QQ ${run.task.route.userId} 可作答，群内命令需 @ 机器人。`:''}`];
    question.questions.forEach((entry,index)=>{
      const token=`Q${id}${question.questions.length>1?'.'+(index+1):''}`;
      rows.push(`\n[${token}]${entry.isMultiSelect?'（可多选）':''}${answers[index]?'（答案已收集）':''}\n${entry.question}`);
      rows.push(...entry.options.map((option,index)=>`${index+1}. ${option.text}`));
      if(!answers[index]&&status==='pending')rows.push(`选择：/answer ${token} 2${entry.isMultiSelect?'；多选可写 1,3':''}\n自定义：/answer ${token} text 内容\n跳过：/answer ${token} skip`);
    });
    if(status==='uncertain'||status==='submitting')rows.push('\n答案提交结果待核对，请在桌面查看；不会重复提交。');
    else if(status==='submitted')rows.push('\n答案已提交，正在等待 Antigravity 继续。');
    else if(status==='closed')rows.push('\n此提问已结束。');
    else if(answers.every(Boolean))rows.push(`\n答案已收集，发送 /answer Q${id} submit 完成提交。`);
    else rows.push('\n只有一个待答提问时可省略 Q 编号。发送 /question 可重新查看；答题完成后继续原任务。');
    return rows.join('\n');
  }
  async notify(saved:SavedQuestion,run:QuestionRun):Promise<void>{
    if(!this.stopping&&this.hooks.available()&&this.store.claimQuestionNotice(saved.id))await this.hooks.send(run.task.route,this.format(saved,run),run.task);
  }
  private formatApproval(saved:SavedApproval,run:QuestionRun):string{
    const a=saved.approval;
    const label=approvalLabels[a.action],commandAction=a.action==='command'||a.action==='unsandboxed';
    const rows=[`Antigravity 权限审批 [A${saved.id}]`,`权限类型：${label.name}`,`会话：${run.binding.conversationTitle}`,
      ...(run.binding.project?[`项目：${run.binding.project.name}`]:[]),`任务：${run.task.id.slice(0,8)}`,
      ...(run.task.route.kind==='group'?[`发起人 QQ：${run.task.route.userId}`]:[]),...(commandAction?[`执行环境：${a.shell||'桌面未提供'}`]:[]),
      ...(a.cwd?[`工作目录：${a.cwd}`]:[]),`\n${label.target}：`,a.command,
      ...(a.source?[`\n审批来源：${a.source.name}（${a.source.cascadeId}）`,`“conversation” 授权作用于这个子代理会话。`]:[]),
      ...(a.execution.commandLine&&a.execution.commandLine!==a.command?['\n桌面执行命令记录：',a.execution.commandLine]:[]),
      ...(a.execution.proposedCommandLine&&a.execution.proposedCommandLine!==a.command&&a.execution.proposedCommandLine!==a.execution.commandLine?['\n桌面拟执行命令：',a.execution.proposedCommandLine]:[]),
      ...(!commandAction&&a.description?[`\n请求说明：${a.description}`]:[]),
      ...(a.reason?[`\n申请原因：${a.reason}`]:[]),...(a.policy.triggerDetail?[`\n桌面审批说明：${a.policy.triggerDetail}`]:[])];
    if(a.scopes.some(scope=>scope!=='once'))rows.push('\n持久授权将保存的原生规则：',a.rule);
    if(saved.status==='pending'){
      if(a.scopes.includes('once'))rows.push(`\n仅允许本次：/appr A${saved.id} once`);
      else rows.push('\n此请求没有单次授权选项，请使用下方可用范围或拒绝。');
      if(a.scopes.includes('conversation'))rows.push(`当前 Antigravity 对话内允许此规则：/appr A${saved.id} conversation`);
      if(a.scopes.includes('global'))rows.push(`Antigravity 全局允许此规则：/appr A${saved.id} global`);
      rows.push(`拒绝：/deny A${saved.id}`,`拒绝并提供替代说明：/deny A${saved.id} 请换一种方法`);
      const quick=[...(a.scopes.includes('once')?['/ok 仅本次']:[]),...(a.scopes.includes('conversation')?['/okc 当前对话']:[]),...(a.scopes.includes('global')?['/okg 全局']:[]),'/no [替代说明] 拒绝，例如 /no 请换一种方法'];
      rows.push('\n当前私聊仅有一项待审批时可简写：'+quick.join('；')+'。多项待审批时请指定 A 编号。');
    }else rows.push(saved.status==='submitted'?'\n审批决定已提交，等待 Antigravity 继续。':saved.status==='closed'?'\n此审批已结束。':'\n审批提交结果待核对，请在桌面查看；不会重复提交。');
    rows.push(`\n查看：/approval A${saved.id}。审批仅限白名单控制者私聊使用，群聊不可审批。`);
    return rows.join('\n');
  }
  async notifyApproval(saved:SavedApproval,run:QuestionRun):Promise<void>{
    if(run.task.route.kind==='group'){
      if(this.stopping||!this.hooks.available()||saved.status!=='pending'||!this.belongs(run))return;
      const {snapshot,base}=await this.read(run),current=snapshot.approvals?.find(a=>JSON.stringify(a)===JSON.stringify(saved.approval));
      if(!current){this.store.closeApproval(saved.id);return;}
      const decision={allow:false as const,reason:GROUP_TOOL_DENIED};
      if(!this.store.claimApprovalSubmit(saved.id,run.task.route.selfId,decision))return;
      let result;
      try{result=await this.desktop.decideApproval(base,run.binding.conversationKey,run.turn,run.prompt,current,decision);}
      catch(error){this.store.approvalOutcome(saved.id,'uncertain');this.hooks.error(error);return;}
      this.store.approvalOutcome(saved.id,result.status);
      if(result.status==='submitted'){
        this.store.resumeQuestionRun(run.task.id,this.now());
        this.hooks.activity?.(run.task,true);
      }
      return;
    }
    if(!this.stopping&&this.hooks.available()&&this.store.claimApprovalNotice(saved.id))await this.hooks.send(run.task.route,this.formatApproval(saved,run),run.task);
  }
  poll():Promise<void>{
    if(this.polling)return this.polling;
    this.polling=this.check().catch(error=>this.hooks.error(error)).finally(()=>{this.polling=undefined;});
    return this.polling;
  }
  private async check(){
    if(this.stopping||!this.hooks.available())return;
    for(const run of this.store.questionRuns()){
      if(this.stopping||!this.hooks.available())return;
      if(!this.belongs(run))continue;
      await this.exclusive(run.task.id,async()=>{
        try{
          const {snapshot}=await this.read(run);
          if(this.stopping||!this.hooks.available()||!this.belongs(run)||!['running','waiting'].includes(this.store.get(run.task.id)?.status??''))return;
          const approvals=this.store.saveApprovals(run.task.id,snapshot.approvals??[]);
          this.hooks.activity?.(run.task,!snapshot.question&&!approvals.length&&!snapshot.idle&&!snapshot.ended);
          if(!snapshot.question)for(const q of this.store.questions(run.task.id))if(q.status!=='closed')this.store.questionState(q.id,'closed');
          if(snapshot.question||approvals.length){
            this.stable.delete(run.task.id);
            if(snapshot.question)await this.notify(this.store.saveQuestion(run.task.id,snapshot.question),run);
            for(const approval of approvals)await this.notifyApproval(approval,run);
            return;
          }
          for(const q of this.store.questions(run.task.id))if(q.status!=='closed')this.store.questionState(q.id,'closed');
          const resumedAt=this.store.resumeQuestionRun(run.task.id,this.now());
          const boundary=snapshot.lastInteractionStep??snapshot.lastQuestionStep;
          const complete=snapshot.idle&&boundary>=0&&snapshot.lastReplyStep>boundary&&snapshot.replies.length&&snapshot.replies.every(r=>r.done);
          if(complete){
            const key=JSON.stringify(snapshot.replies),previous=this.stable.get(run.task.id);
            if(!previous||previous.key!==key){this.stable.set(run.task.id,{key,at:this.now()});return;}
            if(this.now()-previous.at<1000)return;
            try{await this.hooks.finish(run,snapshot);}finally{this.hooks.activity?.(run.task,false);}
            this.stable.delete(run.task.id);this.errors.delete(run.task.id);
            return;
          }
          this.stable.delete(run.task.id);
          if(this.now()-resumedAt>this.config.timeoutMs){
            this.hooks.activity?.(run.task,false);
            this.store.closeQuestionRun(run.task.id);
            this.store.update(run.task.id,'uncertain',undefined,'交互处理后未能在时限内确认本轮完成，请核对桌面；不会重发原消息、答案或审批。');
            await this.hooks.send(run.task.route,'Antigravity 交互处理后的任务状态待核对，请查看桌面和管理页；不会自动重发。',run.task);
          }
        }catch(error){
          this.hooks.activity?.(run.task,false);
          const text=error instanceof Error?error.message:String(error);
          if(this.errors.get(run.task.id)!==text){this.errors.set(run.task.id,text);this.hooks.error(error);}
        }
      });
    }
  }
  handle(message:IncomingMessage):false | Promise<boolean>{
    const command=message.text.trim();
    if(/^\/(appr|deny|approval|ok|okc|okg|no)(?:\s|$)/i.test(command))return this.handleApproval(message);
    if(!/^\/(answer|ans|question|ques)(?:\s|$)/i.test(command))return false;
    return this.handleQuestion(message,command);
  }
  private async handleQuestion(message:IncomingMessage,command:string):Promise<boolean>{
    if(!this.hooks.authorized(message)||(message.kind==='group'&&!message.mentioned)||this.stopping)return true;
    if(this.store.seen(messageKey(message)))return true;
    const notice=(text:string)=>this.hooks.send(message,text);
    if(message.images?.length||message.files?.length){await notice('请单独发送纯文字答题指令。'+ANSWER_USAGE);return true;}
    const runs=this.store.questionRuns().filter(run=>run.task.session_key===sessionKey(message));
    if(!runs.length){await notice('当前 QQ 会话没有待答提问。答案不会作为普通消息发送给 Antigravity。');return true;}
    const own=runs.filter(run=>run.task.route.userId===message.userId);
    if(!own.length){await notice('此提问仅允许发起该任务的人作答。');return true;}
    const show=/^\/(?:question|ques)(?:\s+Q([1-9][0-9]*))?$/i.exec(command);
    const args=parseAnswer(command);
    if(!show&&!args){await notice(ANSWER_USAGE);return true;}
    if(!show&&!this.hooks.available()){await notice('桥接已暂停，请先在管理页启用后再提交答案。');return true;}
    const choices=own.flatMap(run=>this.store.questions(run.task.id).filter(q=>q.status!=='closed').map(q=>({run,q})));
    const id=show?.[1]?Number(show[1]):args?.id;
    const matches=choices.filter(({q})=>id===undefined||q.id===id);
    if(!matches.length){await notice('此提问已结束或不属于当前 QQ 会话，发送 /question 查看。');return true;}
    if(!show&&matches.length!==1){await notice('存在多个提问，请带上 Q 编号。'+ANSWER_USAGE);return true;}
    for(const {run,q:listed} of matches){
      while(this.working.has(run.task.id))await this.currentWork.get(run.task.id)?.catch(()=>{});
      if(this.stopping)return true;
      await this.exclusive(run.task.id,async()=>{
        try{
          const q=this.store.questions(run.task.id).find(record=>record.id===listed.id)!;
          const {snapshot,base}=await this.read(run);
          if(!this.belongs(run))throw new Error('提问所属 QQ 会话或白名单已变化，未提交答案。');
          if(!['running','waiting'].includes(this.store.get(run.task.id)?.status??''))throw new Error('原任务已结束或正在停止，未提交答案。');
          if(!snapshot.question||JSON.stringify(snapshot.question)!==JSON.stringify(q.question)){
            this.store.questionState(q.id,'closed');
            await notice('此提问已在桌面回答、取消或发生变化，旧答案未提交。');
            if(snapshot.question)await this.notify(this.store.saveQuestion(run.task.id,snapshot.question),run);
            return;
          }
          if(show){await notice(this.format(q,run));return;}
          if(q.status!=='pending'){await notice(q.status==='submitted'?'答案已提交，请等待 Antigravity 继续。':'答案提交结果待核对，请在桌面查看；不会重复提交。');return;}
          if(args!.value!=='submit'){
            const index=args!.index??q.answers.findIndex(answer=>!answer);
            if(index<0||index>=q.question.questions.length)throw new Error('问题编号不存在或已全部回答，请发送 /question 查看。');
            this.store.saveQuestionAnswer(q.id,index,questionAnswer(q.question.questions[index],args!.value));
          }
          const saved=this.store.questions(run.task.id).find(record=>record.id===q.id)!;
          if(!saved.answers.every(Boolean)){
            await notice('答案已收集，请继续回答剩余问题。\n'+this.format(saved,run));return;
          }
          if(!this.hooks.available()||this.stopping)return;
          if(!this.store.claimQuestionSubmit(saved.id))return;
          let result;
          try{result=await this.desktop.answerQuestion(base,run.binding.conversationKey,run.turn,run.prompt,saved.question,saved.answers as QuestionAnswer[]);}
          catch(error){this.store.questionState(saved.id,'uncertain');this.hooks.error(error);await notice('答案提交结果待核对，请查看桌面；不会重复提交。');return;}
          this.store.questionState(saved.id,result.status==='stale'?'closed':result.status);
          if(result.status==='submitted'){
            this.store.resumeQuestionRun(run.task.id,this.now());
            this.hooks.activity?.(run.task,true);
            await notice('答案已提交，Antigravity 将继续本轮任务。');
          }else await notice(result.status==='stale'?'原提问已失效，答案未提交。':result.error||'答案提交结果待核对，请查看桌面；不会重复提交。');
        }catch(error){await notice(error instanceof Error?error.message:String(error));}
      });
    }
    return true;
  }
  private async handleApproval(message:IncomingMessage):Promise<boolean>{
    if(!this.hooks.authorized(message)||(message.kind==='group'&&!message.mentioned)||this.stopping)return true;
    if(this.store.seen(messageKey(message)))return true;
    const notice=(text:string)=>this.hooks.send(message,text);
    if(message.kind==='group'){await notice(GROUP_APPROVAL_DISABLED);return true;}
    if(!this.config.allowedUserIds.includes(message.userId)){await notice('权限审批仅限管理页“私聊与控制者 QQ 白名单”中的用户。');return true;}
    const args=approvalCommand(message.text);
    if(message.images?.length||message.files?.length||!args){await notice(APPROVAL_USAGE);return true;}
    if(args.kind==='decide'&&!this.hooks.available()){await notice('连接已暂停，请先在管理页启用后再提交审批。');return true;}
    const ownApprovals=()=>this.store.questionRuns().filter(run=>run.task.session_key===sessionKey(message))
      .flatMap(run=>this.store.approvalAudit(run.task.id).filter(a=>a.status!=='closed').map(approval=>({run,approval})));
    const quick=args.kind==='decide'&&args.id===undefined;
    let matches=ownApprovals().filter(({approval})=>args.id===undefined||approval.id===args.id);
    if(quick){
      if(matches.some(({approval})=>approval.status==='submitting'||approval.status==='uncertain')){
        await notice('当前私聊有审批提交中或结果待核对，简写指令未执行。请发送 /approval 并核对桌面状态，不会自动重试审批。');return true;
      }
      matches=matches.filter(({approval})=>approval.status==='pending');
      if(matches.length!==1){
        await notice(matches.length?'当前私聊有多项待审批，简写指令未执行。请发送 /approval 查看，并使用带 A 编号的 /appr 或 /deny。':'当前私聊没有待审批请求，简写指令未执行。请发送 /approval 查看；不会作为普通消息发送给 Antigravity。');return true;
      }
    }
    if(!matches.length){await notice('此审批已结束或不属于当前 QQ 来源。发送 /approval 查看待审批请求。');return true;}
    for(const {run,approval:listed} of matches){
      while(this.working.has(run.task.id))await this.currentWork.get(run.task.id)?.catch(()=>{});
      if(this.stopping)return true;
      await this.exclusive(run.task.id,async()=>{
        try{
          const saved=this.store.approvalAudit(run.task.id).find(a=>a.id===listed.id)!;
          const {snapshot,base}=await this.read(run);
          if(!this.belongs(run)||!this.config.allowedUserIds.includes(message.userId)||!['running','waiting'].includes(this.store.get(run.task.id)?.status??''))
            throw new Error('审批人权限、任务或会话状态已变化，未提交审批。');
          const current=snapshot.approvals?.find(a=>JSON.stringify(a)===JSON.stringify(saved.approval));
          if(!current){
            this.store.closeApproval(saved.id);
            await notice('原审批已在桌面处理、取消或请求内容发生变化，旧审批决定未提交。');
            for(const next of this.store.saveApprovals(run.task.id,snapshot.approvals??[]))await this.notifyApproval(next,run);
            return;
          }
          if(args.kind==='show'){await notice(this.formatApproval(saved,run));return;}
          if(saved.status!=='pending'){
            await notice(saved.status==='submitted'?'审批决定已提交，等待 Antigravity 继续。':'审批提交结果待核对，请在桌面查看；不会重复提交。');return;
          }
          if(quick){
            // Bind once before waiting for the task lock. Never retarget a later approval.
            const active=ownApprovals(),pending=active.filter(({approval})=>approval.status==='pending');
            if(pending.length!==1||pending[0].approval.id!==saved.id||
                active.some(({approval})=>approval.status==='submitting'||approval.status==='uncertain')||snapshot.approvals?.length!==1){
              for(const next of this.store.saveApprovals(run.task.id,snapshot.approvals??[]))await this.notifyApproval(next,run);
              await notice('待审批项目已变化或存在多项请求，简写指令未执行。请发送 /approval 查看，并使用带 A 编号的 /appr 或 /deny。');return;
            }
          }
          permissionForDecision(current,args.decision);
          if(this.stopping||!this.hooks.available()||!this.config.allowedUserIds.includes(message.userId))return;
          if(!this.store.claimApprovalSubmit(saved.id,message.userId,args.decision))return;
          let result;
          try{result=await this.desktop.decideApproval(base,run.binding.conversationKey,run.turn,run.prompt,current,args.decision);}
          catch(error){this.store.approvalOutcome(saved.id,'uncertain');this.hooks.error(error);await notice('审批提交结果待核对，请在桌面查看；不会重复提交。');return;}
          this.store.approvalOutcome(saved.id,result.status);
          if(result.status==='submitted'){
            this.store.resumeQuestionRun(run.task.id,this.now());
            this.hooks.activity?.(run.task,true);
            await notice(args.decision.allow?'已提交允许决定，Antigravity 将继续原任务。':'已提交拒绝决定，Antigravity 将收到你的替代说明并继续处理。');
          }else await notice(result.status==='stale'?'原审批已失效，决定未提交。':result.error||'审批提交结果待核对，请在桌面查看；不会重复提交。');
        }catch(error){await notice(error instanceof Error?error.message:String(error));}
      });
    }
    return true;
  }
  async cancel(taskId:string):Promise<boolean>{
    const run=this.store.questionRuns().find(run=>run.task.id===taskId);
    if(!run)return false;
    this.store.update(taskId,'uncertain',undefined,'正在停止等待答题的桌面任务');
    await Promise.allSettled([...this.operations]);
    try{
      const base=await this.base(run);
      await this.desktop.stop({...run.binding,...base});
      this.store.closeQuestionRun(taskId);
      this.store.update(taskId,'cancelled',undefined,'用户已请求停止');
    }catch(error){this.store.update(taskId,'uncertain',undefined,'无法确认桌面任务已停止，请核对桌面。');this.hooks.error(error);}
    return true;
  }
  async close(){this.stopping=true;for(const run of this.store.questionRuns())this.hooks.activity?.(run.task,false);await this.polling;await Promise.allSettled([...this.operations]);}
}
