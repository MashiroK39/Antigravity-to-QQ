import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const GROUP_CHAT_ONLY='群聊仅支持普通聊天、理解 QQ 附图和查询公网资料；文件、命令、浏览器操作、下载、MCP、子代理和定时任务均已禁用。';
export const GROUP_APPROVAL_DISABLED='群聊不支持权限审批，/appr、/approval 和 /deny 仅可在私聊使用。';
export const GROUP_MARKER=/\[QQ_GROUP_CHAT_ONLY:([a-f0-9]{64})\]/;
export const GROUP_TOOL_DENIED='此 QQ 群聊仅允许聊天、理解已附图片和搜索、读取公网网页。禁止本机文件和目录访问、终端操作、生成文件、浏览器操作、下载、MCP、子代理及定时任务。请直接回答或改用公网查询。';
export type HookResult={decision?:'allow'|'auto_approve'|'deny';reason?:string;permissionOverrides?:string[];terminationBehavior?:'terminate';injectSteps?:unknown[]};
type Lookup=(host:string)=>Promise<Array<{address:string}>>;

/** Conservative public unicast addresses only, including normalized IPv4 and IPv6. */
export function publicAddress(address:string):boolean {
  if(isIP(address)===4){
    const [a,b]=address.split('.').map(Number);
    return !(a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===168||b===0||b===2)||a===100&&b>=64&&b<=127||a===198&&(b===18||b===19||b===51)||a===203&&b===0);
  }
  // IPv4-mapped, local, multicast, documentation, transition and reserved IPv6 are excluded.
  if(isIP(address)!==6)return false;
  const normalized=address.toLowerCase();
  return /^[23][0-9a-f]{3}:/.test(normalized)&&!/^200[12]:/.test(normalized)&&!/^2001:(?:0*:|0?db8:)/.test(normalized);
}
export async function publicWebUrl(value:unknown,resolveHost:Lookup=host=>lookup(host,{all:true,verbatim:true})):Promise<string|undefined>{
  if(typeof value!=='string'||value.length>8192||/[\u0000-\u0020\u007f]/.test(value))return;
  let url:URL;try{url=new URL(value);}catch{return;}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||(url.port&&!['80','443'].includes(url.port)))return;
  const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'').toLowerCase();
  if(!host||host==='localhost'||/\.(?:localhost|local|internal|lan|home|test|invalid)$/.test(host))return;
  if(isIP(host))return publicAddress(host)?url.href:undefined;
  if(!host.includes('.'))return;
  let timer:NodeJS.Timeout|undefined;
  try{
    const addresses=await Promise.race([resolveHost(host),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('DNS timeout')),2500);timer.unref();})]);
    return addresses.length&&addresses.every(item=>publicAddress(item.address))?url.href:undefined;
  }catch{return;}finally{clearTimeout(timer);}
}
/** Allowlist, rather than a blacklist: new tools remain unavailable in a QQ group. */
export async function groupToolDecision(tool:unknown,resolveHost?:Lookup):Promise<HookResult>{
  const call=tool as {name?:unknown;args?:Record<string,unknown>}|undefined;
  if(!call||typeof call.name!=='string'||!call.args||typeof call.args!=='object'||Array.isArray(call.args))return {decision:'deny',reason:GROUP_TOOL_DENIED};
  if(call.name==='ask_question')return {decision:'allow'};
  if(call.name==='search_web'){
    const {query,domain,...other}=call.args;
    if(typeof query==='string'&&query.trim()&&query.length<=20_000&&!Object.keys(other).length&&
      (domain===undefined||typeof domain==='string'&&await publicWebUrl('https://'+domain,resolveHost)))return {decision:'auto_approve'};
  }
  if(call.name==='read_url_content'){
    const {Url,...other}=call.args;
    if(!Object.keys(other).length){const url=await publicWebUrl(Url,resolveHost);if(url)return {decision:'auto_approve',permissionOverrides:[`read_url(${url})`]};}
  }
  return {decision:'deny',reason:GROUP_TOOL_DENIED};
}
