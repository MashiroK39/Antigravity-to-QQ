import { timingSafeEqual, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage as HttpRequest, type Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IncomingImage, IncomingFile, IncomingMessage, QuotedMessage, Route, TaskFile } from './types.js';
import { FILE_LIMITS, fileName } from './files.js';
import type { ReplySegment } from './reply-math.js';
import { normalizeShareCards } from './share-cards.js';
import { SendPacer, type SendPacerOptions } from './send-pacer.js';
import type { RecallOptions } from './receipt-notices.js';

export type OneBotOptions = { host: string; port: number; token: string; requestTimeoutMs?: number };
export type SendOptions = { onDispatch?: (connectionId: string) => void; quoteMessageId?: string };
export type UnsupportedMessage = Route & { messageId: string; segments: unknown[]; types: string[]; reason: string; mentioned?: boolean };
type Role = 'universal' | 'event' | 'api';
type Connection = { id: string; selfId: string; role: Role; connectedAt: string; socket: WebSocket };
export type OneBotImageInfo = { file?: string; url?: string; file_size?: string | number; file_name?: string };
type Pending = { connectionId: string; timer: NodeJS.Timeout; reject: (error: Error) => void } & (
  { kind: 'send'; resolve: (id: string) => void } |
  { kind: 'get_image'; resolve: (info: OneBotImageInfo) => void } |
  { kind: 'history'; resolve: (data: unknown) => void }
  | { kind: 'get_file'; resolve: (info: OneBotImageInfo) => void }
  | { kind: 'upload_file'; resolve: (id: string) => void }
  | { kind: 'typing'; resolve: () => void }
  | { kind: 'recall'; resolve: () => void }
);
type Segment = { type: string; data: Record<string, unknown> };

const loopbackHosts = new Set(['127.0.0.1', '::1']);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function numericId(value: unknown): string | undefined {
  const result = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' ? value : '';
  return /^[1-9]\d*$/.test(result) && Number.isSafeInteger(Number(result)) ? result : undefined;
}

function messageId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && /^-?\d+$/.test(value) ? value : undefined;
}

function senderName(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  for (const candidate of [value.card, value.nickname]) {
    if (typeof candidate !== 'string') continue;
    const cleaned = candidate.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
    if (cleaned) return Array.from(cleaned).slice(0, 80).join('');
  }
  return undefined;
}

function decodeCQ(value: string): string {
  return value.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&');
}

function metadata(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function incomingImage(data: Record<string, unknown>): IncomingImage | undefined {
  if (!metadata(data.file, 4096) || !data.file.trim()) return undefined;
  if (data.url !== undefined && !metadata(data.url, 8192)) return undefined;
  if (data.summary !== undefined && (typeof data.summary !== 'string' || data.summary.length > 512)) return undefined;
  const summary = typeof data.summary === 'string' ? data.summary.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : '';
  // Both fields remain untrusted metadata. In particular, file is never opened
  // here and a path/URL must not be treated as a trusted local attachment.
  return { file: data.file, ...(data.url ? { url: data.url as string } : {}), ...(summary ? { summary } : {}) };
}
function incomingFile(data:Record<string,unknown>):IncomingFile | undefined {
  if(!metadata(data.file_id,1024)||!data.file_id.trim()||/^(https?|file|base64):/i.test(data.file_id))return;
  const name=data.file ?? data.name;
  if(typeof name!=='string'||name.length>180)return;
  const size=data.file_size===undefined?undefined:Number(data.file_size);
  if(size!==undefined&&(!Number.isSafeInteger(size)||size<0))return;
  return {id:data.file_id,name,...(size!==undefined?{size}:{})};
}

function imageInfo(value: unknown): OneBotImageInfo | undefined {
  if (!isObject(value)) return undefined;
  const result: OneBotImageInfo = {};
  for (const [key, limit] of [['file', 4096], ['url', 8192], ['file_name', 1024]] as const) {
    if (value[key] !== undefined) {
      if (!metadata(value[key], limit)) return undefined;
      if (value[key]) result[key] = value[key] as string;
    }
  }
  if (!result.file && !result.url) return undefined;
  if (value.file_size !== undefined) {
    if (typeof value.file_size === 'number' && Number.isSafeInteger(value.file_size) && value.file_size >= 0) result.file_size = value.file_size;
    else if (typeof value.file_size === 'string' && /^\d{0,20}$/.test(value.file_size)) result.file_size = value.file_size;
    else return undefined;
  }
  return result;
}

/** CQ strings are parsed locally; attachments are never fetched or interpreted as text. */
function parseSegments(value: unknown): Segment[] | undefined {
  if (Array.isArray(value)) {
    if (!value.every(item => isObject(item) && typeof item.type === 'string' && isObject(item.data))) return undefined;
    return value as Segment[];
  }
  if (typeof value !== 'string') return undefined;
  const result: Segment[] = [];
  const cqPattern = /\[CQ:([a-zA-Z0-9_.-]+)(?:,([^\]]*))?\]/g;
  let position = 0;
  for (const match of value.matchAll(cqPattern)) {
    if (match.index! > position) result.push({ type: 'text', data: { text: decodeCQ(value.slice(position, match.index)) } });
    const data: Record<string, unknown> = {};
    for (const field of (match[2] ?? '').split(',')) {
      const separator = field.indexOf('=');
      if (separator > 0) data[field.slice(0, separator)] = decodeCQ(field.slice(separator + 1));
    }
    result.push({ type: match[1], data });
    position = match.index! + match[0].length;
  }
  if (position < value.length) result.push({ type: 'text', data: { text: decodeCQ(value.slice(position)) } });
  return result;
}

function validReplyId(id: string | undefined): id is string {
  // An empty or zero history anchor means "latest" in SnowCat.
  return id !== undefined && /^-?[1-9]\d{0,19}$/.test(id);
}

function quotedContent(data: unknown, route: Route, id: string): QuotedMessage {
  const row = isObject(data) && Array.isArray(data.messages) && data.messages.length === 1 ? data.messages[0] : undefined;
  const author = isObject(row) ? numericId(row.user_id) : undefined;
  if (!isObject(row) || !author || messageId(row.message_id) !== id || row.message_type !== route.kind ||
      (row.self_id !== undefined && numericId(row.self_id) !== route.selfId) ||
      (route.kind === 'group' ? numericId(row.group_id) !== route.groupId :
        author !== route.userId && author !== route.selfId) ||
      (route.kind === 'private' && row.target_id !== undefined &&
        numericId(row.target_id) !== (author === route.selfId ? route.userId : route.selfId))) {
    throw new Error('未能在当前 QQ 聊天中确认引用的原消息，请直接发送原文或图片。');
  }
  const parsed = parseSegments(row.message);
  if (!parsed) throw new Error('无法解析 QQ 引用消息，请直接发送原文或图片。');
  const segments=normalizeShareCards(parsed);
  const images: IncomingImage[] = [];
  const text: string[] = [];
  let hasText = false;
  for (const {type,data} of segments) {
    if (type === 'text' && typeof data.text === 'string') {
      text.push(data.text);
      if (data.text.trim()) hasText = true;
    } else if (type === 'image') {
      const image = incomingImage(data);
      if (!image) throw new Error('引用消息中的图片标识无效，请重新发送原图。');
      images.push({file:image.file});
      text.push('〔引用图 '+images.length+'〕');
    } else if (type === 'at' && (numericId(data.qq) || data.qq === 'all')) {
      text.push(data.qq === 'all' ? '@全体成员' : '@'+String(data.qq));
    } else if (type !== 'reply') {
      text.push('〔其他消息内容〕');
    }
  }
  if (!hasText && !images.length) throw new Error('引用消息中没有可读取的正文或图片，请直接发送需要处理的内容。');
  const body = text.join('');
  if (body.length > 20_000) throw new Error('引用消息超过 20,000 字符，请分段发送需要处理的原文。');
  return {senderId:author,senderName:senderName(row.sender),text:body,images};
}

export class OneBotServer extends EventEmitter {
  private readonly options: Required<OneBotOptions>;
  private http?: Server;
  private wss?: WebSocketServer;
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<string, Pending>();
  private closing = false;
  private outgoing: SendPacer;

  constructor(options: OneBotOptions, private readonly pacingOptions: SendPacerOptions = {}) {
    super();
    if (!loopbackHosts.has(options.host)) throw new Error('OneBot must listen on 127.0.0.1 or ::1.');
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('Invalid OneBot port.');
    if (!options.token || options.token.trim() !== options.token || /\s/.test(options.token)) throw new Error('OneBot requires a nonempty token without whitespace.');
    if (options.requestTimeoutMs !== undefined && (!Number.isFinite(options.requestTimeoutMs) || options.requestTimeoutMs <= 0)) throw new Error('Invalid OneBot request timeout.');
    this.options = { ...options, requestTimeoutMs: options.requestTimeoutMs ?? 15_000 };
    this.outgoing = new SendPacer(pacingOptions);
  }

  async start(): Promise<void> {
    if (this.http) throw new Error('OneBot server is already started.');
    this.closing = false;
    this.outgoing = new SendPacer(this.pacingOptions);
    const http = createServer((_request, response) => {
      response.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('WebSocket connection required.');
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    this.http = http;
    this.wss = wss;
    http.on('upgrade', (request, socket, head) => {
      const identity = this.authorize(request);
      if (!identity || this.closing) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wss.handleUpgrade(request, socket, head, ws => this.accept(ws, identity.selfId, identity.role));
    });
    wss.on('error', error => this.emit('warning', { reason: 'websocket-server', message: error.message }));
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => { http.off('listening', ready); reject(error); };
        const ready = () => { http.off('error', fail); resolve(); };
        http.once('error', fail);
        http.once('listening', ready);
        http.listen(this.options.port, this.options.host);
      });
      http.on('error', error => this.emit('warning', { reason: 'http-server', message: error.message }));
    } catch (error) {
      this.http = undefined;
      this.wss = undefined;
      wss.close();
      throw error;
    }
  }

  getStatus() {
    const address = this.http?.address();
    const connections = [...this.connections.values()].map(({ id, selfId, role, connectedAt }) => ({ id, selfId, role, connectedAt }));
    const selfIds = [...new Set(connections.map(connection => connection.selfId))];
    return {
      listening: this.http?.listening ?? false,
      host: this.options.host,
      port: typeof address === 'object' && address ? address.port : this.options.port,
      connectionCount: connections.length,
      selfId: selfIds.length === 1 ? selfIds[0] : null,
      selfIds,
      connections,
      pendingRequests: this.pending.size + this.outgoing.queued,
    };
  }

  async send(route: Route, text: string, options?: SendOptions): Promise<string> {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Cannot send an empty QQ message.');
    return this.sendSegments(route, [{ type: 'text', data: { text } }],options);
  }

  async deleteMessage(route:Route,id:string,options?:RecallOptions):Promise<void> {
    const number=Number(id);
    if(!/^-?[1-9]\d*$/.test(id)||!Number.isInteger(number)||number < -2147483648||number > 2147483647)
      throw new Error('QQ 撤回需要有效的 OneBot 消息 ID。');
    const check=()=>{
      if(options&&(Date.now()>=options.deadline||!options.valid()))throw new Error('排队提示撤回窗口已结束或任务状态已变化，保留原提示。');
    };
    check();
    return this.pacedSend(route,connection=>{
      check();
      if(options?.connectionId&&options.connectionId!==connection.id)throw new Error('QQ 发送连接已更换，保留原排队提示。');
      const echo=randomUUID();
      return new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>this.rejectPending(echo,new Error('QQ 撤回回执超时，未自动重试。')),Math.min(5000,this.options.requestTimeoutMs));
        this.pending.set(echo,{kind:'recall',connectionId:connection.id,timer,resolve,reject});
        connection.socket.send(JSON.stringify({action:'delete_msg',params:{message_id:number},echo}),error=>{
          if(error)this.rejectPending(echo,new Error('QQ 撤回连接失败，未自动重试。'));
        });
      });
    });
  }

  async sendImage(route: Route, filePath: string, options?: SendOptions): Promise<string> {
    if (!metadata(filePath, 32_767) || !isAbsolute(filePath)) throw new Error('QQ output image requires an absolute validated local file path.');
    // The media layer validates file contents and the allowed directory first.
    return this.sendSegments(route, [{ type: 'image', data: { file: pathToFileURL(filePath).href } }],options);
  }
  async setInputStatus(route:Route,typing:boolean):Promise<void> {
    if(route.kind!=='private'||typeof typing!=='boolean')throw new Error('输入状态只支持私聊。');
    const connection=this.apiConnection(route),echo=randomUUID();
    return new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>this.rejectPending(echo,new Error('QQ 输入状态请求超时。')),Math.min(2000,this.options.requestTimeoutMs));
      this.pending.set(echo,{kind:'typing',connectionId:connection.id,timer,resolve,reject});
      connection.socket.send(JSON.stringify({action:'set_input_status',params:{user_id:route.userId,event_type:typing?1:0},echo}),error=>{
        if(error)this.rejectPending(echo,new Error('QQ 输入状态连接失败。'));
      });
    });
  }
  async getFile(route:Route,id:string,signal?:AbortSignal):Promise<OneBotImageInfo> {
    if(!metadata(id,1024)||!id.trim()||/^(https?|file|base64):/i.test(id))throw new Error('QQ 文件标识无效。');
    signal?.throwIfAborted();
    const connection=this.apiConnection(route),echo=randomUUID();
    const cancel=()=>this.rejectPending(echo,new Error('文件读取已取消。'));
    return new Promise<OneBotImageInfo>((resolve,reject)=>{
      const timer=setTimeout(()=>this.rejectPending(echo,new Error('QQ 文件下载超时，请稍后重发。')),60_000);
      this.pending.set(echo,{kind:'get_file',connectionId:connection.id,timer,resolve,reject});
      signal?.addEventListener('abort',cancel,{once:true});
      connection.socket.send(JSON.stringify({action:'get_file',params:{file_id:id},echo}),error=>{
        if(error)this.rejectPending(echo,new Error('QQ 文件下载连接失败。'));
      });
    }).finally(()=>signal?.removeEventListener('abort',cancel));
  }
  async sendFile(route:Route,file:TaskFile):Promise<string> {
    if(!metadata(file.path,32767)||!isAbsolute(file.path))throw new Error('回传文件需要已验证的本机归档。');
    fileName(file.name);
    const echo=randomUUID();
    const action=route.kind==='group'?'upload_group_file':'upload_private_file';
    const payload=JSON.stringify({action,params:{...(route.kind==='group'?{group_id:route.groupId}:{user_id:route.userId}),file:file.path,name:file.name},echo});
    return this.pacedSend(route,connection=>new Promise<string>((resolve,reject)=>{
      const timer=setTimeout(()=>this.rejectPending(echo,new Error('QQ 文件上传超时，送达状态未知，请先核对 QQ；不会自动重传。')),60_000);
      this.pending.set(echo,{kind:'upload_file',connectionId:connection.id,timer,resolve,reject});
      connection.socket.send(payload,error=>{
        if(error)this.rejectPending(echo,new Error('QQ 文件上传连接失败，送达状态未知。'));
      });
    }));
  }

  sendFormulaMessage(route: Route, segments: ReplySegment[], options?: SendOptions): Promise<string> {
    return this.sendSegments(route, segments.map(segment => 'text' in segment
      ? {type: 'text', data: {text: segment.text}}
      : {type: 'image', data: {file: 'base64://' + segment.png.toString('base64')}}),options);
  }

  async getQuotedMessage(route: Route, id: string, signal?: AbortSignal): Promise<QuotedMessage> {
    if (!validReplyId(id)) throw new Error('QQ 引用消息标识无效，请重新引用原消息。');
    signal?.throwIfAborted();
    const connection = this.apiConnection(route);
    const echo = randomUUID();
    // SnowCat resolves this anchor inside the requested chat, including the
    // anchor itself. A bot-authored private message alone does not identify its peer.
    const group = route.kind === 'group';
    const action = group ? 'get_group_msg_history' : 'get_friend_msg_history';
    const params = { ...(group ? {group_id:route.groupId} : {user_id:route.userId}),
      message_seq:id, count:1, disable_get_url:true, parse_mult_msg:false, quick_reply:true };
    const cancel = () => this.rejectPending(echo,new Error('已取消读取 QQ 引用消息。'));
    const data = await new Promise<unknown>((resolve,reject) => {
      const timer = setTimeout(() => this.rejectPending(echo,new Error('读取 QQ 引用消息超时，请稍后重新引用或直接发送原文和图片。')),this.options.requestTimeoutMs);
      this.pending.set(echo,{kind:'history',connectionId:connection.id,timer,resolve,reject});
      signal?.addEventListener('abort',cancel,{once:true});
      connection.socket.send(JSON.stringify({action,params,echo}),error => {
        if (error) this.rejectPending(echo,new Error('读取引用消息时 QQ 连接失败，请重新发送。'));
      });
    }).finally(() => signal?.removeEventListener('abort',cancel));
    return quotedContent(data,route,id);
  }

  async getImage(route: Route, file: string): Promise<OneBotImageInfo> {
    if (!metadata(file, 4096) || !file.trim()) throw new Error('Invalid QQ image identifier.');
    const connection = this.apiConnection(route);
    const echo = randomUUID();
    return new Promise<OneBotImageInfo>((resolve, reject) => {
      const timer = setTimeout(() => this.rejectPending(echo, Object.assign(new Error('OneBot get_image timed out.'), { code: 'ONEBOT_GET_IMAGE_TIMEOUT' })), this.options.requestTimeoutMs);
      this.pending.set(echo, { kind: 'get_image', connectionId: connection.id, timer, resolve, reject });
      // This deployment's SnowCat extension returns the native download without remote URL/Rkey lookup.
      connection.socket.send(JSON.stringify({ action: 'get_image', params: { file, local_only: true }, echo }), error => {
        if (error) this.rejectPending(echo, new Error(`OneBot get_image failed: ${error.message}`));
      });
    });
  }

  private apiConnection(route: Route): Connection {
    if (this.closing) throw new Error('OneBot server is closing.');
    if (!numericId(route.selfId) || !numericId(route.userId) || (route.kind !== 'private' && route.kind !== 'group') || (route.kind === 'group' && !numericId(route.groupId))) throw new Error('Invalid QQ reply route.');
    const available = [...this.connections.values()].reverse().filter(connection => connection.selfId === route.selfId && connection.socket.readyState === WebSocket.OPEN);
    const connection = available.find(candidate => candidate.role === 'universal') ?? available.find(candidate => candidate.role === 'api');
    if (!connection) throw new Error('No OneBot API connection for this QQ account.');
    return connection;
  }

  private async sendSegments(route: Route, message: Segment[], options?: SendOptions): Promise<string> {
    // Keep reply metadata separate from model text; QQ requires the native reply segment first.
    if (route.kind === 'group' && options?.quoteMessageId !== undefined) {
      if (!validReplyId(options.quoteMessageId)) throw new Error('QQ 回复引用的消息 ID 无效，未发送消息。');
      message = [{type:'reply',data:{id:options.quoteMessageId}},...message];
    }
    const echo = randomUUID();
    const payload = JSON.stringify({
      action: route.kind === 'group' ? 'send_group_msg' : 'send_private_msg',
      params: {
        ...(route.kind === 'group' ? { group_id: Number(route.groupId) } : { user_id: Number(route.userId) }),
        message,
      },
      echo,
    });
    return this.pacedSend(route,connection=>new Promise<string>((resolve, reject) => {
      options?.onDispatch?.(connection.id);
      const timer = setTimeout(() => this.rejectPending(echo, new Error('OneBot send timed out; delivery is unknown. Do not retry automatically.')), this.options.requestTimeoutMs);
      this.pending.set(echo, { kind: 'send', connectionId: connection.id, timer, resolve, reject });
      connection.socket.send(payload, error => {
        if (error) this.rejectPending(echo, new Error(`OneBot send failed; delivery is unknown: ${error.message}`));
      });
    }));
  }

  private pacedSend<T>(route: Route, send: (connection:Connection) => Promise<T>): Promise<T> {
    const saved = {...route};
    this.apiConnection(saved);
    return this.outgoing.run(saved.selfId,() => send(this.apiConnection(saved)));
  }

  async close(): Promise<void> {
    this.closing = true;
    const outgoingClosed = this.outgoing.close();
    for (const [echo, pending] of this.pending) this.rejectPending(echo, new Error(pending.kind==='recall'?'QQ 接口已关闭，撤回结果未确认，不会自动重试。':pending.kind === 'history' ? '读取引用消息时 QQ 接口已关闭。' : (pending.kind === 'send' || pending.kind === 'upload_file') ? 'OneBot server closed; delivery is unknown.' : 'OneBot server closed while fetching image information.'));
    for (const connection of this.connections.values()) connection.socket.terminate();
    const http = this.http;
    const wss = this.wss;
    this.http = undefined;
    this.wss = undefined;
    await Promise.all([
      outgoingClosed,
      new Promise<void>(resolve => { if (wss) wss.close(() => resolve()); else resolve(); }),
      new Promise<void>(resolve => { if (http?.listening) http.close(() => resolve()); else resolve(); }),
    ]);
    this.connections.clear();
  }

  private authorize(request: HttpRequest): { selfId: string; role: Role } | undefined {
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return undefined;
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) return undefined;
    const actual = Buffer.from(authorization.slice(7));
    const expected = Buffer.from(this.options.token);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
    const selfId = numericId(request.headers['x-self-id']);
    const roleHeader = request.headers['x-client-role'];
    const role = typeof roleHeader === 'string' ? roleHeader.toLowerCase() : roleHeader === undefined ? 'universal' : '';
    if (!selfId || !['universal', 'event', 'api'].includes(role)) return undefined;
    return { selfId, role: role as Role };
  }

  private accept(socket: WebSocket, selfId: string, role: Role): void {
    const connection: Connection = { id: randomUUID(), selfId, role, connectedAt: new Date().toISOString(), socket };
    this.connections.set(connection.id, connection);
    socket.on('message', (raw, isBinary) => {
      if (isBinary) { this.emit('warning', { reason: 'binary-event', selfId }); return; }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString());
      } catch { this.emit('warning', { reason: 'invalid-json', selfId }); return; }
      if (isObject(payload)) this.receive(connection, payload);
      else this.emit('warning', { reason: 'invalid-event', selfId });
    });
    socket.on('error', error => this.emit('warning', { reason: 'connection-error', selfId, message: error.message }));
    socket.on('close', () => {
      this.connections.delete(connection.id);
      for (const [echo, pending] of this.pending) {
        if (pending.connectionId === connection.id) this.rejectPending(echo, new Error(pending.kind==='recall'?'QQ 已断开连接，撤回结果未确认，不会自动重试。':pending.kind === 'history' ? '读取引用消息时 QQ 已断开连接。' : (pending.kind === 'send' || pending.kind === 'upload_file') ? 'OneBot disconnected; delivery is unknown. Do not retry automatically.' : 'OneBot disconnected while fetching image information.'));
      }
      this.emit('connection', this.getStatus());
    });
    this.emit('connection', this.getStatus());
  }

  private receive(connection: Connection, payload: Record<string, unknown>): void {
    if (typeof payload.echo === 'string' && this.pending.has(payload.echo)) {
      const pending = this.pending.get(payload.echo)!;
      if (pending.connectionId !== connection.id) return;
      if (payload.status !== 'ok' || payload.retcode !== 0) {
        if(pending.kind==='recall'){this.rejectPending(payload.echo,new Error('QQ 接入端未确认撤回成功，保留现有任务结果，不会自动重试。'));return;}
        if(pending.kind==='typing'){this.rejectPending(payload.echo,new Error('QQ 接入端未确认输入状态。'));return;}
        if(pending.kind==='get_file'||pending.kind==='upload_file') {
          this.rejectPending(payload.echo,new Error(pending.kind==='get_file'?'QQ 文件下载失败，请重新发送文件。':'QQ 文件上传未确认成功，请核对 QQ；不会自动重传。'));
          return;
        }
        if (pending.kind === 'history') {
          this.rejectPending(payload.echo,new Error('QQ 未能读取引用消息，可能已撤回或本机历史不可用。请直接发送原文或图片。'));
          return;
        }
        this.rejectPending(payload.echo, new Error(`OneBot rejected ${pending.kind === 'send' ? 'send' : 'get_image'} (retcode ${String(payload.retcode)}): ${String(payload.message ?? payload.wording ?? 'unknown error').slice(0, 300)}`));
        return;
      }
      if(pending.kind==='typing'||pending.kind==='recall'){
        clearTimeout(pending.timer);this.pending.delete(payload.echo);pending.resolve();return;
      }
      if (pending.kind === 'history') {
        clearTimeout(pending.timer);
        this.pending.delete(payload.echo);
        pending.resolve(payload.data);
        return;
      }
      if(pending.kind==='upload_file') {
        const id=isObject(payload.data)&&metadata(payload.data.file_id,1024)&&payload.data.file_id?payload.data.file_id:undefined;
        if(!id){this.rejectPending(payload.echo,new Error('QQ 文件上传没有返回文件标识，送达状态未知，请核对 QQ。'));return;}
        clearTimeout(pending.timer);this.pending.delete(payload.echo);pending.resolve(id);return;
      }
      if (pending.kind === 'get_image' || pending.kind === 'get_file') {
        const info = imageInfo(payload.data);
        if (!info) { this.rejectPending(payload.echo, new Error('OneBot get_image response omitted valid image information.')); return; }
        clearTimeout(pending.timer);
        this.pending.delete(payload.echo);
        pending.resolve(info);
        return;
      }
      const id = isObject(payload.data) ? messageId(payload.data.message_id) : undefined;
      if (id === undefined) { this.rejectPending(payload.echo, new Error('OneBot response omitted message_id; delivery is unknown.')); return; }
      clearTimeout(pending.timer);
      this.pending.delete(payload.echo);
      pending.resolve(id);
      return;
    }
    if (payload.post_type !== 'message') return;
    if (connection.role === 'api') { this.emit('warning', { reason: 'event-on-api-connection', selfId: connection.selfId }); return; }
    if (numericId(payload.self_id) !== connection.selfId) { this.emit('warning', { reason: 'self-id-mismatch', selfId: connection.selfId }); return; }
    const userId = numericId(payload.user_id);
    if (userId === connection.selfId) return;
    const id = messageId(payload.message_id);
    const kind = payload.message_type;
    const groupId = numericId(payload.group_id);
    if (!userId || id === undefined || (kind !== 'private' && kind !== 'group') || (kind === 'group' && !groupId)) { this.emit('warning', { reason: 'invalid-message-route', selfId: connection.selfId }); return; }
    const route: Route = { selfId: connection.selfId, kind, userId, ...(kind === 'group' ? { groupId } : {}) };
    let segments = parseSegments(payload.message);
    const mentioned = segments?.some(segment => segment.type === 'at' && numericId(segment.data.qq) === connection.selfId) ?? false;
    if (!segments) { this.emit('unsupported', { ...route, messageId: id, segments: [], types: ['invalid'], reason: '无法解析 QQ 消息格式。', mentioned } satisfies UnsupportedMessage); return; }
    try {segments=normalizeShareCards(segments);}
    catch(error) {
      this.emit('unsupported',{...route,messageId:id,segments,types:['json'],reason:(error as Error).message,mentioned} satisfies UnsupportedMessage);
      return;
    }
    const unsupported = segments.filter(segment => !['text', 'at', 'reply', 'image', 'file'].includes(segment.type) ||
      (segment.type==='file' && !incomingFile(segment.data)) ||
      (segment.type === 'text' && typeof segment.data.text !== 'string') || (segment.type === 'image' && !incomingImage(segment.data)));
    if (unsupported.length) {
      this.emit('unsupported', { ...route, messageId: id, segments, types: [...new Set(unsupported.map(segment => segment.type))], reason: '当前支持文字、图片和白名单私聊文件；语音、视频或无效附件尚未转发。', mentioned } satisfies UnsupportedMessage);
      return;
    }
    const replies = segments.filter(segment => segment.type === 'reply');
    const replyToId = replies.length ? messageId(replies[0].data.id) : undefined;
    if (replies.length && (replies.length !== 1 || !validReplyId(replyToId))) {
      this.emit('unsupported', { ...route, messageId:id, segments, types:['reply'], reason:'引用消息标识不明确，请重新引用一条原消息。', mentioned } satisfies UnsupportedMessage);
      return;
    }
    const images = segments.filter(segment => segment.type === 'image').map(segment => incomingImage(segment.data)!);
    const files=segments.filter(segment=>segment.type==='file').map(segment=>incomingFile(segment.data)!);
    if(files.length) {
      let reason='';
      try {
        if(kind!=='private')throw new Error('接收文件仅对私聊白名单开放，请私聊发送文件。');
        if(files.length>FILE_LIMITS.count)throw new Error('一轮最多支持 4 个文件，请分批发送。');
        let total=0;
        for(const f of files){fileName(f.name);if((f.size??0)>FILE_LIMITS.perFile)throw new Error('单个文件不能超过 20 MiB。');total+=f.size??0;}
        if(total>FILE_LIMITS.total)throw new Error('每轮文件总大小不能超过 50 MiB。');
      }catch(e){reason=(e as Error).message;}
      if(reason){this.emit('unsupported',{...route,messageId:id,segments,types:['file'],reason,mentioned} satisfies UnsupportedMessage);return;}
    }
    if (images.length > 4) {
      this.emit('unsupported', { ...route, messageId: id, segments, types: ['image'], reason: '一条 QQ 消息最多支持 4 张图片，请分批发送。', mentioned } satisfies UnsupportedMessage);
      return;
    }
    let text = segments.filter(segment => segment.type === 'text').map(segment => segment.data.text as string).join('');
    if (!text.trim() && images.length) text = '请查看并回复这些图片。';
    else if (!text.trim() && files.length) text = '请查看并分析这些文件。';
    else if (!text.trim() && replyToId) text = '请查看并回复引用的消息。';
    else if (kind === 'group' && mentioned && !text.trim()) text = '（对方艾特了你，没有附加文字，请简短回应。）';
    if (!text.trim()) return;
    const name = senderName(payload.sender);
    this.emit('message', { ...route, messageId: id, text, segments, mentioned, ...(replyToId ? {replyToId} : {}), ...(name ? { senderName: name } : {}), ...(files.length?{files}:{}), ...(images.length ? { images } : {}) } satisfies IncomingMessage);
  }

  private rejectPending(echo: string, error: Error): void {
    const pending = this.pending.get(echo);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(echo);
    pending.reject(error);
  }
}
