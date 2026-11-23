import { approvalFromSpec, supportedApprovalAction, type DesktopApproval } from './approvals.js';
import { nativeSummarySnapshot } from './desktop-recents.js';

/** Browser and MCP agents may show their permission card in the parent conversation. */
export async function childPermissions(conversation:string,trajectoryId:string,steps:any[],turn:number,
  request:(method:string,body:unknown)=>Promise<any>):Promise<{approvals:DesktopApproval[];boundary:number}> {
  let current=-1,start=-1;
  for(let i=0;i<steps.length;i++)if(steps[i].type==='CORTEX_STEP_TYPE_USER_INPUT'&&steps[i].userInput&&++current===turn){start=i;break;}
  const started=Date.parse(steps[start]?.metadata?.createdAt);
  if(start<0||!Number.isFinite(started))return {approvals:[],boundary:-1};
  const summaries=await nativeSummarySnapshot();
  const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
  const belongs=(id:string):boolean=>{
    const seen=new Set<string>();
    while(id!==conversation){
      if(!uuid(id)||seen.has(id))return false;seen.add(id);
      const summary=summaries[id],meta=summary?.trajectoryMetadata;
      if(meta?.rootConversationId!==conversation||Date.parse(summary?.createdTime)<=started||!Number.isFinite(Date.parse(summary?.createdTime)))return false;
      id=meta.parentConversationId;
    }
    return true;
  };
  const children=Object.entries(summaries).filter(([id,s])=>id!==conversation&&s?.killed!==true&&s?.trajectoryType==='CORTEX_TRAJECTORY_TYPE_CASCADE'&&belongs(id));
  if(children.length>20)throw new Error('本轮子代理过多，请在桌面处理权限审批。');
  const approvals:DesktopApproval[]=[];
  let boundary=-1;
  for(const [id,summary] of children){
    const data=await request('GetCascadeTrajectory',{cascadeId:id}),child=data.trajectory;
    if(child?.cascadeId!==id||!uuid(child.trajectoryId)||child.metadata?.rootConversationId!==conversation||
        child.metadata?.parentConversationId!==summary.trajectoryMetadata.parentConversationId||
        !Number.isFinite(Date.parse(child.metadata?.createdAt))||Date.parse(child.metadata.createdAt)<=started)
      throw new Error('子代理审批所属会话校验失败，请在桌面处理。');
    const childSteps=child.steps;
    const total=Number(data.numTotalSteps??childSteps?.length);
    if(!Array.isArray(childSteps)||!Number.isSafeInteger(total)||total<childSteps.length||total>100000)throw new Error('子代理审批历史长度无效。');
    while(childSteps.length<total){
      const page=await request('GetCascadeTrajectorySteps',{cascadeId:id,stepOffset:childSteps.length});
      if(!Array.isArray(page.steps)||!page.steps.length)throw new Error('子代理审批历史未读取完整。');
      childSteps.push(...page.steps);
    }
    for(let index=0;index<childSteps.length;index++){
      const step=childSteps[index],permission=step.requestedInteraction?.permission;
      const completed=step.completedInteractions?.find((r:any)=>supportedApprovalAction(r.request?.permission?.resource?.action))?.request.permission;
      if(!supportedApprovalAction((permission??completed)?.resource?.action))continue;
      const time=Date.parse(step.metadata?.createdAt);
      if(!Number.isFinite(time)||time<started)throw new Error('子代理审批时间信息无效，请在桌面处理。');
      let anchor=start;
      for(let i=start;i<steps.length;i++)if(Date.parse(steps[i].metadata?.createdAt)<=time)anchor=i;
      boundary=Math.max(boundary,anchor);
      if(!permission||step.status!=='CORTEX_STEP_STATUS_WAITING')continue;
      const source=step.metadata?.sourceTrajectoryStepInfo;
      if(source?.cascadeId!==id||source.trajectoryId!==child.trajectoryId||Number(source.stepIndex)!==index)
        throw new Error('子代理审批步骤归属不一致，请在桌面处理。');
      const approval=approvalFromSpec(trajectoryId,anchor,permission,step.runCommand,step.metadata?.toolCall?.name);
      if(approval){
        const name=child.metadata?.subagentSpec?.typeName;
        approval.source={cascadeId:id,trajectoryId:child.trajectoryId,stepIndex:index,name:typeof name==='string'?Array.from(name).slice(0,80).join(''):'子代理'};
        approvals.push(approval);
        if(approvals.length>20)throw new Error('本轮待审批请求过多，请在桌面处理。');
      }
    }
  }
  return {approvals,boundary};
}
