import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,cpSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,resolve} from 'node:path';
import {request} from 'node:http';
import {chromium,type Browser} from 'playwright-core';
import ts from 'typescript';
import type {Config} from '../src/config.js';
import type {Coordinator} from '../src/coordinator.js';

const prefix='agy-qq-dashboard-assets-',directory=mkdtempSync(resolve(tmpdir(),prefix));
const previous=process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR=directory;
cpSync(resolve('public'),resolve(directory,'public'),{recursive:true});
if(process.env.AGY_QQ_DASHBOARD_HTML)copyFileSync(resolve(process.env.AGY_QQ_DASHBOARD_HTML),resolve(directory,'public/index.html'));
const {managementServer}=await import('../src/server.js');
const {Store}=await import('../src/store.js');
after(()=>{
  if(previous===undefined)delete process.env.AGY_QQ_DATA_DIR;else process.env.AGY_QQ_DATA_DIR=previous;
  assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(basename(directory).startsWith(prefix));
  rmSync(directory,{recursive:true,force:true});
});
async function fixture(t:any){
  const config:Config={port:0,onebotPort:18301,adminToken:'dashboard-admin-secret-fixture',onebotToken:'dashboard-onebot-secret-fixture',allowedUserIds:['123456789','234567890'],adminUserIds:['123456789'],allowedGroupIds:[],enabled:false,endpoints:['http://127.0.0.1:9222'],timeoutMs:10000};
  const store=new Store(':memory:');
  const coordinator={config,store,qq:{getStatus:()=>({connectionCount:1,pendingRequests:0})},desktop:{},getStatus:()=>({blockers:[]}),pump:async()=>{},describePrivateHistories:async()=>[]} as unknown as Coordinator;
  // Snapshot the isolated site's static files without touching the running dashboard.
  const cwd=process.cwd();let server:ReturnType<typeof managementServer>;
  try{process.chdir(directory);server=managementServer(config,coordinator,{available:()=>false,logout:async()=>{}});}
  finally{process.chdir(cwd);}
  server.listen(0,'127.0.0.1');await once(server,'listening');config.port=(server.address() as {port:number}).port;
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));store.close();});
  return {config,store,base:`http://127.0.0.1:${config.port}`};
}

test('dashboard entry loads a local ES module graph and stylesheet with correct MIME types and a self-only script policy',async t=>{
  const f=await fixture(t),root=await fetch(f.base),html=await root.text();
  assert.match(html,/<script type="module" src="\/js\/app.js">\s*<\/script>/);
  assert.doesNotMatch(html,/<script\s*>|<style>/);
  assert.match(html,/<link rel="stylesheet" href="\/css\/dashboard.css">/);
  assert.match(root.headers.get('content-security-policy')!,/script-src 'self';/);
  const visited=new Set<string>();
  async function visit(path:string){
    if(visited.has(path))return;visited.add(path);
    const response=await fetch(f.base+path);assert.equal(response.status,200,path);
    assert.equal(response.headers.get('content-type'),'text/javascript; charset=utf-8');
    assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(response.headers.get('set-cookie'),null);
    const source=await response.text();assert.ok(!source.includes(f.config.adminToken));assert.ok(!source.includes(f.config.onebotToken));
    const parsed=ts.createSourceFile(path,source,ts.ScriptTarget.ES2023,true,ts.ScriptKind.JS);
    for(const statement of parsed.statements)if(ts.isImportDeclaration(statement)){
      const specifier=(statement.moduleSpecifier as ts.StringLiteral).text;assert.match(specifier,/^\.\.?\//);
      await visit(new URL(specifier,f.base+path).pathname);
    }
  }
  await visit('/js/app.js');assert.equal(visited.size,18);
  const css=await fetch(f.base+'/css/dashboard.css');assert.equal(css.status,200);assert.equal(css.headers.get('content-type'),'text/css; charset=utf-8');
  assert.equal((await fetch(f.base+'/api/status')).status,401,'Loading public source code must not grant API access');
});

test('static assets enforce methods, local Host and Origin, and never serve arbitrary files or directories',async t=>{
  const f=await fixture(t),asset=f.base+'/js/app.js';
  assert.equal((await fetch(asset,{headers:{Origin:'https://attacker.invalid'}})).status,403);
  const foreignHost=await new Promise<number|undefined>((done,fail)=>{const req=request(asset,{headers:{Host:'attacker.invalid'}},response=>{response.resume();done(response.statusCode);});req.on('error',fail);req.end();});
  assert.equal(foreignHost,403);
  const post=await fetch(asset,{method:'POST',body:'{}'});assert.equal(post.status,405);assert.equal(post.headers.get('allow'),'GET, HEAD');
  for(const path of ['/js/not-present.js','/js/','/js/features/','/css/config.json','/js/%2e%2e%2fdata%2fconfig.json','/js/app.js.map','/css/../../data/config.json']){
    const response=await fetch(f.base+path);assert.ok([401,404].includes(response.status),path);const body=await response.text();
    assert.ok(!body.includes(f.config.adminToken));assert.ok(!body.includes(f.config.onebotToken));assert.ok(!body.includes('allowedUserIds'));
  }
});

test('HEAD assets match GET metadata, return no body, and preserve the API browser-session boundary',async t=>{
  const f=await fixture(t),path=f.base+'/css/dashboard.css',get=await fetch(path),body=await get.arrayBuffer(),head=await fetch(path,{method:'HEAD'});
  assert.equal(head.status,200);assert.equal((await head.arrayBuffer()).byteLength,0);assert.equal(Number(head.headers.get('content-length')),body.byteLength);
  assert.equal(head.headers.get('content-type'),get.headers.get('content-type'));assert.equal(head.headers.get('cross-origin-resource-policy'),'same-origin');
  const root=await fetch(f.base),cookie=root.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await fetch(f.base+'/api/status',{headers:{Cookie:cookie,'Sec-Fetch-Site':'same-origin',Origin:f.base}})).status,200);
  assert.equal((await fetch(f.base+'/api/status',{headers:{Cookie:cookie,'Sec-Fetch-Site':'same-site',Origin:f.base}})).status,403);
});

test('native browser modules initialize once, preserve drafts and language, and save administrator access through the real server',async t=>{
  let browser:Browser|undefined;
  for(const channel of process.platform==='win32'?['msedge','chrome']:['chrome',undefined]){
    try{browser=await chromium.launch({channel,headless:true,timeout:8000});break;}catch{}
  }
  if(!browser){t.skip('No installed browser available for native ES module validation');return;}
  t.after(()=>browser!.close());
  const f=await fixture(t),page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors:string[]=[],requests:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>requests.push(request.method()+' '+new URL(request.url()).pathname));
  page.on('response',response=>{const path=new URL(response.url()).pathname;if(response.status()>=400&&/^\/(?:api|js|css)\//.test(path))errors.push(response.status()+' '+path);});
  await page.goto(f.base);
  await page.waitForFunction(()=>document.querySelector<HTMLInputElement>('#admins')?.value==='123456789');
  assert.equal(await page.locator('#global-persona-state').evaluate(node=>node.matches(':empty')),true,'Markup formatting must preserve empty-state CSS selectors');
  await page.locator('[data-panel="access-settings"]').click();
  assert.equal(await page.locator('label[for="admins"]').textContent(),'管理员QQ');
  await page.locator('#admins').fill('123456789，234567890');
  await page.locator('[data-panel="behavior-settings"]').click();await page.locator('#persona').fill('Native module unsaved draft');
  await page.locator('#ui-language').selectOption('en');
  assert.equal(await page.locator('label[for="admins"]').textContent(),'Administrator QQ IDs');
  for(const panel of await page.locator('#feature-nav [data-panel]').evaluateAll(nodes=>nodes.map(node=>(node as HTMLElement).dataset.panel!)))await page.locator(`[data-panel="${panel}"]`).click();
  assert.equal(await page.locator('#persona').inputValue(),'Native module unsaved draft');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await page.locator('#admins').inputValue(),'123456789，234567890');
  const statusBefore=requests.filter(request=>request==='GET /api/status/summary').length;
  await page.waitForTimeout(3250);
  assert.equal(requests.filter(request=>request==='GET /api/status/summary').length,statusBefore+1,'Only the app entry owns the three-second poll');
  await page.locator('[data-panel="access-settings"]').click();await page.locator('#save').click();
  await page.waitForFunction(()=>document.querySelector('#notice')?.textContent==='Done');
  assert.deepEqual(f.config.adminUserIds,['123456789','234567890']);
  assert.deepEqual(JSON.parse(readFileSync(resolve(directory,'config.json'),'utf8')).adminUserIds,f.config.adminUserIds);
  assert.equal(await page.locator('#persona').inputValue(),'Native module unsaved draft');
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.reload();await page.waitForFunction(()=>document.querySelector<HTMLInputElement>('#admins')?.value==='123456789,234567890');
  assert.equal(await page.locator('#ui-language').inputValue(),'en');
  assert.equal(await page.evaluate(()=>['api','refresh','uiText','uiTranslate'].some(name=>typeof (window as any)[name]==='function')||'__dashboard' in window),false,'Production code must not publish test hooks or module internals as window globals');
  assert.deepEqual(errors,[]);assert.equal(f.store.list().length,0,'Frontend validation must not create model tasks');
});

test('native browser keeps task nodes, collapsed reply, selection and scroll through three history refreshes',async t=>{
  let browser:Browser|undefined;
  for(const channel of process.platform==='win32'?['msedge','chrome']:['chrome',undefined]){try{browser=await chromium.launch({channel,headless:true,timeout:8000});break;}catch{}}
  if(!browser){t.skip('No installed browser available for native history validation');return;}
  t.after(()=>browser!.close());const f=await fixture(t),page=await browser.newPage({viewport:{width:1440,height:900}});
  const task=f.store.enqueue({selfId:'12345',kind:'private',userId:'54321',messageId:'native-history',text:'Native prompt selection\n'+'Long read-only fixture text\n'.repeat(60),segments:[]},'local')!;
  f.store.update(task.id,'completed','Native reply stays collapsed');const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(f.base);await page.waitForFunction(()=>document.querySelector('#tasks .task details pre')?.textContent==='Native reply stays collapsed');
  const before=await page.evaluate(()=>{
    const card=document.querySelector('#tasks .task')!,reply=card.querySelector('details')!,text=card.querySelector('pre')!.firstChild!;reply.open=false;
    const range=document.createRange();range.setStart(text,0);range.setEnd(text,6);getSelection()!.removeAllRanges();getSelection()!.addRange(range);scrollTo(0,300);
    (window as any).__historyProbe={card,reply,text};return {selection:getSelection()!.toString(),scroll:scrollY};
  });
  assert.equal(before.selection,'Native');assert.ok(before.scroll>0);
  for(let i=0;i<3;i++){
    if(i===2)f.store.update(task.id,'failed',undefined,'Changed status only');
    await page.evaluate(async()=>{const {dashboard}=await import('/js/app.js' as string);await dashboard.refresh();});
    const after=await page.evaluate(()=>{const p=(window as any).__historyProbe;return {sameCard:document.querySelector('#tasks .task')===p.card,sameReply:p.card.querySelector('details')===p.reply,sameText:p.card.querySelector('pre').firstChild===p.text,open:p.reply.open,selection:getSelection()!.toString(),anchor:getSelection()!.anchorNode===p.text,scroll:scrollY};});
    assert.equal(after.sameCard,true);assert.equal(after.sameReply,true);assert.equal(after.sameText,true);assert.equal(after.open,false);assert.equal(after.anchor,true);assert.equal(after.selection,before.selection);assert.ok(Math.abs(after.scroll-before.scroll)<=1,JSON.stringify(after));
  }
  assert.deepEqual(errors,[]);
});
