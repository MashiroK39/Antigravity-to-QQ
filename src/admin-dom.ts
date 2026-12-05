import {inspectDesktopDom} from './desktop-dom.js';
import {readNativeCsrf} from './desktop-native-auth.js';
export type RecoveryState={targetId:string;targetTitle:string;conversationKey:string;conversationTitle:string;draft:string;rules:string[];attachments:Array<{key:string;name:string;ready:boolean}>;untrackedAttachments:boolean;busy:boolean;waiting:boolean;nativeIdle:boolean;error?:string};
export function recoveryExpression(){return `(async()=>{const __name=value=>value;const s=(${inspectDesktopDom.toString()})(true);if(!s.supported)throw Error(s.reason||'无法核对桌面现场');let nativeIdle=false;
  if(s.conversationKey.startsWith('id:')){
    const csrf=(${readNativeCsrf.toString()})();if(!csrf)throw Error('无法核对原生执行状态');
    const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),4500);
    try{
      const request=async(method,body)=>{const r=await fetch('/exa.language_server_pb.LanguageServerService/'+method,{method:'POST',credentials:'same-origin',signal:abort.signal,headers:{'Content-Type':'application/json','Connect-Protocol-Version':'1','x-codeium-csrf-token':csrf},body:JSON.stringify(body)});if(!r.ok)throw Error('原生执行状态暂不可读');return r.json();};
      const id=s.conversationKey.slice(3),data=await request('GetCascadeTrajectory',{cascadeId:id});
      if(data.trajectory?.cascadeId!==id||!Array.isArray(data.trajectory.steps))throw Error('原生执行轨迹不匹配');
      const steps=data.trajectory.steps,total=Number(data.numTotalSteps??steps.length);
      if(!Number.isSafeInteger(total)||total<steps.length||total>100000)throw Error('原生执行轨迹长度不受支持');
      while(steps.length<total){const page=await request('GetCascadeTrajectorySteps',{cascadeId:id,stepOffset:steps.length});if(!Array.isArray(page.steps)||!page.steps.length)throw Error('原生执行轨迹未完整载入');steps.push(...page.steps);}
      nativeIdle=data.status==='CASCADE_RUN_STATUS_IDLE'&&!steps.some(step=>step.status==='CORTEX_STEP_STATUS_WAITING'||step.status==='CORTEX_STEP_STATUS_RUNNING');
    }finally{clearTimeout(timer);}
  }
  return {conversationKey:s.conversationKey,conversationTitle:s.conversationTitle,draft:s.draft,rules:s.rules||[],attachments:s.attachments,untrackedAttachments:s.untrackedAttachments,busy:s.busy,waiting:s.waiting,nativeIdle,error:s.error};})()`;}
export function recoveryActionExpression(expected:RecoveryState,action:'focus'|'remove-first'){
  return `(()=>{const __name=value=>value;const s=(${inspectDesktopDom.toString()})(true);const e=${JSON.stringify(expected)};
    if(!s.supported||s.conversationKey!==e.conversationKey||s.busy||s.waiting||s.untrackedAttachments||s.draft!==e.draft||JSON.stringify(s.rules||[])!==JSON.stringify(e.rules)||JSON.stringify(s.attachments)!==JSON.stringify(e.attachments)||s.error!==e.error)throw Error('桌面现场已变化，未清理');
    const panel=s.conversationKey.startsWith('home:')?document.querySelector('.agy-home'):[...document.querySelectorAll('[data-testid="conversation-view"]')].find(n=>'id:'+n.getAttribute('data-cascade-id')===s.conversationKey);
    const composers=panel?.querySelectorAll('[data-testid="agent-input-box"]');if(composers?.length!==1)throw Error('无法唯一核对输入框');const composer=composers[0];
    if(${JSON.stringify(action)}==='focus'){const inputs=composer.querySelectorAll('[contenteditable="true"][data-lexical-editor="true"]');if(inputs.length!==1)throw Error('输入框不唯一');inputs[0].focus();return document.activeElement===inputs[0];}
    const cards=[...composer.querySelectorAll('[data-testid="input-attachment"]')];if(!cards.length||cards.length!==s.attachments.length)throw Error('附件控件已变化');const remove=cards[0].querySelector('button[data-testid="input-attachment-remove"]');if(!remove||remove.disabled||remove.getAttribute('aria-label')!=='Remove '+s.attachments[0].name)throw Error('无法核对附件移除按钮');remove.click();return true;
  })()`;
}
