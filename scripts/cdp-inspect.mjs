// Local diagnostic helper for the desktop adapter; never used to send messages.
import WebSocket from 'ws';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {readRuntimeSettings} from '../src/runtime-config.ts';
const endpoint=process.argv[2] || readRuntimeSettings(fileURLToPath(new URL('..',import.meta.url))).endpoints[0];
if(!endpoint)throw Error('No configured Antigravity endpoint.');
const targets=await (await fetch(endpoint+'/json/list')).json();
const target=targets.find(t=>t.type==='page' && /127\.0\.0\.1|antigravity|workbench/.test(t.url));
if(!target) throw Error('No app target');
const ws=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r,j)=>{ws.once('open',r);ws.once('error',j)});
const expression=process.argv[3] || `JSON.stringify({url:location.href,title:document.title,editors:[...document.querySelectorAll('[contenteditable],textarea')].map(x=>x.outerHTML),headings:[...document.querySelectorAll('h1,h2,h3,[role=heading]')].map(x=>({html:x.outerHTML,parent:x.parentElement?.outerHTML.slice(0,12000)})),buttons:[...document.querySelectorAll('button')].map(x=>({text:x.innerText,aria:x.getAttribute('aria-label'),title:x.title,disabled:x.disabled})),log:document.querySelector('[role=log]')?.outerHTML},null,2)`;
const result=await new Promise((r,j)=>{const t=setTimeout(()=>j(Error('timeout')),10000);ws.on('message',m=>{const v=JSON.parse(m);if(v.id===1){clearTimeout(t);r(v)}});ws.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,returnByValue:true}}))});
ws.close();
if(result.result?.exceptionDetails || result.error) throw Error(JSON.stringify(result));
const value=result.result?.result?.value;
if(value===undefined) throw Error('CDP expression did not return a serializable value.');
if(process.argv[4]){writeFileSync(process.argv[4],typeof value==='string'?value:JSON.stringify(value,null,2));console.log('Saved local DOM inspection:',process.argv[4]);}
else console.log(value);
