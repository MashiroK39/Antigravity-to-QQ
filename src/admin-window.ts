import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve} from 'node:path';
export type WindowReceipt={handle:string;pid:number;startedAt:string;minimized:boolean};
export type WindowTarget={title:string;port:number};
export interface AdminWindowControl {
  inspect(target:WindowTarget):Promise<WindowReceipt>;
  restore(target:WindowTarget,receipt:WindowReceipt):Promise<void>;
  reminimize(target:WindowTarget,receipt:WindowReceipt):Promise<boolean>;
}
export class WindowsAdminWindow implements AdminWindowControl {
  constructor(private readonly script=resolve('scripts/antigravity-window.ps1')){}
  private async call(action:string,target:WindowTarget,receipt?:WindowReceipt){
    if(process.platform!=='win32')throw Error('临时恢复最小化窗口目前仅支持 Windows。');
    const args=['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-File',this.script,'-Action',action,'-Title',target.title,'-Port',String(target.port)];
    if(receipt)args.push('-Handle',receipt.handle,'-OwnerProcessId',String(receipt.pid),'-StartedAt',receipt.startedAt);
    let stdout:string;
    try{({stdout}=await promisify(execFile)('powershell.exe',args,{windowsHide:true,timeout:8000,maxBuffer:50000}));}
    catch{throw Error('无法核对或操作 Antigravity 原生窗口，请检查窗口状态。');}
    return JSON.parse(stdout.replace(/^\uFEFF/,'').trim());
  }
  async inspect(target:WindowTarget):Promise<WindowReceipt>{
    const value=await this.call('inspect',target);
    if(!/^\d+$/.test(value.handle)||!Number.isSafeInteger(value.pid)||value.pid<=0||!/^\d+$/.test(value.startedAt)||typeof value.minimized!=='boolean')throw Error('窗口身份返回值无效。');
    return value;
  }
  async restore(target:WindowTarget,receipt:WindowReceipt){if((await this.call('restore',target,receipt)).restored!==true)throw Error('未能恢复窗口。');}
  async reminimize(target:WindowTarget,receipt:WindowReceipt){return (await this.call('reminimize',target,receipt)).reminimized===true;}
}
