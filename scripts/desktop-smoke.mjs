// Opt-in live smoke test: sends two harmless text prompts into the selected real desktop conversation.
import {readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {readRuntimeSettings} from '../src/runtime-config.ts';
const config=JSON.parse(readFileSync(readRuntimeSettings(process.cwd()).configPath,'utf8').replace(/^\uFEFF/,''));
const base=`http://127.0.0.1:${config.port}/api/`;
async function api(path,body){const response=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${config.adminToken}`,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const value=await response.json();if(!response.ok)throw Error(value.error);return value;}
const targets=await api('discover');
const wanted=process.argv[2];
if(!wanted)throw Error('Supply the exact observed CDP target ID.');
const target=targets.find(t=>t.id===wanted);if(!target)throw Error('Exact target not found.');
await api('bind',{endpoint:target.endpoint,targetId:target.id});
await api('settings',{enabled:true});
const marker='BRIDGE_OK_'+Date.now().toString(36).toUpperCase();
const prompts=[`这是 QQ 桥接联调。本轮请仅回复 ${marker}，不要调用工具，也不要修改任何文件。`,`继续刚才的联调：请仅重复上一轮你回复的那个以 BRIDGE_OK_ 开头的标记，不要调用工具。`];
const receipts=[];
for(const prompt of prompts){
  const task=await api('test',{prompt});console.log('Submitted live desktop test',task.id);
  const deadline=Date.now()+180000;
  while(Date.now()<deadline){await delay(1000);const status=await api('status');const current=status.tasks.find(t=>t.id===task.id);
    if(current && !['queued','running','waiting'].includes(current.status)){
      receipts.push({id:task.id,status:current.status,result:current.result,error:current.error,expected:marker});
      writeFileSync('data/desktop-smoke-result.json',JSON.stringify(receipts,null,2));
      console.log(JSON.stringify(receipts.at(-1)));
      if(current.status!=='completed' || current.result?.trim()!==marker)throw Error('Live desktop check failed');
      break;
    }
  }
  if(receipts.length!==prompts.indexOf(prompt)+1)throw Error('Live desktop test timed out; inspect the task, do not resend blindly.');
}
console.log('Two-turn live desktop continuity passed.');
