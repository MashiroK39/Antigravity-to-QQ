import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';
import type { DesktopImage } from '../src/types.js';
import { Store } from '../src/store.js';
import { managementServer } from '../src/server.js';
import { taskHistoryFixture } from './task-history-fixture.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGJkAAAAASUVORK5CYII=','base64');
const metadata={name:'incoming-1.png',mimeType:'image/png',sha256:'a'.repeat(64),size:png.length};
const stored:DesktopImage={...metadata,path:'C:\\private-cache\\secret-image.png'};
async function serverFixture(reader:(image:DesktopImage)=>Promise<Buffer>=async()=>png) {
  const config:Config={port:0,onebotPort:18301,adminToken:'test-media-admin-token',onebotToken:'test-onebot-secret',allowedUserIds:[],allowedGroupIds:[],enabled:false,endpoints:[],timeoutMs:10000};
  const store=new Store(':memory:');
  const task=store.enqueue({selfId:'12345',kind:'private',userId:'54321',messageId:'1',text:'图片问题',segments:[],images:[{file:'sender-secret-file',url:'https://private.qq.invalid/?secret=signed-url'}]})!;
  store.setAttachments(task.id,[stored]);
  store.setResultImages(task.id,[{...stored,name:'outgoing-1.png',path:'C:\\private-cache\\generated-secret.png'}]);
  store.setSubmittedPrompt(task.id,'内部输出目录 C:\\private-cache\\generated-secret-folder');
  const coordinator={store,qq:{getStatus:()=>({connectionCount:1})},desktop:{},getStatus:()=>({blockers:[]})} as unknown as Coordinator;
  const calls:DesktopImage[]=[];
  const server=managementServer(config,coordinator,{available:()=>false,logout:async()=>{}},{available:()=>false,refresh:async()=>{}},{readStoredImage:async image=>{calls.push(image);return reader(image)}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  config.port=(server.address() as {port:number}).port;
  const base=`http://127.0.0.1:${config.port}`,headers={Authorization:`Bearer ${config.adminToken}`};
  return {config,store,task,calls,base,headers,close:async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));store.close()}};
}

test('status exposes image counts and safe metadata without source URLs, filesystem paths or internal output prompt',async()=>{
  const f=await serverFixture();
  try{
    const response=await fetch(f.base+'/api/status',{headers:f.headers}),text=await response.text();
    assert.equal(response.status,200);
    assert.doesNotMatch(text,/sender-secret-file|signed-url|private-cache|generated-secret|input_images|submitted_prompt|test-onebot-secret/);
    const task=JSON.parse(text).tasks[0];
    assert.equal(task.inputImageCount,1);
    assert.deepEqual(task.attachments,[metadata]);
    assert.deepEqual(task.result_images,[{...metadata,name:'outgoing-1.png'}]);
    assert.equal(f.calls.length,0,'Status polling must never read image bytes');
  }finally{await f.close()}
});

test('task image reads require Bearer, local Host and Origin, and return only verified task-owned image bytes',async()=>{
  const f=await serverFixture();
  try{
    const path=`/api/tasks/${f.task.id}/images/input/0`;
    assert.equal((await fetch(f.base+path)).status,401);
    assert.equal((await fetch(f.base+path,{headers:{...f.headers,Origin:'https://attacker.invalid'}})).status,403);
    const status=await new Promise<number|undefined>((done,reject)=>{const request=httpRequest(f.base+path,{headers:{...f.headers,Host:'attacker.invalid'}},response=>{response.resume();done(response.statusCode)});request.on('error',reject);request.end()});
    assert.equal(status,403);
    assert.equal(f.calls.length,0);
    const response=await fetch(f.base+path,{headers:f.headers});
    assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
    assert.equal(response.headers.get('content-type'),'image/png');
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.equal(response.headers.get('content-disposition'),'inline');
    assert.deepEqual(f.calls,[stored]);
    const output=await fetch(f.base+`/api/tasks/${f.task.id}/images/output/0`,{headers:f.headers});
    assert.equal(output.status,200);assert.equal(f.calls[1].name,'outgoing-1.png');
  }finally{await f.close()}
});

test('image endpoint rejects unknown task, kind, index and query paths without invoking the reader',async()=>{
  const f=await serverFixture();
  try{
    const paths=[`/api/tasks/${f.task.id}/images/input/1`,`/api/tasks/${f.task.id}/images/input/4`,`/api/tasks/${f.task.id}/images/input/-1`,`/api/tasks/${f.task.id}/images/input/00`,`/api/tasks/${f.task.id}/images/other/0`,`/api/tasks/00000000-0000-0000-0000-000000000000/images/input/0`,`/api/tasks/${f.task.id}/images/input/0?path=C%3A%5Cprivate.png`,`/api/tasks/${f.task.id}/images/input/0?url=https%3A%2F%2Fprivate.invalid`];
    for(const path of paths){const response=await fetch(f.base+path,{headers:f.headers});assert.ok([400,404].includes(response.status),path)}
    assert.equal(f.calls.length,0);
  }finally{await f.close()}
});

test('manifest and image read failures disclose neither local paths nor signed URLs',async()=>{
  const f=await serverFixture(async()=>{throw new Error('C:\\private-cache\\secret.png https://qq.invalid/?signed-secret')});
  try{
    const response=await fetch(f.base+`/api/tasks/${f.task.id}/images/input/0`,{headers:f.headers});
    assert.equal(response.status,400);assert.equal(response.headers.get('content-type'),'application/json; charset=utf-8');
    const text=await response.text();assert.match(text,/图片校验或读取失败/);assert.doesNotMatch(text,/private-cache|signed-secret|qq.invalid/);
  }finally{await f.close()}
});

async function eventually(predicate:()=>boolean,message:string){const end=Date.now()+1500;while(!predicate()){if(Date.now()>end)assert.fail(message);await delay(2)}}
function dashboard(){
  const state={config:{enabled:false,allowedUserIds:[],allowedGroupIds:[],endpoints:[]},qq:{connectionCount:1},bridge:{blockers:[]},sessions:[],tasks:[{id:'11111111-1111-1111-1111-111111111111',created_at:Date.now(),source:'qq',status:'completed',prompt:'看图',result:'结果',deliveries:[],inputImageCount:1,attachments:[{...metadata,name:'<img src=x onerror="window.pwned=true">'}],result_images:[{...metadata,name:'outgoing-1.png'}]}]};
  const requests:{url:string;init:any}[]=[],created:string[]=[],revoked:string[]=[];
  let poll!:()=>Promise<void>,mediaReply:()=>Promise<any>=async()=>({ok:true,blob:async()=>new dom.window.Blob([png],{type:'image/png'})});
  const dom=new JSDOM(readFileSync('public/index.html','utf8'),{url:'http://127.0.0.1:18300/#token=media-ui-token',runScripts:'dangerously',beforeParse(window){
    window.setInterval=((callback:()=>Promise<void>)=>{poll=callback;return 1}) as any;
    (window as any).fetch=async(url:string,init:any)=>{requests.push({url,init});if(url==='/api/status')return {ok:true,json:async()=>structuredClone(state)};if(url.startsWith('/api/tasks?'))return {ok:true,json:async()=>taskHistoryFixture(url,state.tasks)};if(url.includes('/images/'))return mediaReply();throw new Error('Unexpected request')};
    window.URL.createObjectURL=()=>{const value='blob:http://127.0.0.1:18300/image-'+(created.length+1);created.push(value);return value};
    window.URL.revokeObjectURL=value=>{revoked.push(value)};
  }});
  const section=(kind:string)=>[...dom.window.document.querySelectorAll<HTMLElement>('.task-images')].find(element=>element.dataset.imageKey===state.tasks[0]?.id+':'+kind)!;
  return {dom,state,requests,created,revoked,section,poll:()=>poll(),setReply:(handler:()=>Promise<any>)=>{mediaReply=handler},close:()=>{dom.window.dispatchEvent(new dom.window.Event('pagehide'));dom.window.close()}};
}

test('dashboard image preview is explicit, bearer-only and text-safe; polling retains previews without downloading again',async()=>{
  const page=dashboard();
  try{
    await eventually(()=>!!page.section('input'),'Image controls not rendered');
    assert.match(page.section('input').textContent||'',/输入图片 1 张/);assert.match(page.section('output').textContent||'',/生成图片 1 张/);
    assert.equal(page.requests.filter(request=>request.url.includes('/images/')).length,0);
    page.section('input').querySelector('button')!.click();
    await eventually(()=>page.section('input').querySelectorAll('img').length===1,'Image was not displayed');
    const request=page.requests.find(request=>request.url.includes('/images/'))!;
    assert.equal(request.url,'/api/tasks/11111111-1111-1111-1111-111111111111/images/input/0');
    assert.equal(request.init.headers.Authorization,'Bearer media-ui-token');assert.equal(request.init.redirect,'error');assert.ok(!request.url.includes('token'));
    assert.equal(page.section('input').querySelector('img')!.src,page.created[0]);
    assert.match(page.section('input').querySelector('figcaption')!.textContent||'',/<img src=x/);assert.equal((page.dom.window as any).pwned,undefined);
    await page.poll();assert.equal(page.section('input').querySelector('img')!.src,page.created[0]);
    assert.equal(page.requests.filter(request=>request.url.includes('/images/')).length,1);
    page.section('input').querySelector('button')!.click();assert.equal(page.section('input').querySelector('img'),null);assert.deepEqual(page.revoked,page.created);
  }finally{page.close()}
});

test('dashboard invalidates previews on manifest changes, task removal, and page exit',async()=>{
  const page=dashboard();
  try{
    await eventually(()=>!!page.section('input'),'Image controls missing');page.section('input').querySelector('button')!.click();
    await eventually(()=>page.created.length===1,'First image not loaded');
    page.state.tasks[0].attachments[0].sha256='b'.repeat(64);await page.poll();assert.equal(page.section('input').querySelector('img'),null);assert.deepEqual(page.revoked,[page.created[0]]);
    page.section('output').querySelector('button')!.click();await eventually(()=>page.created.length===2,'Output not loaded');
    page.state.tasks=[];await page.poll();assert.deepEqual(page.revoked,page.created);
    assert.equal(page.dom.window.document.querySelector('#tasks img'),null);
  }finally{page.close()}
});

test('dashboard preserves preview error across polls and rejects non-image response without creating blob URLs',async()=>{
  const page=dashboard();
  try{
    await eventually(()=>!!page.section('input'),'Image controls missing');
    page.setReply(async()=>({ok:false,json:async()=>({error:'文件已被修改 <script>bad()</script>'})}));page.section('input').querySelector('button')!.click();
    await eventually(()=>/文件已被修改/.test(page.section('input').textContent||''),'Preview error missing');await page.poll();
    assert.match(page.section('input').textContent||'',/文件已被修改/);assert.equal(page.dom.window.document.querySelector('#tasks script'),null);
    page.setReply(async()=>({ok:true,blob:async()=>new page.dom.window.Blob(['<svg/>'],{type:'image/svg+xml'})}));page.section('input').querySelector('button')!.click();
    await eventually(()=>/类型或大小/.test(page.section('input').textContent||''),'Unsafe content was not rejected');assert.equal(page.created.length,0);
  }finally{page.close()}
});

test('late image response after task removal is discarded and no preview survives page exit',async()=>{
  const page=dashboard();let release!:(response:any)=>void;const pending=new Promise(done=>{release=done});
  try{
    await eventually(()=>!!page.section('input'),'Image controls missing');page.setReply(async()=>pending);page.section('input').querySelector('button')!.click();
    await eventually(()=>page.requests.some(request=>request.url.includes('/images/')),'Preview not requested');page.state.tasks=[];await page.poll();
    release({ok:true,blob:async()=>new page.dom.window.Blob([png],{type:'image/png'})});await delay(10);assert.equal(page.created.length,0);
    assert.equal(page.dom.window.document.querySelector('#tasks img'),null);
  }finally{page.close()}
});

test('dashboard bounds preview groups and revokes loaded image URLs when leaving the page',async()=>{
  const page=dashboard();
  try{
    await eventually(()=>!!page.section('input'),'Image controls missing');page.section('input').querySelector('button')!.click();
    await eventually(()=>page.created.length===1&&!!page.section('input').querySelector('img'),'Input image not loaded');
    page.section('output').querySelector('button')!.click();await eventually(()=>page.created.length===2&&!!page.section('output').querySelector('img'),'Output image not loaded');
    const nextId='22222222-2222-2222-2222-222222222222';page.state.tasks.push({...page.state.tasks[0],id:nextId,result_images:[]});await page.poll();
    page.dom.window.document.querySelector<HTMLButtonElement>(`[data-image-key="${nextId}:input"] button`)!.click();
    await eventually(()=>page.created.length===3,'Third preview did not load');
    assert.equal(page.section('input').querySelector('img'),null,'Least recent preview group must be released');
    assert.deepEqual(page.revoked,[page.created[0]]);
    page.dom.window.dispatchEvent(new page.dom.window.Event('pagehide'));
    assert.deepEqual(page.revoked,page.created);
  }finally{page.close()}
});
