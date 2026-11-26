export type ApprovalScope='once'|'conversation'|'global';
export type ApprovalAction='command'|'unsandboxed'|'read_file'|'write_file'|'read_url'|'execute_url'|'download_url'|'mcp';
export function supportedApprovalAction(action:unknown):action is ApprovalAction {
  return typeof action==='string'&&['command','unsandboxed','read_file','write_file','read_url','execute_url','download_url','mcp'].includes(action);
}
export const approvalLabels:Record<ApprovalAction,{name:string;target:string}>={
  command:{name:'命令执行',target:'完整命令'},unsandboxed:{name:'沙箱外执行',target:'完整命令'},
  read_file:{name:'读取文件',target:'读取路径'},write_file:{name:'写入文件',target:'写入路径'},
  read_url:{name:'读取网页',target:'网址或域名'},execute_url:{name:'浏览器操作',target:'网址或域名'},
  download_url:{name:'下载文件',target:'下载来源'},mcp:{name:'MCP 工具',target:'MCP 服务 / 工具'},
};
export type ApprovalDecision={allow:true;scope:ApprovalScope}|{allow:false;reason?:string};
export type DesktopApproval={
  trajectoryId:string;stepIndex:number;action:ApprovalAction;
  /** Legacy storage key for the native resource target, including paths, domains and MCP tools. */
  command:string;shell:string;cwd:string;toolName?:string;
  source?:{cascadeId:string;trajectoryId:string;stepIndex:number;name:string};
  description:string;reason:string;scopes:ApprovalScope[];rule:string;
  execution:{commandLine:string;proposedCommandLine:string};
  policy:{persistSuggestionType:string;pattern:string;scopeFilter:string[];triggerType:string;triggerDetail:string};
};
export type PermissionSubmission={allow:boolean;scope:string;persistGrants?:{allow:string[]};userDenyInstruction?:string};

/** Mirrors the installed App's permission card, including filters and forced-Ask restrictions. */
export function approvalFromSpec(trajectoryId:string,stepIndex:number,spec:any,command:any,tool?:unknown):DesktopApproval|undefined{
  const resource=spec?.resource;
  if(!resource||!supportedApprovalAction(resource.action))return;
  const commandAction=resource.action==='command'||resource.action==='unsandboxed';
  const string=(value:unknown,max=100000)=>{if(value===undefined)return '';if(typeof value!=='string'||value.length>max)throw new Error('权限审批内容格式不受支持，请在桌面处理。');return value;};
  const target=string(resource.target);if(!target.trim())throw new Error(commandAction?'命令审批缺少完整命令，请在桌面处理。':'权限审批缺少明确的目标，请在桌面处理。');
  const toolName=string(tool,300),ruleRequest=toolName==='ask_permission'||toolName==='ask_custom_permission';
  const persistValues=['PERSIST_SUGGESTION_TYPE_UNSPECIFIED','PERSIST_SUGGESTION_TYPE_SUGGESTED','PERSIST_SUGGESTION_TYPE_BLOCKED'];
  const persist=spec.persistSuggestionType===undefined?persistValues[0]:typeof spec.persistSuggestionType==='number'?persistValues[spec.persistSuggestionType]:spec.persistSuggestionType;
  if(!persistValues.includes(persist))throw new Error('权限审批授权策略不受支持，请在桌面处理。');
  const scopeValues=['PERMISSION_SCOPE_UNSPECIFIED','PERMISSION_SCOPE_ONCE','PERMISSION_SCOPE_CONVERSATION','PERMISSION_SCOPE_WORKSPACE','PERMISSION_SCOPE_GLOBAL','PERMISSION_SCOPE_PROJECT'];
  if(spec.approvalScopeFilter!==undefined&&!Array.isArray(spec.approvalScopeFilter))throw new Error('权限审批授权范围无效。');
  const filter:string[]=(spec.approvalScopeFilter??[]).map((scope:unknown)=>typeof scope==='number'?scopeValues[scope]:scope);
  if(filter.some(scope=>!scopeValues.includes(scope)))throw new Error('权限审批授权范围不受支持，请在桌面处理。');
  const triggerValues=['TYPE_UNSPECIFIED','TYPE_EFFECTIVE_GRANT','TYPE_DEFAULT_GRANT','TYPE_CROSS_PROJECT_ISOLATION','TYPE_SECURE_MODE','TYPE_DEFAULT_FALLBACK','TYPE_FORCE_ASK_HOOK'];
  const trigger=spec.triggerSource?.type===undefined?triggerValues[0]:typeof spec.triggerSource.type==='number'?triggerValues[spec.triggerSource.type]:spec.triggerSource.type;
  if(!triggerValues.includes(trigger))throw new Error('权限审批触发策略不受支持，请在桌面处理。');
  const detail=string(spec.triggerSource?.detail,20000),pattern=string(spec.suggestedPersistPattern);
  const blocked=persist===persistValues[2]||trigger==='TYPE_FORCE_ASK_HOOK'||(trigger==='TYPE_EFFECTIVE_GRANT'&&!!detail);
  // Native execution cards offer ONCE; explicit rule-saving tools offer only persistent scopes.
  const scopes:ApprovalScope[]=ruleRequest?[]:['once'];
  if(!blocked){
    if(!filter.length||filter.includes('PERMISSION_SCOPE_CONVERSATION'))scopes.push('conversation');
    if(!filter.length||filter.includes('PERMISSION_SCOPE_GLOBAL'))scopes.push('global');
  }
  const ruleTarget=resource.action==='execute_url'||resource.action==='download_url'?target.trim():target;
  return {trajectoryId,stepIndex,action:resource.action,command:target,shell:commandAction?string(spec.shellName??command?.shellName,300):'',cwd:commandAction?string(command?.cwd,20000):'',
    ...(toolName?{toolName}:{}),
    execution:{commandLine:commandAction?string(command?.commandLine):'',proposedCommandLine:commandAction?string(command?.proposedCommandLine):''},
    description:string(spec.actionDescription,20000),reason:string(spec.reason,20000),scopes,
    rule:`${resource.action}(${persist===persistValues[1]&&pattern?pattern:ruleTarget})`,
    policy:{persistSuggestionType:persist,pattern,scopeFilter:[...new Set(filter)].sort(),triggerType:trigger,triggerDetail:detail}};
}

/** Native payload only: no shell evaluation, command editing, or sandbox override. */
export function permissionForDecision(approval:DesktopApproval,decision:ApprovalDecision):PermissionSubmission{
  if(!decision||typeof decision.allow!=='boolean')throw new Error('审批决定格式无效。');
  if(!decision.allow){
    if(decision.reason!==undefined&&(typeof decision.reason!=='string'||decision.reason.length>20000))throw new Error('拒绝说明最多 20,000 字符。');
    return {allow:false,scope:'PERMISSION_SCOPE_ONCE',...(decision.reason?.trim()?{userDenyInstruction:decision.reason.trim()}:{})};
  }
  if(!['once','conversation','global'].includes(decision.scope)||!approval.scopes.includes(decision.scope))throw new Error('桌面不允许此授权范围，请发送 /approval 查看。');
  const scope=decision.scope==='once'?'PERMISSION_SCOPE_ONCE':decision.scope==='conversation'?'PERMISSION_SCOPE_CONVERSATION':'PERMISSION_SCOPE_GLOBAL';
  return {allow:true,scope,...(decision.scope!=='once'?{persistGrants:{allow:[approval.rule]}}:{})};
}

export const APPROVAL_USAGE='查看：/approval；仅本次允许：/appr A12 once；当前对话允许：/appr A12 conversation；全局允许：/appr A12 global；拒绝：/deny A12 [替代说明]。当前私聊仅有一项待审批时，可用 /ok（仅本次）、/okc（当前对话）、/okg（全局）或 /no [替代说明]（拒绝），例如 /no 请换一种方法。允许简写不带参数；请使用审批卡显示的可用范围，多项待审批时须指定 A 编号。';
export function approvalCommand(command:string):{kind:'show';id?:number}|{kind:'decide';id?:number;decision:ApprovalDecision}|undefined{
  const text=command.trim();
  const quick=/^\/(ok|okc|okg)$/i.exec(text)?.[1].toLowerCase();
  if(quick)return {kind:'decide',decision:{allow:true,scope:quick==='ok'?'once':quick==='okc'?'conversation':'global'}};
  const quickDeny=/^\/no(?:\s+([\s\S]+))?$/i.exec(text);
  if(quickDeny){
    const reason=quickDeny[1]?.trim();
    if((reason?.length??0)>20000)return;
    return {kind:'decide',decision:{allow:false,...(reason?{reason}:{})}};
  }
  const show=/^\/approval(?:\s+A([1-9][0-9]*))?$/i.exec(text);
  const allow=/^\/appr\s+A([1-9][0-9]*)\s+(once|conversation|global)$/i.exec(text);
  const deny=/^\/deny\s+A([1-9][0-9]*)(?:\s+([\s\S]+))?$/i.exec(text);
  if(!show&&!allow&&!deny)return;
  const raw=show?.[1]??allow?.[1]??deny?.[1],id=raw?Number(raw):undefined;
  if(id!==undefined&&!Number.isSafeInteger(id))return;
  if(show)return {kind:'show',...(id?{id}:{})};
  if(allow)return {kind:'decide',id:id!,decision:{allow:true,scope:allow[2].toLowerCase() as ApprovalScope}};
  if((deny?.[2]?.trim().length??0)>20000)return;
  return {kind:'decide',id:id!,decision:{allow:false,...(deny?.[2]?.trim()?{reason:deny[2].trim()}:{})}};
}
