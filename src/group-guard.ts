import { readFile, writeFile, mkdir, rename, lstat, rm } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { GROUP_CHAT_ONLY } from './group-guard-policy.js';

const hookName='agy-qq-group-chat-only';
const missing=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';
function quoted(path:string){if(/["%!?^&|<>`$\r\n]/.test(path))throw Error('群聊保护程序路径包含不支持的字符。');return '"'+path+'"';}
/** Installs one scoped native hook and preserves every unrelated customization. */
export class GroupGuard {
  private readonly hooksPath:string;
  private readonly runner:string;
  private definition:unknown;
  private fingerprints?:Buffer[];
  private readonly files:string[];
  constructor(private readonly databasePath:string,private readonly root=process.cwd(),customizationDirectory=join(homedir(),'.gemini','config')){
    this.hooksPath=join(customizationDirectory,'hooks.json');
    this.runner=resolve(root,'scripts/group-guard.mjs');
    this.files=[this.runner,resolve(root,'src/group-guard-policy.ts'),resolve(root,'src/utf8-input.ts')];
  }
  private async read(){
    const stat=await lstat(this.hooksPath).catch(error=>{if(missing(error))return;throw error;});
    if(stat&&(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1))throw Error('群聊保护的原生钩子配置不是普通文件。');
    const text=stat?await readFile(this.hooksPath,'utf8'):undefined;
    const value=text===undefined?{}:JSON.parse(text.replace(/^\uFEFF/,''));
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error('原生钩子配置格式不受支持，未覆盖。');
    return {text,value};
  }
  async start():Promise<void>{
    const paths=[process.execPath,this.runner,resolve(this.databasePath)];paths.forEach(quoted);
    const single=(path:string)=>"'"+path.replace(/'/g,"''")+"'";
    // EncodedCommand avoids nested quoting differences in the native Windows runner.
    const command=(event:string)=>process.platform==='win32'
      ? 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand '+Buffer.from('& '+single(process.execPath)+' '+single(this.runner)+' --database '+single(resolve(this.databasePath))+' --event '+event,'utf16le').toString('base64')
      : [quoted(process.execPath),quoted(this.runner),'--database',quoted(resolve(this.databasePath)),'--event',event].join(' ');
    this.definition={PreInvocation:[{type:'command',command:command('invocation'),timeout:10}],PreToolUse:[{matcher:'*',hooks:[{type:'command',command:command('tool'),timeout:10}]}]};
    this.fingerprints=await Promise.all(this.files.map(async file=>{const stat=await lstat(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error('群聊保护程序不可用。');return readFile(file);}));
    const before=await this.read();
    if(JSON.stringify(before.value[hookName])!==JSON.stringify(this.definition)){
      const backup=join(dirname(resolve(this.databasePath)),'group-guard');await mkdir(backup,{recursive:true});
      if(before.text!==undefined)await writeFile(join(backup,'hooks-before-'+randomUUID()+'.json'),before.text,{flag:'wx',mode:0o600});
      await mkdir(dirname(this.hooksPath),{recursive:true});
      const next=JSON.stringify({...before.value,[hookName]:this.definition},null,2)+'\n';
      const temporary=this.hooksPath+'.'+randomUUID()+'.tmp';
      try{
        await writeFile(temporary,next,{flag:'wx',mode:0o600});
        if((await this.read()).text!==before.text)throw Error('原生钩子配置已被其他程序修改，未覆盖。');
        await rename(temporary,this.hooksPath);
      }finally{await rm(temporary,{force:true});}
    }
    await this.assertReady();
  }
  async assertReady():Promise<void>{
    try{
      if(!this.fingerprints||JSON.stringify((await this.read()).value[hookName])!==JSON.stringify(this.definition))throw Error();
      const current=await Promise.all(this.files.map(file=>readFile(file)));
      if(current.some((bytes,index)=>!bytes.equals(this.fingerprints![index])))throw Error();
    }catch{throw Error('群聊工具保护未就绪或已被修改，未提交群消息。'+GROUP_CHAT_ONLY);}
  }
}
