import {approvalFromSpec,permissionForDecision,supportedApprovalAction,type DesktopApproval,type ApprovalDecision} from './approvals.js';
import { childPermissions } from './desktop-permission-children.js';
import { nativeSummarySnapshot } from './desktop-recents.js';
import {readNativeCsrf} from './desktop-native-auth.js';
/** Only public interaction details and responses leave the desktop page. */
export type QuestionEntry = {question:string;options:Array<{id:string;text:string}>;isMultiSelect:boolean};
export type QuestionAnswer = {selectedOptionIds:string[];writeInResponse:string;skipped:boolean};
export type DesktopQuestion = {trajectoryId:string;stepIndex:number;questions:QuestionEntry[]};
export type QuestionRunSnapshot = {
  turn:number;prompt:string;trajectoryId:string;ended:boolean;idle:boolean;
  question?:DesktopQuestion;lastQuestionStep:number;lastReplyStep:number;
  approvals?:DesktopApproval[];lastInteractionStep?:number;
  replies:Array<{id:string;text:string;done:boolean}>;
};
export type QuestionSubmission = {status:'submitted'|'stale'|'uncertain';error?:string};

/** Read and submit share the same fresh identity check. No navigation or composer input. */
async function questionInteraction(conversation:string,turn:number,expectedPrompt:string,
  normalizeApproval:typeof approvalFromSpec,permissionDecision:typeof permissionForDecision,
  submission?:{kind:'question';question:DesktopQuestion;answers:QuestionAnswer[]}|{kind:'approval';approval:DesktopApproval;decision:ApprovalDecision}):Promise<QuestionRunSnapshot|QuestionSubmission> {
  if (!document.body.classList.contains('theme-standalone') || !document.querySelector('.agy-shell') ||
      location.protocol!=='https:' || location.hostname!=='127.0.0.1') throw new Error('当前桌面不支持提问同步。');
  const csrf=readNativeCsrf();
  if(!csrf)throw new Error('未取得桌面的本机交互凭据。');
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),6500);
  const request=async(method:string,body:unknown)=>{
    const response=await fetch('/exa.language_server_pb.LanguageServerService/'+method,{
      method:'POST',credentials:'same-origin',signal:abort.signal,
      headers:{'Content-Type':'application/json','Connect-Protocol-Version':'1','x-codeium-csrf-token':csrf},body:JSON.stringify(body),
    });
    if(!response.ok)throw new Error(`桌面提问交互失败（HTTP ${response.status}）。`);
    return response.json();
  };
  try {
    const data=await request('GetCascadeTrajectory',{cascadeId:conversation});
    const trajectory=data.trajectory;
    if(trajectory?.cascadeId!==conversation || !trajectory.trajectoryId || !Array.isArray(trajectory.steps))
      throw new Error('提问所属桌面会话校验失败。');
    const steps=trajectory.steps;
    const total=Number(data.numTotalSteps??steps.length);
    if(!Number.isSafeInteger(total)||total<steps.length||total>100000)throw new Error('桌面提问历史长度无效。');
    while(steps.length<total){
      const page=await request('GetCascadeTrajectorySteps',{cascadeId:conversation,stepOffset:steps.length});
      if(!Array.isArray(page.steps)||!page.steps.length)throw new Error('桌面提问历史尚未读取完整。');
      steps.push(...page.steps);
    }
    const normalized=(value:string)=>value.replace(/\s+/g,' ').trim();
    let current=-1,prompt:string|undefined,ended=false,lastQuestionStep=-1,lastReplyStep=-1,lastApprovalStep=-1;
    let question:DesktopQuestion|undefined;
    const approvals:DesktopApproval[]=[];
    const replies:QuestionRunSnapshot['replies']=[];
    for(let i=0;i<steps.length;i++){
      const step=steps[i];
      if(step.type==='CORTEX_STEP_TYPE_USER_INPUT'&&step.userInput){
        current++;
        if(current>turn)ended=true;
        if(current===turn){
          const input=step.userInput;
          prompt=input.items?.map((item:any)=>typeof item.text==='string'?item.text:item.item?.slashCommand?.info?.name?'/'+item.item.slashCommand.info.name:'').join('')||input.userResponse||'';
        }
      }
      if(current!==turn)continue;
      const permission=step.requestedInteraction?.permission;
      const completedPermission=step.completedInteractions?.find((interaction:any)=>supportedApprovalAction(interaction.request?.permission?.resource?.action))?.request.permission;
      if(supportedApprovalAction((permission??completedPermission)?.resource?.action)){
        lastApprovalStep=i;
        if(permission&&step.status==='CORTEX_STEP_STATUS_WAITING'){
          const source=step.metadata?.sourceTrajectoryStepInfo;
          if(source&&(source.cascadeId!==conversation||source.trajectoryId!==trajectory.trajectoryId||Number(source.stepIndex)!==i))throw new Error('审批步骤归属不一致，请在桌面处理。');
          const approval=normalizeApproval(trajectory.trajectoryId,i,permission,step.runCommand,step.metadata?.toolCall?.name);
          if(approval)approvals.push(approval);
          if(approvals.length>20)throw new Error('本轮待审批请求过多，请在桌面处理。');
        }
      }
      const entries=step.askQuestion?.questions??step.requestedInteraction?.askQuestion?.questions;
      if(Array.isArray(entries)&&entries.length){
        lastQuestionStep=i;
        if(step.status==='CORTEX_STEP_STATUS_WAITING'){
          const source=step.metadata?.sourceTrajectoryStepInfo;
          if(source && (source.cascadeId!==conversation || source.trajectoryId!==trajectory.trajectoryId || Number(source.stepIndex)!==i))
            throw new Error('提问步骤归属不一致，请在桌面处理。');
          const questions:QuestionEntry[]=entries.map((entry:any)=>({question:entry.question,options:(entry.options??[]).map((option:any)=>({id:option.id,text:option.text})),isMultiSelect:entry.isMultiSelect===true}));
          if(questions.length>20||JSON.stringify(questions).length>100000||questions.some(q=>typeof q.question!=='string'||!q.question.trim()||q.question.length>20000||q.options.length>50||
            new Set(q.options.map(o=>o.id)).size!==q.options.length||q.options.some(o=>typeof o.id!=='string'||!o.id||typeof o.text!=='string'||o.text.length>20000)))
            throw new Error('提问内容格式不受支持，请在桌面处理。');
          if(question)throw new Error('本轮存在多个并行提问，请在桌面处理。');
          question={trajectoryId:trajectory.trajectoryId,stepIndex:i,questions};
        }
      }
      const reply=step.type==='CORTEX_STEP_TYPE_PLANNER_RESPONSE'?step.plannerResponse:undefined;
      const text=reply?.modifiedResponse||reply?.response;
      if(typeof text==='string'&&text.trim()){
        lastReplyStep=i;
        replies.push({id:`${i}:${reply.messageId??''}`,text:text.trim(),done:step.status==='CORTEX_STEP_STATUS_DONE'});
      }
    }
    if(prompt===undefined||normalized(prompt)!==normalized(expectedPrompt))throw new Error('提问原消息校验失败，未提交答案。');
    if(!ended&&!question&&!approvals.length){
      const children=await childPermissions(conversation,trajectory.trajectoryId,steps,turn,request);
      approvals.push(...children.approvals);lastApprovalStep=Math.max(lastApprovalStep,children.boundary);
    }
    const snapshot:QuestionRunSnapshot={turn,prompt,trajectoryId:trajectory.trajectoryId,ended,idle:data.status==='CASCADE_RUN_STATUS_IDLE',
      ...(question?{question}:{}),...(approvals.length?{approvals}:{}),...(lastApprovalStep>=0?{lastInteractionStep:Math.max(lastApprovalStep,lastQuestionStep)}:{}),lastQuestionStep,lastReplyStep,replies};
    if(!submission)return snapshot;
    if(submission.kind==='approval'){
      const approval=approvals.find(approval=>JSON.stringify(approval)===JSON.stringify(submission.approval));
      if(ended||!approval)return {status:'stale'};
      const permission=permissionDecision(approval,submission.decision);
      try{
        await request('HandleCascadeUserInteraction',{cascadeId:approval.source?.cascadeId??conversation,interaction:{trajectoryId:approval.source?.trajectoryId??approval.trajectoryId,stepIndex:approval.source?.stepIndex??approval.stepIndex,permission}});
        return {status:'submitted'};
      }catch{return {status:'uncertain',error:'审批提交结果未能确认，请在桌面核对；不会自动重复提交。'};}
    }
    if(ended||!question||JSON.stringify(question)!==JSON.stringify(submission.question))return {status:'stale'};
    const answers=submission.answers;
    if(answers.length!==question.questions.length || answers.some((answer,index)=>{
      const q=question!.questions[index];
      return !Array.isArray(answer.selectedOptionIds)||typeof answer.writeInResponse!=='string'||answer.writeInResponse.length>20000||typeof answer.skipped!=='boolean'||
        new Set(answer.selectedOptionIds).size!==answer.selectedOptionIds.length||answer.selectedOptionIds.some(id=>!q.options.some(o=>o.id===id))||
        (!q.isMultiSelect&&(answer.selectedOptionIds.length>1||(answer.selectedOptionIds.length>0&&!!answer.writeInResponse)))||
        (answer.skipped?(!!answer.selectedOptionIds.length||!!answer.writeInResponse):(!answer.selectedOptionIds.length&&!answer.writeInResponse.trim()));
    }))throw new Error('提问答案格式无效，未提交。');
    // From this point a connection error is ambiguous: the request must never be retried automatically.
    try {
      await request('HandleCascadeUserInteraction',{cascadeId:conversation,interaction:{trajectoryId:question.trajectoryId,stepIndex:question.stepIndex,
        askQuestion:{responses:question.questions.map((entry,index)=>({...entry,...answers[index]})),cancelled:false}}});
      return {status:'submitted'};
    } catch {return {status:'uncertain',error:'答案提交结果未能确认，请在桌面核对；不会自动重复提交。'};}
  } finally {clearTimeout(timer);}
}

function expression(conversationKey:string,turn:number,prompt:string,submission?:{kind:'question';question:DesktopQuestion;answers:QuestionAnswer[]}|{kind:'approval';approval:DesktopApproval;decision:ApprovalDecision}):string {
  if(!/^id:[a-f0-9-]{36}$/i.test(conversationKey)||!Number.isSafeInteger(turn)||turn<0||!prompt.trim()||prompt.length>100000)
    throw new Error('提问会话定位信息无效');
  return `(() => { const __name = value => value; const readNativeCsrf=${readNativeCsrf.toString()}; const supportedApprovalAction=${supportedApprovalAction.toString()}; const approvalFromSpec=${approvalFromSpec.toString()}; const nativeSummarySnapshot=${nativeSummarySnapshot.toString()}; const childPermissions=${childPermissions.toString()}; return (${questionInteraction.toString()})(${JSON.stringify(conversationKey.slice(3))},${turn},${JSON.stringify(prompt)},approvalFromSpec,(${permissionForDecision.toString()}),${JSON.stringify(submission)}); })()`;
}
export const readQuestionsExpression=(key:string,turn:number,prompt:string)=>expression(key,turn,prompt);
export const answerQuestionExpression=(key:string,turn:number,prompt:string,question:DesktopQuestion,answers:QuestionAnswer[])=>expression(key,turn,prompt,{kind:'question',question,answers});
export const decideApprovalExpression=(key:string,turn:number,prompt:string,approval:DesktopApproval,decision:ApprovalDecision)=>expression(key,turn,prompt,{kind:'approval',approval,decision});
