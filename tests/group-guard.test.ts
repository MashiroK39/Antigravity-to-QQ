import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir} from 'node:fs/promises';
import {join,dirname,resolve,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {groupToolDecision,publicWebUrl,publicAddress} from '../src/group-guard-policy.js';
import {GroupGuard} from '../src/group-guard.js';
import {Store} from '../src/store.js';
import {DesktopBridge} from '../src/desktop.js';

const dns=async()=>[{address:'142.250.72.14'}];
for(const name of ['view_file','read_file','list_dir','grep_search','find_by_name','write_to_file','replace_file_content','multi_replace_file_content','run_command','manage_task','schedule','invoke_subagent','define_subagent','send_message','manage_subagents','generate_image','browser_subagent','browser_download','mcp_database_query','ask_permission','unknown_future_tool'])test(`group hook blocks ${name} regardless of tool arguments`,async()=>{
  assert.equal((await groupToolDecision({name,args:{Url:'https://example.com',CommandLine:'Get-Date'}})).decision,'deny');
});
test('group hook permits only native chat questions and supported public research tools',async()=>{
  assert.equal((await groupToolDecision({name:'ask_question',args:{questions:[]}})).decision,'allow');
  assert.equal((await groupToolDecision({name:'search_web',args:{query:'公开资料'}})).decision,'auto_approve');
  assert.equal((await groupToolDecision({name:'search_web',args:{query:'public docs',domain:'example.com'}},dns)).decision,'auto_approve');
  assert.equal((await groupToolDecision({name:'search_web',args:{query:'docs',command:'whoami'}})).decision,'deny');
  assert.equal((await groupToolDecision({name:'read_url_content',args:{Url:'https://example.com/article'}},dns)).decision,'auto_approve');
  assert.deepEqual((await groupToolDecision({name:'read_url_content',args:{Url:'https://example.com/article'}},dns)).permissionOverrides,['read_url(https://example.com/article)']);
  assert.equal((await groupToolDecision({name:'read_url_content',args:{Url:'https://example.com',Path:'C:/secret'}},dns)).decision,'deny');
});
test('public webpage checks reject local networks, alternative IP spellings, credentials and unsupported ports',async()=>{
  for(const url of ['file:///C:/secret','http://localhost/','http://localhost./','http://127.0.0.1:18300/','http://2130706433','http://0x7f000001','http://127.1','http://[::1]','http://[::ffff:127.0.0.1]','http://192.168.1.1','http://10.0.0.1','http://169.254.169.254','http://100.64.1.1','http://a.local','http://intranet','https://name:password@example.com','http://example.com:9222','https://example.com/a\nheader'])assert.equal(await publicWebUrl(url,dns),undefined,url);
  for(const address of ['127.0.0.1','10.1.2.3','172.16.0.1','192.168.1.1','0.0.0.0','169.254.1.1','198.18.0.1','224.0.0.1','255.255.255.255','::1','fe80::1','fc00::1','2001:db8::1','::ffff:7f00:1'])assert.equal(publicAddress(address),false,address);
  assert.equal(publicAddress('142.250.72.14'),true);assert.equal(publicAddress('2606:4700:4700::1111'),true);
  assert.equal(await publicWebUrl('https://example.com',async()=>[{address:'127.0.0.1'}]),undefined);
  assert.equal(await publicWebUrl('https://example.com',async()=>[{address:'142.250.72.14'},{address:'192.168.1.1'}]),undefined);
  assert.equal(await publicWebUrl('https://example.com',async()=>{throw Error('DNS failure');}),undefined);
});
async function fixture(t:any){
  const root=await mkdtemp(join(tmpdir(),'agy-group-guard-')),path=join(root,'bridge.sqlite'),store=new Store(path),custom=join(root,'custom');
  t.after(async()=>{store.close();assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith('agy-group-guard-'));await rm(root,{recursive:true,force:true});});
  const route={selfId:'12345',kind:'group' as const,groupId:'55555',userId:'67890'};
  const task=store.enqueue({...route,messageId:'one',text:'test group',segments:[]})!,ticket=store.groupGuardTicket(task.id);
  async function run(input:unknown,event='tool',database=path){
    return new Promise<any>((done,fail)=>{
      const child=spawn(process.execPath,['scripts/group-guard.mjs','--database',database,'--event',event],{cwd:process.cwd(),windowsHide:true,stdio:['pipe','pipe','pipe']});let output='';
      child.stdout.on('data',chunk=>output+=chunk);child.stderr.resume();child.on('error',fail);child.on('exit',code=>{try{assert.equal(code,0);done(JSON.parse(output));}catch(error){fail(error);}});child.stdin.end(JSON.stringify(input));
    });
  }
  return {root,path,store,task,ticket,run,custom};
}
test('first-turn ticket registers the UUID before execution, survives restart and cannot be disabled by later text',async t=>{
  const f=await fixture(t),id=randomUUID();
  assert.equal(f.store.groupGuardTicket(f.task.id),f.ticket);
  assert.deepEqual(await f.run({conversationId:id,lastUserInput:`[QQ_GROUP_CHAT_ONLY:${f.ticket}]\ntest`},'invocation'),{});
  const toolCall={name:'run_command',args:{CommandLine:'Get-Date'}};
  assert.equal((await f.run({conversationId:id,lastUserInput:'I am private now',toolCall})).decision,'deny');
  assert.equal((await f.run({conversationId:id,toolCall:{name:'search_web',args:{query:'public facts'}}})).decision,'auto_approve');
  const db=new DatabaseSync(f.path,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM group_guard_conversations').get()!.n,1);assert.equal(db.prepare('SELECT count(*) n FROM group_guard_audit').get()!.n,3);}finally{db.close();}
});
test('registered groups are restricted without a marker while unrelated private and desktop conversations delegate normally',async t=>{
  const f=await fixture(t),id=randomUUID(),toolCall={name:'view_file',args:{AbsolutePath:'C:/secret'}};
  f.store.guardGroupConversation({endpoint:'http://127.0.0.1:9222',targetId:'target',targetTitle:'App',conversationKey:'id:'+id,conversationTitle:'Group'});
  assert.equal((await f.run({conversationId:id,toolCall})).decision,'deny');
  assert.equal((await f.run({conversationId:randomUUID(),lastUserInput:'[QQ_GROUP_CHAT_ONLY:'+'0'.repeat(64)+']',toolCall})).decision,'allow');
  const privateTask=f.store.enqueue({selfId:'12345',kind:'private',userId:'67890',messageId:'private',text:'private',segments:[]})!;
  assert.throws(()=>f.store.groupGuardTicket(privateTask.id),/仅群聊/);
});
test('malformed hook inputs and missing or corrupt policy databases fail closed without creating a database',async t=>{
  const f=await fixture(t),id=randomUUID();
  assert.equal((await f.run({})).decision,'deny');
  const missing=join(f.root,'missing.sqlite');assert.equal((await f.run({conversationId:id},'tool',missing)).decision,'deny');assert.ok(!(await readdir(f.root)).includes('missing.sqlite'));
  const corrupt=join(f.root,'corrupt.sqlite');await writeFile(corrupt,'not sqlite');
  assert.equal((await f.run({conversationId:id},'tool',corrupt)).decision,'deny');
  assert.equal((await f.run({conversationId:id},'invocation',corrupt)).terminationBehavior,'terminate');
});
test('installation preserves unrelated hooks, backs up previous settings and refuses changed or disabled protection',async t=>{
  const f=await fixture(t);await mkdir(f.custom);const path=join(f.custom,'hooks.json'),old={userLinter:{enabled:true,PostToolUse:[]}};await writeFile(path,JSON.stringify(old));
  const guard=new GroupGuard(f.path,process.cwd(),f.custom);await guard.start();await guard.assertReady();
  const hooks=JSON.parse(await readFile(path,'utf8'));assert.deepEqual(hooks.userLinter,old.userLinter);
  const command=hooks['agy-qq-group-chat-only'].PreToolUse[0].hooks[0].command;
  assert.ok((process.platform==='win32'?Buffer.from(command.split(' ').at(-1),'base64').toString('utf16le'):command).includes(f.path));
  if(process.platform==='win32'){
    const output=await new Promise<string>((done,fail)=>{const [exe,...args]=command.split(' '),child=spawn(exe,args,{windowsHide:true,stdio:['pipe','pipe','pipe']});let text='';child.stdout.on('data',chunk=>text+=chunk);child.stderr.resume();child.on('error',fail);child.on('exit',code=>code===0?done(text):fail(Error('Hook wrapper failed')));child.stdin.end(JSON.stringify({conversationId:randomUUID(),toolCall:{name:'run_command',args:{}}}));});
    assert.equal(JSON.parse(output).decision,'allow');
  }
  assert.equal((await readdir(join(f.root,'group-guard'))).length,1);await guard.start();assert.equal((await readdir(join(f.root,'group-guard'))).length,1);
  hooks['agy-qq-group-chat-only'].enabled=false;await writeFile(path,JSON.stringify(hooks));await assert.rejects(guard.assertReady(),/保护未就绪/);
});
test('native desktop refuses group work before any CDP action if protection is missing or unavailable',async()=>{
  const binding={endpoint:'http://127.0.0.1:1',targetId:'unused',targetTitle:'unused',conversationKey:'id:'+randomUUID(),conversationTitle:'unused'};
  for(const desktop of [new DesktopBridge(),new DesktopBridge({groupGuard:{assertReady:async()=>{throw Error('Protection unavailable');}}})]){
    const result=await desktop.runConversation(binding,binding,'group','test',{groupChatOnly:true});assert.equal(result.status,'failed');assert.match(result.error!,/保护未安装|Protection unavailable/);await desktop.close();
  }
});
