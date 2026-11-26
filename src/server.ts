import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { localEndpoint, qqIds, normalizePersona, normalizeGroupReply, normalizeGroupOverrides, normalizeGeneration, normalizeReplyOnReceipt, normalizeTypingIndicator, normalizePrivateDebounce, normalizeMediaRetention, defaultMediaRetention, saveConfig, type Config } from './config.js';
import { Coordinator, errorText } from './coordinator.js';
import { SnowCatLoginControl, type QQLoginControl } from './qq-login.js';
import { resolveRuntimeSettings } from './runtime-config.js';
import { QQRefreshError, SnowCatRefreshControl, type QQRefreshControl } from './qq-refresh.js';
import { MediaStore } from './media.js';
import { MediaMaintenance } from './media-maintenance.js';
import { parseTaskHistoryQuery, TASK_HISTORY_PAGE_SIZE, TASK_HISTORY_TIME_ZONE } from './task-history.js';
import type { Task } from './store.js';
import type { DesktopImage } from './types.js';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { DatabaseBackups, DatabaseBackupError } from './database-backup.js';
import { loadDashboardAssets } from './dashboard-assets.js';
import { readUtf8Input, Utf8InputError } from './utf8-input.js';

const json = (response: ServerResponse, value: unknown, status=200) => {
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  response.end(JSON.stringify(value));
};
async function body(request: IncomingMessage): Promise<Record<string,unknown>> {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new Error('需要 application/json');
  let value:string;
  try{value=await readUtf8Input(request,100_000);}
  catch(error){
    if(error instanceof Utf8InputError)throw new Error(error.reason==='size'?'请求过大':'请求必须为有效 UTF-8');
    throw error;
  }
  const parsed=JSON.parse(value || '{}');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求必须为 JSON 对象');
  return parsed;
}
function sameSecret(value: string | undefined, expected: string): boolean {
  const a=Buffer.from(value || ''), b=Buffer.from(expected);
  return a.length===b.length && timingSafeEqual(a,b);
}
export function managementServer(config: Config, coordinator: Coordinator, qqLogin: QQLoginControl = new SnowCatLoginControl(process.cwd(),{},config.qqAdapter), qqRefresh: QQRefreshControl = new SnowCatRefreshControl(process.cwd(),{},config.qqAdapter), media: Pick<MediaStore,'readStoredImage'> = new MediaStore({rootDir:process.cwd()}), cache: MediaMaintenance = new MediaMaintenance(config,coordinator.store,()=>({activeTaskId:coordinator.getStatus().activeTaskId,activeTaskIds:coordinator.getStatus().activeTaskIds,qqBusy:coordinator.qq.getStatus().pendingRequests>0,selfIds:coordinator.qq.getStatus().selfIds??[]})), backups:DatabaseBackups = new DatabaseBackups(coordinator.store)) {
  const {store,qq,desktop}=coordinator;
  // A direct local page visit establishes a browser session without exposing adminToken.
  const browserToken=randomBytes(32).toString('hex');
  const dashboardAssets=loadDashboardAssets();
  const imageMetadata=({name,mimeType,sha256,size}:DesktopImage)=>({name,mimeType,sha256,size});
  const taskMetadata=(t:Task,approvals:ReturnType<typeof store.approvalAudit>,deliveries:unknown[])=>{
    const {input_images,attachments,result_images,input_files,files,result_files,submitted_prompt,...task}=t;
    const fileMetadata=({name,size,sha256}:import('./types.js').TaskFile)=>({name,size,sha256});
    return {...task,inputFileCount:input_files?.length??0,files:(files??[]).map(fileMetadata),result_files:(result_files??[]).map(fileMetadata),inputImageCount:input_images?.length??0,attachments:(attachments??[]).map(imageMetadata),result_images:(result_images??[]).map(imageMetadata),deliveries,...(approvals.length?{approvals}:{})};
  };
  const taskListMetadata=(tasks:Task[])=>{
    if(!tasks.length)return [];
    const ids=tasks.map(task=>task.id),approvals=store.approvalAuditForTasks(ids),deliveries=store.deliveriesForTasks(ids);
    return tasks.map(task=>taskMetadata(task,approvals.get(task.id)??[],deliveries.get(task.id)??[]));
  };
  let qqLoginOperation: 'refresh' | 'logout' | undefined;
  let desktopOperation=false;
  let privateHistories: ReturnType<Coordinator['describePrivateHistories']> | undefined;
  const ensureDesktopAvailable=()=>{
    if(coordinator.getStatus().adminMaintenance)throw new Error('运维恢复正在进行，请稍后重试。');
    if(qqLoginOperation==='logout') throw new Error('正在退出 QQ 登录，请稍候再操作');
    if(desktopOperation) throw new Error('正在读取桌面选项或选择窗口，请稍候再操作');
  };
  const ensureQqLoginAvailable=()=>{
    if(qqLoginOperation) throw new Error(qqLoginOperation==='logout'?'正在退出 QQ 登录，请稍候':'二维码正在刷新，请稍候');
  };
  const ensureGenerationIdle=()=>{
    if(config.enabled || coordinator.getStatus().activeTaskId || store.blockers().length || store.next())
      throw new Error('读取模型选项前，请暂停桥接并处理所有排队、运行、等待确认和待核对任务');
  };
  return createServer((request,response)=>{
    response.setHeader('X-Content-Type-Options','nosniff');
    response.setHeader('Referrer-Policy','no-referrer');
    response.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    void (async()=>{
      const host=request.headers.host;
      if (![ `127.0.0.1:${config.port}`, `localhost:${config.port}` ].includes(host || '')) return json(response,{error:'Invalid Host'},403);
      const url=new URL(request.url || '/','http://127.0.0.1');
      const path=url.pathname;
      const origin=request.headers.origin;
      const validOrigin=!origin||[`http://127.0.0.1:${config.port}`,`http://localhost:${config.port}`].includes(origin);
      const sessionName='agyQQSession_'+config.port;
      if (path==='/' && request.method==='GET') {
        if(!validOrigin)return json(response,{error:'Invalid Origin'},403);
        response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
          'Set-Cookie':`${sessionName}=${browserToken}; HttpOnly; SameSite=Strict; Path=/`});
        response.end(dashboardAssets.get('/')!.bytes); return;
      }
      if(path.startsWith('/js/')||path.startsWith('/css/')) {
        if(!validOrigin)return json(response,{error:'Invalid Origin'},403);
        if(request.method!=='GET'&&request.method!=='HEAD') {
          response.setHeader('Allow','GET, HEAD');return json(response,{error:'Method not allowed'},405);
        }
        const asset=dashboardAssets.get(path);
        if(!asset)return json(response,{error:'Not found'},404);
        response.writeHead(200,{'Content-Type':asset.contentType,'Content-Length':asset.bytes.length,
          'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin'});
        response.end(request.method==='HEAD'?undefined:asset.bytes);return;
      }
      if (!sameSecret(request.headers.authorization,'Bearer '+config.adminToken)) {
        const browserSession=request.headers.cookie?.split(';').some(cookie=>sameSecret(cookie.trim(),`${sessionName}=${browserToken}`));
        if(!browserSession)return json(response,{error:'管理页面会话已失效，请刷新页面后重试。'},401);
        // Strict cookies alone do not separate different ports on localhost.
        if(request.headers['sec-fetch-site']!=='same-origin')return json(response,{error:'Invalid request site'},403);
      }
      if (!validOrigin) return json(response,{error:'Invalid Origin'},403);
      if(path==='/api/backups/database'&&request.method==='POST') {
        const input=await body(request);
        if(url.search||Object.keys(input).length)return json(response,{error:'导出快照不接受路径或其他参数。'},400);
        const abort=new AbortController();
        const disconnect=()=>{if(!response.writableFinished)abort.abort();};
        response.once('close',disconnect);
        try {
          await backups.useSnapshot(async(snapshot,signal)=>{
            signal.throwIfAborted();
            response.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':String(snapshot.size),
              'Content-Disposition':`attachment; filename="${snapshot.name}"`,'Cache-Control':'no-store'});
            await pipeline(createReadStream(snapshot.path),response,{signal});
          },abort.signal);
        } catch(error) {
          if(!response.destroyed&&!response.headersSent)json(response,{error:error instanceof DatabaseBackupError?error.message:'数据库快照导出失败，请重试。'},error instanceof DatabaseBackupError?error.status:500);
        } finally {response.off('close',disconnect);}
        return;
      }
      if(path==='/api/personas' || path.startsWith('/api/personas/')) {
        if(url.search)throw new Error('人设库管理不接受查询参数');
        if(request.method==='POST') {
          const match=path.match(/^\/api\/personas\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(\/delete)?$/);
          if(path!=='/api/personas'&&!match)throw new Error('人设标识或操作无效');
          const input=await body(request);
          if(match?.[2]) {
            if(Object.keys(input).length)throw new Error('删除人设不接受额外参数');
            store.deletePersona(match[1]);return json(response,{ok:true});
          }
          if(Object.keys(input).some(key=>key!=='name'&&key!=='content')||typeof input.name!=='string'||typeof input.content!=='string')
            throw new Error('人设必须包含 name 和 content 文本，不接受额外参数');
          const persona=match?store.updatePersona(match[1],input.name,input.content):store.createPersona(input.name,input.content);
          return json(response,{persona});
        }
      }
      if(path==='/api/sessions/conversations/generation'&&request.method==='POST') {
        const input=await body(request);
        if(url.search||Object.keys(input).some(key=>!['sessionKey','number','generation'].includes(key))||
          typeof input.sessionKey!=='string'||typeof input.number!=='number'||input.generation===undefined)
          throw new Error('私聊对话模型参数无效');
        return json(response,{selection:store.setConversationGeneration(input.sessionKey,input.number,input.generation)});
      }
      if(path==='/api/sessions/conversations/persona'&&request.method==='POST') {
        const input=await body(request);
        if(url.search || Object.keys(input).some(key=>!['sessionKey','number','personaId'].includes(key)) ||
          typeof input.sessionKey!=='string' || typeof input.number!=='number' || !Number.isSafeInteger(input.number) ||
          !(input.personaId===null || typeof input.personaId==='string')) throw new Error('私聊对话人设参数无效');
        return json(response,{selection:store.setConversationPersona(input.sessionKey,input.number,input.personaId)});
      }
      if(path==='/api/sessions/persona'&&request.method==='POST') {
        if(url.search)throw new Error('会话人设选择不接受查询参数');
        const input=await body(request);
        if(Object.keys(input).some(key=>key!=='sessionKey'&&key!=='personaId')||typeof input.sessionKey!=='string'||!input.sessionKey||
          !(input.personaId===null||input.personaId===''||(typeof input.personaId==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(input.personaId))))
          throw new Error('会话人设选择需要 sessionKey，以及 null、空字符串或有效 UUID 的 personaId，不接受额外参数');
        return json(response,{session:store.setSessionPersona(input.sessionKey,input.personaId)});
      }
      if(path.startsWith('/api/media-cache')) {
        if(url.search)throw new Error('图片缓存管理不接受查询参数');
        if(path==='/api/media-cache'&&request.method==='GET')return json(response,await cache.status());
        if(path==='/api/media-cache/preview'&&request.method==='POST') {
          const input=await body(request);
          if(Object.keys(input).some(key=>key!=='mode')||typeof input.mode!=='string'||!['expired','all'].includes(input.mode))throw new Error('图片清理模式无效');
          return json(response,await cache.preview(input.mode as 'expired'|'all'));
        }
        if(path==='/api/media-cache/cleanup'&&request.method==='POST') {
          const input=await body(request);
          if(Object.keys(input).some(key=>key!=='planId')||typeof input.planId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(input.planId))throw new Error('请先预览图片缓存清理范围');
          return json(response,await cache.cleanup(input.planId));
        }
      }
      const taskImage=path.match(/^\/api\/tasks\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/images\/(input|output)\/(0|[1-9]\d?)$/);
      if(taskImage && request.method==='GET') {
        if(url.search) return json(response,{error:'图片预览不接受额外参数'},400);
        const task=store.get(taskImage[1]),index=Number(taskImage[3]);
        if(task?.media_cleaned_at!=null)return json(response,{error:'该任务的图片缓存已清理，文字记录仍保留。'},410);
        const image=task&&(taskImage[2]==='input'?task.attachments:task.result_images)?.[index];
        if(!image || index>3) return json(response,{error:'没有找到该任务的图片'},404);
        try {
          const bytes=await cache.withReadLock(task!.id,async()=>{
            if(store.get(task!.id)?.media_cleaned_at!=null)throw Object.assign(new Error('图片缓存已清理'),{code:'MEDIA_CLEANED'});
            return media.readStoredImage(image);
          });
          if(!['image/png','image/jpeg','image/webp','image/gif'].includes(image.mimeType)) throw new Error('Invalid image type');
          response.writeHead(200,{'Content-Type':image.mimeType,'Content-Length':bytes.length,'Cache-Control':'no-store','Content-Disposition':'inline'});
          response.end(bytes); return;
        } catch(error) {
          if((error as {code?:string})?.code==='MEDIA_CLEANED')return json(response,{error:'该任务的图片缓存已清理，文字记录仍保留。'},410);
          return json(response,{error:'图片校验或读取失败，文件可能已被移动或修改；未显示未验证内容。'},400);
        }
      }
      if(path==='/api/qq/qr' && request.method==='GET') {
        ensureQqLoginAvailable();
        const qr=resolve('runtime/snowcat/data/cache/qrcode.png');
        if(!existsSync(qr)) return json(response,{error:'QQ 登录二维码尚未生成，请先启动 QQ 接入端。'},404);
        response.writeHead(200,{'Content-Type':'image/png','Cache-Control':'no-store'});response.end(readFileSync(qr));return;
      }
      if(path==='/api/qq/refresh' && request.method==='POST') {
        const input=await body(request);
        if(Object.keys(input).length) throw new Error('刷新二维码不接受额外参数');
        ensureQqLoginAvailable();
        if(qq.getStatus().connectionCount) throw new Error('QQ 已连接，不需要刷新登录二维码');
        if(!qqRefresh.available()) throw new Error('此部署尚未安装 SnowCat 二维码控制，请先启动本机 QQ 接入端');
        qqLoginOperation='refresh';
        cache.setQqMaintenance(true);
        try{await qqRefresh.refresh();}
        catch(error){throw new Error(error instanceof QQRefreshError ? error.message : '二维码刷新未完成，请稍后重试并检查 QQ 接入端状态。');}
        finally{cache.setQqMaintenance(false);qqLoginOperation=undefined;}
        return json(response,{ok:true});
      }
      if(path==='/api/qq/logout' && request.method==='POST') {
        const input=await body(request);
        if(Object.keys(input).length) throw new Error('退出 QQ 登录不接受额外参数');
        ensureQqLoginAvailable(); ensureDesktopAvailable();
        if(cache.running)throw new Error('图片缓存正在清理，请稍后退出 QQ');
        if(!qqLogin.available()) throw new Error('此部署尚未提供 QQ 退出登录控制');
        if(coordinator.getStatus().activeTaskId || store.blockers().length || store.next() || qq.getStatus().pendingRequests)
          throw new Error('请先处理所有排队、运行、待核对和正在发送的任务，再退出 QQ 登录');
        qqLoginOperation='logout';
        coordinator.setQqLoginMaintenance(true);
        cache.setQqMaintenance(true);
        try {
          const next={...config,enabled:false}; saveConfig(next); Object.assign(config,next);
          await qqLogin.logout();
          if(qq.getStatus().connectionCount) throw new Error('仍检测到 QQ 接入连接，请核对接入端状态');
          return json(response,{ok:true});
        } catch(error) {
          const detail=errorText(error).replace(/[。.\s]+$/u,'');
          throw new Error('退出 QQ 登录未能完成：'+detail+(config.enabled?'':'。桥接已暂停，请核对 QQ 状态后再操作'));
        } finally { coordinator.setQqLoginMaintenance(false);cache.setQqMaintenance(false); qqLoginOperation=undefined; }
      }
      if (path==='/api/tasks' && request.method==='GET') {
        const {date,page,startInclusive,endExclusive}=parseTaskHistoryQuery(url.searchParams);
        const history=store.listCreatedBetween(startInclusive,endExclusive,page,TASK_HISTORY_PAGE_SIZE);
        return json(response,{date,timeZone:TASK_HISTORY_TIME_ZONE,page,pageSize:TASK_HISTORY_PAGE_SIZE,total:history.total,totalPages:Math.max(1,Math.ceil(history.total/TASK_HISTORY_PAGE_SIZE)),tasks:taskListMetadata(history.tasks)});
      }
      if ((path==='/api/status'||path==='/api/status/summary') && request.method==='GET') {
        const recent=path==='/api/status'?{tasks:taskListMetadata(store.list())}:{};
        return json(response,{config:{enabled:config.enabled,allowedUserIds:config.allowedUserIds,adminUserIds:config.adminUserIds??[],allowedGroupIds:config.allowedGroupIds,endpoints:config.endpoints,desktop:config.desktop,persona:config.persona,groupReply:config.groupReply,groupOverrides:config.groupOverrides,generation:config.generation??{},replyOnReceipt:config.replyOnReceipt??false,typingIndicator:config.typingIndicator??true,privateDebounceMs:config.privateDebounceMs??0,mediaRetention:config.mediaRetention??defaultMediaRetention},qq:{...qq.getStatus(),logoutAvailable:qqLogin.available(),loggingOut:qqLoginOperation==='logout'},bridge:{...coordinator.getStatus(),hasUnfinishedTasks:store.hasUnfinishedTasks()},personas:store.listPersonas(),conversationGenerations:store.listConversationGenerations?.()??[],modelCatalogs:store.listModelChoices?.()??[],conversationPersonas:store.listConversationPersonas(),sessions:store.listSessions(),...recent});
      }
      if (path==='/api/sessions/conversations' && request.method==='GET') {
        privateHistories ??= coordinator.describePrivateHistories(store.listSessions()).finally(()=>{privateHistories=undefined});
        return json(response,{histories:await privateHistories});
      }
      if (path==='/api/discover' && request.method==='GET') return json(response,await desktop.discover(config.endpoints));
      if (path==='/api/generation-options' && request.method==='POST') {
        const input=await body(request);
        if(Object.keys(input).length) throw new Error('模型选项仅从配置的本机桌面窗口读取，不接受额外参数');
        ensureDesktopAvailable(); ensureGenerationIdle();
        const binding=config.desktop?{...config.desktop}:undefined,endpoints=[...config.endpoints];
        const ensureSelectionCurrent=()=>{
          ensureGenerationIdle();
          if(JSON.stringify(config.endpoints)!==JSON.stringify(endpoints)) throw new Error('CDP 地址在读取期间已改变，请重新读取模型选项');
        };
        desktopOperation=true;
        try {
          const locator=coordinator.resolveDesktopWindow?await coordinator.resolveDesktopWindow(binding):binding??await desktop.resolveWindow(endpoints);
          ensureSelectionCurrent();
          const options=await desktop.getGenerationOptions(locator);
          ensureSelectionCurrent();
          return json(response,options);
        } finally { desktopOperation=false; }
      }
      if (path==='/api/snapshot' && request.method==='GET') {
        ensureDesktopAvailable();
        if (!config.desktop) throw new Error('本地联调状态检查需要先手动选择桌面会话；QQ 桥接无需此步骤');
        const snapshot=await desktop.snapshot(config.desktop);
        return json(response,snapshot);
      }
      if (path==='/api/settings' && request.method==='POST') {
        const input=await body(request);
        const next={...config};
        if (input.allowedUserIds!==undefined) next.allowedUserIds=qqIds(input.allowedUserIds);
        if (input.adminUserIds!==undefined) next.adminUserIds=qqIds(input.adminUserIds);
        if (input.allowedGroupIds!==undefined) next.allowedGroupIds=qqIds(input.allowedGroupIds);
        if (input.persona!==undefined) next.persona=normalizePersona(input.persona);
        if (input.groupReply!==undefined) next.groupReply=normalizeGroupReply(input.groupReply);
        if (input.groupOverrides!==undefined) next.groupOverrides=normalizeGroupOverrides(input.groupOverrides);
        if (input.generation!==undefined) next.generation=normalizeGeneration(input.generation);
        if (input.replyOnReceipt!==undefined) next.replyOnReceipt=normalizeReplyOnReceipt(input.replyOnReceipt);
        if (input.typingIndicator!==undefined) next.typingIndicator=normalizeTypingIndicator(input.typingIndicator);
        if (input.privateDebounceMs!==undefined) next.privateDebounceMs=normalizePrivateDebounce(input.privateDebounceMs);
        if (input.mediaRetention!==undefined) next.mediaRetention=normalizeMediaRetention(input.mediaRetention);
        if (input.endpoints!==undefined) {
          if(!Array.isArray(input.endpoints) || input.endpoints.length>10 || input.endpoints.some(v=>typeof v!=='string')) throw new Error('CDP地址格式错误');
          next.endpoints=(input.endpoints as string[]).map(localEndpoint);
          resolveRuntimeSettings(next,process.cwd());
        }
        if(input.enabled!==undefined) {
          if(typeof input.enabled!=='boolean') throw new Error('enabled必须是boolean');
          if(input.enabled) ensureDesktopAvailable();
          next.enabled=input.enabled;
        }
        if(next.enabled) {
          if(!next.allowedUserIds.length&&!next.allowedGroupIds.length) throw new Error('启用桥接前，请先设置私聊或群白名单');
          if(!Array.isArray(next.endpoints)||!next.endpoints.length||next.endpoints.length>10||next.endpoints.some(value=>typeof value!=='string'))
            throw new Error('启用桥接前，请配置至少一个有效的本机 CDP 地址');
          next.endpoints=next.endpoints.map(localEndpoint);
        }
        const closeWindows = !!config.privateDebounceMs && (next.privateDebounceMs !== config.privateDebounceMs || (config.enabled && !next.enabled));
        saveConfig(next); Object.assign(config,next);coordinator.syncTyping?.();
        if (closeWindows) store.closePrivateWindows();
        if(input.mediaRetention!==undefined)cache.settingsChanged(); void coordinator.pump();
        return json(response,{ok:true});
      }
      if(path==='/api/bind' && request.method==='POST') {
        if(coordinator.getStatus().activeTaskId || store.blockers().length || store.next()) throw new Error('请先停止并处理所有排队、运行或待核对任务，再切换绑定');
        const input=await body(request);
        ensureDesktopAvailable();
        const endpoint=localEndpoint(String(input.endpoint));
        if(!config.endpoints.includes(endpoint) || typeof input.targetId!=='string') throw new Error('目标不在已配置CDP地址中');
        desktopOperation=true;
        try {
          const targets=await desktop.discover([endpoint]);
          if(!targets.some(t=>t.id===input.targetId)) throw new Error('目标已不存在，请重新扫描');
          const snapshot=await desktop.snapshot({endpoint,targetId:input.targetId});
          if(!snapshot.conversationKey || !snapshot.conversationTitle) throw new Error('请在 Antigravity 打开一个现有会话作为窗口和本地联调基准');
          if(snapshot.busy || snapshot.waiting || snapshot.draft) throw new Error('请等窗口空闲、处理确认并清空草稿后再选择');
          if(coordinator.getStatus().activeTaskId || store.blockers().length || store.next()) throw new Error('绑定检查期间有新任务进入，请先处理任务再重试');
          config.desktop={endpoint,targetId:snapshot.targetId,targetTitle:snapshot.targetTitle,conversationKey:snapshot.conversationKey,conversationTitle:snapshot.conversationTitle};
          config.enabled=false; saveConfig(config); return json(response,{binding:config.desktop});
        } finally { desktopOperation=false; }
      }
      if(path==='/api/unbind' && request.method==='POST') {
        await body(request);
        ensureDesktopAvailable();
        if(coordinator.getStatus().activeTaskId || store.blockers().length || store.next()) throw new Error('请先处理所有未结束任务');
        const next={...config};delete next.desktop;saveConfig(next);delete config.desktop;return json(response,{ok:true});
      }
      if(path==='/api/test' && request.method==='POST') {
        const input=await body(request); if(typeof input.prompt!=='string') throw new Error('缺少测试消息');
        ensureDesktopAvailable();
        if(!config.desktop) throw new Error('本地联调需要先手动选择桌面会话；QQ 桥接无需此步骤');
        return json(response,coordinator.local(input.prompt));
      }
      const cancel=path.match(/^\/api\/tasks\/([a-z0-9-]+)\/cancel$/);
      if(cancel && request.method==='POST') { await body(request); await coordinator.cancel(cancel[1]); return json(response,{ok:true}); }
      return json(response,{error:'Not found'},404);
    })().catch(error=>{ if(!response.headersSent) json(response,{error:errorText(error)},400); else response.end(); });
  });
}
