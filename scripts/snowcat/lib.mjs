import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDownloadProgress, downloadLength } from './download-progress.mjs';

export const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export async function exists(path) { try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
export async function json(path) {
  try { return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { throw Error(`Cannot read valid UTF-8 JSON: ${path}. File contents are omitted.`); }
}
export function inside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw Error('Path is outside the intended installation directory.');
  return resolve(path);
}
export async function noLinks(path) {
  const absolute = resolve(path);
  if (/^[\\/]{2}/.test(absolute)) throw Error('Network directories are not supported.');
  let cursor = absolute;
  while (true) {
    try { if ((await lstat(cursor)).isSymbolicLink()) throw Error(`Refusing a symlink/junction: ${cursor}`); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return absolute;
}
export async function regularTree(path) {
  await noLinks(path);
  const info = await lstat(path);
  if (info.isDirectory()) for (const entry of await readdir(path)) await regularTree(join(path, entry));
  else if (!info.isFile()) throw Error('Installation sources must contain only regular files and directories.');
}
export async function fileHash(path) {
  await noLinks(path);
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest('hex');
}
export async function verify(path, expected) {
  await noLinks(path);
  if (await fileHash(path) !== expected) throw Error(`SHA-256 mismatch: ${path}. The file was not executed or installed.`);
}
export async function atomicText(path, text) {
  await noLinks(path);
  await mkdir(dirname(path), {recursive:true});
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, text, {flag:'wx',mode:0o600}); await rename(temporary, path); }
  finally { await rm(temporary, {force:true}); }
}
export async function safeRemove(root, path) {
  inside(root, path);
  await noLinks(path);
  // Reject reparse points inside the tree too, before any recursive operation.
  if (await exists(path)) await regularTree(path);
  await rm(path, {recursive:true,force:true});
}
export async function download(asset, cache, {offline = false, log = console.log, request = fetch, progress = createDownloadProgress} = {}) {
  await noLinks(cache);
  await mkdir(cache, {recursive:true});
  const target = inside(cache, join(cache, asset.name));
  if (await exists(target)) {
    if (!asset.sha256 || await fileHash(target) === asset.sha256) return target;
    log(`Cached file failed verification; downloading again: ${asset.name}`);
    if (offline) throw Error(`Offline cache is corrupt: ${asset.name}`);
  }
  if (offline) throw Error(`Offline cache is missing ${asset.name}. Supply local input or download it first.`);
  if (new URL(asset.url).protocol !== 'https:') throw Error('Only HTTPS downloads are supported.');
  let failure;
  for (let attempt = 0; attempt < 2; attempt++) {
    const partial = inside(cache, join(cache, `${asset.name}.${randomUUID()}.part`));
    let report;
    try {
      log(`Downloading ${asset.name}${attempt ? ' (retry)' : ''}...`);
      const response = await request(asset.url, {headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',Referer:'https://im.qq.com/'},signal:AbortSignal.timeout(20*60_000)});
      if (!response.ok || !response.body) throw Error(`HTTP ${response.status} while downloading ${asset.name}`);
      report = progress({name:asset.name,total:downloadLength(response),log});
      let received = 0;
      const meter = new Transform({transform(chunk, encoding, callback) {
        received += chunk.length;
        report.update(received);
        callback(null, chunk);
      }});
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(partial,{flags:'wx',mode:0o600}));
      if (asset.sha256) { report.verifying(); await verify(partial, asset.sha256); }
      await rename(partial, target);
      report.complete();
      return target;
    } catch (e) { report?.fail(); failure = e; }
    finally { await rm(partial, {force:true}); }
  }
  throw Error(`Download failed: ${asset.name}. ${failure?.message} Use a local input or retry with a working network.`);
}
export function command(executable, args, {cwd, capture = true} = {}) {
  return new Promise((accept,reject) => {
    const child = spawn(executable,args,{cwd,windowsHide:true,stdio:capture ? ['ignore','pipe','pipe'] : 'inherit'});
    let stdout = '', stderr = '';
    if (capture) {
      child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-2_000_000); });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-20_000); });
    }
    child.on('error',reject);
    child.on('close',code => code === 0 ? accept(stdout.replace(/^\uFEFF/, '').trim()) : reject(Error(`Command failed (${code}): ${executable}\n${stderr.slice(-3000)}`)));
  });
}
export function powershell(root, action, args = []) {
  return command('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(root,'scripts/snowcat/windows.ps1'),'-Action',action,...args]);
}
export function script(root, name, args = [], {capture = false} = {}) {
  return command('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(root,name),...args],{cwd:root,capture});
}
