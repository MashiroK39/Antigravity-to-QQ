import WebSocket from 'ws';
import {randomUUID} from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DesktopBinding, DesktopImage, DesktopProject, DesktopResult, DesktopSnapshot, GenerationSettings } from './types.js';
import { actionExpression, navigationExpression, navigationSnapshotExpression, snapshotExpression, type DomSnapshot, type NavigationSnapshot } from './desktop-dom.js';
import { modelExpression, type GenerationOptions, type GenerationModel, type ModelMenuState, type ModelGroupState } from './desktop-model-dom.js';
import { attachmentsMatch, fileInputExpression, uploadedImagesReady, validateDesktopImages } from './desktop-attachments.js';
import { conversationTitlesExpression, renameConversationExpression } from './desktop-conversation-dom.js';
import { compactCompletedExpression, selectNativeCommandExpression, verifyNativeCommandExpression } from './desktop-command-dom.js';
import { nativeCommand, type NativeCommand } from './native-commands.js';
import { activeProjectExpression, projectsExpression, verifyProjectExpression } from './desktop-project-dom.js';
import { conversationRepliesExpression, structuredReplySource, type ConversationReplies } from './desktop-replies.js';
import { readQuestionsExpression, answerQuestionExpression, decideApprovalExpression, type QuestionRunSnapshot, type DesktopQuestion, type QuestionAnswer, type QuestionSubmission } from './desktop-questions.js';
import type {DesktopApproval,ApprovalDecision} from './approvals.js';
import { immediateDeliveryExpression } from './desktop-delivery.js';
import { recentConversationsExpression, type NativeConversation } from './desktop-recents.js';
import {ensurePersonaRule,type PersonaSelection,type PersonaRuleMetadata} from './persona-rules.js';
import {nativeRulesExpression,personaMenuProbeExpression,personaCatalogExpression,personaCatalogRefreshExpression,selectPersonaRuleExpression} from './desktop-persona-dom.js';
import {doctorDomExpression,doctorGuardExpression,doctorSelectionExpression,doctorChecks,type DoctorDom,type DoctorCheck,type DoctorWindow} from './doctor-dom.js';
import type { GroupGuard } from './group-guard.js';
import { recoveryExpression, recoveryActionExpression, type RecoveryState } from './admin-dom.js';
import { WindowsAdminWindow, type AdminWindowControl } from './admin-window.js';
import {SubmissionGate} from './submission-gate.js';
export type { GenerationOptions } from './desktop-model-dom.js';

type Target = { endpoint: string; id: string; title: string; url: string; webSocketDebuggerUrl: string; type?: string };
export type Locator = Pick<DesktopBinding, 'endpoint' | 'targetId'>;
export class WorkerWindowCreationUncertain extends Error {}
type RpcReply = { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
type Context = { id: number; name?: string; auxData?: { isDefault?: boolean } };
export type RunOptions = {
  onSubmitAttempt?:()=>void;
  groupChatOnly?: boolean;
  persona?: PersonaSelection;
  onPersonaRule?: (rule:PersonaRuleMetadata)=>void|Promise<void>;
  immediateSend?: boolean;
  captureQuestions?: boolean;
  trackReplies?: boolean;
  project?: DesktopProject;
  nativeCommand?: NativeCommand;
  generation?: GenerationSettings;
  images?: DesktopImage[];
  signal?: AbortSignal;
  recoverMissingConversation?: boolean;
  onState?: (state: 'running' | 'waiting', detail?: string) => void | Promise<void>;
  onBinding?: (binding: DesktopBinding, transition?: { reason: 'missing'; previousConversationKey: string }) => void | Promise<void>;
};

function localEndpoint(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password)
    throw new Error('CDP 地址必须使用本机 loopback 地址。');
  return url;
}

/** Node fetch wraps connection errors in cause, and dual-stack failures in AggregateError. */
function discoveryConnectionError(error: unknown): Error {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  const codes = new Set<string>();
  const names = new Set<string>();
  while (pending.length && seen.size < 16) {
    const item = pending.shift();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    const detail = item as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
    if (typeof detail.code === 'string') codes.add(detail.code);
    if (typeof detail.name === 'string') names.add(detail.name);
    if (detail.cause) pending.push(detail.cause);
    if (Array.isArray(detail.errors)) pending.push(...detail.errors.slice(0, 16));
  }
  if (codes.has('ECONNREFUSED')) return new Error('无法连接 Antigravity 桌面调试服务：桌面未启动或未以调试方式启动。请保存工作并完全退出 App，再运行 scripts/start-antigravity.ps1，然后重新发现并绑定窗口；不会自动重发。');
  if (names.has('TimeoutError') || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].some(code => codes.has(code)))
    return new Error('连接 Antigravity 桌面调试服务超时。请检查 App 和本机调试端口是否正常，再重新发现并绑定窗口；不会自动重发。');
  return new Error('无法读取 Antigravity 桌面调试服务。请检查 App 和调试端口，再重新发现并绑定窗口；不会自动重发。');
}

class CdpSession {
  private socket: WebSocket;
  private sequence = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  readonly contexts = new Map<number, Context>();
  private closed = false;
  private opened: Promise<void>;

  constructor(url: string) {
    localEndpoint(url);
    this.socket = new WebSocket(url, { handshakeTimeout: 5000, maxPayload: 8 * 1024 * 1024 });
    this.opened = new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
    });
    this.socket.on('message', raw => {
      let message: any;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.method === 'Runtime.executionContextCreated') {
        const context = message.params.context as Context;
        this.contexts.set(context.id, context);
      } else if (message.method === 'Runtime.executionContextDestroyed') this.contexts.delete(message.params.executionContextId);
      else if (message.method === 'Runtime.executionContextsCleared') this.contexts.clear();
      if (!message.id) return;
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error.message || 'CDP 请求失败。'));
      else item.resolve(message.result);
    });
    this.socket.on('error', () => this.fail(new Error('CDP 连接出错。')));
    this.socket.on('close', () => this.fail(new Error('CDP 连接已断开。')));
  }
  private fail(error: Error) {
    this.closed = true;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
  }
  async start() { await this.opened; await this.call('Runtime.enable'); }
  async call(method: string, params: Record<string, unknown> = {},timeoutMs=8000): Promise<any> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw new Error('CDP 连接不可用。');
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 请求超时：${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }), error => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
      });
    });
  }
  async evaluate<T>(expression: string, contextId?: number, awaitPromise = false): Promise<T> {
    const reply = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise,
      ...(contextId === undefined ? {} : { contextId }) }) as RpcReply;
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text || '桌面脚本执行失败。');
    return reply.result?.value as T;
  }
  close() { this.fail(new Error('CDP 已关闭。')); this.socket.terminate(); }
}

function verifyBinding(binding: DesktopBinding, snapshot: DesktopSnapshot) {
  if (snapshot.targetId !== binding.targetId || snapshot.conversationKey !== binding.conversationKey ||
    (!binding.conversationKey.startsWith('id:') && snapshot.conversationTitle !== binding.conversationTitle))
    throw new Error('桌面会话已切换或重新载入，请重新绑定；本次不会自动重发。');
}

/** Extract only the assistant messages following this run's observed user message. */
export function currentTurn(baseline: DesktopSnapshot['messages'], messages: DesktopSnapshot['messages'], prompt: string): { accepted: boolean; text: string; conflict?: string; userKey?:string; replies?:number; hasMath?:boolean; mermaidPreviews?:string[] } {
  const oldKeys = new Set(baseline.map(item => item.key));
  const boundary = baseline.at(-1);
  const boundaryIndex = boundary ? messages.findIndex(item => item.key === boundary.key && item.role === boundary.role && item.text === boundary.text) : -1;
  // If history was virtualised/replaced, do not reinterpret old identical prompts as this send.
  if (boundary && boundaryIndex < 0) return { accepted: false, text: '' };
  const ownIndex = messages.findIndex((item, index) => index > boundaryIndex && item.role === 'user' && !oldKeys.has(item.key) && item.text.trim() === prompt.trim());
  if (ownIndex < 0) return { accepted: false, text: '' };
  if (messages.slice(boundaryIndex + 1, ownIndex).some(item => item.role === 'user'))
    return { accepted: true, text: '', conflict: '提交期间出现其他桌面用户消息，无法安全归属本轮回复。' };
  const subsequent = messages.slice(ownIndex + 1);
  if (subsequent.some(item => item.role === 'user')) return { accepted: true, text: '', conflict: '检测到另一条桌面用户消息，无法安全归属本轮回复。' };
  const replies = subsequent.filter(item => item.role === 'assistant' && !oldKeys.has(item.key));
  const mermaidPreviews = replies.flatMap(item => item.mermaidPreviews ?? []);
  return { accepted: true, text: replies.map(item=>item.text).join('\n\n').trim(), userKey:messages[ownIndex].key,
    hasMath: replies.some(item => item.hasMath), ...(mermaidPreviews.length ? {mermaidPreviews} : {}),
    replies:replies.reduce((count,item)=>count+(item.parts??1),0) };
}

export class MissingConversationError extends Error {
  constructor() { super('该 Antigravity 对话已不存在，请发送 /show 查看其他对话。'); }
}

export class DesktopBridge {
  private pollMs: number;
  private timeoutMs: number;
  private sessions = new Set<CdpSession>();
  private active = new Set<string>();
  private submissionGate=new SubmissionGate();
  private unsubmittedUploads = new Set<string>();
  private personaRulesDirectory?:string;
  private groupGuard?:Pick<GroupGuard,'assertReady'>;
  private adminWindow:AdminWindowControl;
  constructor({ pollMs = 1000, timeoutMs = 10 * 60_000,personaRulesDirectory,groupGuard,adminWindow }: { pollMs?: number; timeoutMs?: number;personaRulesDirectory?:string;groupGuard?:Pick<GroupGuard,'assertReady'>;adminWindow?:AdminWindowControl } = {}) {
    this.pollMs = Math.max(20, pollMs); this.timeoutMs = timeoutMs;
    this.personaRulesDirectory=personaRulesDirectory;
    this.groupGuard=groupGuard;
    this.adminWindow=adminWindow??new WindowsAdminWindow();
  }
  private async targets(endpoint: string, signal?: AbortSignal): Promise<Target[]> {
    signal?.throwIfAborted();
    const url = localEndpoint(endpoint);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('发现地址应为 http://127.0.0.1:端口。');
    let response: Response;
    try { response = await fetch(new URL('/json/list', url), { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000), redirect: 'error' }); }
    catch (error) { signal?.throwIfAborted(); throw discoveryConnectionError(error); }
    if (!response.ok) throw new Error(`CDP 发现失败：HTTP ${response.status}`);
    let data: unknown;
    try { data = await response.json(); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SyntaxError) throw new Error('桌面调试服务返回了无效的窗口列表，请检查调试端口。');
      throw discoveryConnectionError(error);
    }
    signal?.throwIfAborted();
    if (!Array.isArray(data)) throw new Error('CDP target 列表格式错误。');
    return data.filter(item => item && typeof item.id === 'string' && typeof item.webSocketDebuggerUrl === 'string' &&
      (!item.type || ['page', 'webview'].includes(item.type))).map(item => ({ ...item, endpoint: url.origin,
        title: typeof item.title === 'string' ? item.title : '', url: typeof item.url === 'string' ? item.url : '' }));
  }
  async discover(endpoints: string[]): Promise<Array<{ endpoint: string; id: string; title: string; url: string }>> {
    const results = await Promise.allSettled(endpoints.map(endpoint => this.targets(endpoint)));
    return results.flatMap(result => result.status === 'fulfilled' ? result.value
      .filter(target => !/^(?:data|devtools|chrome-devtools):/i.test(target.url) && target.url !== 'about:blank')
      .map(({ endpoint, id, title, url }) => ({ endpoint, id, title, url })) : []);
  }
  /** Diagnostic discovery preserves endpoint failures instead of silently dropping them. */
  async doctorTargets(endpoint:string,signal:AbortSignal):Promise<Array<Locator&{url:string}>> {
    const unique=new Map<string,Locator&{url:string}>();
    for(const target of await this.targets(endpoint,signal))if(!/^(?:data|devtools|chrome-devtools):/i.test(target.url)&&target.url!=='about:blank')
      unique.set(target.id,{endpoint:target.endpoint,targetId:target.id,url:target.url});
    return [...unique.values()];
  }
  /** Runtime reads only; inspect the real production adapter without returning private chat content. */
  async doctorWindow(locator:Locator,signal:AbortSignal):Promise<DoctorWindow> {
    let session:CdpSession|undefined;
    const abort=()=>session?.close();
    try {
      const target=(await this.targets(locator.endpoint,signal)).find(target=>target.id===locator.targetId);
      if(!target)throw Error('Window closed');
      session=new CdpSession(target.webSocketDebuggerUrl);this.sessions.add(session);
      signal.addEventListener('abort',abort,{once:true});await session.start();signal.throwIfAborted();
      const contexts=[...session.contexts.values()].filter(context=>context.auxData?.isDefault!==false);
      const found:Array<{dom:DoctorDom;contextId?:number}>=[];
      for(const contextId of contexts.length?contexts.map(context=>context.id):[undefined]) {
        signal.throwIfAborted();
        try{const dom=await session.evaluate<DoctorDom>(doctorDomExpression(),contextId);if(dom?.native)found.push({dom,contextId});}catch{signal.throwIfAborted();}
      }
      if(found.length!==1)return {...locator,native:found.length>0,checks:[{id:'layout',status:found.length?'fail':'skip',detail:found.length?'存在多个原生聊天上下文，无法唯一识别。':'未识别为 Antigravity 独立主窗口。'}]};
      const {dom,contextId}=found[0],checks=doctorChecks(dom);
      if(dom.supported) {
        try {
          const model=await session.evaluate<ModelMenuState>(modelExpression('read-selection',dom.key),contextId);
          checks.push({id:'model-trigger',status:'pass',detail:'生产适配器已识别模型入口及当前模型标签。'});
          if(!model.open)checks.push({id:'model-menu',status:'skip',detail:'模型菜单未展开；默认只读模式不打开菜单。'});
          else if(dom.busy||dom.waiting||dom.hasDraft||dom.hasError)checks.push({id:'model-menu',status:'skip',detail:'保留已有菜单及会话状态。'});
          else {
            const menu=await session.evaluate<ModelMenuState>(modelExpression('read',dom.key),contextId);
            checks.push({id:'model-menu',status:menu.models?'pass':'skip',detail:menu.models?`已展开菜单可识别 ${menu.models.length} 个模型。`:'已有菜单仍在加载，未操作。'});
          }
        }catch{signal.throwIfAborted();checks.push({id:'model-trigger',status:'fail',detail:'生产适配器无法唯一识别模型入口、标签或菜单结构。'});}
      }else checks.push({id:'model-trigger',status:'skip',detail:'先处理布局识别失败。'});
      return {...locator,native:true,checks};
    }catch{return {...locator,native:false,checks:[{id:'connection',status:'fail',detail:signal.aborted?'窗口检查超时或已取消。':'窗口已关闭、调试连接失败或页面暂不可读。'}]};}
    finally{signal.removeEventListener('abort',abort);if(session)this.release(session);}
  }
  /** Never inspect menus or type into personal/leased windows: use a fresh, unregistered scratch main window. */
  async doctorInteractive(base:Locator,signal:AbortSignal):Promise<DoctorWindow> {
    const marker='agy-qq-worker:'+randomUUID(),checks:DoctorCheck[]=[];
    let scratch:Locator|undefined,connection:Awaited<ReturnType<DesktopBridge['connect']>>|undefined;
    let key:string|undefined,draft='',phase='scratch-window';
    const abort=()=>connection?.session.close();
    try {
      scratch=await this.openWorkerWindow(base,marker,signal);
      checks.push({id:phase,status:'pass',detail:'已创建独立临时诊断窗口，未加入 QQ 工作池。'});
      connection=await this.connect(scratch,true);signal.addEventListener('abort',abort,{once:true});signal.throwIfAborted();
      const {session,contextId}=connection;key=connection.dom.conversationKey;
      const guard=()=>session.evaluate(doctorGuardExpression(marker,key!,draft),contextId);
      await guard();phase='model-menu';
      const initial=await session.evaluate<ModelMenuState>(modelExpression('read-selection',key),contextId);
      if(initial.open)throw Error('Unexpected menu');
      await session.evaluate(modelExpression('open',key),contextId);
      const menu=await this.waitModelMenu(session,contextId,key);
      if(!menu.models?.length)throw Error('Empty model catalog');
      checks.push({id:phase,status:'pass',detail:`识别 ${menu.models.length} 个模型，未选择或切换模型。`});
      phase='thinking-menu';const grouped=menu.models.find(model=>model.available&&model.grouped);
      if(grouped){const group=await this.modelGroup(session,contextId,key,grouped.id);if(!group.levels.length)throw Error('Empty thinking catalog');checks.push({id:phase,status:'pass',detail:`识别 ${group.levels.length} 个思考等级，未选择。`});}
      else checks.push({id:phase,status:'skip',detail:'当前模型目录没有可展开的思考等级分组。'});
      phase='model-menu-restore';await this.closeModelMenu(session,contextId,key);
      const after=await session.evaluate<ModelMenuState>(modelExpression('read-selection',key),contextId);
      if(after.open||after.label!==initial.label)throw Error('Selection changed');
      checks.push({id:phase,status:'pass',detail:'菜单已关闭，模型标签保持。'});
      await guard();phase='rules-catalog';
      const rules=await session.evaluate<string[]>(`(async()=>{const rules=await ${nativeRulesExpression()};return [...new Set(rules.filter(rule=>rule.scope?.projectScope?.trigger==='CORTEX_MEMORY_TRIGGER_MANUAL').map(rule=>rule.scope.projectScope.filePath).filter(name=>typeof name==='string'&&name.length<240&&!/[\\\\/\\r\\n]/.test(name)))];})()`,contextId,true);
      checks.push({id:phase,status:'pass',detail:`原生只读规则接口可用，手动规则 ${rules.length} 个；内容省略。`});
      phase='send-control';await guard();
      if(!await session.evaluate(actionExpression('focus',key),contextId))throw Error('Focus failed');
      draft='qq-bridge-doctor-'+randomUUID();
      await session.call('Input.insertText',{text:draft});
      const deadline=Date.now()+3000;let send=false;
      do {
        signal.throwIfAborted();await guard();
        const state=await session.evaluate<DoctorDom>(doctorDomExpression(),contextId);send=state.submitReady;
        if(send)break;
        await delay(80,undefined,{signal});
      }while(Date.now()<deadline);
      checks.push({id:phase,status:send?'pass':'fail',detail:send?'临时文字使发送控件就绪；未点击发送，也未按 Enter。':'临时文字输入后发送控件未能就绪。'});
      phase='rules-menu';let ruleMenu=false;
      if(rules.length){
        await guard();if(!await session.evaluate(actionExpression('focus',key,draft),contextId))throw Error('Focus changed');
        const suffix=' @rules:'+rules[0];draft+=suffix;await session.call('Input.insertText',{text:suffix});const deadline=Date.now()+3000;
        do{signal.throwIfAborted();await guard();const menu=await session.evaluate<{matches:number;described:boolean}>(personaMenuProbeExpression(rules[0]),contextId);ruleMenu=menu.matches===1&&menu.described;if(ruleMenu)break;await delay(80,undefined,{signal});}while(Date.now()<deadline);
      }
      checks.push({id:'rules-menu',status:rules.length?ruleMenu?'pass':'fail':'skip',detail:rules.length?ruleMenu?'识别到原生 @rules 联想项和说明；未附加规则。':'未能唯一识别已有手动规则的联想项。':'原生目录没有手动规则，未创建测试规则文件。'});
    }catch{
      checks.push({id:phase,status:'fail',detail:signal.aborted?'交互检查超时或已取消。':'该阶段未能安全完成；未发送消息，内部内容省略。'});
    }finally{
      signal.removeEventListener('abort',abort);
      if(connection){this.release(connection.session);connection=undefined;}
      if(scratch) {
        try {
          // A separate connection permits safe cleanup even when the probe connection timed out.
          const cleanup=await this.connect(scratch,true);connection=cleanup;
          const {session,contextId,dom}=cleanup;const cleanupKey=key??dom.conversationKey;
          await session.evaluate(doctorGuardExpression(marker,cleanupKey,dom.draft?draft:'',true),contextId);
          if(dom.draft){
            const key=async(key:string,code:string,virtual:number,modifiers=0)=>{for(const type of ['keyDown','keyUp'])await session.call('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:virtual,modifiers});};
            await key('Escape','Escape',27);await session.evaluate(doctorGuardExpression(marker,cleanupKey,draft,true),contextId);
            await key('a','KeyA',65,2);await session.evaluate(doctorSelectionExpression(marker,cleanupKey,draft),contextId);
            await key('Backspace','Backspace',8);
          }
          const deadline=Date.now()+2500;
          while(true){const d=await session.evaluate<DoctorDom>(doctorDomExpression(),contextId);if(!d.hasDraft)break;if(Date.now()>deadline)throw Error('Cleanup incomplete');await delay(50);}
          await session.evaluate(doctorGuardExpression(marker,cleanupKey,''),contextId);
          try{await session.call('Page.close');}catch{/* A closed target can drop its acknowledgement. Verify disappearance below. */}
          const closedDeadline=Date.now()+2500;
          while(await this.hasWorkerWindow(scratch)){if(Date.now()>closedDeadline)throw Error('Window still exists');await delay(50);}
          checks.push({id:'cleanup',status:'pass',detail:'本次临时草稿已清理，诊断窗口已关闭。'});
        }catch{checks.push({id:'cleanup',status:'fail',detail:'无法确认安全清理和关闭，保留现场；请检查临时诊断窗口，不会清理个人窗口。'});}
        finally{if(connection)this.release(connection.session);}
      }else checks.push({id:'cleanup',status:'skip',detail:'未确认临时窗口身份，不接管或关闭任何未知窗口。'});
    }
    return {...(scratch??base),native:true,checks};
  }
  /** Resolve only an observed supported window; this never selects a conversation or submits a message. */
  async resolveWindow(endpoints: string[], preferred?: Locator, { signal }: { signal?: AbortSignal } = {}): Promise<Locator> {
    signal?.throwIfAborted();
    const origins = [...new Set(endpoints.map(endpoint => {
      const url = localEndpoint(endpoint);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('发现地址应为 http://127.0.0.1:端口。');
      return url.origin;
    }))];
    const listed = new Map<string, Target[]>(), inspected = new Map<string, boolean>();
    const candidates = async (endpoint: string) => {
      signal?.throwIfAborted();
      if (!listed.has(endpoint)) {
        try {
          const unique = new Map<string, Target>();
          for (const target of await this.targets(endpoint, signal)) {
            if (!/^(?:data|devtools|chrome-devtools):/i.test(target.url) && target.url !== 'about:blank' && !unique.has(target.id)) unique.set(target.id, target);
          }
          listed.set(endpoint, [...unique.values()]);
        } catch { signal?.throwIfAborted(); listed.set(endpoint, []); }
      }
      return listed.get(endpoint)!;
    };
    // Aliases that advertise the same CDP target must not count as separate windows.
    const identity = (target: Target) => `${target.id}\0${target.webSocketDebuggerUrl}`;
    const supported = async (target: Target) => {
      signal?.throwIfAborted();
      const key = identity(target);
      if (inspected.has(key)) return inspected.get(key)!;
      let session: CdpSession | undefined;
      const abort = () => session?.close();
      try {
        session = new CdpSession(target.webSocketDebuggerUrl);
        this.sessions.add(session);
        signal?.addEventListener('abort', abort, { once: true });
        signal?.throwIfAborted();
        await session.start();
        signal?.throwIfAborted();
        await this.readContext(session, true, signal);
        signal?.throwIfAborted();
        inspected.set(key, true); return true;
      } catch { signal?.throwIfAborted(); inspected.set(key, false); return false; }
      finally { signal?.removeEventListener('abort', abort); if (session) this.release(session); }
    };
    let preferredOrigin: string | undefined;
    try { if (preferred) preferredOrigin = localEndpoint(preferred.endpoint).origin; } catch { /* An invalid stale preference is not a configured discovery address. */ }
    if (preferred && preferredOrigin && origins.includes(preferredOrigin)) {
      const target = (await candidates(preferredOrigin)).find(item => item.id === preferred.targetId);
      if (target && await supported(target)) return { endpoint: target.endpoint, targetId: target.id };
    }
    const found = new Map<string, Target>();
    for (const endpoint of origins) for (const target of await candidates(endpoint)) {
      if (await supported(target)) found.set(identity(target), target);
    }
    signal?.throwIfAborted();
    if (!found.size) throw new Error('未找到受支持的 Antigravity 桌面窗口。请通过 scripts/start-antigravity.ps1 启动 App，并检查已配置的 CDP 地址；未发送消息。');
    if (found.size !== 1) throw new Error('检测到多个受支持的 Antigravity 桌面窗口，请在管理页面选择首选运行窗口；未发送消息。');
    const target = found.values().next().value!;
    return { endpoint: target.endpoint, targetId: target.id };
  }
  private async readContext(session: CdpSession, allowHome = false, signal?: AbortSignal): Promise<{ contextId?: number; dom: DomSnapshot }> {
    const defaults = [...session.contexts.values()].filter(context => context.auxData?.isDefault !== false);
    const ids: Array<number | undefined> = defaults.length ? defaults.map(context => context.id) : [undefined];
    const found: Array<{ contextId?: number; dom: DomSnapshot }> = [];
    const reasons: string[] = [];
    for (const contextId of ids) {
      signal?.throwIfAborted();
      try {
        const dom = await session.evaluate<DomSnapshot>(snapshotExpression(allowHome), contextId);
        signal?.throwIfAborted();
        if (dom?.supported) found.push({ contextId, dom });
        else if (dom?.reason) reasons.push(dom.reason);
      } catch { signal?.throwIfAborted(); /* Isolated worlds and contexts being replaced during navigation may have no DOM. */ }
    }
    if (found.length !== 1) throw new Error(found.length > 1 ? '窗口包含多个可控制的聊天上下文，无法安全绑定。' : reasons[0] || '未发现受支持的 Antigravity 聊天页面。');
    return found[0];
  }
  private async connect(locator: Locator, allowHome = false): Promise<{ session: CdpSession; target: Target; contextId?: number; dom: DomSnapshot }> {
    const target = (await this.targets(locator.endpoint)).find(item => item.id === locator.targetId);
    if (!target) throw new Error('绑定的 Antigravity 窗口已不存在，请重新发现并绑定。');
    const session = new CdpSession(target.webSocketDebuggerUrl);
    this.sessions.add(session);
    try {
      await session.start();
      return { session, target, ...await this.readContext(session, allowHome) };
    } catch (error) { this.release(session); throw error; }
  }
  /** Create a native main window via the application's verified New Window accelerator. */
  async openWorkerWindow(base:Locator,marker:string,signal?:AbortSignal):Promise<Locator> {
    let triggered=false;
    try {
    if(!/^agy-qq-worker:[a-f0-9-]{36}$/.test(marker))throw Error('工作窗口标识无效。');
    const before=await this.targets(base.endpoint,signal),target=before.find(item=>item.id===base.targetId);
    if(!target)throw Error('用于新建工作窗口的 Antigravity 主窗口已关闭。');
    const origin=new URL(target.url);
    if(origin.protocol!=='https:'||origin.hostname!=='127.0.0.1')throw Error('工作窗口必须由本机 Antigravity 主窗口创建。');
    const session=new CdpSession(target.webSocketDebuggerUrl);this.sessions.add(session);
    try {
      await session.start();signal?.throwIfAborted();
      if(!await session.evaluate<boolean>('document.body.classList.contains("theme-standalone") && !!document.querySelector(".agy-shell") && !!window.electronNative'))throw Error('未确认 Antigravity 原生主窗口。');
      const key={key:'N',code:'KeyN',windowsVirtualKeyCode:78,nativeVirtualKeyCode:78,modifiers:10};
      signal?.throwIfAborted();triggered=true;
      await session.call('Input.dispatchKeyEvent',{type:'rawKeyDown',...key});
      await session.call('Input.dispatchKeyEvent',{type:'keyUp',...key});
    }finally{this.release(session);}
    const known=new Set(before.map(item=>item.id)),deadline=Date.now()+20000;
    while(Date.now()<deadline) {
      signal?.throwIfAborted();
      const created=(await this.targets(base.endpoint,signal)).filter(item=>!known.has(item.id)&&item.url.startsWith(origin.origin+'/'));
      if(created.length>1)throw Error('新建期间出现多个 Antigravity 主窗口，未接管任何未知窗口。');
      if(created.length===1) {
        const locator={endpoint:base.endpoint,targetId:created[0].id};
        let connection:Awaited<ReturnType<DesktopBridge['connect']>>|undefined;
        try {
          connection=await this.connect(locator,true);
          const d=connection.dom;
          if(!d.conversationKey.startsWith('home:')||d.busy||d.waiting||d.draft||d.rules?.length||d.attachments.length||d.untrackedAttachments)throw Error('新工作窗口不是空白首页，未接管。');
          const marked=await connection.session.evaluate<boolean>(`(()=>{if(window.name)return false;window.name=${JSON.stringify(marker)};return window.name===${JSON.stringify(marker)}})()`,connection.contextId);
          if(!marked)throw Error('新工作窗口已有归属标记，未接管。');
          return locator;
        }catch(error){
          if(connection)throw error; // A recognized but nonempty page is never retried or overwritten.
        }finally{if(connection)this.release(connection.session);}
      }
      await delay(200,undefined,{signal});
    }
    throw Error('未能确认原生新窗口已就绪；请检查 Antigravity，不会重复触发新建。');
    }catch(error){if(triggered)throw new WorkerWindowCreationUncertain(error instanceof Error?error.message:'原生工作窗口创建结果不明。');throw error;}
  }
  async inspectWorkerWindow(locator:Locator,marker:string):Promise<DomSnapshot> {
    const connection=await this.connect(locator,true);
    try {
      if(!await connection.session.evaluate<boolean>(`window.name===${JSON.stringify(marker)}`,connection.contextId))throw Error('工作窗口归属标记已变化，未操作。');
      return connection.dom;
    }finally{this.release(connection.session);}
  }
  async hasWorkerWindow(locator:Locator):Promise<boolean> {
    return (await this.targets(locator.endpoint)).some(target=>target.id===locator.targetId);
  }
  private async navigationSnapshots(session: CdpSession, signal?: AbortSignal): Promise<Array<NavigationSnapshot & { contextId?: number }>> {
    const contexts = [...session.contexts.values()].filter(context => context.auxData?.isDefault !== false);
    const snapshots: Array<NavigationSnapshot & { contextId?: number }> = [];
    for (const contextId of contexts.length ? contexts.map(context => context.id) : [undefined]) {
      signal?.throwIfAborted();
      try {
        const value = await session.evaluate<NavigationSnapshot>(navigationSnapshotExpression(), contextId);
        signal?.throwIfAborted();
        if (value?.evidence?.standalone) snapshots.push({ ...value, contextId });
      } catch { signal?.throwIfAborted(); /* A full-page navigation can briefly remove every context. */ }
    }
    return snapshots;
  }
  private release(session: CdpSession) { this.sessions.delete(session); session.close(); }
  private snapshotFrom(target: Target, dom: DomSnapshot): DesktopSnapshot {
    if (!dom?.supported) throw new Error(dom?.reason || '聊天页面不再可识别。');
    return { targetId: target.id, targetTitle: target.title, conversationKey: dom.conversationKey,
      conversationTitle: dom.conversationTitle, draft: dom.draft, busy: dom.busy, waiting: dom.waiting,
      error: dom.error, messages: dom.messages };
  }
  async snapshot(locator: Locator | DesktopBinding): Promise<DesktopSnapshot> {
    const connection = await this.connect(locator);
    try { return this.snapshotFrom(connection.target, connection.dom); }
    finally { this.release(connection.session); }
  }
  async recoveryState(locator:Locator):Promise<RecoveryState>{
    const connection=await this.connect(locator,true);
    try{return {...await connection.session.evaluate<Omit<RecoveryState,'targetId'|'targetTitle'>>(recoveryExpression(),connection.contextId,true),targetId:connection.target.id,targetTitle:connection.target.title};}
    finally{this.release(connection.session);}
  }
  /** Read-only diagnostics also accept a loading/error view; never navigate or select it. */
  async resolveAdminWindow(endpoints:string[],preferred?:Locator):Promise<Locator>{
    const configured=new Set(endpoints.map(value=>localEndpoint(value).origin));
    if(preferred&&!configured.has(localEndpoint(preferred.endpoint).origin))throw Error('运维目标不在当前调试地址配置中。');
    const listed=await Promise.allSettled([...configured].map(endpoint=>this.targets(endpoint)));
    const candidates=listed.flatMap(value=>value.status==='fulfilled'?value.value:[]).filter(target=>target.type==='page'&&target.url.startsWith('https://127.0.0.1'));
    const verify=async(target:Target)=>{
      const session=new CdpSession(target.webSocketDebuggerUrl);this.sessions.add(session);
      try{await session.start();return await session.evaluate<boolean>("document.body.classList.contains('theme-standalone')&&!!document.querySelector('.agy-shell')");}
      catch{return false;}finally{this.release(session);}
    };
    const exact=preferred&&candidates.find(target=>target.id===preferred.targetId&&target.endpoint===localEndpoint(preferred.endpoint).origin);
    if(exact&&await verify(exact))return {endpoint:exact.endpoint,targetId:exact.id};
    const verified=await Promise.all(candidates.map(async target=>await verify(target)?target:undefined));
    const matches=verified.filter((target):target is Target=>!!target);
    if(matches.length!==1)throw Error(matches.length?'存在多个 Antigravity 窗口，无法唯一确定运维目标。':'Antigravity 页面不可达，请检查调试服务。');
    return {endpoint:matches[0].endpoint,targetId:matches[0].id};
  }
  /** Independent screenshot connection: works even when the ordinary task owns the window. */
  async captureAdminPage(locator:Locator):Promise<{png:Buffer;title:string;restored:boolean;restoreWarning?:string}>{
    const target=(await this.targets(locator.endpoint)).find(target=>target.id===locator.targetId);
    if(!target||!target.url.startsWith('https://127.0.0.1'))throw Error('不能确认 Antigravity 页面，未截图。');
    let frameRequested=false;
    const attempt=async(timeout:number)=>{
      const session=new CdpSession(target.webSocketDebuggerUrl);this.sessions.add(session);
      try{
        await session.start();
        if(!await session.evaluate<boolean>("document.body.classList.contains('theme-standalone')&&!!document.querySelector('.agy-shell')"))throw Error('截图目标不是 Antigravity App。');
        const metrics=await session.call('Page.getLayoutMetrics'),viewport=metrics.cssVisualViewport??metrics.visualViewport;
        if(!viewport||!Number.isFinite(viewport.clientWidth)||!Number.isFinite(viewport.clientHeight)||viewport.clientWidth<=0||viewport.clientHeight<=0)throw Error('页面尺寸不可用。');
        frameRequested=true;
        const result=await session.call('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false,clip:{x:viewport.pageX??0,y:viewport.pageY??0,width:viewport.clientWidth,height:viewport.clientHeight,scale:Math.min(1,1600/viewport.clientWidth,1200/viewport.clientHeight)}},timeout);
        if(typeof result.data!=='string'||result.data.length>8*1024*1024)throw Error('截图过大或无效。');
        const png=Buffer.from(result.data,'base64');
        if(png.length<24||!png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||!png.readUInt32BE(16)||!png.readUInt32BE(20))throw Error('截图没有返回有效 PNG。');
        return png;
      }finally{this.release(session);}
    };
    try{return {png:await attempt(2500),title:target.title,restored:false};}
    catch(error){
      if(!frameRequested)throw error;
      const windowTarget={title:target.title,port:Number(new URL(locator.endpoint).port)};
      let receipt;try{receipt=await this.adminWindow.inspect(windowTarget);}catch{throw Error('直接截图失败，无法安全确认最小化窗口。请用 /admin status 查看文字状态。');}
      if(!receipt.minimized)throw Error('截图失败，窗口并未最小化；请用 /admin status 查看文字状态。');
      let png:Buffer|undefined,restoreWarning:string|undefined;
      try{await this.adminWindow.restore(windowTarget,receipt);await delay(300);png=await attempt(5000);}
      finally{
        try{if(!await this.adminWindow.reminimize(windowTarget,receipt))restoreWarning='窗口已被前台使用，保留展开状态。';}
        catch{restoreWarning='截图后未能还原最小化状态，请核对窗口。';}
      }
      return {png:png!,title:target.title,restored:true,...(restoreWarning?{restoreWarning}:{})};
    }
  }
  async clearAdminComposer(locator:Locator,expected:RecoveryState,finalCheck:()=>void):Promise<void>{
    if(!expected.nativeIdle||expected.busy||expected.waiting||expected.untrackedAttachments||expected.attachments.some(item=>!item.ready))throw Error('无法确认原生任务空闲或上传完成，未清理。');
    const lock=`${locator.endpoint}/${locator.targetId}`;
    if(this.active.has(lock))throw Error('桌面窗口仍有桥接操作，未清理。');
    this.active.add(lock);let connection:Awaited<ReturnType<DesktopBridge['connect']>>|undefined;
    try{
      connection=await this.connect(locator,true);const {session,contextId,target}=connection;
      const read=async()=>({...await session.evaluate<Omit<RecoveryState,'targetId'|'targetTitle'>>(recoveryExpression(),contextId,true),targetId:target.id,targetTitle:target.title});
      finalCheck();
      if(expected.draft||expected.rules.length){
        if(!await session.evaluate<boolean>(recoveryActionExpression(expected,'focus'),contextId))throw Error('无法确认输入框焦点，未清理。');
        await session.call('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
        await session.call('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
        if(!(await read()).nativeIdle)throw Error('原生任务不再空闲，未删除草稿。');
        finalCheck();await session.evaluate(recoveryActionExpression(expected,'focus'),contextId);
        await session.call('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
        await session.call('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
      }
      let state=await read();
      if(state.draft||state.rules.length)throw Error('草稿或规则标签未能清空，请重新查看现场。');
      for(let index=0;index<expected.attachments.length;index++){
        if(!state.nativeIdle||state.conversationKey!==expected.conversationKey||JSON.stringify(state.attachments)!==JSON.stringify(expected.attachments.slice(index)))throw Error('附件现场已变化，停止清理。');
        finalCheck();await session.evaluate(recoveryActionExpression(state,'remove-first'),contextId);
        await delay(100);state=await read();
      }
      for(let index=0;index<4;index++){
        state=await read();finalCheck();
        if(!state.nativeIdle||state.conversationKey!==expected.conversationKey||state.busy||state.waiting||state.draft||state.rules.length||state.attachments.length||state.untrackedAttachments)throw Error('清理后现场未能保持空闲，仍需核对。');
        await delay(250);
      }
      this.unsubmittedUploads.delete(lock);
    }finally{if(connection)this.release(connection.session);this.active.delete(lock);}
  }
  private async waitModelMenu(session: CdpSession, contextId: number | undefined, key: string): Promise<ModelMenuState> {
    const deadline = Date.now() + 2500;
    while (true) {
      const menu = await session.evaluate<ModelMenuState>(modelExpression('read', key), contextId);
      if (menu.open && menu.models) return menu;
      if (Date.now() >= deadline) throw new Error('模型菜单未能打开，未发送消息。');
      await delay(50);
    }
  }
  private async modelGroup(session: CdpSession, contextId: number | undefined, key: string, model: string): Promise<ModelGroupState> {
    await session.evaluate(modelExpression('open-group', key, model), contextId);
    const deadline = Date.now() + 2500;
    while (true) {
      try { return await session.evaluate<ModelGroupState>(modelExpression('read-group', key, model), contextId); }
      catch (error) { if (!(error instanceof Error) || !error.message.includes('菜单尚未就绪') || Date.now() >= deadline) throw error; }
      await delay(50);
    }
  }
  private async closeModelMenu(session: CdpSession, contextId: number | undefined, key: string) {
    await session.evaluate(modelExpression('close', key), contextId);
    const deadline = Date.now() + 2500;
    while (true) {
      const menu = await session.evaluate<ModelMenuState>(modelExpression('read', key), contextId);
      if (!menu.open) return;
      if (Date.now() >= deadline) throw new Error('模型菜单未能关闭，请检查桌面后重试。');
      await delay(50);
    }
  }
  /** Opening menus is serialized with desktop tasks; catalog reads never select or navigate. */
  async getGenerationOptions(locator: Locator): Promise<GenerationOptions> {
    const lock = `${locator.endpoint}/${locator.targetId}`;
    if (this.active.has(lock)) throw new Error('该桌面窗口已有桥接任务运行，无法读取模型列表。');
    this.active.add(lock);
    let connection: Awaited<ReturnType<DesktopBridge['connect']>> | undefined;
    let ownsMenu = false;
    try {
      connection = await this.connect(locator, true);
      const { session, contextId, dom } = connection;
      this.ensureIdle(dom);
      const initial = await session.evaluate<ModelMenuState>(modelExpression('read', dom.conversationKey), contextId);
      if (initial.open) throw new Error('桌面模型菜单已经打开，请先关闭该菜单。');
      ownsMenu = true;
      await session.evaluate(modelExpression('open', dom.conversationKey), contextId);
      const menu = await this.waitModelMenu(session, contextId, dom.conversationKey);
      const models: GenerationModel[] = [];
      for (const entry of menu.models!) {
        const model: GenerationModel = { id: entry.id, label: entry.label, available: entry.available, thinkingLevels: [] };
        if (entry.grouped && entry.available) {
          const group = await this.modelGroup(session, contextId, dom.conversationKey, entry.id);
          model.thinkingLevels = group.levels;
          model.defaultThinkingLevel = group.selected;
        }
        models.push(model);
      }
      const current = models.flatMap(model => model.thinkingLevels.length ? model.thinkingLevels
        .filter(level => `${model.label} ${level.label}` === initial.label)
        .map(level => ({ model: model.id, thinkingLevel: level.id, label: initial.label }))
        : model.label === initial.label ? [{ model: model.id, label: initial.label }] : []);
      const after = await session.evaluate<ModelMenuState>(modelExpression('read', dom.conversationKey), contextId);
      if (after.label !== initial.label) throw new Error('读取期间桌面模型发生改变，请重新读取。');
      return { current: current.length === 1 ? current[0] : { label: initial.label }, models };
    } finally {
      try {
        if (connection) {
          try { if (ownsMenu) await this.closeModelMenu(connection.session, connection.contextId, connection.dom.conversationKey); }
          finally { this.release(connection.session); }
        }
      } finally { this.active.delete(lock); }
    }
  }
  private async applyGeneration(session: CdpSession, contextId: number | undefined, key: string, settings: GenerationSettings | undefined, signal?: AbortSignal) {
    if (!settings?.model && !settings?.thinkingLevel) return;
    if (!settings.model) throw new Error('指定思考等级时必须同时指定模型。');
    signal?.throwIfAborted();
    const initial = await session.evaluate<ModelMenuState>(modelExpression('read', key), contextId);
    if (initial.open) throw new Error('桌面模型菜单已经打开，请先关闭该菜单。');
    let expected = '';
    try {
      signal?.throwIfAborted();
      await session.evaluate(modelExpression('open', key), contextId);
      const menu = await this.waitModelMenu(session, contextId, key);
      const model = menu.models!.find(item => item.id === settings.model);
      if (!model || !model.available) throw new Error(`指定模型不在桌面可用列表中：${settings.model}`);
      let effort: string | undefined;
      expected = model.label;
      if (model.grouped) {
        signal?.throwIfAborted();
        const group = await this.modelGroup(session, contextId, key, model.id);
        effort = settings.thinkingLevel ?? group.selected;
        if (!effort) throw new Error('无法唯一确定该模型的默认思考等级，请明确选择等级。');
        const level = group.levels.find(item => item.id === effort && item.available);
        if (!level) throw new Error(`该模型不支持或无法选择思考等级：${effort}`);
        expected = `${model.label} ${level.label}`;
      } else if (settings.thinkingLevel) throw new Error('该模型不支持单独指定思考等级。');
      signal?.throwIfAborted();
      if (initial.label !== expected) await session.evaluate(modelExpression('select', key, model.id, effort), contextId);
      const deadline = Date.now() + 2500;
      while (true) {
        signal?.throwIfAborted();
        const actual = await session.evaluate<ModelMenuState>(modelExpression('read', key), contextId);
        if (actual.label === expected) break;
        if (Date.now() >= deadline) throw new Error('桌面未确认模型和思考等级已生效，未发送消息。');
        await delay(50, undefined, { signal });
      }
    } finally { await this.closeModelMenu(session, contextId, key); }
    signal?.throwIfAborted();
    const final = await session.evaluate<ModelMenuState>(modelExpression('read', key), contextId);
    if (final.label !== expected) throw new Error('模型设置在填写前发生改变，未发送消息。');
    return expected;
  }
  async run(binding: DesktopBinding, prompt: string, options: RunOptions = {}): Promise<DesktopResult> {
    return this.execute(binding, prompt, options);
  }
  private ensureIdle(dom: DomSnapshot) {
    if (dom.draft.trim()||dom.rules?.length) throw new Error('桌面输入框已有草稿或人设规则，请先处理草稿。');
    if (dom.attachments.length || dom.untrackedAttachments) throw new Error('桌面输入框已有附件，请先处理附件。');
    if (dom.busy || dom.waiting) throw new Error('桌面会话忙碌或等待确认，请先处理当前任务。');
    if (dom.error) throw new Error(`桌面存在错误提示：${dom.error}`);
  }
  private async bindingFrom(target: Target, session: CdpSession, dom: DomSnapshot, contextId?: number): Promise<DesktopBinding> {
    const title = await session.evaluate<string>('document.title', contextId);
    const project = await session.evaluate<DesktopProject|null>(activeProjectExpression(),contextId);
    return { endpoint: target.endpoint, targetId: target.id, targetTitle: title || target.title,
      conversationKey: dom.conversationKey, conversationTitle: dom.conversationTitle, ...(project?{project}:{}) };
  }
  async listProjects(base: Locator): Promise<DesktopProject[]> {
    const {session,contextId} = await this.connect(base,true);
    try { return await session.evaluate<DesktopProject[]>(projectsExpression(),contextId); }
    finally { this.release(session); }
  }
  async listRecentConversations(base: Locator, signal?: AbortSignal): Promise<DesktopBinding[]> {
    signal?.throwIfAborted();
    const {session,contextId,target} = await this.connect(base,true);
    const abort = () => session.close();
    try {
      signal?.addEventListener('abort',abort,{once:true});
      signal?.throwIfAborted();
      const projects = await session.evaluate<DesktopProject[]>(projectsExpression(),contextId);
      const rows = await session.evaluate<NativeConversation[]>(recentConversationsExpression(projects),contextId,true);
      signal?.throwIfAborted();
      return rows.map(({updatedAt:_,...conversation}) => ({endpoint:target.endpoint,targetId:target.id,targetTitle:target.title,...conversation}));
    } finally { signal?.removeEventListener('abort',abort); this.release(session); }
  }
  async readConversationReplies(base:Locator,conversationKey:string,turn:number|string):Promise<ConversationReplies> {
    const {session,contextId} = await this.connect(base,true);
    try { return await session.evaluate<ConversationReplies>(conversationRepliesExpression(conversationKey,turn),contextId,true); }
    finally { this.release(session); }
  }
  async readQuestions(base:Locator,conversationKey:string,turn:number,prompt:string):Promise<QuestionRunSnapshot> {
    const connection=await this.connect(base,true);
    try{return await connection.session.evaluate<QuestionRunSnapshot>(readQuestionsExpression(conversationKey,turn,prompt),connection.contextId,true);}
    finally{this.release(connection.session);}
  }
  async answerQuestion(base:Locator,conversationKey:string,turn:number,prompt:string,question:DesktopQuestion,answers:QuestionAnswer[]):Promise<QuestionSubmission> {
    const connection=await this.connect(base,true);
    try{return await connection.session.evaluate<QuestionSubmission>(answerQuestionExpression(conversationKey,turn,prompt,question,answers),connection.contextId,true);}
    finally{this.release(connection.session);}
  }
  async decideApproval(base:Locator,conversationKey:string,turn:number,prompt:string,approval:DesktopApproval,decision:ApprovalDecision):Promise<QuestionSubmission>{
    const connection=await this.connect(base,true);
    try{return await connection.session.evaluate<QuestionSubmission>(decideApprovalExpression(conversationKey,turn,prompt,approval,decision),connection.contextId,true);}
    finally{this.release(connection.session);}
  }
  async readConversationTitles(base: Locator, keys: string[]): Promise<Map<string,string>> {
    const { session,contextId } = await this.connect(base,true);
    try {
      const pairs = await session.evaluate<Array<[string,string]>>(conversationTitlesExpression(keys),contextId);
      return new Map(pairs);
    } finally { this.release(session); }
  }
  async renameConversation(base: Locator, key: string, name: string, signal: AbortSignal): Promise<void> {
    const lock = `${base.endpoint}/${base.targetId}`;
    if (this.active.has(lock)) throw new Error('该桌面窗口已有桥接任务运行。');
    this.active.add(lock);
    let connection: Awaited<ReturnType<DesktopBridge['connect']>> | undefined;
    try {
      signal.throwIfAborted();
      connection = await this.connect(base,true);
      this.ensureIdle(connection.dom);
      const {session,contextId} = connection;
      const step = (action: Parameters<typeof renameConversationExpression>[0]) =>
        session.evaluate<boolean|string>(renameConversationExpression(action,key,name),contextId,action === 'submit');
      const waitFor = async (action: 'edit'|'submit'|'confirm', timeout = 2000, stable = 0) => {
        const until = Date.now() + timeout;
        let observed: number | undefined;
        while (Date.now() < until) {
          signal.throwIfAborted();
          if (await step(action)) {
            observed ??= Date.now();
            if (Date.now() - observed >= stable) return;
          } else observed = undefined;
          await delay(80,undefined,{signal});
        }
        throw new Error(action === 'confirm' ? '未能确认新名称，请发送 /show 核对。' : '未找到可用的重命名编辑框。');
      };
      signal.throwIfAborted();
      if (await step('menu') === 'done') return;
      await waitFor('edit');
      await waitFor('submit');
      await waitFor('confirm',5000,500);
    } finally {
      if (connection) {
        const {session,contextId} = connection;
        try { await session.evaluate(renameConversationExpression('cleanup',key,name),contextId); } catch { /* Desktop may have closed or navigated. */ }
        this.release(session);
      }
      this.active.delete(lock);
    }
  }
  /** Open an existing conversation without sending a prompt or creating a new one. */
  async openConversation(base: Locator, saved: DesktopBinding, signal?: AbortSignal): Promise<DesktopBinding> {
    return this.withConversation(base,saved,{signal,recoverMissingConversation:true},async (binding,_knownIds,missing) => {
      if (missing) throw new MissingConversationError();
      return binding;
    });
  }
  /** Prepare an exact saved conversation or a new home composer, then send once under one window lock. */
  async runConversation(base: Locator, saved: DesktopBinding | undefined, label: string, prompt: string, options: RunOptions = {}): Promise<DesktopResult> {
    if (this.active.has(`${base.endpoint}/${base.targetId}`)) throw new Error('该桌面窗口已有桥接任务运行。');
    if (!prompt.trim()) throw new Error('消息不能为空。');
    try {
      if(options.groupChatOnly){
        if(!this.groupGuard)throw Error('群聊工具保护未安装，未发送群消息。');
        await this.groupGuard.assertReady();
      }
      return await this.withConversation(base,saved,options,async (binding,knownIds,recovered) => {
        if (saved && !recovered) await options.onBinding?.(binding);
        options.signal?.throwIfAborted();
        const safeLabel = label.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) || 'QQ 会话';
        const creating = !saved || recovered;
        const executionOptions = recovered ? { ...options, onBinding: (next: DesktopBinding) => options.onBinding?.(next, { reason: 'missing' as const, previousConversationKey: saved!.conversationKey }) } : options;
        return this.execute(binding, creating && !options.nativeCommand && !binding.project ? `【QQ 会话：${safeLabel}】\n${prompt}` : prompt, executionOptions,
          creating ? { knownIds } : undefined, false);
      });
    } catch (error) {
      return { text: '', status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }
  private async withConversation<T>(base: Locator, saved: DesktopBinding | undefined,
    options: Pick<RunOptions,'signal'|'recoverMissingConversation'|'project'|'persona'>,
    use: (binding: DesktopBinding, knownIds: Set<string>, recovered: boolean) => Promise<T>): Promise<T> {
    const lock = `${base.endpoint}/${base.targetId}`;
    if (this.active.has(lock)) throw new Error('该桌面窗口已有桥接任务运行。');
    this.active.add(lock);
    let connection: Awaited<ReturnType<DesktopBridge['connect']>> | undefined;
    try {
      options.signal?.throwIfAborted();
      connection = await this.connect(base, true);
      this.ensureIdle(connection.dom);
      if(options.persona){
        const rule=await ensurePersonaRule(options.persona,this.personaRulesDirectory);
        const cache=await connection.session.evaluate<{timeOrigin:number;href:string}|null>(personaCatalogRefreshExpression(connection.dom.conversationKey,rule.modifiedAt),connection.contextId);
        if(cache){
          const catalogDeadline=Date.now()+5000;
          while(!await connection.session.evaluate<boolean>(personaCatalogExpression(rule),connection.contextId,true)){
            options.signal?.throwIfAborted();
            if(Date.now()>=catalogDeadline)throw Error('Antigravity 尚未识别人设规则，未发送。请检查原生规则目录。');
            await delay(150,undefined,{signal:options.signal});
          }
          options.signal?.throwIfAborted();
          // This expression rechecks the empty composer and triggers reload in
          // the same renderer task, so a foreign draft is never discarded.
          await connection.session.evaluate(personaCatalogRefreshExpression(connection.dom.conversationKey,rule.modifiedAt,true),connection.contextId);
          this.release(connection.session);connection=undefined;
          const reloadDeadline=Date.now()+15000;
          while(Date.now()<reloadDeadline){
            options.signal?.throwIfAborted();
            try{connection=await this.connect(base,true);}catch{options.signal?.throwIfAborted();}
            if(connection){
              const fresh=await connection.session.evaluate<{timeOrigin:number;href:string}>('({timeOrigin:performance.timeOrigin,href:location.href})',connection.contextId);
              if(fresh.timeOrigin>cache.timeOrigin){
                if(fresh.href!==cache.href)throw Error('刷新人设目录时桌面地址已变化，未发送。');
                this.ensureIdle(connection.dom);break;
              }
              this.release(connection.session);connection=undefined;
            }
            await delay(150,undefined,{signal:options.signal});
          }
          if(!connection)throw Error('人设目录刷新后桌面未就绪，未发送；不会重复刷新。');
        }
      }
      const { session, target } = connection;
      const destination = saved ? saved.conversationKey.replace(/^id:/, '') : 'new';
      const project = saved?.project ?? options.project;
      if (saved && (!saved.conversationKey.startsWith('id:') || !/^[a-f0-9-]{36}$/i.test(destination)))
        throw new Error('自动切换要求保存的会话具有稳定 UUID，请重新绑定。');
      const knownIds = new Set(await session.evaluate<string[]>(`[...document.querySelectorAll('[data-testid="conversation-row-sidebar"][data-cascade-id]')].map(n => n.getAttribute('data-cascade-id'))`, connection.contextId));
      if (connection.dom.conversationKey.startsWith('id:')) knownIds.add(connection.dom.conversationKey.slice(3));
      if (saved) knownIds.add(destination);
      const before = saved && options.recoverMissingConversation ? (await this.navigationSnapshots(session, options.signal)).map(value => value.evidence) : [];
      const mayRecover = before.length === 1 && before[0].conversationIds.length <= 1 && before[0].missingNoticeCount === 0;
      const expectedPath = `/c/${destination}`.toLowerCase();
      let observedDestination = false, unsafeNavigation = false, missingConfirmed = false, recovered = false;
      options.signal?.throwIfAborted();
      await session.evaluate(navigationExpression(connection.dom.conversationKey, destination,project?.id), connection.contextId);
      const deadline = Date.now() + Math.min(15_000, this.timeoutMs);
      let selected: { contextId?: number; dom: DomSnapshot } | undefined;
      while (Date.now() < deadline) {
        options.signal?.throwIfAborted();
        let candidate: { contextId?: number; dom: DomSnapshot } | undefined;
        if (mayRecover) {
          const snapshots = await this.navigationSnapshots(session, options.signal);
          if (snapshots.length > 1) unsafeNavigation = true;
          if (snapshots.length === 1) {
            const snapshot = snapshots[0], probe = snapshot.evidence, path = probe.pathname.replace(/\/$/, '').toLowerCase() || '/';
            if (probe.conversationIds.length > 1) unsafeNavigation = true;
            if (path === expectedPath) observedDestination = true;
            if (observedDestination && (path !== expectedPath && path !== '/' || probe.conversationIds.some(id => id.toLowerCase() !== destination.toLowerCase()))) unsafeNavigation = true;
            if (!observedDestination && path !== (before[0].pathname.replace(/\/$/, '').toLowerCase() || '/') && path !== expectedPath && path !== '/') unsafeNavigation = true;
            if (observedDestination && snapshot.dom.supported && snapshot.dom.conversationKey.startsWith('id:') && snapshot.dom.conversationKey !== saved!.conversationKey) unsafeNavigation = true;
            if (observedDestination && !unsafeNavigation && probe.missingNoticeCount === 1 && probe.confirmedMissingNotice) missingConfirmed = true;
            if (snapshot.dom.supported) candidate = { contextId: snapshot.contextId, dom: snapshot.dom };
          }
        } else {
          try { candidate = await this.readContext(session, true, options.signal); }
          catch { options.signal?.throwIfAborted(); /* Transient SPA / full-page rendering. Never repeat the click. */ }
        }
        if (candidate) {
          if (saved ? candidate.dom.conversationKey === saved.conversationKey : candidate.dom.conversationKey.startsWith('home:')) {
            selected = candidate; break;
          }
          if (mayRecover && missingConfirmed && !unsafeNavigation && candidate.dom.conversationKey.startsWith('home:')) {
            selected = candidate; recovered = true; break;
          }
        }
        await delay(Math.min(this.pollMs, 250), undefined, { signal: options.signal });
      }
      if (!selected) throw new Error('未能核对切换后的会话 UUID；未发送消息。');
      this.ensureIdle(selected.dom);
      if (recovered && project) {
        await session.evaluate(navigationExpression(selected.dom.conversationKey,'new',project.id),selected.contextId);
        const deadline = Date.now()+Math.min(15_000,this.timeoutMs);
        let home: typeof selected | undefined;
        while (Date.now()<deadline) {
          options.signal?.throwIfAborted();
          try {
            const candidate = await this.readContext(session,true,options.signal);
            if (candidate.dom.conversationKey.startsWith('home:') && await session.evaluate<boolean>(verifyProjectExpression(candidate.dom.conversationKey,project),candidate.contextId)) {
              home=candidate;break;
            }
          } catch { options.signal?.throwIfAborted(); }
          await delay(Math.min(this.pollMs,250),undefined,{signal:options.signal});
        }
        if (!home) throw new Error('未能回到原项目创建会话，未发送消息。');
        selected=home;this.ensureIdle(selected.dom);
      }
      if (project && !await session.evaluate<boolean>(verifyProjectExpression(selected.dom.conversationKey,project),selected.contextId))
        throw new Error('未能确认所选项目，未发送消息。');
      const binding = await this.bindingFrom(target, session, selected.dom, selected.contextId);
      if (project && binding.project?.id !== project.id) throw new Error('未能取得项目归属，未发送消息。');
      options.signal?.throwIfAborted();
      this.release(session); connection = undefined;
      return await use(binding,knownIds,recovered);
    } finally {
      if (connection) this.release(connection.session);
      this.active.delete(lock);
    }
  }
  private async execute(binding: DesktopBinding, prompt: string, options: RunOptions, creation?: { knownIds: Set<string> }, manageLock = true): Promise<DesktopResult> {
    const lock = `${binding.endpoint}/${binding.targetId}`;
    if (manageLock && this.active.has(lock)) throw new Error('该桌面窗口已有桥接任务运行。');
    if (!prompt.trim()) throw new Error('消息不能为空。');
    if (manageLock) this.active.add(lock);
    let connection: Awaited<ReturnType<DesktopBridge['connect']>> | undefined;
    let submitAttempted = false;
    let draftInserted = false;
    let uploadAttempted = false;
    let releaseSubmission:(()=>void)|undefined;
    let lastWaiting = false;
    try {
      if (options.nativeCommand && (nativeCommand(prompt) !== options.nativeCommand || options.images?.length))
        throw new Error('桌面原生命令参数无效，未发送。');
      options.signal?.throwIfAborted();
      releaseSubmission=await this.submissionGate.acquire(new URL(binding.endpoint).port,options.signal);
      connection = await this.connect(binding, !!creation);
      const { session, target, dom } = connection;
      let contextId = connection.contextId;
      const baseline = this.snapshotFrom(target, dom);
      const expectedProject = options.project ?? binding.project;
      verifyBinding(binding, baseline);
      this.ensureIdle(dom);
      if (binding.project && !await session.evaluate<boolean>(verifyProjectExpression(binding.conversationKey,binding.project),contextId))
        throw new Error('桌面项目归属已改变，未发送消息。');
      // A newly authorised run with a clean composer may follow a manually resolved
      // upload. Stop alone cannot prove that a pending browser FileReader was cancelled.
      this.unsubmittedUploads.delete(lock);
      const images = options.images ?? [];
      const imageNames = await validateDesktopImages(images);
      const generationLabel = await this.applyGeneration(session, contextId, binding.conversationKey, options.generation, options.signal);
      options.signal?.throwIfAborted();
      if(options.nativeCommand&&options.persona)throw new Error('原生命令不能混入人设规则。');
      const rule=options.persona?await ensurePersonaRule(options.persona,this.personaRulesDirectory):undefined;
      const ruleKeys=rule?['rule:'+encodeURIComponent(rule.fileName)]:[];
      if(rule){
        const deadline=Date.now()+5000;
        while(!await session.evaluate<boolean>(personaCatalogExpression(rule),contextId,true)){
          options.signal?.throwIfAborted();
          if(Date.now()>=deadline)throw new Error('Antigravity 尚未识别人设规则，未发送。请检查原生规则目录。');
          await delay(150,undefined,{signal:options.signal});
        }
        await options.onPersonaRule?.({name:rule.name,version:rule.version,fileName:rule.fileName});
      }
      let attachmentKeys: string[] = [];
      if (images.length) {
        const handle = await session.call('Runtime.evaluate', { expression: fileInputExpression(binding.conversationKey),
          returnByValue: false, ...(contextId === undefined ? {} : { contextId }) });
        if (handle.exceptionDetails) throw new Error(handle.exceptionDetails.exception?.description || handle.exceptionDetails.text || '无法定位图片上传控件。');
        const objectId = handle.result?.objectId;
        if (!objectId) throw new Error('未取得真实图片上传控件，未上传。');
        try {
          options.signal?.throwIfAborted();
          uploadAttempted = true;
          this.unsubmittedUploads.add(lock);
          await session.call('DOM.setFileInputFiles', { objectId, files: images.map(image => image.path) });
        } finally { await session.call('Runtime.releaseObject', { objectId }).catch(() => {}); }
        const uploadDeadline = Date.now() + Math.min(60_000, this.timeoutMs);
        let stableSince = 0;
        while (true) {
          options.signal?.throwIfAborted();
          const uploaded = await session.evaluate<DomSnapshot>(snapshotExpression(!!creation), contextId);
          verifyBinding(binding, this.snapshotFrom(target, uploaded));
          if (uploaded.draft || uploaded.rules?.length || uploaded.busy || uploaded.waiting || uploaded.error) throw new Error(uploaded.error || '上传期间草稿或会话状态改变，未发送。');
          if (uploaded.attachments.length > images.length || uploaded.attachments.some(item => !imageNames.includes(item.name)))
            throw new Error('上传后的附件与本轮图片不一致，未发送。');
          if (uploadedImagesReady(uploaded, imageNames)) {
            const nextKeys = uploaded.attachments.map(item => item.key);
            if (JSON.stringify(nextKeys) !== JSON.stringify(attachmentKeys)) { attachmentKeys = nextKeys; stableSince = Date.now(); }
            else if (Date.now() - stableSince >= 300) break;
          } else { stableSince = 0; attachmentKeys = []; }
          if (Date.now() >= uploadDeadline) throw new Error('图片缩略图或上传状态未能就绪，未发送。');
          await delay(Math.min(100, this.pollMs), undefined, { signal: options.signal });
        }
      }
      const focused = await session.evaluate<boolean>(actionExpression('focus', binding.conversationKey, '', attachmentKeys), contextId);
      if (!focused) throw new Error('无法确认输入框焦点，未发送。');
      options.signal?.throwIfAborted();
      // No shell interpolation, clipboard replacement, keyboard shortcuts, or send retries.
      draftInserted = true;
      if (options.nativeCommand) {
        await session.call('Input.insertText', { text: '/'+options.nativeCommand });
        const deadline = Date.now()+2500;
        while (true) {
          options.signal?.throwIfAborted();
          if (await session.evaluate<boolean>(selectNativeCommandExpression(binding.conversationKey,options.nativeCommand),contextId)) break;
          if (Date.now()>=deadline) throw new Error('Antigravity 未识别这个原生命令，请检查桌面输入框。');
          await delay(80,undefined,{signal:options.signal});
        }
        if (options.nativeCommand === 'schedule') {
          options.signal?.throwIfAborted();
          // Choosing a command inserts a chip followed by one space.
          await session.call('Input.insertText',{text:prompt.slice('/schedule'.length).trimStart()});
        }
      } else await session.call('Input.insertText', { text: prompt });
      if(rule){
        // Insert multiline text into the empty editor first. Lexical's insertion
        // after a decorator can truncate at the first newline in the native App.
        await session.evaluate(actionExpression('focus',binding.conversationKey,prompt.trim(),attachmentKeys),contextId);
        await session.call('Input.insertText',{text:' @rules:'+rule.fileName});
        const deadline=Date.now()+3000;
        while(!await session.evaluate<boolean>(selectPersonaRuleExpression(binding.conversationKey,rule,attachmentKeys,prompt.trim()),contextId)){
          options.signal?.throwIfAborted();
          if(Date.now()>=deadline)throw new Error('未能选择 Antigravity 原生人设规则，未发送。请检查桌面草稿。');
          await delay(80,undefined,{signal:options.signal});
        }
      }
      options.signal?.throwIfAborted();
      // A blank composer can show the voice button. Wait for its explicit Send control
      // after input, without repeating insertion or clicking another control as a fallback.
      const composerDeadline = Date.now() + 2500;
      while (true) {
        const stagedDom = await session.evaluate<DomSnapshot>(snapshotExpression(!!creation), contextId);
        const staged = this.snapshotFrom(target, stagedDom);
        verifyBinding(binding, staged);
        if (staged.draft !== prompt.trim() || staged.busy || staged.waiting)
          throw new Error('填写后草稿或会话状态改变，未点击发送。');
        if (staged.error || !attachmentsMatch(stagedDom, attachmentKeys)||JSON.stringify(stagedDom.rules||[])!==JSON.stringify(ruleKeys)) throw new Error(staged.error || '填写后附件或人设规则已改变或尚未就绪，未点击发送。');
        if (generationLabel) {
          const selection = await session.evaluate<ModelMenuState>(modelExpression('read-selection', binding.conversationKey), contextId);
          if (selection.label !== generationLabel || selection.open) throw new Error('填写后模型或思考等级发生改变，未点击发送。');
        }
        if (stagedDom.submitReady) break;
        if (Date.now() >= composerDeadline) throw new Error('草稿已填写，但发送按钮尚未就绪；请检查桌面。');
        await delay(50, undefined, { signal: options.signal });
      }
      options.signal?.throwIfAborted();
      if (options.nativeCommand && !await session.evaluate<boolean>(verifyNativeCommandExpression(binding.conversationKey,options.nativeCommand),contextId))
        throw new Error('原生命令标签未能核实，未发送。');
      if(options.groupChatOnly)await this.groupGuard!.assertReady();
      const delivery=options.immediateSend&&!creation
        ?await session.evaluate<{kind:'ordinary'|'keyboard';altKey?:boolean}>(immediateDeliveryExpression(),contextId,true)
        :{kind:'ordinary' as const};
      options.signal?.throwIfAborted();
      if(delivery.kind==='keyboard'&&options.nativeCommand&&!await session.evaluate<boolean>(verifyNativeCommandExpression(binding.conversationKey,options.nativeCommand),contextId))
        throw new Error('发送前原生命令标签已变化，未发送。');
      if(delivery.kind==='keyboard'&&generationLabel){
        const selection=await session.evaluate<ModelMenuState>(modelExpression('read-selection',binding.conversationKey),contextId);
        if(selection.label!==generationLabel||selection.open)throw new Error('发送前模型或思考等级发生改变，未发送消息。');
      }
      if (binding.project && !await session.evaluate<boolean>(verifyProjectExpression(binding.conversationKey,binding.project),contextId))
        throw new Error('发送前项目归属已改变，未发送。');
      if(delivery.kind==='keyboard'&&!await session.evaluate<boolean>(actionExpression('prepare-submit',binding.conversationKey,prompt.trim(),attachmentKeys,ruleKeys),contextId))
        throw new Error('无法确认发送前的输入框焦点，未发送。');
      options.signal?.throwIfAborted();
      submitAttempted = true;options.onSubmitAttempt?.();
      if(delivery.kind==='keyboard'){
        const key={key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,modifiers:delivery.altKey?1:0};
        // Enter uses the current preference; Alt+Enter uses its opposite. Send exactly once.
        await session.call('Input.dispatchKeyEvent',{type:'keyDown',...key});
        await session.call('Input.dispatchKeyEvent',{type:'keyUp',...key});
      }else await session.evaluate(actionExpression('submit', binding.conversationKey, prompt.trim(), attachmentKeys,ruleKeys), contextId);
      this.unsubmittedUploads.delete(lock);
      const started = Date.now();
      if (creation) {
        // The App allocates a UUID only after its first user message. Persist it before
        // observing model completion, including when cancellation arrives just after Send.
        const captureDeadline = Date.now() + Math.min(15_000, this.timeoutMs);
        let captured = false;
        while (Date.now() < captureDeadline) {
          let candidate: { contextId?: number; dom: DomSnapshot } | undefined;
          try { candidate = await this.readContext(session, true); } catch { /* transient rendering */ }
          if (candidate?.dom.conversationKey.startsWith('id:')) {
            if (creation.knownIds.has(candidate.dom.conversationKey.slice(3))) throw new Error('新建后仍指向已有会话，未继续采集回复。');
            const turn = currentTurn([], candidate.dom.messages, prompt);
            if (turn.conflict) throw new Error(turn.conflict);
            if (turn.accepted) {
              contextId = candidate.contextId;
              binding = await this.bindingFrom(target, session, candidate.dom, contextId);
              if (expectedProject && binding.project?.id !== expectedProject.id) throw new Error('新会话的项目归属未能确认，请核对桌面。');
              await options.onBinding?.(binding);
              captured = true; break;
            }
          }
          await delay(Math.min(this.pollMs, 250));
        }
        if (!captured) throw new Error('首条消息可能已经提交，但未能确认新会话 UUID；请核对桌面，不会自动重发。');
      }
      options.signal?.throwIfAborted();
      releaseSubmission?.();releaseSubmission=undefined;
      await options.onState?.('running');
      let stableText = '', stableSince = 0, stablePolls = 0;
      let accepted = false;
      while (Date.now() - started < this.timeoutMs) {
        await delay(this.pollMs, undefined, { signal: options.signal });
        const currentDom = await session.evaluate<DomSnapshot>(snapshotExpression(), contextId);
        if (options.nativeCommand && !currentDom.supported) {
          // Native turns can briefly render the new message before updating
          // their turn-count metadata. Keep observing the same submitted run.
          stableSince = 0; stablePolls = 0; stableText = '';
          continue;
        }
        const snapshot = this.snapshotFrom(target, currentDom);
        verifyBinding(binding, snapshot);
        const turn = currentTurn(baseline.messages, snapshot.messages, prompt);
        accepted ||= turn.accepted;
        if (turn.conflict) return { text: '', status: 'uncertain', error: turn.conflict };
        if (snapshot.error) return { text: '', status: 'failed', error: snapshot.error };
        if(options.captureQuestions && turn.accepted && (currentDom.question||currentDom.waiting)) {
          const index=/:turn:(\d+)$/.exec(turn.userKey??'');
          if(index) {
            const update=await session.evaluate<QuestionRunSnapshot>(readQuestionsExpression(binding.conversationKey,Number(index[1]),prompt),contextId,true);
            if(!update.ended && (update.question||update.approvals?.length))return {status:'waiting',text:turn.text,
              ...(update.question?{question:{turn:update.turn,prompt:update.prompt,question:update.question}}:{}),
              ...(update.approvals?.length?{approval:{turn:update.turn,prompt:update.prompt,approvals:update.approvals}}:{})};
          }
        }
        if (snapshot.waiting !== lastWaiting) {
          lastWaiting = snapshot.waiting;
          await options.onState?.(snapshot.waiting ? 'waiting' : 'running', snapshot.waiting ? 'Antigravity 正在等待桌面确认，请在桌面处理后继续。' : undefined);
        }
        let reply = turn.text;
        if (options.nativeCommand === 'compact' && turn.accepted && !reply &&
          await session.evaluate<boolean>(compactCompletedExpression(binding.conversationKey),contextId)) reply = '上下文压缩命令已执行。';
        if (!accepted || !turn.accepted || snapshot.busy || snapshot.waiting || !currentDom.ready || !reply) {
          stableSince = 0; stablePolls = 0; stableText = ''; continue;
        }
        if (reply !== stableText) { stableText = reply; stableSince = Date.now(); stablePolls = 1; }
        else stablePolls++;
        // Completion combines an observed new user turn, idle composer, no pending approval,
        // new assistant output and a quiet period. A lack of changing text alone is insufficient.
        if (stablePolls >= 3 && Date.now() - stableSince >= Math.max(1200, this.pollMs * 2)) {
          const index = /:turn:(\d+)$/.exec(turn.userKey??'');
          let markdown: string | undefined;
          if (index && (turn.hasMath || turn.mermaidPreviews?.length || /^\s*(?:`{3,}|~{3,}|\| :?---:?(?: \||$)|<table>)/m.test(reply))) {
            try {
              const number = Number(index[1]);
              const raw = await session.evaluate<ConversationReplies>(conversationRepliesExpression(binding.conversationKey, number), contextId, true);
              markdown = structuredReplySource(raw, number, prompt, turn.replies ?? 0, reply, '',turn.mermaidPreviews) || undefined;
            } catch { /* The verified, de-duplicated DOM reply remains available. */ }
          }
          return { text: markdown ?? reply, status: 'completed', ...(options.trackReplies && !markdown ? {desktopText:true} : {}),
            ...(options.trackReplies&&index?{followup:{turn:Number(index[1]),prompt,replies:turn.replies??0}}:{}) };
        }
      }
      return { text: '', status: lastWaiting ? 'waiting' : 'uncertain', error: lastWaiting
        ? '等待桌面确认超时；任务可能仍在运行，未自动重发。' : '未能在时限内确认本轮完整回复；任务可能仍在运行，未自动重发。' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { text: '', status: submitAttempted || draftInserted || uploadAttempted ? 'uncertain' : 'failed', error:
        `${message}${submitAttempted ? ' 发送结果可能不确定，请查看桌面；未自动重发。' : draftInserted || uploadAttempted ? ' 可能已填入草稿或附件，请检查桌面输入框；未自动重发。' : ''}` };
    } finally {
      releaseSubmission?.();
      if (connection) this.release(connection.session);
      if (manageLock) this.active.delete(lock);
    }
  }
  async stop(binding: DesktopBinding): Promise<void> {
    if (this.unsubmittedUploads.has(`${binding.endpoint}/${binding.targetId}`))
      throw new Error('图片上传已中断，浏览器可能仍在处理附件；请在桌面核对并移除本轮草稿或附件后手动解除待核对状态。');
    const { session, target, contextId, dom } = await this.connect(binding);
    try {
      const snapshot = this.snapshotFrom(target, dom); verifyBinding(binding, snapshot);
      if (snapshot.busy) {
        await session.evaluate(actionExpression('stop', binding.conversationKey), contextId);
        const deadline = Date.now() + Math.min(15_000, this.timeoutMs);
        let idlePolls = 0;
        while (Date.now() < deadline) {
          await delay(this.pollMs);
          const currentDom = await session.evaluate<DomSnapshot>(snapshotExpression(), contextId);
          const current = this.snapshotFrom(target, currentDom);
          verifyBinding(binding, current);
          if (!current.busy && !current.waiting && (current.draft || currentDom.attachments.length || currentDom.untrackedAttachments))
            throw new Error('任务停止后仍有草稿或附件，请在桌面核对；未清理输入框。');
          idlePolls = !current.busy && !current.waiting ? idlePolls + 1 : 0;
          if (idlePolls >= 2) return;
        }
        throw new Error('未能确认桌面任务已停止；保留不确定状态，请检查桌面。');
      }
      else if (snapshot.waiting) throw new Error('会话正在等待桌面确认，请在桌面取消当前操作。');
      else if (snapshot.draft || dom.attachments.length || dom.untrackedAttachments) throw new Error('桌面仍有草稿或附件，请先手动核对；未清理输入框。');
    } finally { this.release(session); }
  }
  async close(): Promise<void> { for (const session of [...this.sessions]) this.release(session); }
}
