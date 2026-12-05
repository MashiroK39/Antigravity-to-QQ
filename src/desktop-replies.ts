import { replySpans } from './reply-math.js';
import {readNativeCsrf} from './desktop-native-auth.js';
import { expandReplyDisclosures } from './reply-disclosures.js';
import { isDeepStrictEqual } from 'node:util';
import type { ReplyTable } from './reply-table.js';

/** Only public reply text is returned from the App's local read API. The CSRF
 * credential and private thinking/tool fields stay inside the desktop page. */
export type ConversationReplies = {
  turn:number;
  prompt: string;
  ended: boolean;
  replies: Array<{id:string;text:string;done:boolean}>;
};

function sameTable(a: ReplyTable, b: ReplyTable): boolean {
  if (a.rows.length !== b.rows.length || a.rows[0].length !== b.rows[0].length) return false;
  if ((a.headerRows ?? 1)!==(b.headerRows ?? 1) || !isDeepStrictEqual(a.merges ?? [],b.merges ?? [])) return false;
  return a.rows.every((row,i) => {
    const other = b.rows[i];
    for (let col=0;col<Math.max(row.length,other.length);col++) {
      if (!isDeepStrictEqual(row[col] ?? [],other[col] ?? [])) return false;
    }
    return true;
  });
}

/** Use raw Markdown only when the desktop and the trajectory agree on the completed turn. */
export function structuredReplySource(raw: ConversationReplies, turn: number, prompt: string, count: number, rendered: string, fallback = rendered, mermaidPreviews:readonly string[] = []): string {
  const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (raw.turn !== turn || normalize(raw.prompt) !== normalize(prompt) ||
      raw.replies.length !== count || !raw.replies.every(reply => reply.done)) return fallback;
  const source = raw.replies.map(reply => reply.text).join('\n\n');
  const spans = replySpans(expandReplyDisclosures(source));
  // A rendered-only SVG has labels but no source. Its verified position in the
  // public turn must correspond to a Mermaid block in the completed trajectory.
  const previews:{start:number;end:number;preview:true}[] = [];
  let from=0;
  for (const caption of mermaidPreviews) {
    const start=rendered.indexOf(caption,from);
    if (start<0) return fallback;
    from=start+caption.length;
    previews.push({start,end:from,preview:true});
  }
  const visible=[...replySpans(rendered,true).filter(s=>!previews.some(p=>p.start<=s.start && s.end<=p.end)),...previews].sort((a,b)=>a.start-b.start);
  if (spans.filter(s=>'table' in s).length !== visible.filter(s=>'table' in s).length) return fallback;
  if (!spans.length || (visible.length && (spans.length !== visible.length ||
      visible.some((span, i) => {
        const other = spans[i];
        if ('preview' in span) return !('code' in other) || other.language.toLowerCase() !== 'mermaid';
        if ('tex' in span) return !('tex' in other) || normalize(span.tex) !== normalize(other.tex);
        if ('table' in span) return !('table' in other) || !sameTable(span.table,other.table);
        return !('code' in other) || span.code.replace(/\r\n/g,'\n') !== other.code.replace(/\r\n/g,'\n');
      })))) return fallback;
  return source;
}

async function readReplies(conversation: string, turn: number|string): Promise<ConversationReplies> {
  if (!document.body.classList.contains('theme-standalone') || !document.querySelector('.agy-shell') ||
      location.protocol !== 'https:' || location.hostname !== '127.0.0.1') throw new Error('当前桌面不支持后续回复读取。');
  const csrf = readNativeCsrf();
  if (!csrf) throw new Error('未取得桌面的本机读取凭据。');
  const abort = new AbortController();
  const timer = setTimeout(()=>abort.abort(),6500);
  type Step = {type?:string;status?:string;userInput?:{userResponse?:string;items?:Array<{text?:string;item?:{slashCommand?:{info?:{name?:string}}}}>};plannerResponse?:{response?:string;modifiedResponse?:string;messageId?:string};taskDetails?:{id?:string};systemMessage?:{eventType?:string;agentMessage?:{sender?:string}}};
  const request = async (method:string,body:unknown) => {
    const result = await fetch('/exa.language_server_pb.LanguageServerService/'+method,{
      method:'POST',credentials:'same-origin',signal:abort.signal,
      headers:{'Content-Type':'application/json','Connect-Protocol-Version':'1','x-codeium-csrf-token':csrf},body:JSON.stringify(body),
    });
    if (!result.ok) throw new Error(`桌面回复读取失败（HTTP ${result.status}）。`);
    return result.json();
  };
  try {
    const result = await request('GetCascadeTrajectory',{cascadeId:conversation});
    if (result.trajectory?.cascadeId !== conversation || !Array.isArray(result.trajectory.steps)) throw new Error('桌面回复会话标识不一致。');
    const steps:Step[] = result.trajectory.steps;
    const total = Number(result.numTotalSteps??steps.length);
    if (!Number.isSafeInteger(total) || total<steps.length) throw new Error('桌面回复轮次信息无效。');
    while (steps.length<total) {
      const page = await request('GetCascadeTrajectorySteps',{cascadeId:conversation,stepOffset:steps.length});
      if (!Array.isArray(page.steps) || !page.steps.length) throw new Error('桌面回复历史尚未读取完整。');
      steps.push(...page.steps);
    }
    const userPrompt=(user:NonNullable<Step['userInput']>) => user.items?.map(item=>typeof item.text === 'string' ? item.text : item.item?.slashCommand?.info?.name ? '/'+item.item.slashCommand.info.name : '').join('') || user.userResponse || '';
    const normalized=(text:string)=>text.replace(/\s+/g,' ').trim();
    let target=typeof turn==='number'?turn:-1;
    if(typeof turn==='string') {
      const matches=steps.filter(step=>step.type==='CORTEX_STEP_TYPE_USER_INPUT'&&step.userInput).flatMap((step,index)=>normalized(userPrompt(step.userInput!))===normalized(turn)?[index]:[]);
      if(matches.length!==1)throw new Error('无法唯一确认旧定时任务的原消息。');
      target=matches[0];
    }
    let current = -1;
    let prompt: string | undefined;
    const replies:ConversationReplies['replies'] = [];
    let ended=false;
    let scoped=false;
    const tasks=new Set<string>();
    for (let i=0;i<steps.length;i++) {
      const step = steps[i];
      if (step.type === 'CORTEX_STEP_TYPE_USER_INPUT' && step.userInput) {
        current++;
        if (current>target) ended=true;
        scoped=current===target;
        if (current === target) prompt=userPrompt(step.userInput);
      }
      if(step.systemMessage?.eventType==='task_notification') scoped=tasks.has(step.systemMessage.agentMessage?.sender??'');
      if(scoped && step.taskDetails?.id)tasks.add(step.taskDetails.id);
      if (!scoped || step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' || !step.plannerResponse) continue;
      const reply = step.plannerResponse;
      const text = reply.modifiedResponse || reply.response;
      if (typeof text === 'string' && text.trim()) replies.push({id:`${i}:${reply.messageId??''}`,text:text.trim(),done:step.status === 'CORTEX_STEP_STATUS_DONE'});
    }
    if (prompt === undefined) throw new Error('原消息轮次已不存在，后续回复未发送。');
    return {turn:target,prompt,replies,ended:ended&&tasks.size===0};
  } finally {clearTimeout(timer);}
}

export function conversationRepliesExpression(conversationKey:string,turn:number|string): string {
  if (!/^id:[a-f0-9-]{36}$/i.test(conversationKey) || (typeof turn==='string' ? !turn.trim()||turn.length>20000 : !Number.isSafeInteger(turn)||turn<0)) throw new Error('后续回复定位无效');
  return `(() => { const __name = value => value; const readNativeCsrf=${readNativeCsrf.toString()}; return (${readReplies.toString()})(${JSON.stringify(conversationKey.slice(3))},${JSON.stringify(turn)}); })()`;
}
