import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { conversationRepliesExpression } from '../src/desktop-replies.js';

test('the local reply reader pages history and returns only completed public response fields from the requested user turn',async()=>{
  const id='aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
  const user=(text:string)=>({type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text},{item:{rule:{ruleName:'qq-bridge-persona.md',rulePath:'file:///fixture/persona.md',description:'DO_NOT_RETURN_PERSONA_BODY'}}}]}});
  const reply=(response:string,messageId:string,status='CORTEX_STEP_STATUS_DONE')=>({type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',status,plannerResponse:{response,messageId,thinking:'DO_NOT_RETURN_THINKING',toolCalls:[{secret:'DO_NOT_RETURN_TOOL_RESULT'}]}});
  const steps=[user('Older'),reply('Old reply','old'),user('/schedule reminder'),reply('Scheduled','initial'),
    {type:'CORTEX_STEP_TYPE_GENERIC',taskDetails:{id:'task-4'}},user('Manual next question'),reply('Unrelated','manual'),
    {type:'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',systemMessage:{eventType:'task_notification',agentMessage:{sender:'task-4'}}},reply('OK','timer')];
  const dom=new JSDOM('<body class="theme-standalone"><div class="agy-shell"></div></body>',{url:'https://127.0.0.1:12345/c/'+id,runScripts:'outside-only'});
  const calls:string[]=[];
  try {
    (dom.window as any).__APP_CONFIG__={csrfToken:'local-secret'};
    (dom.window as any).fetch=async(url:string,init:any)=>{
      calls.push(url);
      assert.equal(init.headers['x-codeium-csrf-token'],'local-secret');
      const body=JSON.parse(init.body);assert.equal(body.cascadeId,id);
      return {ok:true,json:async()=>url.endsWith('/GetCascadeTrajectory')?{trajectory:{cascadeId:id,steps:steps.slice(0,4)},numTotalSteps:steps.length}:{steps:steps.slice(body.stepOffset)}};
    };
    const actual=await dom.window.eval(conversationRepliesExpression('id:'+id,1));
    assert.deepEqual(JSON.parse(JSON.stringify(actual)),{turn:1,prompt:'/schedule reminder',ended:false,replies:[{id:'3:initial',text:'Scheduled',done:true},{id:'8:timer',text:'OK',done:true}]});
    assert.equal(calls.length,2);
    assert.doesNotMatch(JSON.stringify(actual),/local-secret|DO_NOT_RETURN|Unrelated|qq-bridge-persona/);
    const old=await dom.window.eval(conversationRepliesExpression('id:'+id,'/schedule reminder'));
    assert.equal(old.turn,1);
    const manual=await dom.window.eval(conversationRepliesExpression('id:'+id,2));
    assert.deepEqual(JSON.parse(JSON.stringify(manual.replies)),[{id:'6:manual',text:'Unrelated',done:true}]);
    assert.equal(dom.window.location.pathname,'/c/'+id);
    assert.equal(dom.window.document.querySelector('input'),null);
  } finally {dom.window.close();}
});
