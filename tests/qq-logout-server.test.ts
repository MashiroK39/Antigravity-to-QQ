import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';

const prefix='agy-qq-logout-test-';
const temporaryData=mkdtempSync(join(tmpdir(),prefix));
const previousDataDir=process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR=temporaryData;
const {managementServer}=await import('../src/server.js');
const {QQRefreshError}=await import('../src/qq-refresh.js');
const {configPath}=await import('../src/config.js');
assert.equal(configPath,resolve(temporaryData,'config.json'));
after(()=>{
  if(previousDataDir===undefined)delete process.env.AGY_QQ_DATA_DIR;else process.env.AGY_QQ_DATA_DIR=previousDataDir;
  assert.equal(dirname(resolve(temporaryData)),resolve(tmpdir()));
  assert.ok(basename(temporaryData).startsWith(prefix));
  rmSync(temporaryData,{recursive:true,force:true});
});

function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done});return {promise,resolve};}
async function until(predicate:()=>boolean){
  const deadline=Date.now()+2000;
  while(!predicate()){assert.ok(Date.now()<deadline,'Timed out waiting for mocked logout');await delay(2);}
}
async function fixture(){
  const config:Config={port:0,onebotPort:18301,adminToken:'a'.repeat(64),onebotToken:'b'.repeat(64),allowedUserIds:['12345'],allowedGroupIds:[],enabled:true,endpoints:['http://127.0.0.1:9222'],timeoutMs:10000,replyOnReceipt:false,
    desktop:{endpoint:'http://127.0.0.1:9222',targetId:'bound',targetTitle:'Desktop',conversationKey:'id:local',conversationTitle:'Local'}};
  const state={activeTaskId:undefined as string|undefined,blocked:false,queued:false,pendingRequests:0,connectionCount:1,available:true,calls:0,fail:false,keepConnection:false,maintenance:false,
    refreshAvailable:true,refreshCalls:0,refreshFailure:undefined as Error|undefined};
  let gate:ReturnType<typeof deferred>|undefined;
  let refreshGate:ReturnType<typeof deferred>|undefined;
  const fake={config,store:{list:()=>[],listSessions:()=>[],listConversationPersonas:()=>[],listPersonas:()=>[],blockers:()=>state.blocked?[{}]:[],next:()=>state.queued?{}:undefined,hasUnfinishedTasks:()=>state.blocked||state.queued||!!state.activeTaskId||!!state.pendingRequests},
    qq:{getStatus:()=>({connectionCount:state.connectionCount,pendingRequests:state.pendingRequests})},desktop:{},
    getStatus:()=>({activeTaskId:state.activeTaskId,blockers:state.blocked?['blocked']:[]}),setQqLoginMaintenance:(active:boolean)=>{state.maintenance=active},pump:async()=>{}} as unknown as Coordinator;
  const control={available:()=>state.available,logout:async()=>{
    state.calls++;assert.equal(state.maintenance,true);assert.equal(config.enabled,false);assert.equal(JSON.parse(readFileSync(configPath,'utf8')).enabled,false);
    if(gate)await gate.promise;
    if(state.fail)throw new Error('mock logout failed');
    if(!state.keepConnection)state.connectionCount=0;
  }};
  const refresher={available:()=>state.refreshAvailable,refresh:async()=>{
    state.refreshCalls++;if(refreshGate)await refreshGate.promise;if(state.refreshFailure)throw state.refreshFailure;
  }};
  const server=managementServer(config,fake,control,refresher);server.listen(0,'127.0.0.1');await once(server,'listening');
  config.port=(server.address() as {port:number}).port;
  const base=`http://127.0.0.1:${config.port}`,headers={Authorization:`Bearer ${config.adminToken}`,'Content-Type':'application/json'};
  return {config,state,base,headers,gate(){gate=deferred();return gate},refreshGate(){refreshGate=deferred();return refreshGate},
    post:(path:string,body:unknown={})=>fetch(base+'/api/'+path,{method:'POST',headers,body:JSON.stringify(body)}),
    status:async()=>await (await fetch(base+'/api/status',{headers})).json() as any,
    async close(){gate?.resolve();refreshGate?.resolve();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));},
  };
}

test('QQ logout requires authenticated same-origin POST and refuses unfinished work or unsupported deployments',async t=>{
  const f=await fixture();t.after(()=>f.close());
  assert.equal((await fetch(f.base+'/api/qq/logout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,401);
  assert.equal((await fetch(f.base+'/api/qq/logout',{method:'POST',headers:{...f.headers,Origin:'https://attacker.invalid'},body:'{}'})).status,403);
  assert.equal((await fetch(f.base+'/api/qq/logout',{headers:f.headers})).status,404);
  assert.equal((await f.post('qq/logout',{command:'other process'})).status,400);
  f.state.available=false;assert.equal((await f.status()).qq.logoutAvailable,false);
  assert.equal((await f.post('qq/logout')).status,400);f.state.available=true;
  f.state.activeTaskId='active';assert.equal((await f.post('qq/logout')).status,400);f.state.activeTaskId=undefined;
  f.state.blocked=true;assert.equal((await f.post('qq/logout')).status,400);f.state.blocked=false;
  f.state.queued=true;assert.equal((await f.post('qq/logout')).status,400);f.state.queued=false;
  f.state.pendingRequests=1;assert.equal((await f.post('qq/logout')).status,400);f.state.pendingRequests=0;
  assert.equal(f.state.calls,0);assert.equal(f.config.enabled,true,'Rejected logout must not pause a running bridge');
});

test('QQ logout pauses durably, prevents competing actions, and only reports success after logout finishes',async t=>{
  const f=await fixture();t.after(()=>f.close());
  const gate=f.gate(),request=f.post('qq/logout');
  await until(()=>f.state.calls===1);
  let status=await f.status();assert.equal(status.config.enabled,false);assert.equal(status.qq.loggingOut,true);assert.equal(status.qq.logoutAvailable,true);
  for(const [path,input] of [
    ['qq/logout',{}],['qq/refresh',{}],['settings',{enabled:true}],['generation-options',{}],
    ['bind',{endpoint:'http://127.0.0.1:9222',targetId:'bound'}],['unbind',{}],['test',{prompt:'not submitted'}],
  ] as const)assert.equal((await f.post(path,input)).status,400,path);
  assert.equal((await fetch(f.base+'/api/qq/qr',{headers:f.headers})).status,400);
  assert.equal((await f.post('settings',{persona:'kept'})).status,200);
  assert.equal(f.config.enabled,false);
  gate.resolve();const response=await request;assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true});
  status=await f.status();assert.equal(status.qq.loggingOut,false);assert.equal(status.qq.connectionCount,0);
  assert.equal(f.state.maintenance,false);
  assert.equal(status.config.enabled,false);assert.equal(status.config.replyOnReceipt,false);assert.equal(status.config.persona,'kept');
  assert.equal((await f.post('settings',{enabled:true})).status,200,'Operation lock must be released');
});

test('failed or unconfirmed QQ logout leaves the bridge paused and releases the operation lock for recovery',async t=>{
  const f=await fixture();t.after(()=>f.close());
  f.state.fail=true;
  let response=await f.post('qq/logout');assert.equal(response.status,400);assert.match((await response.json() as any).error,/mock logout failed.*桥接已暂停/);
  assert.equal(f.config.enabled,false);assert.equal((await f.status()).qq.loggingOut,false);assert.equal(f.state.maintenance,false);
  f.state.fail=false;f.state.keepConnection=true;
  response=await f.post('qq/logout');assert.equal(response.status,400);assert.match((await response.json() as any).error,/仍检测到 QQ 接入连接/);
  f.state.keepConnection=false;
  assert.equal((await f.post('qq/logout')).status,200);assert.equal(f.state.calls,3);
});

test('QR refresh requires authenticated same-origin empty POST and a disconnected supported adapter',async t=>{
  const f=await fixture();t.after(()=>f.close());
  assert.equal((await fetch(f.base+'/api/qq/refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,401);
  assert.equal((await fetch(f.base+'/api/qq/refresh',{method:'POST',headers:{...f.headers,Origin:'https://attacker.invalid'},body:'{}'})).status,403);
  assert.equal((await f.post('qq/refresh',{command:'anything'})).status,400);
  assert.equal((await f.post('qq/refresh')).status,400);
  f.state.connectionCount=0;f.state.refreshAvailable=false;
  assert.equal((await f.post('qq/refresh')).status,400);assert.equal(f.state.refreshCalls,0);
});

test('QR refresh waits for verified completion, excludes competing login actions and never invokes logout',async t=>{
  const f=await fixture();t.after(()=>f.close());f.state.connectionCount=0;
  const gate=f.refreshGate(),request=f.post('qq/refresh');
  await until(()=>f.state.refreshCalls===1);
  assert.equal((await f.post('qq/refresh')).status,400);
  assert.equal((await f.post('qq/logout')).status,400);
  assert.equal((await fetch(f.base+'/api/qq/qr',{headers:f.headers})).status,400);
  assert.equal(f.state.calls,0);assert.equal(f.config.enabled,true);
  gate.resolve();const response=await request;
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true});
  assert.equal((await f.post('qq/refresh')).status,200);
});

test('QR refresh exposes only typed safe errors, hides subprocess details, and releases its lock after failure',async t=>{
  const f=await fixture();t.after(()=>f.close());f.state.connectionCount=0;
  f.state.refreshFailure=new Error('Command failed: secret-credential E:\\private\\tool.js node:internal stack');
  let response=await f.post('qq/refresh');assert.equal(response.status,400);
  let message=(await response.json() as {error:string}).error;
  assert.equal(message,'二维码刷新未完成，请稍后重试并检查 QQ 接入端状态。');
  f.state.refreshFailure=new QQRefreshError('QQ 接入端管理服务未启动，无法刷新二维码。');
  response=await f.post('qq/refresh');assert.equal(response.status,400);
  message=(await response.json() as {error:string}).error;assert.match(message,/管理服务未启动/);
  f.state.refreshFailure=undefined;assert.equal((await f.post('qq/refresh')).status,200);
  assert.equal(f.state.calls,0);
});
