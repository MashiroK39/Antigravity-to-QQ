import {dashboardHtml} from './dashboard-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { taskHistoryFixture } from './task-history-fixture.js';

async function eventually(condition:()=>boolean,message:string) {
  const deadline=Date.now()+2000;
  while(!condition()){if(Date.now()>=deadline)assert.fail(message);await delay(2);}
}
function dashboard() {
  const state:any={
    config:{enabled:false,allowedUserIds:['12345'],allowedGroupIds:[],endpoints:['http://127.0.0.1:9222'],generation:{model:'model-a',thinkingLevel:'low'}},
    qq:{connectionCount:1},bridge:{blockers:[],hasUnfinishedTasks:false},personas:[],sessions:[],tasks:[],
  };
  const catalog={current:{model:'model-a',thinkingLevel:'low',label:'Model A'},models:['a','b'].map(id=>({id:'model-'+id,label:'Model '+id.toUpperCase(),available:true,defaultThinkingLevel:'low',thinkingLevels:[{id:'low',label:'Low',available:true},{id:'high',label:'High',available:true}]}))};
  const requests:Array<{url:string;method:string;body?:string}>=[],errors:string[]=[];
  let polling!:()=>Promise<void>;
  const dom=new JSDOM(dashboardHtml(),{url:'http://127.0.0.1:18300/#token=automatic-window-fixture',runScripts:'dangerously',beforeParse(window){
    window.addEventListener('error',event=>{errors.push(event.message);event.preventDefault();});
    window.setInterval=((callback:()=>Promise<void>)=>{polling=callback;return 1;}) as any;
    (window as any).fetch=async(url:string,init:RequestInit={})=>{
      requests.push({url,method:init.method||'GET',body:init.body as string|undefined});
      assert.equal((init.headers as Record<string,string>).Authorization,'Bearer automatic-window-fixture');
      let value:unknown;
      if(url==='/api/status/summary')value=state;
      else if(url.startsWith('/api/tasks?'))value=taskHistoryFixture(url);
      else if(url==='/api/media-cache')value={bytes:0,fileCount:0,taskCount:0,protectedTaskCount:0,running:false};
      else if(url==='/api/generation-options'&&init.method==='POST'){assert.deepEqual(JSON.parse(String(init.body)),{});value=catalog;}
      else {errors.push('Unexpected request: '+url);throw Error('Unexpected fixture request');}
      return {ok:true,json:async()=>structuredClone(value)};
    };
  }});
  const element=<T extends HTMLElement=HTMLElement>(id:string)=>dom.window.document.getElementById(id) as T;
  const readButton=()=>element<HTMLButtonElement>('load-generation');
  const readCount=()=>requests.filter(request=>request.url==='/api/generation-options').length;
  const change=(id:string,value:string)=>{const select=element<HTMLSelectElement>(id);select.value=value;select.dispatchEvent(new dom.window.Event('change'));};
  const ready=()=>eventually(()=>element('binding').textContent!.includes('QQ 桥接使用独立工作窗口')&&!readButton().disabled,'Unbound automatic-window UI should finish loading');
  const read=async()=>{const before=readCount();readButton().click();await eventually(()=>readCount()===before+1&&!readButton().disabled&&element('notice').textContent==='操作完成','Automatic model catalog read should finish');};
  return {dom,state,requests,errors,element,readButton,readCount,change,ready,read,poll:()=>polling(),close:()=>dom.window.close()};
}

test('unbound paused UI reads model options automatically, translates its binding explanation and preserves global task guards',async()=>{
  const h=dashboard();
  try {
    await h.ready();assert.equal(Object.hasOwn(h.state.config,'desktop'),false);assert.equal(h.readButton().disabled,false);
    h.state.bridge.parallelLimit=4;h.state.bridge.runningTaskIds=['task-a','task-b'];await h.poll();
    assert.match(h.element('status').textContent!,/运行任务 2 \/ 4/);
    assert.equal(h.element('binding').textContent,'QQ 桥接使用独立工作窗口；尚未选择本地联调会话');
    const requestCount=h.requests.length;
    h.change('ui-language','en');
    await eventually(()=>h.dom.window.document.documentElement.lang==='en','English selection should apply');
    assert.equal(h.element('binding').textContent,'QQ bridging uses dedicated worker windows; no local test conversation is selected');
    assert.doesNotMatch(h.element('binding').textContent!,/\p{Script=Han}/u);
    assert.match(h.element('status').textContent!,/Running tasks: 2 \/ 4/);
    h.change('ui-language','zh-CN');assert.equal(h.requests.length,requestCount,'Changing language must not trigger discovery or any API');
    await h.read();assert.equal(h.readCount(),1);assert.match(h.element('generation-current').textContent!,/Model A/);
    for(const condition of ['enabled','active','unfinished','blocker','no-endpoints']) {
      h.state.config.enabled=condition==='enabled';h.state.config.endpoints=condition==='no-endpoints'?[]:['http://127.0.0.1:9222'];
      h.state.bridge.activeTaskId=condition==='active'?'running-task':undefined;
      h.state.bridge.hasUnfinishedTasks=condition==='unfinished';h.state.bridge.blockers=condition==='blocker'?['historical-task']:[];
      await h.poll();assert.equal(h.readButton().disabled,true,condition);
      h.readButton().click();assert.equal(h.readCount(),1,condition+' must not open a model menu');
    }
    h.state.config.enabled=false;h.state.bridge.activeTaskId=undefined;h.state.bridge.hasUnfinishedTasks=false;h.state.bridge.blockers=[];
    h.state.config.desktop={endpoint:'http://127.0.0.1:9222',targetId:'manual',conversationKey:'id:manual',targetTitle:'Manual window',conversationTitle:'Local test'};
    await h.poll();assert.equal(h.readButton().disabled,false,'An explicit window remains readable even when the discovery endpoint list is empty');
    await h.read();assert.equal(h.readCount(),2);assert.deepEqual(h.errors,[]);
  } finally {h.close();}
});

test('changing discovery endpoints invalidates an automatic model catalog but retains unsaved model and reasoning selections',async()=>{
  const h=dashboard();
  try {
    await h.ready();await h.read();
    h.change('generation-model','model-b');h.change('generation-thinking','high');
    h.state.config.endpoints=['http://127.0.0.1:9223'];await h.poll();
    const model=h.element<HTMLSelectElement>('generation-model'),thinking=h.element<HTMLSelectElement>('generation-thinking');
    assert.equal(model.value,'model-b');assert.equal(thinking.value,'high');assert.match(model.selectedOptions[0].textContent!,/保留值.*尚未验证/);
    assert.match(h.element('generation-load-state').textContent!,/运行窗口或调试地址已改变/);
    assert.equal(h.element('generation-current').textContent,'');assert.equal(h.readCount(),1,'Polling must invalidate without opening a new menu');
    h.element('save-generation').click();
    await eventually(()=>h.element('notice').textContent!.includes('请先从桌面读取'),'Stale catalog must not be used to save a model selection');
    assert.equal(h.requests.some(request=>request.url==='/api/settings'),false);assert.equal(model.value,'model-b');assert.equal(thinking.value,'high');
    assert.deepEqual(h.state.config.generation,{model:'model-a',thinkingLevel:'low'});assert.deepEqual(h.errors,[]);
  } finally {h.close();}
});
