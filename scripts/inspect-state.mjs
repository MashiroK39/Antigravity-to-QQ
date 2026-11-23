import {readFileSync} from 'node:fs';
import {DesktopBridge} from '../dist/desktop.js';
import {readRuntimeSettings} from '../src/runtime-config.ts';
const c=JSON.parse(readFileSync(readRuntimeSettings(process.cwd()).configPath,'utf8').replace(/^\uFEFF/,''));
const d=new DesktopBridge();
try{
  const s=await d.snapshot(c.desktop);
  console.log(JSON.stringify({conversation:s.conversationTitle,busy:s.busy,waiting:s.waiting,error:s.error,draftLength:s.draft.length,messageCount:s.messages.length,last:s.messages.at(-1)},null,2));
  const r=await fetch(`http://127.0.0.1:${c.port}/api/status`,{headers:{Authorization:`Bearer ${c.adminToken}`}});
  const state=await r.json();console.log(JSON.stringify({qq:state.qq,bridge:state.bridge,tasks:state.tasks.map(t=>({id:t.id,status:t.status,result:t.result,error:t.error}))},null,2));
}finally{await d.close();}
