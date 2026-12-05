import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {readNativeCsrf} from '../src/desktop-native-auth.js';
import {nativeRulesExpression} from '../src/desktop-persona-dom.js';
import {conversationRepliesExpression} from '../src/desktop-replies.js';
import {readQuestionsExpression} from '../src/desktop-questions.js';
import {recentConversationsExpression} from '../src/desktop-recents.js';
import {immediateDeliveryExpression} from '../src/desktop-delivery.js';
import {recoveryExpression} from '../src/admin-dom.js';

const id='aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
function fixture(){
  const dom=new JSDOM(`<body class="theme-standalone"><div class="agy-shell"><div data-testid="conversation-row-sidebar" data-cascade-id="${id}" data-selected="true"><a aria-label="Probe"></a></div><section data-testid="conversation-view" data-cascade-id="${id}"><div data-testid="conversation-navigator" data-turn-count="1"></div><div data-testid="user-message"><div data-testid="user-message-content">Probe</div></div><div data-testid="agent-response"><div data-markdown-root>Reply</div></div><div data-testid="cascade-system-message-toolbar"></div><div data-testid="agent-input-box"><div contenteditable="true" role="textbox" data-lexical-editor="true" aria-label="Message input"></div><button aria-label="Send">Send</button></div></section></div></body>`,{url:'https://127.0.0.1/c/'+id,runScripts:'outside-only'});
  (dom.window as any).__APP_CONFIG__={appVersion:'2.38.0'};
  (dom.window as any).TextDecoder=TextDecoder;
  dom.window.localStorage.setItem('agy_session_csrf_token','stored-test-secret');
  return dom;
}

test('native session lookup follows injected config then stored session and never changes either source',()=>{
  const dom=fixture();try{
    const read=()=>dom.window.eval(`(${readNativeCsrf.toString()})()`);
    assert.equal(read(),'stored-test-secret');
    (dom.window as any).__APP_CONFIG__.csrfToken='configured-test-secret';assert.equal(read(),'configured-test-secret');
    assert.equal(dom.window.localStorage.getItem('agy_session_csrf_token'),'stored-test-secret');
    delete (dom.window as any).__APP_CONFIG__.csrfToken;dom.window.localStorage.clear();assert.equal(read(),undefined);
    Object.defineProperty(dom.window,'localStorage',{get(){throw Error('Storage unavailable');}});assert.equal(read(),undefined);
  }finally{dom.window.close();}
});

test('native session lookup rejects remote origins before reading credentials',()=>{
  const dom=new JSDOM('',{url:'https://example.com',runScripts:'outside-only'});try{
    Object.defineProperty(dom.window,'localStorage',{get(){throw Error('Must not access storage');}});
    assert.throws(()=>dom.window.eval(`(${readNativeCsrf.toString()})()`),/来源不受支持/);
  }finally{dom.window.close();}
});

const probes=[
  ['rules',()=>nativeRulesExpression()],
  ['replies',()=>conversationRepliesExpression('id:'+id,0)],
  ['questions',()=>readQuestionsExpression('id:'+id,0,'Probe')],
  ['recents',()=>recentConversationsExpression([])],
  ['delivery',()=>immediateDeliveryExpression()],
  ['recovery',()=>recoveryExpression()],
] as const;
for(const [name,expression] of probes)test(`${name} supports a reloaded native window using its stored session without leaking it`,async()=>{
  const dom=fixture();try{
    const calls:string[]=[];
    (dom.window as any).fetch=async(url:string,options:any)=>{
      assert.equal(options.headers['x-codeium-csrf-token'],'stored-test-secret');
      calls.push(url);
      const method=url.split('/').at(-1);
      if(method==='JetboxSubscribeToState'||method==='JetboxSubscribeToSummaries'){
        const payload=Buffer.from(JSON.stringify(method==='JetboxSubscribeToState'?{userConfig:{userSettings:{}}}:{updates:{}}));
        const frame=Buffer.alloc(5+payload.length);frame.writeUInt32BE(payload.length,1);payload.copy(frame,5);let read=false;
        return {ok:true,body:{getReader:()=>({read:async()=>{if(read)return {done:true};read=true;return {value:frame,done:false};}})}};
      }
      const steps=[{type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text:'Probe'}]},status:'CORTEX_STEP_STATUS_DONE'}];
      return {ok:true,json:async()=>method==='GetAllRules'?{memories:[]}:{status:'CASCADE_RUN_STATUS_IDLE',trajectory:{cascadeId:id,trajectoryId:id,steps},numTotalSteps:steps.length}};
    };
    const result=await dom.window.eval(expression());
    assert.ok(calls.length>0);assert.doesNotMatch(JSON.stringify(result),/stored-test-secret/);
    assert.equal(dom.window.location.pathname,'/c/'+id);
    assert.equal(dom.window.document.querySelector('[contenteditable]')!.textContent,'');
  }finally{dom.window.close();}
});

