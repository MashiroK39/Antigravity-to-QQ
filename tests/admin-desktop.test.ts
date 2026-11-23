import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {JSDOM} from 'jsdom';
import {DesktopBridge} from '../src/desktop.js';
import {recoveryExpression,recoveryActionExpression,type RecoveryState} from '../src/admin-dom.js';

const id='aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGJkAAAAASUVORK5CYII=','base64');
async function fixture(t:any,options:{shots?:Array<'png'|'error'|'hang'>;brand?:boolean;minimized?:boolean;afterKeys?:()=>void;restoreError?:boolean;reminimize?:boolean}={}){
  const dom=new JSDOM(`<body class="theme-standalone"><div class="agy-shell"><div data-testid="conversation-row-sidebar" data-cascade-id="${id}" data-selected="true"><a aria-label="Probe"></a></div><section data-testid="conversation-view" data-cascade-id="${id}"><div data-testid="conversation-navigator" data-turn-count="1"></div><div data-testid="user-message" data-message-author-role="user"><div data-testid="user-message-content">Previous question</div></div><div data-testid="agent-response" data-message-author-role="assistant"><div data-markdown-root>Previous answer</div></div><div data-testid="agent-input-box"><div data-lexical-editor="true" contenteditable="true" aria-label="Message input" role="textbox"><p>original</p></div><button aria-label="Send">Send</button></div></section></div></body>`,{url:'https://127.0.0.1/c/'+id,runScripts:'outside-only'});
  (dom.window as any).__APP_CONFIG__={csrfToken:'fixture'};
  (dom.window as any).fetch=async()=>({ok:true,json:async()=>({status:'CASCADE_RUN_STATUS_IDLE',trajectory:{cascadeId:id,steps:[]},numTotalSteps:0})});
  const server=createServer((request,response)=>{response.setHeader('Content-Type','application/json');response.end(JSON.stringify([{id:'target',type:'page',title:'Probe - Antigravity',url:'https://127.0.0.1/c/'+id,webSocketDebuggerUrl:`ws://127.0.0.1:${port}/devtools/page/target`}]));});
  const wss=new WebSocketServer({server});let shots=0,keys=0;const events:string[]=[];
  wss.on('connection',socket=>socket.on('message',async raw=>{
    const message=JSON.parse(String(raw));let result:any={};
    try{
      if(message.method==='Runtime.evaluate'){
        const expression=message.params.expression;
        try{result={result:{value:expression==="document.body.classList.contains('theme-standalone')&&!!document.querySelector('.agy-shell')"?options.brand!==false:await dom.window.eval(expression)}};}
        catch(error){result={exceptionDetails:{text:error instanceof Error?error.message:String(error)}};}
      }
      if(message.method==='Page.getLayoutMetrics')result={cssVisualViewport:{pageX:0,pageY:0,clientWidth:1200,clientHeight:800}};
      if(message.method==='Page.captureScreenshot'){
        events.push('capture');const outcome=options.shots?.[shots++]??'png';
        if(outcome==='hang')return;
        if(outcome==='error'){socket.send(JSON.stringify({id:message.id,error:{message:'No frame available'}}));return;}
        result={data:png.toString('base64')};
      }
      if(message.method==='Input.dispatchKeyEvent'){
        keys++;if(message.params.type==='keyDown'&&message.params.key==='Backspace'){dom.window.document.querySelector('[contenteditable="true"]')!.replaceChildren();options.afterKeys?.();}
      }
      socket.send(JSON.stringify({id:message.id,result}));
    }catch(error){socket.send(JSON.stringify({id:message.id,error:{message:String(error)}}));}
  }));
  server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as {port:number}).port;
  const receipt={handle:'123',pid:456,startedAt:'123456789',minimized:options.minimized??true};
  const desktop=new DesktopBridge({adminWindow:{inspect:async()=>{events.push('inspect');return receipt;},restore:async()=>{events.push('restore');if(options.restoreError)throw Error('restore failed');},reminimize:async()=>{events.push('minimize');return options.reminimize??true;}}});
  t.after(async()=>{await desktop.close();for(const client of wss.clients)client.terminate();await new Promise<void>(done=>wss.close(()=>done()));server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));dom.window.close();});
  return {desktop,dom,events,base:{endpoint:`http://127.0.0.1:${port}`,targetId:'target'},keys:()=>keys};
}
test('direct screenshot uses page pixels and never restores an already rendering window',async t=>{
  const f=await fixture(t),shot=await f.desktop.captureAdminPage(f.base);assert.deepEqual(shot.png,png);assert.equal(shot.restored,false);assert.deepEqual(f.events,['capture']);
});
test('admin screenshot discovery accepts an identifiable loading page without requiring ordinary chat messages',async t=>{
  const f=await fixture(t);f.dom.window.document.querySelector('[data-testid="conversation-view"]')!.remove();
  const base=await f.desktop.resolveAdminWindow([f.base.endpoint]);assert.deepEqual(base,f.base);
  assert.equal((await f.desktop.captureAdminPage(base)).png.length,png.length);
  await assert.rejects(f.desktop.recoveryState(base),/布局|面板|现有会话/);
});
test('a timed-out minimized capture closes its connection, restores the verified window and restores minimization',async t=>{
  const f=await fixture(t,{shots:['hang','png']}),shot=await f.desktop.captureAdminPage(f.base);assert.deepEqual(shot.png,png);assert.equal(shot.restored,true);assert.deepEqual(f.events,['capture','inspect','restore','capture','minimize']);
});
test('failed retry or partially failed restoration still attempts to return the window to its original state',async t=>{
  for(const options of [{shots:['error','error'] as const},{shots:['error'] as const,restoreError:true}]){
    const f=await fixture(t,{...options,shots:[...options.shots]});await assert.rejects(f.desktop.captureAdminPage(f.base));assert.equal(f.events.at(-1),'minimize');
  }
});
test('invalid page identity and a non-minimized window never trigger arbitrary window restoration',async t=>{
  const foreign=await fixture(t,{brand:false});await assert.rejects(foreign.desktop.captureAdminPage(foreign.base),/不是 Antigravity/);assert.deepEqual(foreign.events,[]);
  const normal=await fixture(t,{shots:['error'],minimized:false});await assert.rejects(normal.desktop.captureAdminPage(normal.base),/并未最小化/);assert.deepEqual(normal.events,['capture','inspect']);
});
test('a foreground-user takeover returns the screenshot with a warning rather than hiding the window',async t=>{
  const f=await fixture(t,{shots:['error','png'],reminimize:false}),shot=await f.desktop.captureAdminPage(f.base);assert.match(shot.restoreWarning!,/前台使用/);
});
test('clear verifies the exact draft, backs off on changed identity and confirms an empty composer without sending',async t=>{
  const f=await fixture(t),before=await f.desktop.recoveryState(f.base);let checks=0;
  await f.desktop.clearAdminComposer(f.base,before,()=>{checks++;});assert.equal((await f.desktop.recoveryState(f.base)).draft,'');assert.equal(f.keys(),4);assert.ok(checks>=5);
  f.dom.window.document.querySelector('[contenteditable="true"]')!.textContent='new manual draft';
  await assert.rejects(f.desktop.clearAdminComposer(f.base,before,()=>{}),/现场已变化/);assert.equal(f.keys(),4);
});
test('an apparently idle UI cannot authorize clear when native execution is running or its status is unreadable',async t=>{
  const f=await fixture(t);
  (f.dom.window as any).fetch=async()=>({ok:true,json:async()=>({status:'CASCADE_RUN_STATUS_RUNNING',trajectory:{cascadeId:id,steps:[]}})});
  const state=await f.desktop.recoveryState(f.base);assert.equal(state.busy,false);assert.equal(state.nativeIdle,false);
  await assert.rejects(f.desktop.clearAdminComposer(f.base,state,()=>{}),/无法确认原生/);assert.equal(f.keys(),0);
  (f.dom.window as any).fetch=async()=>({ok:false});await assert.rejects(f.desktop.recoveryState(f.base),/原生执行状态/);
});
test('DOM removal verifies the actual attachment button and refuses unknown or incomplete uploads',async t=>{
  const f=await fixture(t),document=f.dom.window.document,input=document.querySelector('[contenteditable="true"]')!;input.textContent='';
  const card=document.createElement('div');card.dataset.testid='input-attachment';card.innerHTML='<button data-testid="input-attachment-open" aria-label="Open one.png"></button><button data-testid="input-attachment-remove" aria-label="Remove one.png"></button><img alt="Image attachment" src="data:image/png;base64,fixture">';
  const image=card.querySelector('img')!;Object.defineProperty(image,'complete',{value:true,configurable:true});Object.defineProperty(image,'naturalWidth',{value:1,configurable:true});Object.defineProperty(image,'naturalHeight',{value:1,configurable:true});
  document.querySelector('[data-testid="agent-input-box"]')!.append(card);let removed=0;card.querySelector('[data-testid="input-attachment-remove"]')!.addEventListener('click',()=>{removed++;card.remove();});
  const before=await f.desktop.recoveryState(f.base);assert.equal(before.attachments[0].ready,true,JSON.stringify({attachment:before.attachments[0],complete:image.complete,width:image.naturalWidth,html:card.outerHTML}));
  const wrong={...before,attachments:[{...before.attachments[0],name:'other.png'}]};assert.throws(()=>f.dom.window.eval(recoveryActionExpression(wrong,'remove-first')),/现场已变化/);assert.equal(removed,0);
  await f.desktop.clearAdminComposer(f.base,before,()=>{});assert.equal(removed,1);assert.equal((await f.desktop.recoveryState(f.base)).attachments.length,0);
});
