// Restore a known existing conversation after an App restart. Never creates a chat or sends a message.
import WebSocket from 'ws';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {readRuntimeSettings} from '../src/runtime-config.ts';
const id=process.argv[2];
if(!/^[a-f0-9-]{36}$/.test(id||''))throw Error('Supply the exact existing conversation UUID.');
const endpoint=readRuntimeSettings(fileURLToPath(new URL('..',import.meta.url))).endpoints[0];
if(!endpoint)throw Error('No configured Antigravity endpoint.');
let target;
for(let i=0;i<30;i++){const targets=await(await fetch(endpoint+'/json/list')).json();const candidates=targets.filter(t=>t.type==='page'&&/^https?:\/\/127\.0\.0\.1:\d+\//.test(t.url));if(candidates.length===1){target=candidates[0];break}await delay(500)}
if(!target)throw Error('A unique local App target is required.');
const ws=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r,j)=>{ws.once('open',r);ws.once('error',j)});
let seq=0;const pending=new Map();
ws.on('message',raw=>{const m=JSON.parse(raw);const item=pending.get(m.id);if(item){pending.delete(m.id);clearTimeout(item.timer);m.error?item.reject(Error(m.error.message)):item.resolve(m.result)}});
function call(method,params){return new Promise((resolve,reject)=>{const n=++seq;pending.set(n,{resolve,reject,timer:setTimeout(()=>{pending.delete(n);reject(Error('CDP timeout'))},8000)});ws.send(JSON.stringify({id:n,method,params}))})}
async function evaluate(expression){const r=await call('Runtime.evaluate',{expression,returnByValue:true,userGesture:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value}
try{
  let loaded=false;for(let i=0;i<60;i++){loaded=await evaluate(`!!document.querySelector('[aria-label="Sidebar"]')`);if(loaded)break;await delay(500)}
  if(!loaded)throw Error('App sidebar did not load.');
  const result=await evaluate(`(()=>{
    const id=${JSON.stringify(id)};
    if(location.pathname==='/c/'+id)return 'already selected';
    if([...document.querySelectorAll('[contenteditable="true"],textarea')].some(n=>(n.innerText||n.value||'').trim()))throw Error('A local draft exists; refusing navigation.');
    if(document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"],[data-testid="approval-dialog"]'))throw Error('App is busy; refusing navigation.');
    const links=[...document.querySelectorAll('[aria-label="Sidebar"] a[href]')].filter(a=>a.getAttribute('href').split('?')[0]==='/c/'+id);
    if(links.length!==1)throw Error('Exact conversation not uniquely present in sidebar.');
    links[0].click();return 'selected existing conversation';
  })()`);
  for(let i=0;i<60;i++){if(await evaluate(`location.pathname===${JSON.stringify('/c/'+id)} && !!document.querySelector('[data-testid="conversation-view"][data-cascade-id="${id}"]')`)){console.log(JSON.stringify({result,targetId:target.id,conversationId:id}));process.exitCode=0;break}if(i===59)throw Error('Conversation did not finish opening.');await delay(500)}
}finally{ws.close();}
