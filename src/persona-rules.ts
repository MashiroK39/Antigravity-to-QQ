import {createHash} from 'node:crypto';
import {lstat,mkdir,readFile,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

export type PersonaSelection = {name:string;content:string};
export type PersonaRuleMetadata = {name:string;version:string;fileName:string};
export type PersonaRule = PersonaRuleMetadata & {path:string;uri:string;body:string;modifiedAt:number};

/** Immutable, manually attached rules: never change an always-on user rule. */
export async function ensurePersonaRule(persona:PersonaSelection,directory=join(homedir(),'.gemini','config','rules')):Promise<PersonaRule> {
  const content=persona.content.trim()||'按正常助手方式回复。';
  const name=persona.content.trim()?persona.name.trim():'普通助手';
  if(!name||name.length>60||/[\p{Cc}]/u.test(name)||content.length>20_000)throw new Error('人设规则内容无效，未发送。');
  const body=`# 当前人设：${name}\n\n${content}\n`;
  const version=createHash('sha256').update(body).digest('hex').slice(0,16);
  const label=Array.from(name.replace(/[^\p{L}\p{N}_-]/gu,'_')).slice(0,20).join('');
  const fileName=`${label}-${version}.md`,path=join(directory,fileName);
  const expected=`---\ntrigger: manual\ndescription: QQ bridge persona ${version}\n---\n\n${body}`;
  await mkdir(directory,{recursive:true});
  const dir=await lstat(directory);
  if(!dir.isDirectory()||dir.isSymbolicLink())throw new Error('人设规则目录不是普通目录，未发送。');
  try{await writeFile(path,expected,{encoding:'utf8',flag:'wx'});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  const stat=await lstat(path);
  if(!stat.isFile()||stat.isSymbolicLink()||await readFile(path,'utf8')!==expected)throw new Error('人设规则文件被修改或发生冲突，未发送。');
  return {name,version,fileName,path,uri:pathToFileURL(path).href,body,modifiedAt:stat.mtimeMs};
}
