import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {once} from 'node:events';
import {request} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {Config} from '../src/config.js';
import type {Coordinator} from '../src/coordinator.js';

const prefix='agy-http-input-',directory=mkdtempSync(join(tmpdir(),prefix)),previous=process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR=directory;
const {managementServer}=await import('../src/server.js');
const {Store}=await import('../src/store.js');
after(()=>{
  if(previous===undefined)delete process.env.AGY_QQ_DATA_DIR;else process.env.AGY_QQ_DATA_DIR=previous;
  assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(basename(directory).startsWith(prefix));rmSync(directory,{recursive:true,force:true});
});

async function fixture(t:any){
  const config:Config={port:0,onebotPort:0,adminToken:'isolated-http-input',onebotToken:'isolated-qq',allowedUserIds:[],allowedGroupIds:[],enabled:true,endpoints:[],timeoutMs:10000,
    desktop:{endpoint:'http://127.0.0.1:9222',targetId:'fake',targetTitle:'fixture',conversationKey:'id:fixture',conversationTitle:'fixture'}};
  const store=new Store(':memory:'),prompts:string[]=[];
  const coordinator={config,store,qq:{getStatus:()=>({connectionCount:0,pendingRequests:0})},getStatus:()=>({blockers:[]}),local:(prompt:string)=>{prompts.push(prompt);return {id:'fixture'};}} as unknown as Coordinator;
  const server=managementServer(config,coordinator,{available:()=>false,logout:async()=>{}});server.listen(0,'127.0.0.1');await once(server,'listening');config.port=(server.address() as {port:number}).port;
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));store.close();});
  const headers={Authorization:'Bearer '+config.adminToken,'Content-Type':'application/json'};
  async function post(chunks:Buffer[],contentType='application/json'):Promise<{status:number;body:any}>{
    return new Promise((done,fail)=>{
      const req=request({host:'127.0.0.1',port:config.port,path:'/api/test',method:'POST',headers:{...headers,'Content-Type':contentType}},response=>{
        const parts:Buffer[]=[];response.on('data',chunk=>parts.push(chunk));response.on('error',fail);response.on('end',()=>{try{done({status:response.statusCode!,body:JSON.parse(Buffer.concat(parts).toString('utf8'))});}catch(error){fail(error);}});
      });
      req.on('error',fail);
      void(async()=>{for(const chunk of chunks){req.write(chunk);await delay(1);}req.end();})().catch(fail);
    });
  }
  return {config,headers,prompts,post};
}

test('HTTP JSON bodies preserve Chinese and emoji across each fragmented byte boundary',async t=>{
  const f=await fixture(t),prompt='你好😀𠮷，保留“报告.csv”。',bytes=Buffer.from(JSON.stringify({prompt}));
  for(let cut=1;cut<bytes.length;cut++){
    assert.equal((await f.post([bytes.subarray(0,cut),bytes.subarray(cut)])).status,200);
    assert.equal(f.prompts.at(-1),prompt,'split at byte '+cut);
  }
});

test('HTTP rejects invalid UTF-8, malformed JSON, non-object JSON and wrong content types before dispatch',async t=>{
  const f=await fixture(t),invalid=Buffer.concat([Buffer.from('{"prompt":"'),Buffer.from([0x80]),Buffer.from('"}')]);
  const response=await f.post([invalid]);assert.equal(response.status,400);assert.match(response.body.error,/UTF-8/);
  for(const input of ['{broken','[]','null','"text"','42','\uFEFF{"prompt":"test"}'])assert.equal((await f.post([Buffer.from(input)])).status,400,input);
  assert.equal((await f.post([Buffer.from('{"prompt":"test"}')],'text/plain')).status,400);
  assert.deepEqual(f.prompts,[]);
});

test('HTTP keeps the 100000-byte bound without dispatching oversized bodies',async t=>{
  const f=await fixture(t),head='{"prompt":"ok","padding":"',tail='"}';
  const payload=Buffer.from(head+'x'.repeat(100000-Buffer.byteLength(head+tail))+tail);assert.equal(payload.length,100000);
  assert.equal((await f.post([payload])).status,200);assert.deepEqual(f.prompts,['ok']);
  try{const result=await f.post([Buffer.concat([payload,Buffer.from(' ')])]);assert.equal(result.status,400);assert.match(result.body.error,/请求过大/);}
  catch(error){assert.equal((error as NodeJS.ErrnoException).code,'ECONNRESET','Rejecting the body may close its incoming stream');}
  assert.deepEqual(f.prompts,['ok']);
});

test('an interrupted HTTP request does not dispatch a partial JSON object',async t=>{
  const f=await fixture(t);
  await new Promise<void>(done=>{
    const req=request({host:'127.0.0.1',port:f.config.port,path:'/api/test',method:'POST',headers:f.headers});
    req.on('error',()=>done());req.on('close',done);req.write('{"prompt":"未完成');setTimeout(()=>req.destroy(),10);
  });
  await delay(15);assert.deepEqual(f.prompts,[]);
});
