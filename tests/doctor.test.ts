import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {WebSocketServer} from 'ws';
import {JSDOM} from 'jsdom';
import {mkdtempSync,writeFileSync,readdirSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,dirname,basename} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DesktopBridge} from '../src/desktop.js';
import {doctorDomExpression,doctorGuardExpression} from '../src/doctor-dom.js';
import {parseDoctorArgs,runDoctor,formatDoctor} from '../src/doctor.js';
import {modelFixture} from './desktop-model-fixture.js';

const privateText='PRIVATE_DRAFT_AND_ROLE_975312',ruleName='qq-bridge-test-0123456789abcdef.md';
function home(){return `<body class="theme-standalone"><div class="agy-shell"><nav></nav><div class="agy-home"><div data-testid="agent-input-box"><div data-lexical-editor="true" contenteditable="true" role="combobox" aria-label="Message input" tabindex="0"></div><input type="file" accept="image/*" hidden><button data-testid="voice-start-button" aria-label="Start Voice mode"></button></div></div></div></body>`;}
type Entry={dom:JSDOM;models:ReturnType<typeof modelFixture>};
async function fixture(t:any,options:{contexts?:number;silent?:boolean;noRules?:boolean;rulesUnavailable?:boolean;foreignDraft?:boolean;foreignMarker?:boolean}={}) {
  const directory=mkdtempSync(resolve(tmpdir(),'agy-doctor-')),windows=new Map<string,Entry>();
  const add=(id:string)=>{const dom=new JSDOM(home(),{url:'https://127.0.0.1/',runScripts:'outside-only'}),models=modelFixture();models.attach(dom,undefined);const entry={dom,models};windows.set(id,entry);return entry;};
  const original=add('personal');let clicks=0;original.dom.window.document.addEventListener('click',()=>clicks++);
  const calls:Array<{target:string;method:string;text?:string;key?:string}>=[];let catalogReads=0,clears=0,created=0;
  const render=(entry:Entry)=>{
    const document=entry.dom.window.document,input=document.querySelector('[contenteditable]')!;
    document.querySelectorAll('[data-testid="voice-start-button"], [data-testid="fixture-send"], [role="listbox"]').forEach(node=>node.remove());
    const button=document.createElement('button');button.dataset.testid=input.textContent?'fixture-send':'voice-start-button';button.setAttribute('aria-label',input.textContent?'Send message':'Start Voice mode');input.parentElement!.append(button);
    if(input.textContent?.includes('@rules:')&&!options.noRules){const menu=document.createElement('div');menu.setAttribute('role','listbox');menu.innerHTML=`<div role="option"><span data-testid="menu-option-label">${ruleName}</span><span data-testid="menu-option-description">${privateText}</span></div>`;document.body.append(menu);}
  };
  const server=createServer((_request,response)=>{response.setHeader('Content-Type','application/json');response.end(JSON.stringify([...windows].map(([id])=>({id,type:'page',url:'https://127.0.0.1/',webSocketDebuggerUrl:endpoint.replace('http:','ws:')+'/devtools/page/'+id}))));});
  const sockets=new WebSocketServer({server});
  sockets.on('connection',(socket,request)=>{const target=request.url!.split('/').at(-1)!;socket.on('message',async raw=>{
    const call=JSON.parse(raw.toString()),entry=windows.get(target)!;calls.push({target,method:call.method,...(call.params?.text?{text:call.params.text}:{}),...(call.params?.key?{key:call.params.key}:{})});let result:any={};
    if(call.method==='Runtime.enable')for(let id=1;id<=(options.contexts??1);id++)socket.send(JSON.stringify({method:'Runtime.executionContextCreated',params:{context:{id,auxData:{isDefault:true}}}}));
    if(call.method==='Runtime.evaluate'){
      if(options.silent)return;
      try{result={result:{value:await entry.dom.window.eval(call.params.expression)}};}catch(error){result={exceptionDetails:{text:String(error)}};}
    }
    if(call.method==='Input.insertText'){
      const input=entry.dom.window.document.activeElement as HTMLElement;assert.ok(input.matches('[contenteditable]'));input.textContent+=call.params.text;
      if(options.foreignDraft)input.textContent=privateText;
      if(options.foreignMarker)entry.dom.window.name='user-owned';render(entry);
    }
    if(call.method==='Input.dispatchKeyEvent'&&call.params.type==='keyDown'){
      const input=entry.dom.window.document.activeElement as HTMLElement;
      if(call.params.key==='a'&&call.params.modifiers===2){const range=entry.dom.window.document.createRange();range.selectNodeContents(input);const selection=entry.dom.window.getSelection()!;selection.removeAllRanges();selection.addRange(range);}
      if(call.params.key==='Backspace'){clears++;input.textContent='';render(entry);}
    }
    if(call.method==='Page.close'){windows.delete(target);entry.dom.window.close();}
    if(socket.readyState===1)socket.send(JSON.stringify({id:call.id,result}));
  });});
  server.listen(0,'127.0.0.1');await once(server,'listening');const endpoint='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const bridge=new DesktopBridge({pollMs:25,timeoutMs:500});
  t.mock.method(bridge,'openWorkerWindow',async (_base,marker)=>{
    const targetId='scratch-'+(++created),entry=add(targetId);entry.dom.window.name=marker;
    (entry.dom.window as any).__APP_CONFIG__={csrfToken:'fixture-only'};
    (entry.dom.window as any).fetch=async()=>{catalogReads++;return {ok:!options.rulesUnavailable,json:async()=>({memories:options.noRules?[]:[{scope:{projectScope:{filePath:ruleName,trigger:'CORTEX_MEMORY_TRIGGER_MANUAL'}},textMemory:{content:privateText}}]})};};
    return {endpoint,targetId};
  });
  t.after(async()=>{await bridge.close();sockets.clients.forEach(socket=>socket.terminate());sockets.close();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));for(const entry of windows.values())entry.dom.window.close();assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(basename(directory).startsWith('agy-doctor-'));rmSync(directory,{recursive:true,force:true});});
  return {directory,windows,bridge,endpoint,calls,original,render,get clicks(){return clicks;},get catalogReads(){return catalogReads;},get clears(){return clears;},get created(){return created;}};
}

test('readonly doctor reuses real model and layout probes without clicking, typing, leaking text or touching files',async t=>{
  const f=await fixture(t),input=f.original.dom.window.document.querySelector('[contenteditable]')!;input.textContent=privateText;f.render(f.original);
  const configPath=resolve(f.directory,'config.json');writeFileSync(configPath,JSON.stringify({endpoints:[f.endpoint]}));const configBefore=readFileSync(configPath,'utf8'),domBefore=f.original.dom.serialize();
  const previous=process.env.AGY_QQ_DATA_DIR;process.env.AGY_QQ_DATA_DIR=f.directory;
  try{
    const report=await runDoctor(process.cwd(),parseDoctorArgs([]),f.bridge);assert.equal(report.ok,true);assert.equal(report.mode,'readonly');assert.equal(report.windows.length,1);
    assert.equal(report.windows[0].checks.find(check=>check.id==='model-trigger')!.status,'pass');assert.equal(f.original.dom.serialize(),domBefore);assert.equal(f.clicks,0);assert.equal(f.created,0);assert.equal(f.catalogReads,0);
    assert.ok(f.calls.every(call=>['Runtime.enable','Runtime.evaluate'].includes(call.method)));assert.ok(!JSON.stringify(report).includes(privateText));assert.ok(!formatDoctor(report).includes(privateText));
    assert.equal(readFileSync(configPath,'utf8'),configBefore);assert.deepEqual(readdirSync(f.directory),['config.json']);
  }finally{if(previous===undefined)delete process.env.AGY_QQ_DATA_DIR;else process.env.AGY_QQ_DATA_DIR=previous;}
});

test('an empty home with voice input and no sidebar rows is valid; closed menus are explicitly skipped',async t=>{
  const f=await fixture(t),report=await f.bridge.doctorWindow({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(1000));
  assert.equal(report.checks.find(check=>check.id==='layout')!.status,'pass');assert.equal(report.checks.find(check=>check.id==='composer')!.status,'pass');
  for(const id of ['sidebar','conversation','rules','model-menu'])assert.equal(report.checks.find(check=>check.id===id)!.status,'skip',id);assert.equal(f.clicks,0);
});

test('duplicate inputs fail production layout recognition instead of a false positive existence check',async t=>{
  const f=await fixture(t);f.original.dom.window.document.querySelector('[contenteditable]')!.insertAdjacentHTML('afterend','<div contenteditable="true" role="combobox" data-lexical-editor="true" aria-label="Message input"></div>');
  const report=await f.bridge.doctorWindow({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(1000));assert.equal(report.native,true);assert.equal(report.checks.find(check=>check.id==='input')!.status,'fail');assert.equal(report.checks.find(check=>check.id==='layout')!.status,'fail');assert.equal(f.clicks,0);
});

test('readonly doctor preserves an already-open model menu and inspects it without closing or selecting',async t=>{
  const f=await fixture(t);(f.original.dom.window.document.querySelector('[data-testid="model-selector-trigger"]') as HTMLElement).click();const before=f.original.dom.serialize(),clicks=f.clicks;
  const report=await f.bridge.doctorWindow({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(1000));assert.equal(report.checks.find(check=>check.id==='model-menu')!.status,'pass');assert.equal(f.original.dom.serialize(),before);assert.equal(f.clicks,clicks);
});

test('multiple native execution contexts fail closed and timed-out reads expose no raw CDP exceptions',async t=>{
  const f=await fixture(t,{contexts:2}),ambiguous=await f.bridge.doctorWindow({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(1000));assert.equal(ambiguous.checks[0].status,'fail');assert.match(ambiguous.checks[0].detail,/多个/);
  const slow=await fixture(t,{silent:true}),started=Date.now(),timeout=await slow.bridge.doctorWindow({endpoint:slow.endpoint,targetId:'personal'},AbortSignal.timeout(60));assert.equal(timeout.checks[0].status,'fail');assert.match(timeout.checks[0].detail,/超时/);assert.ok(Date.now()-started<1000);
});

test('interactive doctor uses a new scratch window, tests production menus and send readiness, then removes its own draft and closes',async t=>{
  const f=await fixture(t),before=f.original.dom.serialize(),report=await f.bridge.doctorInteractive({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(5000));
  assert.ok(report.checks.every(check=>check.status!=='fail'),JSON.stringify(report));
  for(const id of ['model-menu','thinking-menu','model-menu-restore','send-control','rules-menu','cleanup'])assert.equal(report.checks.find(check=>check.id===id)!.status,'pass',id);
  assert.equal(f.created,1);assert.equal(f.catalogReads,1);assert.equal(f.clears,1);assert.deepEqual([...f.windows.keys()],['personal']);assert.equal(f.original.dom.serialize(),before);assert.equal(f.clicks,0);
  assert.ok(f.calls.filter(call=>call.method==='Input.insertText'||call.method==='Page.close').every(call=>call.target==='scratch-1'));
  assert.ok(f.calls.filter(call=>call.method==='Input.dispatchKeyEvent').every(call=>call.target==='scratch-1'&&['Escape','a','Backspace'].includes(call.key!)));assert.ok(!JSON.stringify(report).includes(privateText));
});

test('no existing manual rules is a legitimate skip and does not create a rule or model conversation',async t=>{
  const f=await fixture(t,{noRules:true}),report=await f.bridge.doctorInteractive({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(5000));
  assert.ok(report.checks.every(check=>check.status!=='fail'));assert.equal(report.checks.find(check=>check.id==='rules-menu')!.status,'skip');assert.equal(report.checks.find(check=>check.id==='send-control')!.status,'pass');assert.equal(f.windows.size,1);assert.deepEqual(readdirSync(f.directory),[]);
});

for(const option of ['foreignDraft','foreignMarker'] as const)test(`interactive cleanup preserves a scratch window with ${option} rather than deleting or closing changed content`,async t=>{
  const f=await fixture(t,{[option]:true}),report=await f.bridge.doctorInteractive({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(5000));
  assert.equal(report.checks.find(check=>check.id==='cleanup')!.status,'fail');assert.equal(f.clears,0);assert.ok(f.windows.has('scratch-1'));assert.ok(!f.calls.some(call=>call.method==='Page.close'));assert.ok(!JSON.stringify(report).includes(privateText));assert.equal(f.clicks,0);
});

test('an unavailable native rules API fails that stage but closes a still-clean owned scratch window',async t=>{
  const f=await fixture(t,{rulesUnavailable:true}),report=await f.bridge.doctorInteractive({endpoint:f.endpoint,targetId:'personal'},AbortSignal.timeout(5000));assert.equal(report.checks.find(check=>check.id==='rules-catalog')!.status,'fail');assert.equal(report.checks.find(check=>check.id==='cleanup')!.status,'pass');assert.equal(f.windows.size,1);assert.ok(!f.calls.some(call=>call.method==='Input.insertText'));
});

test('cleanup guard rejects foreign text, ownership and a changed route before invoking the editor',()=>{
  const dom=new JSDOM(home(),{url:'https://127.0.0.1/',runScripts:'outside-only'});try{
    dom.window.name='test-marker';const input=dom.window.document.querySelector('[contenteditable]')!;input.textContent='owned';let cleared=false;(dom.window.document as any).execCommand=()=>{cleared=true;return true;};
    const key=dom.window.eval(doctorDomExpression()).key;
    assert.throws(()=>dom.window.eval(doctorGuardExpression('other-marker',key,'owned',true)),/现场已变化/);
    assert.throws(()=>dom.window.eval(doctorGuardExpression('test-marker',key,'foreign',true)),/现场已变化/);
    assert.throws(()=>dom.window.eval(doctorGuardExpression('test-marker','id:other','owned',true)),/现场已变化/);assert.equal(cleared,false);assert.equal(input.textContent,'owned');
  }finally{dom.window.close();}
});

test('doctor parser rejects unknown, duplicate and invalid timeout arguments without creating configuration',()=>{
  assert.deepEqual(parseDoctorArgs(['--json','--interactive','--timeout-ms','750']),{json:true,interactive:true,timeoutMs:750,help:false});
  for(const args of [['--bad'],['--json','--json'],['--timeout-ms'],['--timeout-ms','0'],['--timeout-ms','1.5'],['--timeout-ms','30001']])assert.throws(()=>parseDoctorArgs(args));
});

test('an absent config uses configured-reader defaults without creating a data directory or swallowing total discovery failure',async t=>{
  const directory=mkdtempSync(resolve(tmpdir(),'agy-doctor-empty-')),missing=resolve(directory,'missing');t.after(()=>{assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(basename(directory).startsWith('agy-doctor-empty-'));rmSync(directory,{recursive:true,force:true});});
  const previous=process.env.AGY_QQ_DATA_DIR;process.env.AGY_QQ_DATA_DIR=missing;let closed=false,interactive=false;
  try{
    const report=await runDoctor(process.cwd(),parseDoctorArgs(['--interactive']),{doctorTargets:async()=>{throw Error(privateText);},doctorWindow:async()=>{throw Error('No targets');},doctorInteractive:async()=>{interactive=true;throw Error('No target');},close:async()=>{closed=true;}});
    assert.equal(report.ok,false);assert.equal(report.checks.find(check=>check.id==='discovery')!.status,'fail');assert.ok(report.endpoints.every(endpoint=>endpoint.status==='skip'));assert.equal(interactive,false);assert.equal(closed,true);assert.equal(existsSync(missing),false);assert.ok(!JSON.stringify(report).includes(privateText));
  }finally{if(previous===undefined)delete process.env.AGY_QQ_DATA_DIR;else process.env.AGY_QQ_DATA_DIR=previous;}
});

test('doctor help and malformed config CLI never echo credentials or create runtime files',async t=>{
  const directory=mkdtempSync(resolve(tmpdir(),'agy-doctor-cli-'));t.after(()=>{assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(basename(directory).startsWith('agy-doctor-cli-'));rmSync(directory,{recursive:true,force:true});});
  const script=resolve('scripts/doctor.mjs'),env={...process.env,AGY_QQ_DATA_DIR:directory};
  const help=spawnSync(process.execPath,['--import','tsx',script,'--help'],{env,encoding:'utf8'});assert.equal(help.status,0);assert.match(help.stdout,/默认只读/);assert.deepEqual(readdirSync(directory),[]);
  writeFileSync(resolve(directory,'config.json'),'{"adminToken":"'+privateText+'"');
  const bad=spawnSync(process.execPath,['--import','tsx',script,'--json'],{env,encoding:'utf8'});assert.equal(bad.status,2);assert.ok(!bad.stdout.includes(privateText));assert.ok(!bad.stderr.includes(privateText));assert.ok(JSON.parse(bad.stdout).error);assert.equal(existsSync(resolve(directory,'bridge.sqlite')),false);assert.deepEqual(readdirSync(directory),['config.json']);
});
