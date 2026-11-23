import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readQuestionsExpression, decideApprovalExpression } from '../src/desktop-questions.js';
import type { ApprovalDecision } from '../src/approvals.js';

const root='aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',trajectory='eeeeeeee-1111-2222-3333-ffffffffffff';
const childId='cccccccc-1111-2222-3333-dddddddddddd',childTrajectory='11111111-2222-3333-4444-555555555555';
const time=(second:number)=>`2026-11-22T00:00:${String(second).padStart(2,'0')}.000Z`;

function fixture(action='execute_url') {
  const dom=new JSDOM('<body class="theme-standalone"><div class="agy-shell"></div></body>',{url:`https://127.0.0.1/c/${root}`,runScripts:'outside-only'});
  const win=dom.window as any;win.TextDecoder=TextDecoder;win.__APP_CONFIG__={csrfToken:'PRIVATE-CSRF'};
  const steps:any[]=[{type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text:'Check this task'}]},metadata:{createdAt:time(1)}},
    {type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',status:'CORTEX_STEP_STATUS_DONE',plannerResponse:{response:'准备处理'},metadata:{createdAt:time(2)}},
    {type:'CORTEX_STEP_TYPE_GENERIC_TOOL',metadata:{createdAt:time(3)}}];
  const meta={rootConversationId:root,parentConversationId:root,createdAt:time(3),subagentSpec:{typeName:'browser'}};
  const childStep:any={type:'CORTEX_STEP_TYPE_GENERIC_TOOL',status:'CORTEX_STEP_STATUS_WAITING',
    requestedInteraction:{permission:{resource:{action,target:action==='mcp'?'db/query':'https://example.com'},reason:'Public reason'}},
    metadata:{createdAt:time(4),toolCall:{name:'native_tool'},sourceTrajectoryStepInfo:{cascadeId:childId,trajectoryId:childTrajectory,stepIndex:1}},
    toolResult:{output:'PRIVATE-TOOL-OUTPUT'}};
  const child:any={cascadeId:childId,trajectoryId:childTrajectory,metadata:structuredClone(meta),steps:[{type:'CORTEX_STEP_TYPE_USER_INPUT'},childStep]};
  const children:Record<string,any>={[childId]:child};
  const summaries:any={[childId]:{trajectoryType:'CORTEX_TRAJECTORY_TYPE_CASCADE',createdTime:time(3),trajectoryMetadata:structuredClone(meta)}};
  const calls:Array<{method:string;body:any}>=[];
  win.fetch=async(url:string,init:any)=>{
    assert.equal(init.headers['x-codeium-csrf-token'],'PRIVATE-CSRF');const method=url.split('/').at(-1)!;
    if(method==='JetboxSubscribeToSummaries') {
      const payload=Buffer.from(JSON.stringify({updates:summaries})),frame=Buffer.alloc(payload.length+5);frame.writeUInt32BE(payload.length,1);payload.copy(frame,5);let done=false;
      return {ok:true,body:{getReader:()=>({read:async()=>{if(done)return {done:true};done=true;return {done:false,value:frame};}})}};
    }
    const body=JSON.parse(init.body);calls.push({method,body});
    if(method==='HandleCascadeUserInteraction')return {ok:true,json:async()=>({})};
    const value=body.cascadeId===root?{trajectory:{cascadeId:root,trajectoryId:trajectory,steps},numTotalSteps:steps.length,status:'CASCADE_RUN_STATUS_RUNNING'}:
      {trajectory:children[body.cascadeId],numTotalSteps:children[body.cascadeId]?.steps.length,status:'CASCADE_RUN_STATUS_RUNNING'};
    return {ok:true,json:async()=>structuredClone(value)};
  };
  return {dom,steps,childStep,child,children,summaries,calls,read:()=>win.eval(readQuestionsExpression('id:'+root,0,'Check this task')),
    submit:(approval:any,decision:ApprovalDecision={allow:true,scope:'once'})=>win.eval(decideApprovalExpression('id:'+root,0,'Check this task',approval,decision))};
}

for(const action of ['read_file','write_file','read_url','execute_url','download_url','mcp'])test(`${action} subagent approval is bound to its parent QQ turn and submitted only to the verified child`,async t=>{
  const f=fixture(action);t.after(()=>f.dom.window.close());
  const snapshot=await f.read(),a=snapshot.approvals[0];assert.ok(a);assert.equal(a.trajectoryId,trajectory);assert.equal(a.stepIndex,2);
  assert.deepEqual(JSON.parse(JSON.stringify(a.source)),{cascadeId:childId,trajectoryId:childTrajectory,stepIndex:1,name:'browser'});
  assert.doesNotMatch(JSON.stringify(snapshot),/PRIVATE/);
  assert.equal((await f.submit(a)).status,'submitted');
  const mutations=f.calls.filter(c=>c.method==='HandleCascadeUserInteraction');
  assert.deepEqual(mutations.map(c=>c.body),[{cascadeId:childId,interaction:{trajectoryId:childTrajectory,stepIndex:1,permission:{allow:true,scope:'PERMISSION_SCOPE_ONCE'}}}]);
  f.childStep.status='CORTEX_STEP_STATUS_DONE';f.childStep.completedInteractions=[{request:f.childStep.requestedInteraction}];delete f.childStep.requestedInteraction;
  f.steps.push({type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',status:'CORTEX_STEP_STATUS_DONE',metadata:{createdAt:time(5)},plannerResponse:{response:'Done'}});
  const completed=await f.read();assert.equal(completed.approvals,undefined);assert.equal(completed.lastInteractionStep,2);assert.equal(completed.lastReplyStep,3);
});

for(const change of ['foreign-root','old-turn','same-time','killed','parent-changed','cycle','target','trajectory','step-source','missing-time','new-turn'])test(`subagent approvals cannot cross task boundaries or accept stale sources: ${change}`,async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());const expected=(await f.read()).approvals[0];
  if(change==='foreign-root')f.summaries[childId].trajectoryMetadata.rootConversationId='ffffffff-1111-2222-3333-aaaaaaaaaaaa';
  if(change==='old-turn')f.summaries[childId].createdTime=time(0);
  if(change==='same-time')f.summaries[childId].createdTime=time(1);
  if(change==='killed')f.summaries[childId].killed=true;
  if(change==='parent-changed')f.child.metadata.parentConversationId='ffffffff-1111-2222-3333-aaaaaaaaaaaa';
  if(change==='cycle')f.summaries[childId].trajectoryMetadata.parentConversationId=childId;
  if(change==='target')f.childStep.requestedInteraction.permission.resource.target='https://different.example';
  if(change==='trajectory')f.child.trajectoryId='ffffffff-1111-2222-3333-aaaaaaaaaaaa';
  if(change==='step-source')f.childStep.metadata.sourceTrajectoryStepInfo.stepIndex=3;
  if(change==='missing-time')delete f.childStep.metadata.createdAt;
  if(change==='new-turn')f.steps.push({type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text:'New turn'}]},metadata:{createdAt:time(6)}});
  if(['parent-changed','trajectory','step-source','missing-time'].includes(change))await assert.rejects(()=>f.submit(expected),/审批/);
  else assert.equal((await f.submit(expected)).status,'stale');
  assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,0);
});

test('nested browser permissions require the entire parent chain to belong to the current QQ turn',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());
  delete f.childStep.requestedInteraction;
  const grandId='99999999-1111-2222-3333-aaaaaaaaaaaa',grandTrajectory='99999999-1111-2222-3333-bbbbbbbbbbbb';
  const meta={rootConversationId:root,parentConversationId:childId,createdAt:time(4),subagentSpec:{typeName:'browser'}};
  f.summaries[grandId]={trajectoryType:'CORTEX_TRAJECTORY_TYPE_CASCADE',createdTime:time(4),trajectoryMetadata:meta};
  f.children[grandId]={cascadeId:grandId,trajectoryId:grandTrajectory,metadata:meta,steps:[{type:'CORTEX_STEP_TYPE_GENERIC_TOOL',status:'CORTEX_STEP_STATUS_WAITING',
    requestedInteraction:{permission:{resource:{action:'execute_url',target:'https://nested.example'}}},
    metadata:{createdAt:time(5),sourceTrajectoryStepInfo:{cascadeId:grandId,trajectoryId:grandTrajectory,stepIndex:0}}}]};
  const a=(await f.read()).approvals[0];assert.equal(a.source.cascadeId,grandId);
  assert.equal((await f.submit(a)).status,'submitted');
  assert.equal(f.calls.find(c=>c.method==='HandleCascadeUserInteraction')!.body.cascadeId,grandId);
  f.summaries[childId].createdTime=time(0);
  assert.equal((await f.submit(a)).status,'stale');
  assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,1);
});
