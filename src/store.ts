import { DatabaseSync, backup } from 'node:sqlite';
import { randomUUID, randomBytes } from 'node:crypto';
import type { ConversationSession, DesktopBinding, DesktopImage, DesktopProject, IncomingImage, IncomingMessage, IncomingFile, TaskFile, PersonaProfile, ReplyWatchAnchor, Route, TaskStatus } from './types.js';
import { MAX_PERSONA_PROFILES, PersonaError, personaFields, personaId } from './personas.js';
import { nativeCommand } from './native-commands.js';
import { projectNumber, validProject } from './projects.js';
import type { DesktopQuestion, QuestionAnswer } from './desktop-questions.js';
import {permissionForDecision,type DesktopApproval,type ApprovalDecision} from './approvals.js';
import type {PersonaRuleMetadata} from './persona-rules.js';
import { MEDIA_LIMITS } from './media.js';
import { FILE_LIMITS } from './files.js';
import { modelCommand, normalizeGeneration } from './conversation-generation.js';
import type { GenerationSettings } from './types.js';
import type { GenerationModel } from './desktop-model-dom.js';
import { attachNumber } from './desktop-recents.js';

export type Task = {
  id: string; dedupe_key: string; source: 'qq' | 'local'; route: Route; prompt: string;
  operation: 'message' | 'new_session' | 'switch_session' | 'rename_session' | 'compact' | 'schedule' | 'project_session' | 'model' | 'recent' | 'attach';
  attach_binding?: DesktopBinding;
  project?: DesktopProject;
  status: TaskStatus; result: string | null; error: string | null;
  created_at: number; updated_at: number;
  session_key: string; sender_name: string | null; mentioned: number; submitted_prompt: string | null;
  input_images: IncomingImage[]; attachments: DesktopImage[]; result_images: DesktopImage[];
  input_files?: IncomingFile[]; files?: TaskFile[]; result_files?: TaskFile[];
  reply_to_id?: string | null;
  media_cleaned_at: number | null;
  persona_rule?:PersonaRuleMetadata;
};
type PrivateConversation = { number: number; binding: DesktopBinding; missing: boolean };
export type ReplyWatch = {task:Task;binding:DesktopBinding;turn:number;prompt:string;next:number;lastId:string|null};
export type QuestionRun = {task:Task;binding:DesktopBinding;turn:number;prompt:string;trajectoryId:string;resumedAt:number|null};
export type SavedQuestion = {id:number;taskId:string;question:DesktopQuestion;answers:Array<QuestionAnswer|null>;
  status:'pending'|'submitting'|'submitted'|'uncertain'|'closed';notified:boolean};
export type SavedApproval={id:number;taskId:string;approval:DesktopApproval;status:SavedQuestion['status'];notified:boolean;
  actorId:string|null;decision:ApprovalDecision|null;decidedAt:number|null;createdAt:number;updatedAt:number;outcome:'submitted'|'uncertain'|'stale'|null};

export function switchSessionNumber(command: string): number | undefined {
  const match = /^\/(?:switch|sw)\s+([1-9][0-9]*)$/.exec(command.trim());
  if (!match) return undefined;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? number : undefined;
}
function privateMessagePart(message: IncomingMessage, precedingImages: number): string {
  if(message.files?.length)return message.text+'\n'+message.files.map(f=>'〔文件 '+JSON.stringify(f.name)+'〕').join('\n');
  if (!message.images?.length) return message.text;
  let count = 0;
  const marker = () => '〔图片 '+(precedingImages + ++count)+'〕';
  const text = message.segments.map(segment => segment.type === 'image' ? marker()
    : segment.type === 'text' && typeof segment.data.text === 'string' ? segment.data.text : '').join('').trim();
  if (count === message.images.length) return text;
  count = 0;
  return [message.text, ...message.images.map(marker)].join('\n');
}
function conversationName(value: string): string | undefined {
  const name = value.trim().replace(/[ \t]+/g, ' ');
  return name && name.length <= 70 && !/[\p{Cc}\u2028\u2029]/u.test(name) ? name : undefined;
}
export function newSessionArgs(command: string): {name?: string} | undefined {
  const text = command.trim();
  if (text === '/new_session' || text === '/new') return {};
  const match = /^\/(?:new_session|new)[ \t]+([^\r\n]+)$/.exec(text);
  const name = match && conversationName(match[1]);
  return name ? {name} : undefined;
}
export function renameSessionArgs(command: string): {number: number; name: string} | undefined {
  const match = /^\/(?:rename|rn)[ \t]+([1-9][0-9]*)[ \t]+([^\r\n]+)$/.exec(command.trim());
  if (!match) return undefined;
  const number = Number(match[1]);
  const name = conversationName(match[2]);
  if (!Number.isSafeInteger(number) || !name) return undefined;
  return {number,name};
}

export class Store {
  private db: DatabaseSync;
  private cleanupChanges=0;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, source TEXT NOT NULL,
        route TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
        result TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbound (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS admin_audit (id TEXT PRIMARY KEY, action TEXT NOT NULL, task_id TEXT, actor_id TEXT NOT NULL, self_id TEXT NOT NULL, status TEXT NOT NULL, before_json TEXT, after_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_desktop_bindings (task_id TEXT PRIMARY KEY, binding TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_workers (task_id TEXT PRIMARY KEY, worker TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_guard_tickets (ticket TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id));
      CREATE TABLE IF NOT EXISTS group_guard_conversations (conversation_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS group_guard_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, tool_name TEXT NOT NULL, decision TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS model_choices (session_key TEXT PRIMARY KEY, models TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recent_choices (
        session_key TEXT NOT NULL, number INTEGER NOT NULL, conversation_key TEXT NOT NULL, binding TEXT NOT NULL,
        available INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(session_key,number), UNIQUE(session_key,conversation_key)
      );
      CREATE TABLE IF NOT EXISTS private_batch_members (message_key TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id));
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL,
        status TEXT NOT NULL, message_id TEXT, error TEXT, UNIQUE(task_id,part)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY, self_id TEXT NOT NULL, kind TEXT NOT NULL, peer_id TEXT NOT NULL,
        binding TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS private_conversations (
        session_key TEXT NOT NULL, number INTEGER NOT NULL, conversation_key TEXT NOT NULL,
        binding TEXT NOT NULL, missing INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(session_key,number), UNIQUE(session_key,conversation_key)
      );
      CREATE INDEX IF NOT EXISTS private_conversations_key ON private_conversations(conversation_key);
      CREATE TABLE IF NOT EXISTS project_choices (
        session_key TEXT NOT NULL,number INTEGER NOT NULL,project_id TEXT NOT NULL,name TEXT NOT NULL,
        available INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(session_key,number),UNIQUE(session_key,project_id)
      );
      CREATE TABLE IF NOT EXISTS reply_watches (
        task_id TEXT PRIMARY KEY,binding TEXT NOT NULL,user_turn INTEGER NOT NULL,prompt TEXT NOT NULL,
        next_reply INTEGER NOT NULL,last_reply_id TEXT,closed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS question_runs (
        task_id TEXT PRIMARY KEY,binding TEXT NOT NULL,user_turn INTEGER NOT NULL,prompt TEXT NOT NULL,
        trajectory_id TEXT NOT NULL,resumed_at INTEGER,closed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS questions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,identity TEXT NOT NULL,question TEXT NOT NULL,
        answers TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',notified INTEGER NOT NULL DEFAULT 0,
        UNIQUE(task_id,identity)
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,identity TEXT NOT NULL,approval TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',notified INTEGER NOT NULL DEFAULT 0,
        actor_id TEXT,decision TEXT,decided_at INTEGER,outcome TEXT,
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(task_id,identity)
      );
      CREATE TABLE IF NOT EXISTS group_decisions (key TEXT PRIMARY KEY, accepted INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS group_activity (session_key TEXT PRIMARY KEY, last_reply_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS persona_profiles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, content TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      `);
    const columns = new Set((this.db.prepare('PRAGMA table_info(tasks)').all() as {name:string}[]).map(c => c.name));
    for (const [name, type] of [['session_key', 'TEXT'], ['sender_name', 'TEXT'], ['mentioned', 'INTEGER NOT NULL DEFAULT 0'], ['submitted_prompt', 'TEXT'],
      ['input_files',"TEXT NOT NULL DEFAULT '[]'"], ['files',"TEXT NOT NULL DEFAULT '[]'"], ['result_files',"TEXT NOT NULL DEFAULT '[]'"],
      ['merge_until','INTEGER'], ['attach_binding','TEXT DEFAULT NULL'],
      ['input_images', "TEXT NOT NULL DEFAULT '[]'"], ['reply_to_id','TEXT'], ['attachments', "TEXT NOT NULL DEFAULT '[]'"], ['result_images', "TEXT NOT NULL DEFAULT '[]'"], ['media_cleaned_at', 'INTEGER DEFAULT NULL'], ['operation', "TEXT NOT NULL DEFAULT 'message'"], ['project', 'TEXT DEFAULT NULL'],['persona_rule','TEXT DEFAULT NULL']]) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS open_private_batches ON tasks(session_key, merge_until) WHERE status='queued' AND merge_until IS NOT NULL");
    const deliveryColumns=new Set((this.db.prepare('PRAGMA table_info(deliveries)').all() as {name:string}[]).map(c=>c.name));
    if(!deliveryColumns.has('image'))this.db.exec('ALTER TABLE deliveries ADD COLUMN image TEXT');
    if(!deliveryColumns.has('file'))this.db.exec('ALTER TABLE deliveries ADD COLUMN file TEXT');
    const sessionColumns = new Set((this.db.prepare('PRAGMA table_info(sessions)').all() as {name:string}[]).map(column => column.name));
    if (!sessionColumns.has('persona_id')) this.db.exec('ALTER TABLE sessions ADD COLUMN persona_id TEXT DEFAULT NULL');
    const historyColumns = this.db.prepare('PRAGMA table_info(private_conversations)').all();
    if (!historyColumns.some(column => column.name === 'persona_id')) {
      this.db.exec('ALTER TABLE private_conversations ADD COLUMN persona_id TEXT DEFAULT NULL');
    }
    if(!historyColumns.some(column=>column.name==='generation'))this.db.exec('ALTER TABLE private_conversations ADD COLUMN generation TEXT DEFAULT NULL');
    this.db.exec(`UPDATE tasks SET session_key=json_extract(route,'$.selfId') || ':' || json_extract(route,'$.kind') || ':' ||
      CASE WHEN json_extract(route,'$.kind')='group' THEN json_extract(route,'$.groupId') ELSE json_extract(route,'$.userId') END WHERE session_key IS NULL;
      CREATE INDEX IF NOT EXISTS tasks_session_status ON tasks(session_key,status);
      CREATE INDEX IF NOT EXISTS tasks_created_at ON tasks(created_at);
      CREATE INDEX IF NOT EXISTS sessions_persona_id ON sessions(persona_id);
      CREATE INDEX IF NOT EXISTS tasks_media_cleanup ON tasks(media_cleaned_at,status,updated_at,id);
      INSERT OR IGNORE INTO private_conversations(session_key,number,conversation_key,binding)
      SELECT key,1,lower(json_extract(binding,'$.conversationKey')),binding FROM sessions
      WHERE kind='private' AND json_extract(binding,'$.conversationKey') LIKE 'id:%'
        AND NOT EXISTS (SELECT 1 FROM private_conversations WHERE session_key=sessions.key);`);
    this.installCleanupVersion();
  }
  recover(): number {
    this.db.prepare("UPDATE tasks SET status='failed',error='服务曾中断，桌面对话接管未保存；请重新发送 /recent 核对',updated_at=? WHERE operation IN ('recent','attach') AND status='running'").run(Date.now());
    this.db.prepare("UPDATE tasks SET status='failed',error='模型命令曾中断，请发送 /model 核对设置后重试',updated_at=? WHERE operation='model' AND status='running'").run(Date.now());
    // A switch commits the new binding and completion together. An interrupted
    // navigation never submitted a message or changed the saved binding.
    this.db.prepare("UPDATE tasks SET status='failed',error=?,updated_at=? WHERE operation='switch_session' AND status='running'")
      .run('服务曾中断，切换未保存；可重新发送 /switch', Date.now());
    this.db.prepare("UPDATE tasks SET status='failed',error=?,updated_at=? WHERE operation='rename_session' AND status='running'")
      .run('服务曾中断，无法确认重命名结果；请发送 /show 核对', Date.now());
    this.db.prepare(`UPDATE tasks SET status='waiting',error=NULL WHERE status IN ('running','waiting')
      AND EXISTS(SELECT 1 FROM question_runs q WHERE q.task_id=tasks.id AND q.closed=0)`).run();
    this.db.prepare("UPDATE questions SET status='uncertain' WHERE status='submitting'").run();
    this.db.prepare("UPDATE approvals SET status='uncertain',outcome='uncertain',updated_at=? WHERE status='submitting'").run(Date.now());
    const result = this.db.prepare(`UPDATE tasks SET status='uncertain',error=?,updated_at=? WHERE status IN ('running','waiting')
      AND NOT EXISTS(SELECT 1 FROM question_runs q WHERE q.task_id=tasks.id AND q.closed=0)`)
      .run('服务曾中断；需要核对桌面会话，任务不会自动重发', Date.now());
    this.db.prepare("UPDATE deliveries SET status='uncertain',error='发送时服务中断，未自动重发' WHERE status='sending'").run();
    return Number(result.changes);
  }
  seen(key: string): boolean {
    return Number(this.db.prepare('INSERT OR IGNORE INTO inbound(key,at) VALUES (?,?)').run(key, Date.now()).changes) === 0;
  }
  hasReceived(key: string): boolean {
    return this.hasTaskForMessage(key) || !!this.db.prepare('SELECT 1 FROM inbound WHERE key=?').get(key);
  }
  private hasTaskForMessage(key: string): boolean {
    return !!this.db.prepare('SELECT id FROM tasks WHERE dedupe_key=? UNION ALL SELECT task_id FROM private_batch_members WHERE message_key=? LIMIT 1').get(key,key);
  }
  enqueue(message: IncomingMessage, source: 'qq' | 'local' = 'qq', operation: Task['operation'] = 'message', project?: DesktopProject): Task | undefined {
    const attach = operation === 'attach' ? this.listRecentChoices(message).find(row => row.number === attachNumber(message.text)) : undefined;
    if ((operation === 'recent' || operation === 'attach') && (source !== 'qq' || message.kind !== 'private' || message.images?.length || message.files?.length ||
        (operation === 'recent' ? message.text.trim() !== '/recent' : !attach))) throw new Error('请在私聊先发送 /recent，再发送 /attach <编号>。');
    if(operation==='model'&&(source!=='qq'||message.kind!=='private'||message.images?.length||message.files?.length||!modelCommand(message.text)))
      throw new Error('模型命令仅支持私聊中单独发送纯文字 /model');
    if(message.files?.length&&(source!=='qq'||message.kind!=='private'||operation!=='message'))throw new Error('文件接收仅支持白名单私聊普通消息。');
    if (operation === 'new_session' && (source !== 'qq' || message.kind !== 'private' || message.images?.length || !newSessionArgs(message.text)))
      throw new Error('新建会话指令仅支持 QQ 私聊中单独发送 /new_session 或 /new_session 名称');
    if (operation === 'switch_session' && (source !== 'qq' || message.kind !== 'private' || message.images?.length || !switchSessionNumber(message.text)))
      throw new Error('切换会话指令仅支持 QQ 私聊中单独发送 /switch <编号>');
    if (operation === 'rename_session' && (source !== 'qq' || message.kind !== 'private' || message.images?.length || !renameSessionArgs(message.text)))
      throw new Error('重命名指令仅支持 QQ 私聊中单独发送 /rename <编号> <新名称>');
    if ((operation === 'compact' || operation === 'schedule') && (source !== 'qq' || message.images?.length || nativeCommand(message.text) !== operation))
      throw new Error('请单独发送纯文字 /compact 或 /schedule <定时任务说明>');
    if (operation === 'project_session') {
      const choice = this.listProjectChoices(message).find(item=>item.number === projectNumber(message.text));
      if (source !== 'qq' || message.kind !== 'private' || message.images?.length || !project || !validProject(project) || choice?.project.id !== project.id)
        throw new Error('请先发送 /project 查看项目，再发送 /project <编号>');
    } else if (project) throw new Error('只有项目创建任务可指定项目');
    const key = messageKey(message);
    const id = randomUUID(), now = Date.now();
    const { selfId, kind, userId, groupId } = message;
    const result = this.db.prepare('INSERT OR IGNORE INTO tasks (id,dedupe_key,source,route,prompt,status,result,error,created_at,updated_at,session_key,sender_name,mentioned,input_images,operation,project,reply_to_id,input_files,attach_binding) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, key, source, JSON.stringify({selfId, kind, userId, groupId}), message.text, 'queued', null, null, now, now, sessionKey(message), message.senderName || null, message.mentioned ? 1 : 0, JSON.stringify(message.images ?? []), operation,project?JSON.stringify(project):null,source === 'qq' && operation === 'message' ? message.replyToId ?? null : null,JSON.stringify(message.files??[]),attach?JSON.stringify(attach.binding):null);
    return result.changes ? this.get(id) : undefined;
  }
  // Each appended event gets a durable link to its task. A legacy inbound-only
  // mark can represent a crash before enqueue and must not suppress a message.
  enqueuePrivate(message: IncomingMessage, operation: Task['operation'], windowMs: number, now: number, project?: DesktopProject): Task | undefined {
    if (message.kind !== 'private') throw new Error('私聊合并仅支持私聊消息');
    const key = messageKey(message), chat = sessionKey(message);
    const collect = windowMs > 0 && operation === 'message' && !message.replyToId;
    return this.transaction(() => {
      if (this.hasTaskForMessage(key)) return;
      const open = this.db.prepare("SELECT id,prompt,input_images,input_files,merge_until FROM tasks WHERE session_key=? AND status='queued' AND merge_until IS NOT NULL").get(chat) as
        {id:string;prompt:string;input_images:string;input_files:string;merge_until:number} | undefined;
      if (open && collect && now < open.merge_until) {
        const previous = JSON.parse(open.input_images) as IncomingImage[];
        const images = previous.concat(message.images ?? []);
        const files=(JSON.parse(open.input_files) as IncomingFile[]).concat(message.files??[]);
        const combined = open.prompt+'\n'+privateMessagePart(message,previous.length);
        if (images.length <= MEDIA_LIMITS.count && files.length<=FILE_LIMITS.count && files.reduce((n,f)=>n+(f.size??0),0)<=FILE_LIMITS.total && combined.length <= 20_000) {
          this.db.prepare('INSERT INTO private_batch_members(message_key,task_id) VALUES (?,?)').run(key,open.id);
          this.db.prepare('UPDATE tasks SET prompt=?,input_images=?,input_files=?,merge_until=?,updated_at=? WHERE id=?')
            .run(combined,JSON.stringify(images),JSON.stringify(files),now+windowMs,now,open.id);
          return; // The existing task already owns the receipt and the wake-up.
        }
      }
      if (open) this.db.prepare('UPDATE tasks SET merge_until=NULL WHERE id=?').run(open.id);
      const part = collect ? privateMessagePart(message,0) : message.text;
      const task = this.enqueue({...message,text:part.length <= 20_000 ? part : message.text},'qq',operation,project);
      if (task && collect) this.db.prepare('UPDATE tasks SET merge_until=? WHERE id=?').run(now+windowMs,task.id);
      return task;
    });
  }
  closePrivateWindows(route?: Route): void {
    const sql = "UPDATE tasks SET merge_until=NULL WHERE status='queued' AND merge_until IS NOT NULL";
    if (route) this.db.prepare(sql+' AND session_key=?').run(sessionKey(route));
    else this.db.prepare(sql).run();
  }
  cancelPrivateWindow(route: Route): boolean {
    return Number(this.db.prepare("UPDATE tasks SET status='cancelled',merge_until=NULL,error='用户停止私聊合并任务',updated_at=? WHERE session_key=? AND status='queued' AND merge_until IS NOT NULL")
      .run(Date.now(),sessionKey(route)).changes)>0;
  }
  nextMergeDeadline(): number | null {
    const row = this.db.prepare("SELECT MIN(merge_until) AS due FROM tasks WHERE status='queued' AND merge_until IS NOT NULL").get()!;
    return row.due as number | null;
  }
  saveProjectChoices(route: Route, projects: DesktopProject[]): void {
    if (route.kind !== 'private' || projects.some(project=>!validProject(project))) throw new Error('项目列表无效');
    const key = sessionKey(route);
    this.transaction(()=>{
      this.db.prepare('UPDATE project_choices SET available=0 WHERE session_key=?').run(key);
      for (const project of projects) this.db.prepare(`INSERT INTO project_choices(session_key,number,project_id,name)
        VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM project_choices WHERE session_key=?),?,?)
        ON CONFLICT(session_key,project_id) DO UPDATE SET name=excluded.name,available=1`).run(key,key,project.id,project.name);
    });
  }
  listProjectChoices(route: Route): Array<{number:number;project:DesktopProject}> {
    if (route.kind !== 'private') return [];
    return this.db.prepare('SELECT number,project_id,name FROM project_choices WHERE session_key=? AND available=1 ORDER BY number').all(sessionKey(route))
      .map(row=>({number:Number(row.number),project:{id:String(row.project_id),name:String(row.name)}}));
  }
  listPrivateConversations(route: Route): PrivateConversation[] {
    if (route.kind !== 'private') return [];
    return this.db.prepare('SELECT number,binding,missing FROM private_conversations WHERE session_key=? ORDER BY number')
      .all(sessionKey(route)).map(row => ({ number: Number(row.number), binding: JSON.parse(String(row.binding)), missing: !!row.missing }));
  }
  canAttachConversation(route: Route, binding: DesktopBinding): boolean {
    if (route.kind !== 'private' || !/^id:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(binding.conversationKey)) return false;
    try { this.assertConversationOwner(sessionKey(route),binding); return true; } catch { return false; }
  }
  saveRecentChoices(route: Route, bindings: DesktopBinding[]): Array<{number:number;binding:DesktopBinding}> {
    if (route.kind !== 'private') throw new Error('仅私聊支持接管桌面对话');
    const key = sessionKey(route);
    return this.transaction(() => {
      const candidates = [...new Map(bindings.filter(binding => this.canAttachConversation(route,binding)).map(binding => [binding.conversationKey.toLowerCase(),binding])).values()].slice(0,10);
      this.db.prepare('UPDATE recent_choices SET available=0 WHERE session_key=?').run(key);
      for (const binding of candidates) this.db.prepare(`INSERT INTO recent_choices(session_key,number,conversation_key,binding)
        VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM recent_choices WHERE session_key=?),?,?)
        ON CONFLICT(session_key,conversation_key) DO UPDATE SET binding=excluded.binding,available=1`)
        .run(key,key,binding.conversationKey.toLowerCase(),JSON.stringify(binding));
      const choices = this.listRecentChoices(route);
      return candidates.map(binding => choices.find(choice => choice.binding.conversationKey === binding.conversationKey)!);
    });
  }
  listRecentChoices(route: Route): Array<{number:number;binding:DesktopBinding}> {
    if (route.kind !== 'private') return [];
    return this.db.prepare('SELECT number,binding FROM recent_choices WHERE session_key=? AND available=1 ORDER BY number').all(sessionKey(route))
      .map(row => ({number:Number(row.number),binding:JSON.parse(String(row.binding)) as DesktopBinding}));
  }
  completeSessionAttach(task: Task, binding: DesktopBinding, expected: DesktopBinding | undefined, describe: (number:number) => string): string {
    if (task.source !== 'qq' || task.route.kind !== 'private') throw new Error('仅私聊支持接管桌面对话');
    return this.transaction(() => {
      const saved = this.get(task.id), key = sessionKey(task.route);
      if (!saved || saved.operation !== 'attach' || saved.status !== 'running' || saved.session_key !== key || !attachNumber(saved.prompt) ||
          saved.attach_binding?.conversationKey !== binding.conversationKey) throw new Error('接管任务状态已变化，请重新发送 /recent');
      const current = this.getSession(key);
      if (JSON.stringify(current?.binding) !== JSON.stringify(expected)) throw new Error('会话绑定已发生变化，拒绝覆盖');
      this.assertConversationOwner(key,binding);
      this.updateBinding(current ?? this.ensureSession(task.route),binding);
      const row = this.db.prepare('SELECT number FROM private_conversations WHERE session_key=? AND conversation_key=?').get(key,binding.conversationKey.toLowerCase())!;
      const text = describe(Number(row.number));
      this.update(task.id,'completed',text);
      return text;
    });
  }
  private rememberPrivateConversation(key: string, binding: DesktopBinding): void {
    this.db.prepare(`INSERT INTO private_conversations(session_key,number,conversation_key,binding)
      VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM private_conversations WHERE session_key=?),?,?)
      ON CONFLICT(session_key,conversation_key) DO UPDATE SET binding=excluded.binding,missing=0`)
      .run(key,key,binding.conversationKey.toLowerCase(),JSON.stringify(binding));
  }
  private assertConversationOwner(key: string, binding: DesktopBinding): void {
    const conversation = binding.conversationKey.toLowerCase();
    if (this.db.prepare('SELECT 1 FROM private_conversations WHERE conversation_key=? AND session_key<>?').get(conversation,key)
      || this.listSessions().some(s => s.key !== key && s.binding?.conversationKey.toLowerCase() === conversation))
      throw new Error('另一个 QQ 来源已使用该会话，拒绝串线');
  }
  private updateBinding(session: ConversationSession, binding: DesktopBinding): void {
    if (!binding.project && session.binding?.conversationKey === binding.conversationKey && session.binding.project)
      binding = {...binding,project:session.binding.project};
    this.assertConversationOwner(session.key,binding);
    if (session.kind === 'private') this.rememberPrivateConversation(session.key,binding);
    this.db.prepare('UPDATE sessions SET binding=?,updated_at=? WHERE key=?').run(JSON.stringify(binding),Date.now(),session.key);
  }
  markPrivateConversationMissing(route: Route, binding: DesktopBinding): void {
    if (route.kind !== 'private') return;
    this.db.prepare('UPDATE private_conversations SET missing=1 WHERE session_key=? AND conversation_key=? AND binding=?')
      .run(sessionKey(route),binding.conversationKey.toLowerCase(),JSON.stringify(binding));
  }
  completeSessionSwitch(task: Task, number: number, binding: DesktopBinding, expected: DesktopBinding | undefined, result: string): void {
    if (task.source !== 'qq' || task.route.kind !== 'private') throw new Error('仅私聊支持切换会话');
    this.transaction(() => {
      const saved = this.get(task.id);
      const key = sessionKey(task.route);
      const session = this.getSession(key);
      if (!saved || saved.operation !== 'switch_session' || saved.session_key !== key || saved.status !== 'running' || switchSessionNumber(saved.prompt) !== number)
        throw new Error('切换任务状态已变化，请重新发送 /switch');
      const target = this.db.prepare('SELECT conversation_key,missing FROM private_conversations WHERE session_key=? AND number=?').get(key,number);
      if (!session || !target || target.missing || target.conversation_key !== binding.conversationKey.toLowerCase()
        || JSON.stringify(session.binding) !== JSON.stringify(expected)) throw new Error('会话绑定已发生变化，拒绝覆盖');
      this.updateBinding(session,binding);
      this.update(task.id,'completed',result);
    });
  }
  completeSessionRename(task: Task, number: number, conversationKey: string, name: string, result: string): void {
    this.transaction(() => {
      const key = sessionKey(task.route);
      const saved = this.get(task.id);
      const args = saved?.operation === 'rename_session' && renameSessionArgs(saved.prompt);
      const matchesRename = args && args.number === number && args.name === name;
      const matchesCreation = saved?.operation === 'new_session' && newSessionArgs(saved.prompt)?.name === name &&
        this.getSession(key)?.binding?.conversationKey === conversationKey;
      if (task.route.kind !== 'private' || saved?.source !== 'qq' || saved.session_key !== key ||
          saved.status !== 'running' || !(matchesRename || matchesCreation))
        throw new Error('重命名任务状态已变化，请发送 /show 核对。');
      const updated = this.db.prepare(`UPDATE private_conversations SET binding=json_set(binding,'$.conversationTitle',?)
        WHERE session_key=? AND number=? AND conversation_key=? AND missing=0`).run(name,key,number,conversationKey.toLowerCase());
      if (!updated.changes) throw new Error('会话记录已变化，请发送 /show 核对。');
      this.db.prepare(`UPDATE sessions SET binding=json_set(binding,'$.conversationTitle',?),updated_at=?
        WHERE key=? AND lower(json_extract(binding,'$.conversationKey'))=?`).run(name,Date.now(),key,conversationKey.toLowerCase());
      this.update(task.id,'completed',result);
    });
  }
  /** Persist the sampling decision and task together: replay never rolls the dice twice. */
  enqueueGroup(message: IncomingMessage, decide: (state: {lastReplyAt?: number; pending: boolean}) => boolean, now = Date.now(), operation: Task['operation'] = 'message'): Task | undefined {
    if (message.kind !== 'group') throw new Error('仅群聊支持回复抽样');
    const key = messageKey(message), session = sessionKey(message);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM group_decisions WHERE key=?').get(key) || this.db.prepare('SELECT 1 FROM tasks WHERE dedupe_key=?').get(key)) {
        this.db.exec('COMMIT'); return undefined;
      }
      const last = this.db.prepare('SELECT last_reply_at FROM group_activity WHERE session_key=?').get(session) as {last_reply_at:number} | undefined;
      const pending = !!this.db.prepare("SELECT 1 FROM tasks WHERE session_key=? AND (status IN ('queued','running','waiting','uncertain') OR EXISTS (SELECT 1 FROM deliveries WHERE task_id=tasks.id AND status='sending')) LIMIT 1").get(session);
      const accepted = decide({lastReplyAt:last?.last_reply_at,pending});
      this.db.prepare('INSERT INTO group_decisions(key,accepted,at) VALUES (?,?,?)').run(key,accepted ? 1 : 0,now);
      const task = accepted ? this.enqueue(message,'qq',operation) : undefined;
      this.db.exec('COMMIT'); return task;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  recordGroupReply(route: Route, now = Date.now()): void {
    if (route.kind !== 'group') return;
    this.db.prepare('INSERT INTO group_activity(session_key,last_reply_at) VALUES (?,?) ON CONFLICT(session_key) DO UPDATE SET last_reply_at=MAX(last_reply_at,excluded.last_reply_at)').run(sessionKey(route),now);
  }
  setSubmittedPrompt(id: string, prompt: string): void { this.db.prepare('UPDATE tasks SET submitted_prompt=? WHERE id=?').run(prompt,id); }
  setAttachments(id: string, images: DesktopImage[]): void { this.db.prepare('UPDATE tasks SET attachments=? WHERE id=?').run(JSON.stringify(images),id); }
  setInputImages(id: string, images: IncomingImage[]): void { this.db.prepare('UPDATE tasks SET input_images=? WHERE id=?').run(JSON.stringify(images),id); }
  setResultImages(id: string, images: DesktopImage[]): void { this.db.prepare('UPDATE tasks SET result_images=? WHERE id=?').run(JSON.stringify(images),id); }
  setFiles(id:string,files:TaskFile[]):void {this.db.prepare('UPDATE tasks SET files=? WHERE id=?').run(JSON.stringify(files),id);}
  setResultFiles(id:string,files:TaskFile[]):void {this.db.prepare('UPDATE tasks SET result_files=? WHERE id=?').run(JSON.stringify(files),id);}
  ensureSession(route: Route): ConversationSession {
    const key=sessionKey(route), now=Date.now();
    this.db.prepare('INSERT OR IGNORE INTO sessions(key,self_id,kind,peer_id,created_at,updated_at) VALUES (?,?,?,?,?,?)')
      .run(key,route.selfId,route.kind,route.kind === 'group' ? route.groupId! : route.userId,now,now);
    return this.getSession(key)!;
  }
  getSession(key: string): ConversationSession | undefined { return this.parseSession(this.db.prepare('SELECT * FROM sessions WHERE key=?').get(key)); }
  listSessions(): ConversationSession[] { return this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC,key').all().map(r=>this.parseSession(r)!); }
  listPersonas(): PersonaProfile[] {
    try { return this.db.prepare('SELECT id,name,content,created_at AS createdAt,updated_at AS updatedAt FROM persona_profiles ORDER BY updated_at DESC,id').all().map(row => ({...row})) as PersonaProfile[]; }
    catch { throw new PersonaError('无法读取人设库，请检查本地数据库'); }
  }
  getPersona(id: string): PersonaProfile | undefined {
    personaId(id);
    try {
      const row = this.db.prepare('SELECT id,name,content,created_at AS createdAt,updated_at AS updatedAt FROM persona_profiles WHERE id=?').get(id);
      return row ? {...row} as PersonaProfile : undefined;
    }
    catch { throw new PersonaError('无法读取人设库，请检查本地数据库'); }
  }
  createPersona(name: unknown, content: unknown): PersonaProfile {
    const fields = personaFields(name, content);
    return this.personaWrite(() => {
      if (Number((this.db.prepare('SELECT COUNT(*) AS count FROM persona_profiles').get() as {count:number}).count) >= MAX_PERSONA_PROFILES)
        throw new PersonaError('人设库最多保存 100 条，请先删除不再使用的人设');
      if (this.db.prepare('SELECT 1 FROM persona_profiles WHERE name=?').get(fields.name)) throw new PersonaError('人设名称已存在');
      const id = randomUUID(), now = Date.now();
      this.db.prepare('INSERT INTO persona_profiles(id,name,content,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, fields.name, fields.content, now, now);
      return this.getPersona(id)!;
    });
  }
  updatePersona(id: string, name: unknown, content: unknown): PersonaProfile {
    personaId(id); const fields = personaFields(name, content);
    return this.personaWrite(() => {
      if (!this.getPersona(id)) throw new PersonaError('人设不存在');
      if (this.db.prepare('SELECT 1 FROM persona_profiles WHERE name=? AND id<>?').get(fields.name, id)) throw new PersonaError('人设名称已存在');
      this.db.prepare('UPDATE persona_profiles SET name=?,content=?,updated_at=? WHERE id=?').run(fields.name, fields.content, Date.now(), id);
      return this.getPersona(id)!;
    });
  }
  deletePersona(id: string): void {
    personaId(id);
    this.personaWrite(() => {
      if (!this.getPersona(id)) throw new PersonaError('人设不存在');
      if (this.db.prepare('SELECT 1 FROM sessions WHERE persona_id=? UNION ALL SELECT 1 FROM private_conversations WHERE persona_id=? AND missing=0 LIMIT 1').get(id,id)) {
        throw new PersonaError('该人设仍被会话使用，请先更改这些会话的人设选择');
      }
      this.db.prepare('UPDATE private_conversations SET persona_id=NULL WHERE missing=1 AND persona_id=?').run(id);
      this.db.prepare('DELETE FROM persona_profiles WHERE id=?').run(id);
    });
  }
  setSessionPersona(key: string, selected: string | null): ConversationSession {
    if (typeof key !== 'string' || !key) throw new PersonaError('会话标识无效');
    if (selected !== null && selected !== '') personaId(selected);
    return this.personaWrite(() => {
      if (!this.getSession(key)) throw new PersonaError('会话不存在');
      if (selected !== null && selected !== '' && !this.getPersona(selected)) throw new PersonaError('人设不存在');
      this.db.prepare('UPDATE sessions SET persona_id=?,updated_at=? WHERE key=?').run(selected, Date.now(), key);
      return this.getSession(key)!;
    });
  }
  listConversationPersonas() {
    return this.db.prepare(`SELECT session_key, number, persona_id FROM private_conversations
      WHERE missing=0 AND persona_id IS NOT NULL`).all().map(row => ({
        sessionKey:String(row.session_key), number:Number(row.number), personaId:String(row.persona_id)
      }));
  }
  listConversationGenerations() {
    return this.db.prepare("SELECT session_key,number,generation FROM private_conversations WHERE missing=0 AND generation IS NOT NULL")
      .all().map(row=>({sessionKey:String(row.session_key),number:Number(row.number),generation:normalizeGeneration(JSON.parse(String(row.generation)))}));
  }
  effectiveGeneration(session:ConversationSession|undefined,global:GenerationSettings,creating=false):GenerationSettings {
    if(!session?.binding||session.kind!=='private'||creating)return {...global};
    const row=this.db.prepare('SELECT generation FROM private_conversations WHERE session_key=? AND conversation_key=? AND missing=0')
      .get(session.key,session.binding.conversationKey.toLowerCase());
    return row?.generation ? normalizeGeneration(JSON.parse(String(row.generation))) : {...global};
  }
  setConversationGeneration(key:string,number:number,value:unknown) {
    if(typeof key!=='string'||!key||!Number.isSafeInteger(number)||number<1)throw new Error('私聊对话标识无效');
    const generation=value===null?null:normalizeGeneration(value);
    const result=this.db.prepare('UPDATE private_conversations SET generation=? WHERE session_key=? AND number=? AND missing=0')
      .run(generation===null?null:JSON.stringify(generation),key,number);
    if(!result.changes)throw new Error('私聊对话不存在或已删除');
    return {sessionKey:key,number,generation};
  }
  saveModelChoices(route:Route,models:GenerationModel[]):void {
    if(route.kind!=='private')throw new Error('模型列表仅支持私聊');
    this.db.prepare('INSERT INTO model_choices(session_key,models) VALUES (?,?) ON CONFLICT(session_key) DO UPDATE SET models=excluded.models')
      .run(sessionKey(route),JSON.stringify(models));
  }
  modelChoices(route:Route):GenerationModel[] {
    const row=this.db.prepare('SELECT models FROM model_choices WHERE session_key=?').get(sessionKey(route));
    return row?JSON.parse(String(row.models)):[];
  }
  listModelChoices() {
    return this.db.prepare('SELECT session_key,models FROM model_choices').all().map(row=>({sessionKey:String(row.session_key),models:JSON.parse(String(row.models)) as GenerationModel[]}));
  }
  completeModelCommand(task:Task,binding:DesktopBinding,generation:GenerationSettings|null,result:string):void {
    this.transaction(()=>{
      const current=this.getSession(task.session_key),saved=this.get(task.id);
      const row=this.listPrivateConversations(task.route).find(item=>item.binding.conversationKey===binding.conversationKey);
      if(saved?.operation!=='model'||saved.status!=='running'||!row||row.missing||current?.binding?.conversationKey!==binding.conversationKey)
        throw new Error('当前对话已变化，请发送 /model 核对后重试');
      this.setConversationGeneration(task.session_key,row.number,generation);
      this.update(task.id,'completed',result);
    });
  }
  // NULL inherits the private-chat default, '' means ordinary assistant, 'global' bypasses the chat default.
  private conversationPersona(key: string, conversationKey: string): string | null {
    const row = this.db.prepare('SELECT persona_id FROM private_conversations WHERE session_key=? AND conversation_key=?')
      .get(key, conversationKey.toLowerCase());
    return typeof row?.persona_id === 'string' ? row.persona_id : null;
  }
  effectivePersonaId(session: ConversationSession, creating: boolean): string | null {
    if (creating || session.kind !== 'private' || !session.binding) return session.personaId ?? null;
    const override = this.conversationPersona(session.key, session.binding.conversationKey);
    return override === 'global' ? null : override ?? session.personaId ?? null;
  }
  setConversationPersona(sessionKey: string, number: number, selected: string | null) {
    if (!sessionKey || !Number.isSafeInteger(number) || number < 1) throw new PersonaError('私聊对话标识无效');
    return this.personaWrite(() => {
      if (selected !== null && selected !== '' && selected !== 'global' && !this.getPersona(selected)) throw new PersonaError('人设不存在');
      const result = this.db.prepare(`UPDATE private_conversations SET persona_id=?
        WHERE session_key=? AND number=? AND missing=0`).run(selected,sessionKey,number);
      if (!result.changes) throw new PersonaError('私聊对话不存在或已删除');
      return {sessionKey, number, personaId:selected};
    });
  }
  bindSession(route: Route, binding: DesktopBinding): void {
    if (!binding.conversationKey.startsWith('id:')) throw new Error('独立会话必须具有确定的会话 ID');
    this.transaction(() => {
      const session = this.ensureSession(route);
      if (session.binding && session.binding.conversationKey !== binding.conversationKey) throw new Error('已保存的 QQ 会话 ID 发生变化，拒绝覆盖');
      this.updateBinding(session,binding);
    });
  }
  /** Only an explicit queued new-session request may replace an existing conversation. */
  replaceSessionBinding(route: Route, binding: DesktopBinding, expected: DesktopBinding | undefined): void {
    if (route.kind !== 'private') throw new Error('仅私聊支持新建并替换会话');
    this.compareAndSwapSessionBinding(route, binding, expected);
  }
  /** The desktop adapter must prove the saved conversation missing before any submit. */
  recoverMissingSessionBinding(route: Route, binding: DesktopBinding, expected: DesktopBinding): void {
    if (!expected || typeof expected !== 'object' || !/^id:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(expected.conversationKey))
      throw new Error('恢复已删除会话需要明确且有效的原会话绑定');
    this.compareAndSwapSessionBinding(route, binding, expected, true);
  }
  private compareAndSwapSessionBinding(route: Route, binding: DesktopBinding, expected: DesktopBinding | undefined, missing = false): void {
    if (!/^id:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(binding.conversationKey))
      throw new Error('新会话尚未取得有效 UUID，保留原绑定');
    const newKey = binding.conversationKey.toLowerCase();
    this.transaction(() => {
      const session = this.getSession(sessionKey(route));
      if (!session || JSON.stringify(session.binding) !== JSON.stringify(expected)) throw new Error('会话绑定已发生变化，拒绝覆盖');
      if (expected?.conversationKey.toLowerCase() === newKey) throw new Error('新建后仍指向原会话，拒绝替换');
      if (this.db.prepare('SELECT 1 FROM private_conversations WHERE session_key=? AND conversation_key=?').get(session.key,newKey))
        throw new Error('新建后指向已记录的旧会话，拒绝替换');
      this.updateBinding(session,binding);
      if (missing && expected) {
        if (route.kind === 'private') {
          const override = this.conversationPersona(session.key, expected.conversationKey);
          this.db.prepare('UPDATE private_conversations SET persona_id=? WHERE session_key=? AND conversation_key=?')
            .run(override,session.key,newKey);
          const old=this.db.prepare('SELECT generation FROM private_conversations WHERE session_key=? AND conversation_key=?').get(session.key,expected.conversationKey.toLowerCase());
          this.db.prepare('UPDATE private_conversations SET generation=? WHERE session_key=? AND conversation_key=?').run(old?.generation??null,session.key,newKey);
        }
        this.markPrivateConversationMissing(route,expected);
      }
    });
  }
  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      this.db.exec('COMMIT');
      return value;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  get(id: string): Task | undefined { return this.parse(this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id)); }
  private watchInteraction(task:Task,binding:DesktopBinding,turn:number,prompt:string,trajectoryId:string):void {
    if(task.source!=='qq'||!Number.isSafeInteger(turn)||turn<0||!/^id:[a-f0-9-]{36}$/i.test(binding.conversationKey))throw new Error('提问任务定位无效');
    this.transaction(()=>{
      this.assertConversationOwner(task.session_key,binding);
      const saved=this.get(task.id);
      if(!saved||!['running','waiting'].includes(saved.status))throw new Error('提问任务已经结束');
      const run=this.db.prepare('SELECT * FROM question_runs WHERE task_id=?').get(task.id);
      if(run&&(run.closed||JSON.parse(String(run.binding)).conversationKey!==binding.conversationKey||Number(run.user_turn)!==turn||run.prompt!==prompt||run.trajectory_id!==trajectoryId))
        throw new Error('交互任务原消息或执行轨迹已变化');
      this.db.prepare('INSERT OR IGNORE INTO question_runs(task_id,binding,user_turn,prompt,trajectory_id) VALUES (?,?,?,?,?)')
        .run(task.id,JSON.stringify(binding),turn,prompt,trajectoryId);
      this.update(task.id,'waiting');
    });
  }
  watchQuestion(task:Task,binding:DesktopBinding,turn:number,prompt:string,question:DesktopQuestion):SavedQuestion {
    this.watchInteraction(task,binding,turn,prompt,question.trajectoryId);
    return this.saveQuestion(task.id,question);
  }
  watchApprovals(task:Task,binding:DesktopBinding,turn:number,prompt:string,approvals:DesktopApproval[]):SavedApproval[]{
    if(!approvals.length||approvals.some(a=>a.trajectoryId!==approvals[0].trajectoryId))throw new Error('权限审批执行轨迹无效');
    this.watchInteraction(task,binding,turn,prompt,approvals[0].trajectoryId);
    return this.saveApprovals(task.id,approvals);
  }
  saveApprovals(taskId:string,approvals:DesktopApproval[]):SavedApproval[]{
    const identities=new Set(approvals.map(a=>JSON.stringify(a))),now=Date.now();
    this.transaction(()=>{
      for(const row of this.db.prepare("SELECT id,identity FROM approvals WHERE task_id=? AND status<>'closed'").all(taskId))
        if(!identities.has(String(row.identity)))this.closeApproval(Number(row.id));
      for(const identity of identities)this.db.prepare('INSERT OR IGNORE INTO approvals(task_id,identity,approval,created_at,updated_at) VALUES (?,?,?,?,?)')
        .run(taskId,identity,identity,now,now);
      if(approvals.length)this.db.prepare('UPDATE question_runs SET resumed_at=NULL WHERE task_id=?').run(taskId);
    });
    return this.approvalAudit(taskId).filter(row=>identities.has(JSON.stringify(row.approval)));
  }
  approvalAudit(taskId:string):SavedApproval[]{
    return this.approvalAuditForTasks([taskId]).get(taskId)??[];
  }
  /** One indexed query for all visible tasks; JSON binding avoids SQL parameter-count limits. */
  approvalAuditForTasks(taskIds:readonly string[]):Map<string,SavedApproval[]>{
    const result=new Map<string,SavedApproval[]>();if(!taskIds.length)return result;
    const rows=this.db.prepare('SELECT * FROM approvals WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY task_id,id').all(JSON.stringify([...new Set(taskIds)]));
    for(const row of rows){
      const taskId=String(row.task_id),entries=result.get(taskId)??[];
      entries.push({id:Number(row.id),taskId,approval:JSON.parse(String(row.approval)),
      status:row.status as SavedApproval['status'],notified:!!row.notified,actorId:row.actor_id==null?null:String(row.actor_id),decision:row.decision==null?null:JSON.parse(String(row.decision)),
      decidedAt:row.decided_at==null?null:Number(row.decided_at),createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),outcome:row.outcome as SavedApproval['outcome']});
      result.set(taskId,entries);
    }
    return result;
  }
  claimApprovalNotice(id:number):boolean{return !!this.db.prepare('UPDATE approvals SET notified=1 WHERE id=? AND notified=0').run(id).changes;}
  claimApprovalSubmit(id:number,actorId:string,decision:ApprovalDecision):boolean{
    const row=this.db.prepare("SELECT approval FROM approvals WHERE id=? AND status='pending'").get(id);
    if(!row)return false;
    if(!/^[0-9]{5,20}$/.test(actorId))throw new Error('审批人 QQ 号码无效');
    permissionForDecision(JSON.parse(String(row.approval)),decision);
    const now=Date.now();
    return !!this.db.prepare(`UPDATE approvals SET status='submitting',actor_id=?,decision=?,decided_at=?,updated_at=? WHERE id=? AND status='pending'
      AND EXISTS(SELECT 1 FROM question_runs r JOIN tasks t ON r.task_id=t.id WHERE r.task_id=approvals.task_id AND r.closed=0 AND t.status IN ('running','waiting'))`)
      .run(actorId,JSON.stringify(decision),now,now,id).changes;
  }
  approvalOutcome(id:number,outcome:'submitted'|'uncertain'|'stale'):void{
    this.db.prepare('UPDATE approvals SET status=?,outcome=?,updated_at=? WHERE id=?').run(outcome==='stale'?'closed':outcome,outcome,Date.now(),id);
  }
  closeApproval(id:number):void{
    this.db.prepare("UPDATE approvals SET status='closed',updated_at=? WHERE id=? AND status<>'closed'").run(Date.now(),id);
  }
  questionRuns():QuestionRun[] {
    return this.db.prepare(`SELECT q.* FROM question_runs q JOIN tasks t ON t.id=q.task_id
      WHERE q.closed=0 AND t.status IN ('running','waiting') ORDER BY t.rowid`).all().map(row=>({task:this.get(String(row.task_id))!,binding:JSON.parse(String(row.binding)),
      turn:Number(row.user_turn),prompt:String(row.prompt),trajectoryId:String(row.trajectory_id),resumedAt:row.resumed_at==null?null:Number(row.resumed_at)}));
  }
  saveQuestion(taskId:string,question:DesktopQuestion):SavedQuestion {
    const identity=JSON.stringify(question);
    this.transaction(()=>{
      this.db.prepare("UPDATE questions SET status='closed' WHERE task_id=? AND identity<>? AND status<>'closed'").run(taskId,identity);
      this.db.prepare('INSERT OR IGNORE INTO questions(task_id,identity,question,answers) VALUES (?,?,?,?)')
        .run(taskId,identity,identity,JSON.stringify(question.questions.map(()=>null)));
      this.db.prepare('UPDATE question_runs SET resumed_at=NULL WHERE task_id=?').run(taskId);
    });
    return this.questions(taskId).find(q=>JSON.stringify(q.question)===identity)!;
  }
  questions(taskId:string):SavedQuestion[] {
    return this.db.prepare('SELECT * FROM questions WHERE task_id=? ORDER BY id').all(taskId).map(row=>({id:Number(row.id),taskId:String(row.task_id),question:JSON.parse(String(row.question)),
      answers:JSON.parse(String(row.answers)),status:row.status as SavedQuestion['status'],notified:!!row.notified}));
  }
  claimQuestionNotice(id:number):boolean {return !!this.db.prepare('UPDATE questions SET notified=1 WHERE id=? AND notified=0').run(id).changes;}
  saveQuestionAnswer(id:number,index:number,answer:QuestionAnswer):void {
    const q=this.db.prepare('SELECT answers,status FROM questions WHERE id=?').get(id);
    if(!q||q.status!=='pending')throw new Error('此提问已提交或失效，请发送 /question 核对。');
    const answers:Array<QuestionAnswer|null>=JSON.parse(String(q.answers));
    if(!Number.isSafeInteger(index)||index<0||index>=answers.length||answers[index])throw new Error('这道题已回答或编号不存在，请发送 /question 核对。');
    answers[index]=answer;
    this.db.prepare('UPDATE questions SET answers=? WHERE id=?').run(JSON.stringify(answers),id);
  }
  claimQuestionSubmit(id:number):boolean {
    return !!this.db.prepare(`UPDATE questions SET status='submitting' WHERE id=? AND status='pending'
      AND NOT EXISTS(SELECT 1 FROM json_each(answers) WHERE type='null')`).run(id).changes;
  }
  questionState(id:number,status:SavedQuestion['status']):void {this.db.prepare('UPDATE questions SET status=? WHERE id=?').run(status,id);}
  resumeQuestionRun(taskId:string,now:number):number {
    this.db.prepare('UPDATE question_runs SET resumed_at=COALESCE(resumed_at,?) WHERE task_id=?').run(now,taskId);
    return Number(this.db.prepare('SELECT resumed_at FROM question_runs WHERE task_id=?').get(taskId)!.resumed_at);
  }
  closeQuestionRun(taskId:string):void {
    this.transaction(()=>{
      this.db.prepare('UPDATE question_runs SET closed=1 WHERE task_id=?').run(taskId);
      this.db.prepare("UPDATE questions SET status='closed' WHERE task_id=?").run(taskId);
      this.db.prepare("UPDATE approvals SET status='closed',updated_at=? WHERE task_id=? AND status<>'closed'").run(Date.now(),taskId);
    });
  }
  watchReplies(task:Task,binding:DesktopBinding,anchor:ReplyWatchAnchor):void {
    if (task.source!=='qq' || !Number.isSafeInteger(anchor.turn) || anchor.turn<0 || !Number.isSafeInteger(anchor.replies) || anchor.replies<0)
      throw new Error('后续回复监听信息无效');
    this.assertConversationOwner(task.session_key,binding);
    this.db.prepare('INSERT OR IGNORE INTO reply_watches(task_id,binding,user_turn,prompt,next_reply) VALUES (?,?,?,?,?)')
      .run(task.id,JSON.stringify(binding),anchor.turn,anchor.prompt,anchor.replies);
  }
  unwatchedSchedules():Task[] {
    return this.db.prepare(`SELECT t.* FROM tasks t WHERE t.source='qq' AND t.operation='schedule' AND t.status='completed' AND t.submitted_prompt IS NOT NULL AND t.result IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM reply_watches w WHERE w.task_id=t.id)
      AND EXISTS(SELECT 1 FROM deliveries d WHERE d.task_id=t.id AND d.status='sent')
      AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.task_id=t.id AND d.status<>'sent') ORDER BY t.rowid`).all().map(row=>this.parse(row)!);
  }
  replyWatches():ReplyWatch[] {
    return this.db.prepare(`SELECT w.* FROM reply_watches w JOIN tasks t ON t.id=w.task_id WHERE w.closed=0 AND t.status='completed'
      AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.task_id=t.id AND d.status IN ('sending','uncertain')) ORDER BY t.rowid`).all().map(row=>({
      task:this.get(String(row.task_id))!,binding:JSON.parse(String(row.binding)),turn:Number(row.user_turn),prompt:String(row.prompt),next:Number(row.next_reply),lastId:row.last_reply_id==null?null:String(row.last_reply_id),
    }));
  }
  closeReplyWatch(id:string):void { this.db.prepare('UPDATE reply_watches SET closed=1 WHERE task_id=?').run(id); }
  claimFollowup(watch:ReplyWatch,id:string,text:string,parts:string[]):Array<{id:string;text:string}> {
    const deliveries:Array<{id:string;text:string}> = [];
    this.transaction(()=>{
      const row=this.db.prepare('SELECT next_reply,closed FROM reply_watches WHERE task_id=?').get(watch.task.id);
      if (!row || row.closed || Number(row.next_reply)!==watch.next || this.get(watch.task.id)?.status!=='completed' ||
        this.db.prepare("SELECT 1 FROM deliveries WHERE task_id=? AND status IN ('sending','uncertain')").get(watch.task.id))return;
      let part=Number((this.db.prepare('SELECT COALESCE(MAX(part),-1) AS n FROM deliveries WHERE task_id=?').get(watch.task.id) as {n:number}).n)+1;
      for (const message of parts) {
        const delivery=this.beginDelivery(watch.task.id,part++,message);
        if(!delivery)throw new Error('后续回复发送记录冲突');
        deliveries.push({id:delivery,text:message});
      }
      this.db.prepare('UPDATE reply_watches SET next_reply=next_reply+1,last_reply_id=? WHERE task_id=?').run(id,watch.task.id);
      this.db.prepare("UPDATE tasks SET result=CASE WHEN result IS NULL OR result='' THEN ? ELSE result || char(10) || char(10) || ? END,updated_at=? WHERE id=?")
        .run(text,text,Date.now(),watch.task.id);
    });
    return deliveries;
  }
  list(limit = 50): Task[] { return this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit).map(r => this.parse(r)!); }
  /** Query the full history; equal timestamps retain reverse insertion order. */
  listCreatedBetween(startInclusive: number, endExclusive: number, page: number, pageSize = 50): { total: number; tasks: Task[] } {
    const offset = (page - 1) * pageSize;
    if (![startInclusive, endExclusive, page, pageSize, offset].every(Number.isSafeInteger) || startInclusive >= endExclusive || page < 1 || pageSize < 1 || pageSize > 50)
      throw new Error('任务分页范围无效');
    const total = Number((this.db.prepare('SELECT COUNT(*) AS total FROM tasks WHERE created_at>=? AND created_at<?').get(startInclusive, endExclusive) as {total:number}).total);
    const tasks = this.db.prepare('SELECT * FROM tasks WHERE created_at>=? AND created_at<? ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?')
      .all(startInclusive, endExclusive, pageSize, offset).map(row => this.parse(row)!);
    return { total, tasks };
  }
  /** Connection-local triggers observe every task/outbox write, including rollback (safe invalidation). */
  private installCleanupVersion(){
    this.db.function('agy_cleanup_changed',()=>{this.cleanupChanges++;return 0;});
    for(const table of ['tasks','deliveries'])for(const action of ['INSERT','UPDATE','DELETE'])
      this.db.exec(`CREATE TEMP TRIGGER agy_cleanup_${table}_${action} AFTER ${action} ON main.${table} BEGIN SELECT agy_cleanup_changed(); END;`);
  }
  mediaCleanupVersion():string{
    const external=this.db.prepare('PRAGMA data_version').get()!.data_version;
    return this.cleanupChanges+':'+String(external);
  }
  mediaCleanupEligible(id:string,cutoff:number|null):boolean{
    return !!this.db.prepare(`SELECT 1 FROM tasks WHERE id=? AND status IN ('completed','failed','cancelled') AND media_cleaned_at IS NULL
      AND (? IS NULL OR updated_at<=?) AND NOT EXISTS(SELECT 1 FROM deliveries WHERE task_id=tasks.id AND status IN ('sending','uncertain'))`).get(id,cutoff,cutoff);
  }
  /** Dashboard controls must consider unfinished work outside the selected history day. */
  hasUnfinishedTasks(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM tasks WHERE status IN ('queued','running','waiting','uncertain')
      OR EXISTS(SELECT 1 FROM deliveries WHERE task_id=tasks.id AND status='sending') LIMIT 1`).get();
  }
  /** Full lightweight inventory: cleanup must not be limited to the dashboard's latest 50 tasks. */
  mediaCleanupInventory(): Array<{id:string;selfId:string;status:TaskStatus;updated_at:number;media_cleaned_at:number|null;input_images:IncomingImage[];protected:boolean}> {
    return this.db.prepare(`SELECT id,status,updated_at,media_cleaned_at,input_images,json_extract(route,'$.selfId') AS selfId,
      (status NOT IN ('completed','failed','cancelled') OR EXISTS(SELECT 1 FROM deliveries WHERE task_id=tasks.id AND status IN ('sending','uncertain'))) AS protected
      FROM tasks ORDER BY updated_at,id`).all().map(row=>({...row,input_images:JSON.parse(String(row.input_images||'[]')),protected:!!row.protected})) as Array<{id:string;selfId:string;status:TaskStatus;updated_at:number;media_cleaned_at:number|null;input_images:IncomingImage[];protected:boolean}>;
  }
  /** Files may exist even when no image was committed, so include all safe terminal tasks. */
  mediaCleanupCandidates(cutoff: number | null, excludedTaskIds: string[]): Task[] {
    if (cutoff !== null && !Number.isSafeInteger(cutoff)) throw new Error('图片清理截止时间无效');
    if (!Array.isArray(excludedTaskIds) || excludedTaskIds.some(id => typeof id !== 'string')) throw new Error('图片清理排除任务列表无效');
    return this.db.prepare(`SELECT * FROM tasks
      WHERE status IN ('completed','failed','cancelled') AND media_cleaned_at IS NULL
        AND (? IS NULL OR updated_at<=?)
        AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=tasks.id)
        AND NOT EXISTS (SELECT 1 FROM deliveries WHERE task_id=tasks.id AND status IN ('sending','uncertain'))
      ORDER BY updated_at,id`).all(cutoff, cutoff, JSON.stringify(excludedTaskIds)).map(row => this.parse(row)!);
  }
  /** Recheck safety atomically, preserving the task age, content, dedupe and receipts. */
  markMediaCleaned(id: string, at: number): boolean {
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('图片清理时间无效');
    const result = this.db.prepare(`UPDATE tasks SET media_cleaned_at=?
      WHERE id=? AND media_cleaned_at IS NULL AND status IN ('completed','failed','cancelled')
        AND NOT EXISTS (SELECT 1 FROM deliveries WHERE task_id=tasks.id AND status IN ('sending','uncertain'))`).run(at,id);
    return Number(result.changes) === 1;
  }
  /** One ready head per QQ source; an older unready message is an ordering barrier. */
  queuedHeads(readyAt:number):Task[] {
    return this.db.prepare(`SELECT t.* FROM tasks t WHERE t.status='queued' AND (t.merge_until IS NULL OR t.merge_until<=?)
      AND NOT EXISTS (SELECT 1 FROM tasks older WHERE older.session_key=t.session_key AND older.status='queued' AND older.rowid<t.rowid)
      ORDER BY t.rowid`).all(readyAt).map(row=>this.parse(row)!);
  }
  setTaskWorker(id:string,worker:{endpoint:string;targetId:string;marker:string}):void {
    if(!this.get(id))throw Error('任务不存在。');
    this.db.prepare('INSERT INTO task_workers(task_id,worker) VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET worker=excluded.worker').run(id,JSON.stringify(worker));
  }
  taskWorker(id:string):{endpoint:string;targetId:string;marker:string}|undefined {
    const row=this.db.prepare('SELECT worker FROM task_workers WHERE task_id=?').get(id);return row?JSON.parse(String(row.worker)):undefined;
  }
  next(readyAt?:number): Task | undefined {
    if (readyAt === undefined) return this.parse(this.db.prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY rowid LIMIT 1").get());
    return this.parse(this.db.prepare("SELECT * FROM tasks WHERE status='queued' AND (merge_until IS NULL OR merge_until<=?) ORDER BY rowid LIMIT 1").get(readyAt));
  }
  blockers(): Task[] { return this.db.prepare("SELECT * FROM tasks WHERE status IN ('uncertain','waiting') ORDER BY created_at").all().map(r => this.parse(r)!); }
  update(id: string, status: TaskStatus, result?: string, error?: string): void {
    this.db.prepare('UPDATE tasks SET status=?,merge_until=NULL,result=COALESCE(?,result),error=?,updated_at=? WHERE id=?')
      .run(status, result ?? null, error ?? null, Date.now(), id);
  }
  beginDelivery(taskId: string, part: number, text: string): string | undefined {
    const id = randomUUID();
    const result = this.db.prepare("INSERT OR IGNORE INTO deliveries(id,task_id,part,text,status) VALUES (?,?,?,?,'sending')").run(id,taskId,part,text);
    return result.changes ? id : undefined;
  }
  beginImageDelivery(taskId: string, part: number, image: DesktopImage): string | undefined {
    const id=randomUUID();
    const result=this.db.prepare("INSERT OR IGNORE INTO deliveries(id,task_id,part,text,status,image) VALUES (?,?,?,?,'sending',?)")
      .run(id,taskId,part,`[图片] ${image.name}`,JSON.stringify(image));
    return result.changes?id:undefined;
  }
  beginFileDelivery(taskId:string,part:number,file:TaskFile):string | undefined {
    const id=randomUUID();
    const result=this.db.prepare("INSERT OR IGNORE INTO deliveries(id,task_id,part,text,status,file) VALUES (?,?,?,?,'sending',?)")
      .run(id,taskId,part,'[文件] '+file.name,JSON.stringify(file));
    return result.changes?id:undefined;
  }
  deliveryDone(id: string, messageId: string): void { this.db.prepare("UPDATE deliveries SET status='sent',message_id=? WHERE id=?").run(messageId,id); }
  deliveryFailed(id: string, error: string): void { this.db.prepare("UPDATE deliveries SET status='uncertain',error=? WHERE id=?").run(error,id); }
  deliveries(taskId: string): unknown[] { return this.deliveriesForTasks([taskId]).get(taskId)??[]; }
  deliveriesForTasks(taskIds:readonly string[]):Map<string,unknown[]>{
    const result=new Map<string,unknown[]>();if(!taskIds.length)return result;
    const rows=this.db.prepare('SELECT task_id,part,status,message_id,error,image,file FROM deliveries WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY task_id,part').all(JSON.stringify([...new Set(taskIds)]));
    for(const row of rows){
      const taskId=String(row.task_id),entries=result.get(taskId)??[];entries.push(this.deliveryMetadata(row));result.set(taskId,entries);
    }
    return result;
  }
  private deliveryMetadata(row:Record<string,unknown>):unknown {
    if(row.file){const {name,size,sha256}=JSON.parse(String(row.file)) as TaskFile;return {part:row.part,status:row.status,message_id:row.message_id,error:row.error,kind:'file',file:{name,size,sha256}};}
    const {task_id,file,image,...rest}=row;
    if(!image)return rest;
    const {name,mimeType,sha256,size}=JSON.parse(String(image)) as DesktopImage;
    return {...rest,kind:'image',image:{name,mimeType,sha256,size}};
  }
  groupGuardTicket(taskId:string):string {
    const task=this.get(taskId);
    if(task?.source!=='qq'||task.route.kind!=='group')throw Error('仅群聊任务可创建工具保护标识。');
    this.db.prepare('INSERT OR IGNORE INTO group_guard_tickets VALUES (?,?)').run(randomBytes(32).toString('hex'),taskId);
    return String(this.db.prepare('SELECT ticket FROM group_guard_tickets WHERE task_id=?').get(taskId)!.ticket);
  }
  adminTask(prefix:string):Task {
    if(!/^(?:[a-f0-9]{8,32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(prefix))throw Error('任务编号需要完整 UUID 或至少 8 位的唯一前缀。');
    const rows=this.db.prepare('SELECT * FROM tasks WHERE id LIKE ? LIMIT 2').all(prefix+'%');
    if(rows.length!==1)throw Error(rows.length?'任务编号不唯一，请使用完整 UUID。':'任务不存在。');
    return this.parse(rows[0])!;
  }
  adminRevision(id:string):string {
    return JSON.stringify({task:this.get(id),binding:this.taskDesktopBinding(id),worker:this.taskWorker(id),deliveries:this.db.prepare('SELECT * FROM deliveries WHERE task_id=? ORDER BY part').all(id),questions:this.db.prepare('SELECT * FROM questions WHERE task_id=? ORDER BY id').all(id),approvals:this.db.prepare('SELECT * FROM approvals WHERE task_id=? ORDER BY id').all(id)});
  }
  setTaskDesktopBinding(id:string,binding:DesktopBinding):void {
    if(!this.get(id)||!binding.conversationKey.startsWith('id:'))throw Error('本轮会话绑定无效。');
    this.db.prepare('INSERT INTO task_desktop_bindings VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET binding=excluded.binding').run(id,JSON.stringify(binding));
  }
  taskDesktopBinding(id:string):DesktopBinding|undefined {
    const row=this.db.prepare('SELECT binding FROM task_desktop_bindings WHERE task_id=?').get(id);return row?JSON.parse(String(row.binding)):undefined;
  }
  beginAdminAudit(action:string,actor:string,selfId:string,taskId:string|undefined,before:unknown):string {
    const id=randomUUID(),now=Date.now();
    this.db.prepare('INSERT INTO admin_audit(id,action,actor_id,self_id,task_id,status,before_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id,action,actor,selfId,taskId??null,'pending',JSON.stringify(before),now,now);
    return id;
  }
  finishAdminAudit(id:string,status:'completed'|'failed'|'uncertain',after:unknown,error?:string):void {
    this.db.prepare('UPDATE admin_audit SET status=?,after_json=?,error=?,updated_at=? WHERE id=? AND status=\'pending\'').run(status,JSON.stringify(after),error??null,Date.now(),id);
  }
  resolveAdminTask(id:string,revision:string,auditId:string):void {
    this.transaction(()=>{
      const task=this.get(id);
      if(!task||!['uncertain','waiting'].includes(task.status)||this.adminRevision(id)!==revision)throw Error('任务状态已变化，未标记已处理。');
      if(this.db.prepare("SELECT 1 FROM deliveries WHERE task_id=? AND status='sending'").get(id))throw Error('QQ 消息仍在发送，不能恢复队列。');
      if(!this.db.prepare("SELECT 1 FROM admin_audit WHERE id=? AND task_id=? AND action='resolve' AND status='pending'").get(auditId,id))throw Error('缺少恢复审计记录。');
      this.db.prepare("UPDATE tasks SET status='cancelled',error='运维控制者已人工核对；旧请求和回复不再补发',updated_at=? WHERE id=?").run(Date.now(),id);
      this.db.prepare('UPDATE reply_watches SET closed=1 WHERE task_id=?').run(id);
      this.db.prepare('UPDATE question_runs SET closed=1 WHERE task_id=?').run(id);
      this.db.prepare("UPDATE questions SET status='closed' WHERE task_id=?").run(id);
      this.db.prepare("UPDATE approvals SET status='closed',updated_at=? WHERE task_id=?").run(Date.now(),id);
      this.db.prepare("UPDATE deliveries SET status='skipped',error='控制者已核对并放弃补发；原发送结果不明' WHERE task_id=? AND status='uncertain'").run(id);
      this.finishAdminAudit(auditId,'completed',{taskStatus:'cancelled',resend:false});
    });
  }
  guardGroupConversation(binding:DesktopBinding):void {
    const match=/^id:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(binding.conversationKey);
    if(match)this.db.prepare('INSERT OR IGNORE INTO group_guard_conversations VALUES (?,?)').run(match[1],Date.now());
  }
  async backupTo(path: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await backup(this.db,path,{rate:64,progress:()=>{signal?.throwIfAborted();}});
    signal?.throwIfAborted();
  }
  close(): void { this.db.close(); }
  private personaWrite<T>(operation: () => T): T {
    let begun = false;
    try { this.db.exec('BEGIN IMMEDIATE'); begun = true; const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (cause) {
      if (begun) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve the original safe error. */ } }
      if (cause instanceof PersonaError) throw cause;
      throw new PersonaError('人设设置未能保存，请检查本地数据库');
    }
  }
  setTaskPersonaRule(id:string,rule:PersonaRuleMetadata):void {
    this.db.prepare('UPDATE tasks SET persona_rule=? WHERE id=?').run(JSON.stringify(rule),id);
  }
  private parse(row: unknown): Task | undefined {
    if (!row) return undefined;
    const raw = row as Omit<Task,'attach_binding'|'route'|'project'|'input_images'|'attachments'|'result_images'|'persona_rule'> & {attach_binding:string|null;route:string;project:string|null;input_images:string;attachments:string;result_images:string;persona_rule:string|null};
    const {project,persona_rule,attach_binding,...task} = raw;
    return {...task, ...(attach_binding?{attach_binding:JSON.parse(attach_binding) as DesktopBinding}:{}),...(persona_rule?{persona_rule:JSON.parse(persona_rule) as PersonaRuleMetadata}:{}),...(project?{project:JSON.parse(project) as DesktopProject}:{}),route: JSON.parse(raw.route) as Route,
      input_images:JSON.parse(raw.input_images || '[]') as IncomingImage[], attachments:JSON.parse(raw.attachments || '[]') as DesktopImage[],
      input_files:JSON.parse(String(task.input_files || '[]')),files:JSON.parse(String(task.files || '[]')),result_files:JSON.parse(String(task.result_files || '[]')),
      result_images:JSON.parse(raw.result_images || '[]') as DesktopImage[]};
  }
  private parseSession(row: unknown): ConversationSession | undefined {
    if (!row) return undefined;
    const r=row as {key:string;self_id:string;kind:'private'|'group';peer_id:string;binding:string|null;persona_id:string|null;created_at:number;updated_at:number};
    return {key:r.key,selfId:r.self_id,kind:r.kind,peerId:r.peer_id,...(r.binding?{binding:JSON.parse(r.binding) as DesktopBinding}:{}),personaId:r.persona_id ?? null,createdAt:r.created_at,updatedAt:r.updated_at};
  }
}
export function sessionKey(route: Route): string {
  if (route.kind === 'group' && !route.groupId) throw new Error('群聊缺少群号');
  return [route.selfId,route.kind,route.kind === 'group' ? route.groupId : route.userId].join(':');
}
export function messageKey(message: IncomingMessage): string {
  return [message.selfId,message.kind,message.groupId || '',message.userId,message.messageId].join(':');
}
export function taskMessageId(task: Pick<Task, 'source' | 'route' | 'dedupe_key'>): string | undefined {
  if (task.source !== 'qq') return undefined;
  // The durable dedupe key already stores the triggering ID, including for pre-existing tasks.
  // reply_to_id instead identifies history quoted by the user and must not be used for delivery.
  const prefix = messageKey({...task.route,messageId:'',text:'',segments:[]});
  if (!task.dedupe_key.startsWith(prefix)) return undefined;
  const id = task.dedupe_key.slice(prefix.length);
  return /^-?[1-9]\d{0,19}$/.test(id) ? id : undefined;
}
