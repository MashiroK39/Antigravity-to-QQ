import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {approvalCommand,approvalFromSpec,permissionForDecision,type ApprovalDecision,type ApprovalAction} from '../src/approvals.js';
import {readQuestionsExpression,decideApprovalExpression} from '../src/desktop-questions.js';

const id='aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',trajectory='eeeeeeee-1111-2222-3333-ffffffffffff';
const spec={resource:{action:'command',target:'Get-Date -Format o'},persistSuggestionType:'PERSIST_SUGGESTION_TYPE_SUGGESTED',suggestedPersistPattern:'Get-Date',
  actionDescription:'Run Get-Date command',triggerSource:{type:'TYPE_DEFAULT_FALLBACK'},shellName:'powershell'};
const command={commandLine:'Get-Date -Format o',cwd:'C:\\test',shellName:'powershell',combinedOutput:{full:'PRIVATE_TOOL_OUTPUT'}};
const approval=()=>approvalFromSpec(trajectory,2,spec,command)!;
test('native approval shows the full command and preserves the exact native persistence pattern',()=>{
  const a=approval();assert.equal(a.command,'Get-Date -Format o');assert.equal(a.rule,'command(Get-Date)');assert.equal(a.cwd,'C:\\test');
  assert.deepEqual(a.scopes,['once','conversation','global']);assert.doesNotMatch(JSON.stringify(a),/PRIVATE_TOOL_OUTPUT/);
  assert.deepEqual(permissionForDecision(a,{allow:true,scope:'once'}),{allow:true,scope:'PERMISSION_SCOPE_ONCE'});
  assert.deepEqual(permissionForDecision(a,{allow:true,scope:'conversation'}),{allow:true,scope:'PERMISSION_SCOPE_CONVERSATION',persistGrants:{allow:['command(Get-Date)']}});
  assert.deepEqual(permissionForDecision(a,{allow:true,scope:'global'}),{allow:true,scope:'PERMISSION_SCOPE_GLOBAL',persistGrants:{allow:['command(Get-Date)']}});
  assert.deepEqual(permissionForDecision(a,{allow:false,reason:'换种方法'}),{allow:false,scope:'PERMISSION_SCOPE_ONCE',userDenyInstruction:'换种方法'});
});
for(const policy of [
  {persistSuggestionType:'PERSIST_SUGGESTION_TYPE_BLOCKED'},
  {triggerSource:{type:'TYPE_FORCE_ASK_HOOK'}},
  {triggerSource:{type:'TYPE_EFFECTIVE_GRANT',detail:'Ask rule takes priority'}},
])test(`native restrictions suppress persistent approval scopes: ${JSON.stringify(policy)}`,()=>{
  const a=approvalFromSpec(trajectory,2,{...spec,...policy},command)!;assert.deepEqual(a.scopes,['once']);
  assert.throws(()=>permissionForDecision(a,{allow:true,scope:'global'}),/不允许/);
  assert.equal(permissionForDecision(a,{allow:true,scope:'once'}).scope,'PERMISSION_SCOPE_ONCE');
});
test('scope filtering mirrors native once-only fallback and never invents workspace or project grants',()=>{
  const filtered=approvalFromSpec(trajectory,2,{...spec,approvalScopeFilter:['PERMISSION_SCOPE_CONVERSATION']},command)!;
  assert.deepEqual(filtered.scopes,['once','conversation']);
  const project=approvalFromSpec(trajectory,2,{...spec,approvalScopeFilter:['PERMISSION_SCOPE_PROJECT']},command)!;
  assert.deepEqual(project.scopes,['once']);assert.throws(()=>permissionForDecision(project,{allow:true,scope:'global'}),/不允许/);
});
test('unknown policies fail closed and unrelated permission types are excluded',()=>{
  assert.equal(approvalFromSpec(trajectory,2,{resource:{action:'escalate_admin',target:'anything'}},command),undefined);
  assert.throws(()=>approvalFromSpec(trajectory,2,{...spec,persistSuggestionType:'NEW_POLICY'},command),/不受支持/);
  assert.throws(()=>approvalFromSpec(trajectory,2,{...spec,approvalScopeFilter:['NEW_SCOPE']},command),/不受支持/);
  assert.throws(()=>approvalFromSpec(trajectory,2,{...spec,resource:{action:'command',target:''}},command),/完整命令/);
});
test('approval grammar requires A identity and explicit scope, uses /appr, and supports denial instructions',()=>{
  assert.deepEqual(approvalCommand('/appr A12 once'),{kind:'decide',id:12,decision:{allow:true,scope:'once'}});
  assert.deepEqual(approvalCommand('/appr A12 global'),{kind:'decide',id:12,decision:{allow:true,scope:'global'}});
  assert.deepEqual(approvalCommand('/deny A12 不执行\n请换一种方法'),{kind:'decide',id:12,decision:{allow:false,reason:'不执行\n请换一种方法'}});
  assert.deepEqual(approvalCommand('/approval'),{kind:'show'});
  for(const cmd of ['/approve A12 once','/appr once','/appr 12 once','/appr A0 once','/appr A1','/appr A1 1','/appr A1 workspace','/appr A1 once extra','/deny','/approval A999999999999999999999'])assert.equal(approvalCommand(cmd),undefined,cmd);
});
test('allow shortcuts have fixed scopes and no arguments, and shortcuts accept case-insensitive command names',()=>{
  for(const [command,decision] of [['/ok',{allow:true,scope:'once'}],['/okc',{allow:true,scope:'conversation'}],['/okg',{allow:true,scope:'global'}],['/no',{allow:false}]] as const){
    assert.deepEqual(approvalCommand(command),{kind:'decide',decision});
    assert.deepEqual(approvalCommand('  '+command.toUpperCase()+'  '),{kind:'decide',decision});
  }
  for(const command of ['/okay','/ok A12','/ok once','/okc global','/okg extra','/nope','/ok\n/okg'])assert.equal(approvalCommand(command),undefined,command);
});
test('/no accepts the same denial instruction as /deny, preserving content and the existing length limit',()=>{
  for(const reason of ['请换一种方法','不要执行\n改为解释结果','A12 请换一种方法','请保留“报告.csv”，不要运行 `rm`。','x'.repeat(20000)]){
    const quick=approvalCommand('  /NO  '+reason+'  '),explicit=approvalCommand('/deny A12 '+reason);
    assert.ok(quick?.kind==='decide'&&explicit?.kind==='decide');
    assert.equal(quick.id,undefined);assert.deepEqual(quick.decision,explicit.decision);
    assert.deepEqual(permissionForDecision(approvalFromSpec(trajectory,2,spec,command)!,quick.decision),{allow:false,scope:'PERMISSION_SCOPE_ONCE',userDenyInstruction:reason});
  }
  assert.deepEqual(approvalCommand('/no \n\t'),{kind:'decide',decision:{allow:false}});
  assert.equal(approvalCommand('/no '+'x'.repeat(20001)),undefined);
});
function fixture(permission=structuredClone(spec),toolName?:string){
  const dom=new JSDOM('<body class="theme-standalone"><div class="agy-shell"></div></body>',{url:'https://127.0.0.1:12345/c/'+id,runScripts:'outside-only'});
  (dom.window as any).__APP_CONFIG__={csrfToken:'PRIVATE-CSRF'};
  const step:any={type:'CORTEX_STEP_TYPE_RUN_COMMAND',status:'CORTEX_STEP_STATUS_WAITING',requestedInteraction:{permission:structuredClone(permission)},runCommand:structuredClone(command),metadata:{sourceTrajectoryStepInfo:{cascadeId:id,trajectoryId:trajectory,stepIndex:2},...(toolName?{toolCall:{name:toolName}}:{})}};
  const steps:any[]=[{type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text:'Run date'}]}},{type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',status:'CORTEX_STEP_STATUS_DONE',plannerResponse:{response:'准备执行',thinking:'PRIVATE_THOUGHT'}},step];
  const calls:Array<{method:string;body:any}>=[];let fail=false;
  (dom.window as any).fetch=async(url:string,init:any)=>{
    assert.equal(init.headers['x-codeium-csrf-token'],'PRIVATE-CSRF');const method=url.split('/').at(-1)!,body=JSON.parse(init.body);calls.push({method,body});
    if(method==='HandleCascadeUserInteraction'){if(fail)throw Error('lost response');return {ok:true,json:async()=>({})};}
    return {ok:true,json:async()=>({trajectory:{cascadeId:id,trajectoryId:trajectory,steps},numTotalSteps:steps.length,status:'CASCADE_RUN_STATUS_RUNNING'})};
  };
  return {dom,step,steps,calls,fail:()=>{fail=true;},read:()=>dom.window.eval(readQuestionsExpression('id:'+id,0,'Run date')),
    submit:(decision:ApprovalDecision={allow:true,scope:'once'},expected=approvalFromSpec(trajectory,2,permission,command,toolName)!)=>dom.window.eval(decideApprovalExpression('id:'+id,0,'Run date',expected,decision))};
}

const resources:Array<{action:ApprovalAction;target:string;pattern:string}>=[
  {action:'read_file',target:'E:\\Documents\\报告.txt',pattern:'E:\\Documents'},
  {action:'write_file',target:'E:\\Documents\\report.csv',pattern:'E:\\Documents'},
  {action:'read_url',target:'https://example.com/article',pattern:'example.com'},
  {action:'execute_url',target:'https://example.com/dashboard',pattern:'example.com'},
  {action:'download_url',target:'https://example.com/report.pdf',pattern:'example.com'},
  {action:'mcp',target:'database/query',pattern:'database/query'},
];
for(const resource of resources) {
  const permission={...spec,resource:{action:resource.action,target:resource.target},suggestedPersistPattern:resource.pattern,actionDescription:'Public operation description'};
  test(`${resource.action} reads the public target and submits each allowed scope or denial to the native permission handler`,async t=>{
    const f=fixture(permission,resource.action);t.after(()=>f.dom.window.close());
    const expected=approvalFromSpec(trajectory,2,permission,command,resource.action)!;
    assert.equal(expected.action,resource.action);assert.equal(expected.command,resource.target);
    assert.equal(expected.rule,`${resource.action}(${resource.pattern})`);
    assert.equal(expected.cwd,'');assert.equal(expected.shell,'');assert.deepEqual(expected.execution,{commandLine:'',proposedCommandLine:''});
    const snapshot=await f.read();assert.deepEqual(JSON.parse(JSON.stringify(snapshot.approvals)),[expected]);
    assert.doesNotMatch(JSON.stringify(snapshot),/PRIVATE_|Get-Date|powershell/);
    for(const decision of [{allow:true,scope:'once'},{allow:true,scope:'conversation'},{allow:true,scope:'global'},{allow:false,reason:'请选择其他资源'}] as ApprovalDecision[]) {
      const before=f.calls.length;assert.equal((await f.submit(decision)).status,'submitted');
      const mutations=f.calls.slice(before).filter(c=>c.method==='HandleCascadeUserInteraction');
      assert.equal(mutations.length,1);
      assert.deepEqual(mutations[0].body,{cascadeId:id,interaction:{trajectoryId:trajectory,stepIndex:2,permission:permissionForDecision(expected,decision)}});
    }
  });
  test(`${resource.action} rejects changed target, rule, action and tool identity without a native mutation`,async t=>{
    for(const change of ['target','pattern','action','tool','source','policy']) {
      const f=fixture(permission,resource.action);const expected=approvalFromSpec(trajectory,2,permission,command,resource.action)!;
      try {
        if(change==='target')f.step.requestedInteraction.permission.resource.target='another-target';
        if(change==='pattern')f.step.requestedInteraction.permission.suggestedPersistPattern='*';
        if(change==='action')f.step.requestedInteraction.permission.resource.action=resource.action==='read_file'?'write_file':'read_file';
        if(change==='tool')f.step.metadata.toolCall.name='ask_permission';
        if(change==='policy')f.step.requestedInteraction.permission.persistSuggestionType='PERSIST_SUGGESTION_TYPE_BLOCKED';
        if(change==='source')f.step.metadata.sourceTrajectoryStepInfo.cascadeId='different-conversation';
        if(change==='source')await assert.rejects(()=>f.submit({allow:true,scope:'once'},expected),/归属/);
        else assert.equal((await f.submit({allow:true,scope:'once'},expected)).status,'stale',change);
        assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,0,change);
      } finally {f.dom.window.close();}
    }
  });
  test(`${resource.action} retains the completion boundary after the native request is answered`,async t=>{
    const f=fixture(permission,resource.action);t.after(()=>f.dom.window.close());
    f.step.status='CORTEX_STEP_STATUS_DONE';f.step.completedInteractions=[{request:f.step.requestedInteraction}];delete f.step.requestedInteraction;
    const snapshot=await f.read();assert.equal(snapshot.lastInteractionStep,2);assert.equal(snapshot.approvals,undefined);
  });
}

test('download once-only filters and explicit rule-saving tools expose only native approval choices',async t=>{
  const permission={...spec,resource:{action:'download_url',target:'blob:https://example.com/uuid'},approvalScopeFilter:['PERMISSION_SCOPE_ONCE']};
  const f=fixture(permission,'browser_download');t.after(()=>f.dom.window.close());
  assert.deepEqual(Array.from((await f.read()).approvals[0].scopes),['once']);
  await assert.rejects(()=>f.submit({allow:true,scope:'global'}),/不允许/);assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,0);
  assert.equal((await f.submit()).status,'submitted');
  for(const action of resources.map(r=>r.action)) {
    const p={...spec,resource:{action,target:'native-target'}};
    const rule=approvalFromSpec(trajectory,2,p,{},'ask_permission')!;
    assert.deepEqual(rule.scopes,['conversation','global']);
    assert.throws(()=>permissionForDecision(rule,{allow:true,scope:'once'}),/不允许/);
    const forced=approvalFromSpec(trajectory,2,{...p,triggerSource:{type:'TYPE_FORCE_ASK_HOOK'}},{},'ask_permission')!;
    assert.deepEqual(forced.scopes,[]);assert.throws(()=>permissionForDecision(forced,{allow:true,scope:'global'}),/不允许/);
  }
});
test('desktop reads command approvals with exact identity while excluding tool output and thinking',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());const snapshot=await f.read();assert.deepEqual(JSON.parse(JSON.stringify(snapshot.approvals)),[approval()]);
  assert.equal(snapshot.lastInteractionStep,2);assert.doesNotMatch(JSON.stringify(snapshot),/PRIVATE_/);assert.equal(f.calls.length,1);
});
for(const decision of [{allow:true,scope:'once'},{allow:true,scope:'conversation'},{allow:true,scope:'global'},{allow:false,reason:'请换一种方法'}] as ApprovalDecision[])test(`native interaction sends the exact approval scope and rules: ${JSON.stringify(decision)}`,async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());assert.equal((await f.submit(decision)).status,'submitted');
  const mutation=f.calls.filter(c=>c.method==='HandleCascadeUserInteraction');assert.equal(mutation.length,1);
  assert.deepEqual(mutation[0].body,{cascadeId:id,interaction:{trajectoryId:trajectory,stepIndex:2,permission:permissionForDecision(approval(),decision)}});
});
for(const change of ['command','command-metadata','cwd','policy','answered','next-turn','forged-scope'] as const)test(`stale or broadened native permission cannot receive approval: ${change}`,async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());let expected=approval();
  if(change==='command')f.step.requestedInteraction.permission.resource.target='Other command';
  if(change==='command-metadata')f.step.runCommand.commandLine='Other command';
  if(change==='cwd')f.step.runCommand.cwd='C:\\other';
  if(change==='policy')f.step.requestedInteraction.permission.persistSuggestionType='PERSIST_SUGGESTION_TYPE_BLOCKED';
  if(change==='answered')f.step.status='CORTEX_STEP_STATUS_DONE';
  if(change==='next-turn')f.steps.push({type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{items:[{text:'Next'}]}});
  if(change==='forged-scope')expected={...expected,rule:'command(*)'};
  assert.equal((await f.submit({allow:true,scope:'global'},expected)).status,'stale');assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,0);
});
test('approval connection loss never causes a second native mutation',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());f.fail();assert.equal((await f.submit()).status,'uncertain');assert.equal(f.calls.filter(c=>c.method==='HandleCascadeUserInteraction').length,1);
});
test('completed approval history remains the completion boundary after pending interaction is removed',async t=>{
  const f=fixture();t.after(()=>f.dom.window.close());f.step.status='CORTEX_STEP_STATUS_DONE';f.step.completedInteractions=[{request:f.step.requestedInteraction}];delete f.step.requestedInteraction;
  const result=await f.read();assert.equal(result.lastInteractionStep,2);assert.equal(result.approvals,undefined);
});
