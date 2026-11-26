import {lstat,realpath} from 'node:fs/promises';
import type {BigIntStats} from 'node:fs';
import {isAbsolute,join,relative,sep} from 'node:path';

type Directory={path:string;dev:bigint;ino:bigint;birthtimeNs:bigint};
export type OutputBoundary={path:string;directories:Directory[]};
export type OutputSource={path:string;identity:BigIntStats};
const samePath=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const changed=()=>new Error('本轮输出目录或文件在读取期间发生变化，已停止归档。');

/** Called only after exclusive mkdir, never to adopt an existing output directory. */
export async function captureOutputBoundary(root:string,path:string):Promise<OutputBoundary>{
  const base=await realpath(root),diff=relative(base,path);
  if(!diff||diff==='..'||diff.startsWith('..'+sep)||isAbsolute(diff))throw changed();
  const directories:Directory[]=[];let current=base;
  for(const part of ['',...diff.split(sep)]){
    if(part)current=join(current,part);
    const info=await lstat(current,{bigint:true});
    if(!info.isDirectory()||info.isSymbolicLink()||!samePath(await realpath(current),current))throw changed();
    directories.push({path:current,dev:info.dev,ino:info.ino,birthtimeNs:info.birthtimeNs});
  }
  return {path,directories};
}
export async function verifyOutputBoundary(output:OutputBoundary):Promise<void>{
  try{for(const expected of output.directories){
    const info=await lstat(expected.path,{bigint:true});
    if(!info.isDirectory()||info.isSymbolicLink()||info.dev!==expected.dev||info.ino!==expected.ino||info.birthtimeNs!==expected.birthtimeNs||!samePath(await realpath(expected.path),expected.path))throw changed();
  }}catch{throw changed();}
}
export function sameFileState(a:BigIntStats,b:BigIntStats):boolean{
  return a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.nlink===b.nlink;
}
export async function verifyOutputSource(source:OutputSource):Promise<void>{
  try{const current=await lstat(source.path,{bigint:true});
  if(!current.isFile()||current.isSymbolicLink()||current.nlink!==1n||!sameFileState(source.identity,current)||!samePath(await realpath(source.path),source.path))throw changed();
  }catch{throw changed();}
}
