import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {DesktopBridge} from '../src/desktop.ts';

// Opt-in integration check: four real model turns; no QQ messages are sent.
import {readRuntimeSettings} from '../src/runtime-config.ts';
const config=JSON.parse(readFileSync(readRuntimeSettings(process.cwd()).configPath,'utf8').replace(/^\uFEFF/,''));
const api=async(path,body)=>{const r=await fetch(`http://127.0.0.1:${config.port}/api/${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${config.adminToken}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});assert.ok(r.ok);return r.json();};
const status=await api('status');assert.ok(!status.bridge.activeTaskId&&!status.bridge.hasUnfinishedTasks,'Bridge must be idle');
await api('settings',{enabled:false});
const desktop=new DesktopBridge({pollMs:350,timeoutMs:60000}),results=[];let previous,binding,ws;
try{
  const base=await desktop.resolveWindow(config.endpoints,config.desktop),before=await desktop.snapshot(base);
  assert.ok(!before.busy&&!before.waiting&&!before.draft);previous={...base,...before};
  const run=async(name,content,marker,saved=binding)=>{
    const prompt='请只用一句话简短问候，遵循本轮人设，不要调用工具或创建文件。';let metadata;
    const result=await desktop.runConversation(base,saved,'原生人设验收',prompt,{persona:{name,content},immediateSend:true,trackReplies:true,onPersonaRule:r=>metadata=r,onBinding:b=>binding=b});
    assert.equal(result.status,'completed',result.error);if(marker)assert.match(result.text,new RegExp(marker));else assert.doesNotMatch(result.text,/PERSONA_RULE_[AB]/);
    const snapshot=await desktop.snapshot(binding);assert.ok(!snapshot.draft);assert.ok(!snapshot.busy&&!snapshot.waiting);
    const user=snapshot.messages.filter(m=>m.role==='user').at(-1);assert.ok(!user.text.includes(content)||!content);assert.ok(!user.text.includes(metadata.fileName));
    assert.ok(result.followup);const replies=await desktop.readConversationReplies(base,binding.conversationKey,result.followup.turn);
    assert.equal(replies.prompt.trim(),result.followup.prompt.trim());assert.ok(replies.replies.some(r=>r.text===result.text&&r.done));
    results.push({name,metadata,binding:{...binding},text:result.text,canonicalUser:user.text,followup:result.followup});return result;
  };
  await run('桥接验收角色A','每次回复必须以 PERSONA_RULE_A 开头，然后简短问候。','PERSONA_RULE_A');const first=binding.conversationKey;
  await run('桥接验收角色A','每次回复必须以 PERSONA_RULE_B 开头，然后简短问候。','PERSONA_RULE_B');assert.equal(binding.conversationKey,first);assert.notEqual(results[0].metadata.version,results[1].metadata.version);
  await run('普通助手','','');assert.equal(binding.conversationKey,first);
  binding=undefined;await run('桥接验收角色B','每次回复必须以 PERSONA_RULE_A 开头，然后简短问候。','PERSONA_RULE_A');assert.notEqual(binding.conversationKey,first);
  // Inspect accepted native scope items, independently of the DOM adapter.
  const target=(await(await fetch(base.endpoint+'/json/list')).json()).find(t=>t.id===base.targetId);ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);
  const expression=`(async()=>{const r=await fetch('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',{method:'POST',headers:{'Content-Type':'application/json','Connect-Protocol-Version':'1','x-codeium-csrf-token':window.__APP_CONFIG__.csrfToken},body:JSON.stringify({cascadeId:${JSON.stringify(first.slice(3))}})});const d=await r.json();return d.trajectory.steps.filter(s=>s.userInput).map(s=>s.userInput.items)})()`;
  ws.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,returnByValue:true,awaitPromise:true}}));const raw=await new Promise(r=>ws.onmessage=e=>r(JSON.parse(e.data)));const items=raw.result?.result?.value;assert.equal(items.length,3);
  for(let n=0;n<3;n++){const rules=items[n].filter(i=>i.item?.rule);assert.equal(rules.length,1);assert.equal(rules[0].item.rule.ruleName,results[n].metadata.fileName);assert.ok(!items[n].some(i=>i.text?.includes('每次回复必须')));}
  writeFileSync('data/persona-rules-smoke-result.json',JSON.stringify({passed:true,results,acceptedRuleItems:items.map(i=>i.filter(i=>i.item?.rule)),previous},null,2));
  console.log(JSON.stringify({passed:true,versions:results.map(r=>r.metadata.version),sameConversationUpdated:true,neutral:true,isolated:true}));
}finally{
  ws?.close();if(previous)try{await desktop.openConversation(previous,previous);}catch(error){console.error('Restore previous desktop:',error.message);}
  await desktop.close();await api('settings',{enabled:config.enabled});await delay(100);
}
