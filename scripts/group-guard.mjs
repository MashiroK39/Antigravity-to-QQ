// Native Antigravity hook. No shell evaluation or model-controlled file access.
import {DatabaseSync} from 'node:sqlite';
import {lstatSync} from 'node:fs';
import {GROUP_MARKER,GROUP_TOOL_DENIED,groupToolDecision} from '../src/group-guard-policy.ts';
const args=process.argv.slice(2),event=args[3];
const blocked=()=>event==='invocation'?{terminationBehavior:'terminate',injectSteps:[{errorMessage:{userMessage:'QQ 群聊保护状态不可用，已停止本轮执行。'}}]}:{decision:'deny',reason:GROUP_TOOL_DENIED};
let output=blocked(),db;
try{
  if(args.length!==4||args[0]!=='--database'||args[2]!=='--event'||!['tool','invocation'].includes(event))throw Error('Invalid hook arguments');
  let text='';for await(const chunk of process.stdin){text+=chunk;if(Buffer.byteLength(text)>1024*1024)throw Error('Input too large');}
  const input=JSON.parse(text),id=input.conversationId;
  if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))throw Error('Invalid conversation');
  const stat=lstatSync(args[1]);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw Error('Invalid policy database');
  db=new DatabaseSync(args[1]);db.exec('PRAGMA busy_timeout=3000');
  let group=!!db.prepare('SELECT 1 FROM group_guard_conversations WHERE conversation_id=?').get(id);
  const ticket=typeof input.lastUserInput==='string'?input.lastUserInput.match(GROUP_MARKER)?.[1]:undefined;
  if(!group&&ticket){
    const row=db.prepare("SELECT t.id FROM group_guard_tickets g JOIN tasks t ON t.id=g.task_id WHERE g.ticket=? AND t.source='qq' AND json_extract(t.route,'$.kind')='group'").get(ticket);
    if(row){db.prepare('INSERT OR IGNORE INTO group_guard_conversations VALUES (?,?)').run(id,Date.now());group=true;}
  }
  if(!group)group=!!db.prepare("SELECT 1 FROM sessions WHERE kind='group' AND json_extract(binding,'$.conversationKey')=?").get('id:'+id);
  output=event==='invocation'?{}:group?await groupToolDecision(input.toolCall):{decision:'allow'};
  if(group)db.prepare('INSERT INTO group_guard_audit(conversation_id,tool_name,decision,created_at) VALUES (?,?,?,?)').run(id,event==='invocation'?'__invocation':String(input.toolCall?.name??'unknown').slice(0,200),output.decision??'allow',Date.now());
}catch{output=blocked();}finally{try{db?.close();}catch{}}
// ASCII JSON also survives Windows shells configured with a non-UTF-8 code page.
process.stdout.write(JSON.stringify(output).replace(/[^\x00-\x7f]/g,char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0')),()=>process.exit(0));
