import {dashboardHtml} from './dashboard-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { Store } from '../src/store.js';
import { managementServer } from '../src/server.js';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';
import { taskHistoryFixture } from './task-history-fixture.js';

async function fixture(t:any){
  const config:Config={port:0,onebotPort:18301,adminToken:'admin-access-fixture',onebotToken:'onebot-access-fixture',allowedUserIds:[],allowedGroupIds:[],enabled:false,endpoints:[],timeoutMs:10000};
  const store=new Store(':memory:');
  const coordinator={config,store,qq:{getStatus:()=>({connectionCount:1,pendingRequests:0})},desktop:{},getStatus:()=>({blockers:[]})} as unknown as Coordinator;
  const server=managementServer(config,coordinator,{available:()=>false,logout:async()=>{}});
  server.listen(0,'127.0.0.1');await once(server,'listening');config.port=(server.address() as {port:number}).port;
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));store.close();});
  const base=`http://127.0.0.1:${config.port}`,root=await fetch(base);
  const cookie=root.headers.get('set-cookie')!.split(';')[0];
  const headers={Cookie:cookie,'Sec-Fetch-Site':'same-origin',Origin:base};
  return {base,config,store,root,cookie,headers,status:(headers:Record<string,string>={})=>fetch(base+'/api/status',{headers})};
}

test('a direct dashboard visit establishes a host-only HttpOnly browser session without exposing API credentials',async t=>{
  const f=await fixture(t),setCookie=f.root.headers.get('set-cookie')!;
  assert.equal(f.root.status,200);assert.match(setCookie,new RegExp(`^agyQQSession_${f.config.port}=[a-f0-9]{64};`));
  assert.match(setCookie,/; HttpOnly;/);assert.match(setCookie,/; SameSite=Strict;/);assert.match(setCookie,/; Path=\/$/);assert.doesNotMatch(setCookie,/Domain=/i);
  assert.equal(f.root.headers.get('cache-control'),'no-store');
  const html=await f.root.text();assert.ok(!html.includes(f.config.adminToken));assert.ok(!html.includes(f.config.onebotToken));assert.ok(!html.includes(f.cookie));
  const status=await f.status(f.headers);assert.equal(status.status,200);
  const text=await status.text();assert.ok(!text.includes(f.config.adminToken));assert.ok(!text.includes(f.config.onebotToken));assert.ok(!text.includes(f.cookie));
  const created=await fetch(f.base+'/api/personas',{method:'POST',headers:{...f.headers,'Content-Type':'application/json'},body:JSON.stringify({name:'Browser persona',content:'Test persona'})});
  assert.equal(created.status,200);assert.equal(f.store.listPersonas().length,1);
  assert.equal((await f.status({...f.headers,Authorization:'Bearer obsolete-tab-token'})).status,200,'A stale legacy tab token must not override a valid browser session');
  assert.equal((await f.status({Authorization:'Bearer '+f.config.adminToken})).status,200,'Direct scripts retain Bearer authentication');
});

test('browser sessions reject cross-site and other localhost ports, absent metadata, forged cookies and foreign Origins',async t=>{
  const f=await fixture(t);
  assert.equal((await f.status()).status,401);
  assert.equal((await f.status({...f.headers,Cookie:f.cookie+'bad'})).status,401);
  for(const site of ['cross-site','same-site','none','']) {
    const headers:Record<string,string>={...f.headers};
    if(site)headers['Sec-Fetch-Site']=site;else delete headers['Sec-Fetch-Site'];
    assert.equal((await f.status(headers)).status,403);
    const write=await fetch(f.base+'/api/personas',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({name:'Blocked',content:'Must not be saved'})});
    assert.equal(write.status,403);
  }
  for(const Origin of ['https://attacker.invalid','http://127.0.0.1:1','null'])assert.equal((await f.status({...f.headers,Origin})).status,403);
  assert.equal(f.store.listPersonas().length,0);
  assert.equal((await f.status({...f.headers,Cookie:'other=value; '+f.cookie+'; extra=value'})).status,200);
});

test('browser credentials are independent for each service instance and do not survive replacement by another instance',async t=>{
  const first=await fixture(t),second=await fixture(t);
  assert.notEqual(first.cookie.split('=')[1],second.cookie.split('=')[1]);
  assert.equal((await second.status({...second.headers,Cookie:first.cookie})).status,401);
  const copied=second.cookie.split('=')[0]+'='+first.cookie.split('=')[1];
  assert.equal((await second.status({...second.headers,Cookie:copied})).status,401);
  assert.equal((await second.status(second.headers)).status,200);
});

test('invalid Host or Origin cannot establish a dashboard session or access an existing session',async t=>{
  const f=await fixture(t);
  for(const path of ['/','/api/status']) {
    const response=await new Promise<{status:number|undefined;cookie:unknown}>((done,fail)=>{
      const request=httpRequest(f.base+path,{headers:{...f.headers,Host:'attacker.invalid'}},response=>{response.resume();done({status:response.statusCode,cookie:response.headers['set-cookie']});});request.on('error',fail);request.end();
    });assert.equal(response.status,403);assert.equal(response.cookie,undefined);
  }
  const foreign=await fetch(f.base,{headers:{Origin:'https://attacker.invalid'}});assert.equal(foreign.status,403);assert.equal(foreign.headers.get('set-cookie'),null);
});

for(const blockedStorage of [false,true])test(`a bare dashboard URL loads and saves without a launch token${blockedStorage?' even when sessionStorage is blocked':''}`,async()=>{
  const state={config:{enabled:false,allowedUserIds:[],allowedGroupIds:[],endpoints:[],replyOnReceipt:false},qq:{connectionCount:1},bridge:{blockers:[],hasUnfinishedTasks:false},sessions:[],tasks:[],personas:[]};
  const errors:string[]=[],saves:unknown[]=[],requests:string[]=[];
  const dom=new JSDOM(dashboardHtml(),{url:'http://127.0.0.1:18300/',runScripts:'dangerously',beforeParse(window){
    window.addEventListener('error',event=>{errors.push(event.message);event.preventDefault();});
    if(blockedStorage)Object.defineProperty(window,'sessionStorage',{get(){throw Error('Storage is blocked');}});
    (window as any).fetch=async(url:string,options:RequestInit={})=>{
      assert.equal(new Headers(options.headers).get('Authorization'),null);requests.push(url);
      let value:unknown;
      if(url==='/api/status/summary')value=state;
      else if(url.startsWith('/api/tasks?'))value=taskHistoryFixture(url,[]);
      else if(url==='/api/settings'){const input=JSON.parse(options.body as string);saves.push(input);Object.assign(state.config,input);value={ok:true};}
      else value={bytes:0,fileCount:0,taskCount:0,protectedTaskCount:0,unmanagedDirectories:0,skippedDirectories:0,running:false};
      return {ok:true,json:async()=>structuredClone(value)};
    };
  }});
  const until=async(check:()=>boolean)=>{const end=Date.now()+2000;while(!check()){if(Date.now()>end)assert.fail('Bare dashboard did not become ready');await delay(3);}};
  try {
    await until(()=>dom.window.document.getElementById('status')!.textContent!.includes('QQ 已连接'));
    const input=dom.window.document.getElementById('reply-on-receipt') as HTMLInputElement;input.click();dom.window.document.getElementById('save-receipt')!.click();
    await until(()=>saves.length===1&&dom.window.document.getElementById('notice')!.textContent==='操作完成');
    assert.deepEqual(saves,[{replyOnReceipt:true}]);assert.equal(dom.window.location.href,'http://127.0.0.1:18300/');assert.deepEqual(errors,[]);
    assert.ok(requests.includes('/api/status/summary'));assert.ok(!dom.window.document.getElementById('notice')!.textContent!.includes('本地打开脚本'));
  }finally{dom.window.close();}
});
