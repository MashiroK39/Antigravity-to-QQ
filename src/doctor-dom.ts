import {inspectDesktopDom} from './desktop-dom.js';

/** Redacted diagnostics: never return drafts, message bodies, names, errors or rule contents. */
export type DoctorDom={
  native:boolean;supported:boolean;reason?:string;key:string;home:boolean;
  busy:boolean;waiting:boolean;hasDraft:boolean;hasError:boolean;ready:boolean;submitReady:boolean;
  inputs:number;fileInputs:number;sidebarRows:number;rules:number;attachments:number;untrackedAttachments:boolean;
};
export type DoctorCheck={id:string;status:'pass'|'fail'|'skip';detail:string};
export type DoctorWindow={endpoint:string;targetId:string;native:boolean;checks:DoctorCheck[]};

export function doctorDomExpression():string {
  return `(()=>{const __name=value=>value;const s=(${inspectDesktopDom.toString()})(true);
    const native=document.body.classList.contains('theme-standalone')&&!!document.querySelector('.agy-shell');
    const visible=n=>{for(let p=n;p;p=p.parentElement){const st=getComputedStyle(p);if(p.hidden||p.getAttribute('aria-hidden')==='true'||st.display==='none'||st.visibility==='hidden')return false;}return true;};
    const boxes=[...document.querySelectorAll('[data-testid="agent-input-box"]')].filter(visible);
    return {native,supported:s.supported,reason:s.reason,key:s.conversationKey,home:s.conversationKey.startsWith('home:'),busy:s.busy,waiting:s.waiting,hasDraft:!!s.draft,hasError:!!s.error,ready:s.ready,submitReady:s.submitReady,
      inputs:boxes.reduce((count,b)=>count+[...b.querySelectorAll('[data-lexical-editor="true"][contenteditable="true"][aria-label="Message input"]')].filter(visible).length,0),
      fileInputs:boxes.reduce((count,b)=>count+b.querySelectorAll('input[type="file"]').length,0),sidebarRows:document.querySelectorAll('[data-testid="conversation-row-sidebar"][data-cascade-id]').length,
      rules:s.rules?.length||0,attachments:s.attachments.length,untrackedAttachments:s.untrackedAttachments};})()`;
}

/** Only focus the exact scratch text in the still-owned blank diagnostic window. */
export function doctorGuardExpression(marker:string,key:string,expectedDraft:string,clear=false):string {
  return `(()=>{const __name=value=>value;const s=(${inspectDesktopDom.toString()})(true);
    if(window.name!==${JSON.stringify(marker)}||!s.supported||!s.conversationKey.startsWith('home:')||s.conversationKey!==${JSON.stringify(key)}||s.draft!==${JSON.stringify(expectedDraft)}||s.busy||s.waiting||s.error||s.rules?.length||s.attachments.length||s.untrackedAttachments)throw Error('诊断窗口现场已变化，未清理或关闭。');
    if(${clear}&&s.draft){const boxes=document.querySelectorAll('.agy-home [data-testid="agent-input-box"] [data-lexical-editor="true"][contenteditable="true"][aria-label="Message input"]');if(boxes.length!==1)throw Error('诊断输入框不唯一，未清理。');
      const input=boxes[0];input.focus();if(document.activeElement!==input)throw Error('诊断输入框焦点已变化。');}
    return true;})()`;
}

export function doctorSelectionExpression(marker:string,key:string,expectedDraft:string):string {
  return `(()=>{${doctorGuardExpression(marker,key,expectedDraft)};const input=document.querySelector('.agy-home [data-testid="agent-input-box"] [data-lexical-editor="true"][contenteditable="true"][aria-label="Message input"]'),s=getSelection();
    if(!input||document.activeElement!==input||!s||!s.anchorNode||!s.focusNode||!input.contains(s.anchorNode)||!input.contains(s.focusNode)||s.toString()!==input.textContent)throw Error('诊断草稿选区已变化，未删除。');return true;})()`;
}

export function doctorChecks(dom:DoctorDom):DoctorCheck[]{
  if(!dom.native)return [{id:'layout',status:'skip',detail:'非 Antigravity 独立主窗口，未操作。'}];
  const checks:DoctorCheck[]=[{id:'layout',status:dom.supported?'pass':'fail',detail:dom.supported?'生产适配器识别成功。':dom.reason||'生产适配器无法识别当前布局。'},
    {id:'input',status:dom.inputs===1?'pass':'fail',detail:`可见消息输入框 ${dom.inputs} 个，要求唯一。`},
    {id:'conversation',status:dom.home?'skip':/^id:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(dom.key)?'pass':'fail',detail:dom.home?'当前为首页，无会话 UUID 可核验。':'检查当前会话的 UUID 结构及生产适配器身份识别。'},
    {id:'sidebar',status:dom.sidebarRows?'pass':'skip',detail:dom.sidebarRows?`识别到 ${dom.sidebarRows} 个侧栏会话。`:'侧栏为空、折叠或尚未载入，不能据此判定失效。'},
    {id:'composer',status:dom.ready||dom.submitReady?'pass':'skip',detail:dom.busy?'模型正在执行，跳过发送可用性检查。':dom.waiting?'正在等待用户交互。':dom.hasDraft||dom.rules||dom.attachments||dom.untrackedAttachments?'保留现有草稿、规则和附件。':dom.ready?'识别到空闲输入区；空输入框可能显示语音入口。':'输入区尚未就绪。'},
    {id:'attachment-input',status:dom.fileInputs?'pass':'skip',detail:dom.fileInputs?`识别到 ${dom.fileInputs} 个文件输入控件，未上传。`:'文件控件尚未挂载；未打开附件菜单。'},
    {id:'rules',status:dom.rules?'pass':'skip',detail:dom.rules?`识别到 ${dom.rules} 个原生规则标签，内容省略。`:'未附加规则；联想菜单需可选交互检查。'},
    {id:'application-state',status:'skip',detail:dom.hasError?'页面已有应用错误，详情省略；不能直接归因于选择器。':'自检不验证模型额度、实际上传、发送和回复回传。'}];
  return checks;
}
