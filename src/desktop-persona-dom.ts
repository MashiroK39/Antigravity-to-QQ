import {inspectDesktopDom} from './desktop-dom.js';
import {readNativeCsrf} from './desktop-native-auth.js';
import type {PersonaRule} from './persona-rules.js';

/** The same read-only native catalog request is used by submissions and diagnostics. */
export function nativeRulesExpression():string {
  return `(async()=>{const __name=value=>value;const csrf=(${readNativeCsrf.toString()})();if(!csrf)throw Error('未取得桌面人设目录的本机读取凭据。');const response=await fetch('/exa.language_server_pb.LanguageServerService/GetAllRules',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Connect-Protocol-Version':'1','x-codeium-csrf-token':csrf},body:JSON.stringify({workspaceUris:[]})});
    if(!response.ok)throw new Error('无法读取 Antigravity 原生规则目录，未发送。');const rules=(await response.json()).memories;
    if(!Array.isArray(rules))throw new Error('Antigravity 原生规则接口不兼容，未发送。');return rules;})()`;
}
function personaMenuRows():Element[]{return Array.from(document.querySelectorAll('[role="listbox"] [role="option"]'));}

/** Newer standalone clients keep their mention catalog for five minutes. A rule
 * created after this document loaded needs a fresh page before staging input. */
export function personaCatalogRefreshExpression(key:string,modifiedAt:number,reload=false):string {
  return `(()=>{const __name=value=>value;
    if(!document.body.classList.contains('theme-standalone')||!document.querySelector('.agy-shell')||!window.__APP_CONFIG__?.appVersion)return null;
    const state=(${inspectDesktopDom.toString()})(true);
    if(!state.supported||state.conversationKey!==${JSON.stringify(key)}||state.busy||state.waiting||state.error||state.draft||state.rules?.length||state.attachments.length||state.untrackedAttachments)throw Error('刷新人设目录前桌面状态已变化，未刷新或发送。');
    const timeOrigin=performance.timeOrigin,modifiedAt=${JSON.stringify(modifiedAt)};
    if(!Number.isFinite(timeOrigin)||timeOrigin<=0||!Number.isFinite(modifiedAt)||modifiedAt<=0)throw Error('无法核对人设目录缓存时间，未刷新或发送。');
    if(modifiedAt<=timeOrigin)return null;
    const result={timeOrigin,href:location.href};
    ${reload?'location.reload();':''}
    return result;})()`;
}

export function personaMenuProbeExpression(fileName:string):string {
  return `(()=>{const rows=(${personaMenuRows.toString()})().filter(row=>row.querySelector('[data-testid="menu-option-label"]')?.textContent?.trim()===${JSON.stringify(fileName)});return {matches:rows.length,described:rows.length===1&&!!rows[0].querySelector('[data-testid="menu-option-description"]')?.textContent?.trim()};})()`;
}

/** Verify native discovery, scope and bytes before selecting an actual @rules menu entry. */
export function personaCatalogExpression(rule:PersonaRule):string {
  return `(async()=>{
    const rules=await ${nativeRulesExpression()};
    const matches=rules.filter(r=>r.scope?.projectScope?.filePath===${JSON.stringify(rule.fileName)});
    if(matches.length!==1)return false;
    const found=matches[0],scope=found.scope.projectScope;
    if(scope.absoluteFilePath!==${JSON.stringify(rule.uri)}||scope.trigger!=='CORTEX_MEMORY_TRIGGER_MANUAL'||found.textMemory?.content?.trim()!==${JSON.stringify(rule.body.trim())})throw new Error('Antigravity 人设规则路径、内容或触发方式不匹配，未发送。');
    return true;
  })()`;
}

export function selectPersonaRuleExpression(key:string,rule:PersonaRule,attachments:string[],expectedDraft=''):string {
  return `(()=>{
    const __name=value=>value;
    const state=(${inspectDesktopDom.toString()})(true);
    if(!state.supported||state.conversationKey!==${JSON.stringify(key)}||state.busy||state.waiting||state.error||state.untrackedAttachments||JSON.stringify(state.attachments.map(a=>a.key))!==${JSON.stringify(JSON.stringify(attachments))}||state.attachments.some(a=>!a.ready))throw new Error('人设选择期间桌面状态改变，未发送。');
    const input=document.querySelector('[data-testid="agent-input-box"] [data-lexical-editor="true"][aria-label="Message input"]');
    if(!input||document.activeElement!==input)throw new Error('人设输入框焦点改变，未发送。');
    const tokens=[...input.querySelectorAll('[data-uri]')];
    if(tokens.length)return tokens.length===1&&tokens[0].getAttribute('data-uri')===${JSON.stringify('rule:'+encodeURIComponent(rule.fileName))}&&state.draft===${JSON.stringify(expectedDraft)};
    if(state.draft!==${JSON.stringify((expectedDraft?expectedDraft+' ':'')+'@rules:'+rule.fileName)})throw new Error('人设选择草稿改变，未发送。');
    const rows=(${personaMenuRows.toString()})().filter(row=>row.querySelector('[data-testid="menu-option-label"]')?.textContent?.trim()===${JSON.stringify(rule.fileName)}&&row.querySelector('[data-testid="menu-option-description"]')?.textContent?.trim()===${JSON.stringify(rule.body.trim())});
    if(rows.length!==1)return false;
    rows[0].querySelector('[data-testid="menu-option-label"]').click();return false;
  })()`;
}
