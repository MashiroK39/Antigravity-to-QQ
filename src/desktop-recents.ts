import type { DesktopProject } from './types.js';
import {readNativeCsrf} from './desktop-native-auth.js';

export type NativeConversation = { conversationKey: string; conversationTitle: string; project?: DesktopProject; updatedAt: number };

export function attachNumber(command: string): number | undefined {
  const match = /^\/attach\s+([1-9][0-9]*)$/.exec(command.trim());
  const number = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

/** Only top-level local conversations with a known project can be opened safely. */
export function parseNativeConversations(updates: unknown, projects: DesktopProject[]): NativeConversation[] {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) throw new Error('桌面对话列表格式不受支持。');
  const result: NativeConversation[] = [];
  for (const [id, raw] of Object.entries(updates)) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id) || !raw || typeof raw !== 'object') continue;
    const row = raw as { trajectoryType?: string; summary?: string; lastModifiedTime?: string; createdTime?: string;
      annotations?: {title?: string}; trajectoryMetadata?: {parentConversationId?: string; rootConversationId?: string; isBattleModeFork?: boolean; projectId?: string} };
    const meta = row.trajectoryMetadata;
    if (row.trajectoryType !== 'CORTEX_TRAJECTORY_TYPE_CASCADE' || meta?.parentConversationId || meta?.isBattleModeFork ||
        meta?.rootConversationId && meta.rootConversationId.toLowerCase() !== id.toLowerCase()) continue;
    const projectId = meta?.projectId;
    const project = projectId && projectId !== 'outside-of-project' ? projects.find(p => p.id === projectId) : undefined;
    if (projectId && projectId !== 'outside-of-project' && !project) continue;
    const title = typeof row.annotations?.title === 'string' && row.annotations.title.trim() ? row.annotations.title : row.summary;
    const conversationTitle = Array.from(typeof title === 'string' ? title.replace(/[\p{Cc}\u2028\u2029]+/gu,' ').trim() : '').slice(0,120).join('') || '未命名对话';
    const time = Date.parse(row.lastModifiedTime ?? row.createdTime ?? '');
    result.push({conversationKey:'id:'+id.toLowerCase(),conversationTitle,updatedAt:Number.isFinite(time)?time:0,...(project?{project}:{})});
  }
  return result.sort((a,b) => b.updatedAt-a.updatedAt || a.conversationKey.localeCompare(b.conversationKey));
}

export async function nativeSummarySnapshot(): Promise<Record<string,any>> {
  if (!document.body.classList.contains('theme-standalone') || !document.querySelector('.agy-shell') ||
      location.protocol !== 'https:' || location.hostname !== '127.0.0.1') throw new Error('当前桌面不支持原生对话列表读取。');
  const csrf = readNativeCsrf();
  if (!csrf) throw new Error('未取得桌面对话列表的本机读取凭据。');
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(),5000);
  try {
    // This is the same local initial snapshot used by the native sidebar, including collapsed projects.
    const response = await fetch('/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries',{
      method:'POST',credentials:'same-origin',signal:abort.signal,
      headers:{'Content-Type':'application/connect+json','Connect-Protocol-Version':'1','x-codeium-csrf-token':csrf},
      body:new Uint8Array([0,0,0,0,2,123,125]),
    });
    if (!response.ok || !response.body) throw new Error('无法读取桌面对话列表。');
    const reader = response.body.getReader();
    let bytes = new Uint8Array(0);
    while (true) {
      if (bytes.length >= 5) {
        const length = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(1);
        if (bytes[0] !== 0 || length > 8*1024*1024) throw new Error('桌面对话列表响应不受支持。');
        if (bytes.length >= 5+length) {
          const snapshot = JSON.parse(new TextDecoder().decode(bytes.slice(5,5+length)));
          if(!snapshot.updates||typeof snapshot.updates!=='object'||Array.isArray(snapshot.updates))throw new Error('桌面对话列表格式不受支持。');
          return snapshot.updates;
        }
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error('桌面对话列表未完整返回。');
      if (bytes.length+chunk.value.length > 8*1024*1024+5) throw new Error('桌面对话列表响应过大。');
      const next = new Uint8Array(bytes.length+chunk.value.length);
      next.set(bytes); next.set(chunk.value,bytes.length); bytes = next;
    }
  } catch (error) {
    if (abort.signal.aborted) throw new Error('读取桌面对话列表超时，请稍后重新发送 /recent。');
    throw error;
  } finally { abort.abort(); clearTimeout(timer); }
}

export function recentConversationsExpression(projects: DesktopProject[]): string {
  return `(async()=>{const __name=value=>value;const readNativeCsrf=${readNativeCsrf.toString()};return (${parseNativeConversations.toString()})(await (${nativeSummarySnapshot.toString()})(),${JSON.stringify(projects)});})()`;
}
