import type { Route } from './types.js';

export const RECEIPT_RECALL_WINDOW_MS = 120_000;
export type RecallOptions = { deadline: number; connectionId?: string; valid: () => boolean };
type Entry = { id:string;route:Route;sentAt:number;messageId?:string;connectionId?:string;delivered:boolean;attempted:boolean;timer?:NodeJS.Timeout };
type Transport = {
  send:(route:Route,text:string,options?:{onDispatch?:(connectionId:string)=>void})=>Promise<string>;
  deleteMessage?:(route:Route,id:string,options:RecallOptions)=>Promise<void>;
};

/** Short-lived, bot-authored acknowledgments only. Never recover stale message IDs after restart. */
export class ReceiptNotices {
  private readonly entries=new Map<string,Entry>();
  private closed=false;
  private readonly now:()=>number;
  constructor(private qq:Transport,private hooks:{available:()=>boolean;successful:(id:string)=>boolean;
    sendError:(error:unknown)=>void;recallError:(error:unknown)=>void;now?:()=>number}) {
    this.now=hooks.now??Date.now;
  }
  private forget(entry:Entry):void {
    if(this.entries.get(entry.id)!==entry)return;
    clearTimeout(entry.timer);this.entries.delete(entry.id);
  }
  private arm(entry:Entry):void {
    clearTimeout(entry.timer);
    entry.timer=setTimeout(()=>this.forget(entry),RECEIPT_RECALL_WINDOW_MS);
    entry.timer.unref();
  }
  private valid(entry:Entry):boolean {
    const age=this.now()-entry.sentAt;
    return !this.closed&&this.entries.get(entry.id)===entry&&this.hooks.available()&&age>=0&&age<RECEIPT_RECALL_WINDOW_MS;
  }
  async send(id:string,route:Route,text:string):Promise<void> {
    if(this.closed||route.kind!=='private'||!this.hooks.available()||this.entries.has(id))return;
    const entry:Entry={id,route:{...route},sentAt:this.now(),delivered:false,attempted:false};
    this.entries.set(id,entry);
    try {
      const messageId=await this.qq.send(entry.route,text,{onDispatch:connectionId=>{
        if(this.entries.get(id)!==entry||this.closed)return;
        entry.sentAt=this.now();entry.connectionId=connectionId;this.arm(entry);
      }});
      if(this.entries.get(id)!==entry||this.closed)return;
      if(!entry.timer){entry.sentAt=this.now();this.arm(entry);}
      entry.messageId=messageId;
      await this.recall(entry);
    } catch(error) {this.forget(entry);if(!this.closed)this.hooks.sendError(error);}
  }
  async delivered(id:string,successful:boolean):Promise<void> {
    const entry=this.entries.get(id);
    if(!entry)return;
    if(!successful){this.forget(entry);return;}
    entry.delivered=true;
    await this.recall(entry);
  }
  private async recall(entry:Entry):Promise<void> {
    if(!entry.delivered||!entry.messageId||entry.attempted)return;
    if(!this.valid(entry)||!this.hooks.successful(entry.id)||typeof this.qq.deleteMessage!=='function'){this.forget(entry);return;}
    entry.attempted=true;
    try {
      await this.qq.deleteMessage(entry.route,entry.messageId,{deadline:entry.sentAt+RECEIPT_RECALL_WINDOW_MS,
        connectionId:entry.connectionId,valid:()=>this.valid(entry)&&this.hooks.successful(entry.id)});
    } catch(error) {if(!this.closed)this.hooks.recallError(error);}
    finally {this.forget(entry);}
  }
  close():void {
    this.closed=true;
    for(const entry of this.entries.values())clearTimeout(entry.timer);
    this.entries.clear();
  }
}
