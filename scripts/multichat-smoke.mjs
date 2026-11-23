// Real Antigravity validation with isolated state and a local QQ simulator. Sends no QQ messages.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Coordinator } from '../dist/coordinator.js';
import { DesktopBridge } from '../dist/desktop.js';
import { Store, sessionKey } from '../dist/store.js';

import {readRuntimeSettings} from '../src/runtime-config.ts';
const original = JSON.parse(readFileSync(readRuntimeSettings(process.cwd()).configPath,'utf8').replace(/^\uFEFF/,''));
const status = await (await fetch(`http://127.0.0.1:${original.port}/api/status`, {
  headers:{Authorization:`Bearer ${original.adminToken}`},
})).json();
assert.equal(status.config.enabled,false,'Pause the real bridge before desktop smoke validation.');
assert.ok(!status.bridge.activeTaskId && !status.bridge.blockers.length,'The real bridge must be idle.');
const config = {...original,enabled:true,allowedUserIds:['999990001'],allowedGroupIds:['999990001'],
  persona:'这是本地桥接验收，不要调用工具或修改文件。不论收到什么简短问候，回复必须只包含 PERSONA_OK。',
  groupReply:{probability:0,cooldownSeconds:60},groupOverrides:{}};
const runId = new Date().toISOString().replace(/[:.]/g,'-');
const store = new Store(`data/multichat-smoke-${runId}.sqlite`);
const desktop = new DesktopBridge({timeoutMs:120_000,pollMs:750});
class LocalQQ extends EventEmitter {
  deliveries = [];
  async send(route,text) { this.deliveries.push({route,text}); return `local-simulator-${this.deliveries.length}`; }
}
const qq = new LocalQQ();
const coordinator = new Coordinator(config,store,qq,desktop);
const receipt={startedAt:new Date().toISOString(),qqTransport:'local simulator; no real QQ send',rounds:[]};
async function round(message,expected) {
  await coordinator.receive(message);
  const deadline=Date.now()+130_000;
  while (Date.now()<deadline) {
    const task=store.list().find(t=>t.dedupe_key.endsWith(':'+message.messageId));
    if(task && !['queued','running','waiting'].includes(task.status) && !coordinator.getStatus().activeTaskId) {
      receipt.rounds.push({taskId:task.id,status:task.status,result:task.result,error:task.error,route:task.route,
        session:store.getSession(sessionKey(message)),submittedPrompt:task.submitted_prompt});
      console.log(JSON.stringify({round:message.messageId,status:task.status,result:task.result}));
      assert.equal(task.status,'completed',task.error||'Desktop task failed');
      assert.equal(task.result,expected);
      return;
    }
    await delay(250);
  }
  const active=coordinator.getStatus().activeTaskId;
  if(active) await coordinator.cancel(active);
  throw new Error('Smoke round timed out. Check the desktop; no automatic retry.');
}
const privateRoute={selfId:'999990000',kind:'private',userId:'999990001',segments:[]};
const groupRoute={selfId:'999990000',kind:'group',groupId:'999990001',userId:'999990002',segments:[]};
try {
  await coordinator.receive({...groupRoute,messageId:'silent',text:'未艾特应潜水'});
  assert.equal(store.list().length,0);
  assert.equal(qq.deliveries.length,0);
  await round({...privateRoute,messageId:'private-persona',text:'你好'},'PERSONA_OK');
  config.persona='这是本地桥接验收，不要调用工具或修改文件。不论收到什么简短问候，回复必须只包含 GROUP_OK。';
  await round({...groupRoute,messageId:'group-mentioned',text:'你好',mentioned:true,senderName:'联调成员'},'GROUP_OK');
  config.persona='';
  await round({...privateRoute,messageId:'private-reuse',text:'此前的测试人设已清空。本轮请只回复 CLEARED_OK，不要调用工具。'},'CLEARED_OK');
  assert.equal(receipt.rounds[0].session.binding.conversationKey,receipt.rounds[2].session.binding.conversationKey);
  assert.notEqual(receipt.rounds[0].session.binding.conversationKey,receipt.rounds[1].session.binding.conversationKey);
  assert.equal(store.listSessions().length,2);
  receipt.result='passed';
} catch(error) { receipt.result='failed'; receipt.error=error instanceof Error?error.message:String(error); process.exitCode=1; }
finally {
  await coordinator.shutdown();await desktop.close();store.close();
  receipt.completedAt=new Date().toISOString();
  writeFileSync('data/multichat-smoke-result.json',JSON.stringify(receipt,null,2)+'\n');
  console.log(JSON.stringify({result:receipt.result,error:receipt.error,receipt:'data/multichat-smoke-result.json'}));
}
