// Windows-only deployment orchestrator. No npm dependencies are needed to run it.
import { randomUUID, createHash } from 'node:crypto';
import { cp, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { readRuntimeSettings } from '../../src/runtime-config.ts';
import { isolatePublicBundle, patchBundle } from '../patch-snowcat-local-images.mjs';
import { bridgeConfiguration, configure } from './configure.mjs';
import { atomicText, command, download, exists, fileHash, inside, json, noLinks, powershell, regularTree, safeRemove, script } from './lib.mjs';

export function options(args) {
  const result={};
  const values=new Set(['root','qq-installer','qq-directory','source-archive','seven-zip']);
  const flags=new Set(['offline','no-start','no-browser','check-only','repair']);
  for(let i=0;i<args.length;i++) {
    const key=args[i].replace(/^--/,'');
    if(!args[i].startsWith('--') || Object.hasOwn(result,key))throw Error('Unknown or repeated installer argument.');
    if(values.has(key) && args[i+1] && !args[i+1].startsWith('--'))result[key]=args[++i];
    else if(flags.has(key))result[key]=true;
    else throw Error(`Unknown or incomplete installer option: --${key}`);
  }
  if(result['qq-installer'] && result['qq-directory'])throw Error('Choose QQInstaller or QQDirectory, not both.');
  return result;
}
export async function inspectQQ(directory, version, inspect) {
  await noLinks(directory);
  const packagePath=join(directory,'versions',version,'resources/app/package.json');
  if(!await exists(packagePath) || (await json(packagePath)).version !== version)throw Error(`QQ version must be ${version}. The supplied program directory was not modified.`);
  const current=join(directory,'versions/config.json');
  if(await exists(current) && (await json(current)).curVersion !== version)throw Error(`QQ currently selects a different version. Supply a ${version} installer instead.`);
  const exe=join(directory,'QQ.exe');
  await noLinks(exe);
  const identity=await inspect(exe);
  if(identity.status !== 'Valid' || !/(?:^|,\s*)O=Tencent (?:Technology|Technology \(Shenzhen\))/i.test(identity.signer) || identity.machine !== 0x8664) {
    throw Error('QQ.exe must have a valid Tencent Authenticode signature and be Windows x64.');
  }
  return {exe,packagePath};
}
export async function copyQQ(source,target,version) {
  await mkdir(target,{recursive:true});
  const folders=new Set(['extension','resources','locales','platforms','swiftshader']);
  for(const entry of await readdir(source,{withFileTypes:true})) {
    const from=join(source,entry.name),to=join(target,entry.name);
    if(entry.name === 'versions') {
      const fromVersion=join(from,version);
      await regularTree(fromVersion);
      await cp(fromVersion,join(to,version),{recursive:true,errorOnExist:true,force:false});
      const config=join(from,'config.json');
      if(await exists(config)) { await noLinks(config);await cp(config,join(to,'config.json'),{force:false,errorOnExist:true}); }
    } else if((entry.isDirectory() && folders.has(entry.name.toLowerCase())) ||
      (entry.isFile() && /\.(exe|dll|bin|pak|dat|manifest)$/i.test(entry.name) && !/^uninstall/i.test(entry.name) && entry.name.toLowerCase()!=='winmm.dll')) {
      await regularTree(from);
      await cp(from,to,{recursive:true,errorOnExist:true,force:false});
    }
  }
}
async function lock(runtimeParent) {
  await noLinks(runtimeParent);
  await mkdir(runtimeParent,{recursive:true});
  const path=join(runtimeParent,'.snowcat-install.lock');
  let handle;
  try { handle=await open(path,'wx'); }
  catch(e) {
    if(e.code !== 'EEXIST')throw e;
    const saved=await json(path);
    let alive=true;
    if(Number.isSafeInteger(saved.pid) && saved.pid>0) {
      try { process.kill(saved.pid,0); } catch(error) { if(error.code === 'ESRCH')alive=false; }
    }
    if(alive)throw Error('Another installer owns runtime/.snowcat-install.lock. If its process has exited, inspect the lock before retrying.');
    await noLinks(path);await rm(path);handle=await open(path,'wx');
  }
  const id=randomUUID();
  await handle.writeFile(JSON.stringify({pid:process.pid,id,startedAt:new Date().toISOString()}));
  return async()=>{ await handle.close();if((await json(path)).id === id)await rm(path); };
}
async function availablePort(port) {
  await new Promise((accept,reject)=>{
    const server=createServer();server.once('error',()=>reject(Error(`Port ${port} is already in use. Check the running services or configure a different port.`)));
    server.listen({host:'127.0.0.1',port,exclusive:true},()=>server.close(accept));
  });
}
async function sevenZip(root,cache,manifest,opt,stage) {
  if(opt['seven-zip']) { const exe=resolve(opt['seven-zip']);await noLinks(exe);return exe; }
  for(const candidate of [join(process.env.ProgramFiles || 'C:/Program Files','7-Zip/7z.exe'),join(root,'runtime/tools/7zip/7z.exe')]) {
    if(await exists(candidate)) { await noLinks(candidate);return candidate; }
  }
  const bootstrap=await download(manifest.sevenZipBootstrap,cache,opt);
  const installer=await download(manifest.sevenZip,cache,opt);
  const temporary=join(stage,'7zip');
  await command(bootstrap,['x',installer,`-o${temporary}`,'-y']);
  await regularTree(temporary);
  const destination=join(root,'runtime/tools/7zip');
  await noLinks(destination);
  if(await exists(destination))throw Error('Incomplete portable 7-Zip directory. Inspect runtime/tools/7zip before retrying.');
  await mkdir(dirname(destination),{recursive:true});
  await rename(temporary,destination);
  return join(destination,'7z.exe');
}
async function findQQ(path,depth=0) {
  if(depth>7)return [];
  const hits=[];
  for(const entry of await readdir(path,{withFileTypes:true})) {
    if(entry.isSymbolicLink())throw Error('QQ archive contains a link.');
    if(entry.isFile() && entry.name.toLowerCase()==='qq.exe')hits.push(path);
    if(entry.isDirectory() && !/^(QQKit|ScreenShot)$/i.test(entry.name))hits.push(...await findQQ(join(path,entry.name),depth+1));
  }
  return hits;
}
async function installedFiles(root,manifest) {
  const runtime=join(root,'runtime/snowcat'),receiptPath=join(runtime,'install.json');
  if(!await exists(receiptPath))return null;
  const receipt=await json(receiptPath);
  if(receipt.schema !== 1 || receipt.revision !== manifest.revision || receipt.qqVersion !== manifest.qqVersion || !receipt.files || typeof receipt.files !== 'object')throw Error('Unknown SnowCat installation receipt. Existing files were preserved.');
  const issues=[];
  for(const [name,digest]of Object.entries(receipt.files)) {
    const path=inside(join(runtime,'qq'),join(runtime,'qq',name));
    await noLinks(path);
    if(!await exists(path) || await fileHash(path)!==digest)issues.push(name);
  }
  // Receipts must cover these files; an empty or truncated receipt cannot make
  // an unverified executable look installed.
  for(const name of ['QQ.exe','napcat.mjs','winmm.dll','snowcat-boot.js','static/index.html',`versions/${manifest.qqVersion}/resources/app/package.json`]) {
    if(!receipt.files[name])issues.push(name);
  }
  if(!await exists(join(runtime,'qq/node_modules/express/package.json')) || !await exists(join(runtime,'qq/node_modules/ws/package.json')))issues.push('node_modules');
  if(receipt.dataDirectoryPatch!=='AGY_QQ_DATA_DIR_V1')issues.push('QQ data directory adapter');
  return {receipt,issues};
}
async function installTemplates(root) {
  for(const name of ['start.ps1','configure.ps1','stop.ps1'])await atomicText(join(root,'runtime/snowcat',name),await readFile(join(root,'scripts/snowcat',name),'utf8'));
}
export async function publishProgram({runtimeParent,runtime,target,receipt,hasPrevious,templates,move=rename}) {
  const previous=join(runtimeParent,`snowcat-backup-${Date.now()}-${randomUUID().slice(0,8)}`);
  let movedPrevious=false,publishedNew=false;
  try {
    if(hasPrevious && await exists(join(runtime,'qq'))) {
      await mkdir(previous);
      await move(join(runtime,'qq'),join(previous,'qq'));
      movedPrevious=true;
      await cp(join(runtime,'install.json'),join(previous,'install.json'));
    }
    await move(target,join(runtime,'qq'));
    publishedNew=true;
    await templates();
    await atomicText(join(runtime,'install.json'),JSON.stringify(receipt,null,2)+'\n');
    return movedPrevious?previous:null;
  } catch(e) {
    // A failed rename of the *old* directory must never cause its removal.
    if(publishedNew)await safeRemove(runtime,join(runtime,'qq'));
    if(movedPrevious)await rename(join(previous,'qq'),join(runtime,'qq'));
    throw e;
  }
}
async function verifyWebUI(root,settings) {
  const password=(await readFile(join(root,'runtime/snowcat/data/webui-token.txt'),'utf8')).trim();
  const base=settings.qqApiBase;
  let credential;
  const post=async(route,body={})=>{
    const response=await fetch(base+route,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',...(credential?{Authorization:`Bearer ${credential}`}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)});
    const result=await response.json();
    if(!response.ok || result.code!==0)throw Error('SnowCat WebUI authentication/status verification failed.');
    return result.data;
  };
  const deadline=Date.now()+60_000;
  try {
    while(Date.now()<deadline) {
      try {
        const auth=await post('/auth/login',{hash:createHash('sha256').update(password+'.napcat').digest('hex')});
        if(typeof auth?.Credential !== 'string' || !auth.Credential)throw Error('Missing WebUI credential.');
        credential=auth.Credential;
        const state=await post('/QQLogin/CheckLoginStatus');
        console.log(state?.isLogin===true ? 'SnowCat WebUI verified; QQ is logged in.' : 'SnowCat WebUI verified; waiting for you to scan and confirm QQ login.');
        return state;
      } catch { await new Promise(accept=>setTimeout(accept,1000)); }
    }
    throw Error('QQ files are installed, but WebUI did not become ready within 60 seconds. Inspect runtime/snowcat/logs and qq/nc-boot.log; do not reinstall or delete account data.');
  } finally { if(credential)await post('/auth/logout').catch(()=>{}); }
}
async function launch(root,opt) {
  if(opt['no-start'])return;
  const settings=readRuntimeSettings(root);
  let recordedBridgeAlive=false;
  const bridgeRecord=join(settings.dataDir,'bridge-process.json');
  if(await exists(bridgeRecord)) {
    try { const saved=await json(bridgeRecord);if(Number.isSafeInteger(saved.pid) && saved.pid>0) {process.kill(saved.pid,0);recordedBridgeAlive=true;} } catch { }
  }
  if(!recordedBridgeAlive) { await availablePort(settings.port);await availablePort(settings.onebotPort); }
  const dependencies=join(root,'node_modules/tsx/package.json');
  if(!await exists(dependencies)) {
    console.log('Installing Bridge dependencies from package-lock.json...');
    await script(root,'scripts/snowcat/npm.ps1',['-Directory',root,...(opt.offline?['-Offline']:[])]);
  }
  // Check the QQ port before starting our copy. Bridge's own launcher verifies
  // its PID and process start time, so it can safely reuse an existing Bridge.
  const processes=JSON.parse(await powershell(root,'QQProcesses'));
  const exe=resolve(root,'runtime/snowcat/qq/QQ.exe');
  if(!processes.some(entry=>entry.exe?.toLowerCase()===exe.toLowerCase()))await availablePort(settings.qqAdapter.webuiPort);
  await script(root,'scripts/start.ps1',['-NoBrowser']);
  await script(root,'runtime/snowcat/start.ps1');
  await verifyWebUI(root,settings);
  if(!opt['no-browser'])await script(root,'scripts/open-dashboard.ps1');
  console.log('Login in the Bridge dashboard, then configure QQ allowlists and Antigravity. The installer does not enable the bridge or call the model.');
}
export async function install(root,opt={}) {
  root=resolve(root);
  if(process.platform!=='win32' || process.arch!=='x64' || Number(process.versions.node.split('.')[0])<24)throw Error('Requires Windows x64 and Node.js 24+.');
  const manifest=await json(join(root,'scripts/snowcat/manifest.json'));
  const runtimeParent=join(root,'runtime'),runtime=join(runtimeParent,'snowcat'),cache=join(runtimeParent,'snowcat-downloads');
  for(const path of [root,runtimeParent,runtime,cache])await noLinks(path);
  const {settings}=await bridgeConfiguration(root);
  const present=await installedFiles(root,manifest);
  if(opt['check-only']) {
    const issues=[...(present?.issues||['SnowCat is not installed'])];
    for(const name of ['start.ps1','configure.ps1','stop.ps1','data/config/webui.json','data/config/onebot11.json','data/webui-token.txt']) {
      const path=join(runtime,name);await noLinks(path);if(!await exists(path))issues.push(name);
    }
    const bridgeConfig=await exists(settings.configPath);if(!bridgeConfig)issues.push('Bridge config.json');
    console.log(JSON.stringify({node:process.versions.node,qqVersion:manifest.qqVersion,revision:manifest.revision,installed:!!present,issues,bridgeConfig,webuiPort:settings.qqAdapter.webuiPort,onebotPort:settings.onebotPort},null,2));
    return !!present && issues.length===0;
  }
  const release=await lock(runtimeParent);
  const stage=join(runtimeParent,`.snowcat-install-${randomUUID()}`);
  let committed=false;
  try {
    if(present && !present.issues.length && !opt.repair) {
      console.log('Verified existing SnowCat installation; preserving files, credentials and account data.');
      await configure(root);await installTemplates(root);await launch(root,opt);return true;
    }
    if(present?.issues.length && !opt.repair)throw Error(`Installed files need repair: ${present.issues.join(', ')}. Stop this project's QQ and rerun with -Repair; data is retained.`);
    if(await exists(join(runtime,'qq')) && !present)throw Error('An unmanaged runtime/snowcat/qq already exists. Keep your backup and use -QQDirectory with a separate compatible copy; existing files were not replaced.');
    const running=JSON.parse(await powershell(root,'QQProcesses'));
    if(running.some(entry=>entry.exe?.toLowerCase()===resolve(runtime,'qq/QQ.exe').toLowerCase()))throw Error('This project QQ is running. Stop that isolated copy before installing/repairing; daily QQ can remain open.');
    await mkdir(stage);
    console.log(`Installing SnowCat ${manifest.revision.slice(0,8)}, QQ ${manifest.qqVersion} into ${runtime}`);
    const archive=opt['source-archive']?resolve(opt['source-archive']):await download(manifest.source,cache,opt);
    if(await fileHash(archive)!==manifest.source.sha256)throw Error('SnowCat source archive SHA-256 mismatch. Use the pinned archive; no runtime files were replaced.');
    const sourceOut=join(stage,'source');
    await powershell(root,'ExpandZip',['-Path',archive,'-Destination',sourceOut]);
    const source=join(sourceOut,`SnowCatQQ-${manifest.revision}`);
    await regularTree(source);
    for(const [name,digest]of Object.entries(manifest.files))if(await fileHash(join(source,name))!==digest)throw Error(`Pinned SnowCat file hash mismatch: ${name}`);
    const inspect=async exe=>JSON.parse(await powershell(root,'InspectQQ',['-Path',exe]));
    let qqSource;
    if(opt['qq-directory'])qqSource=resolve(opt['qq-directory']);
    else {
      let installer;
      if(opt['qq-installer'])installer=resolve(opt['qq-installer']);
      else {
        try { installer=await download(manifest.qq,cache,opt); }
        catch { throw Error('QQ official CDN download failed (some networks return HTTP 403). Download QQ 9.9.37 x64 in your browser and rerun with -QQInstaller <path>, or use -QQDirectory <compatible QQ program directory>.'); }
      }
      // Never run the Tencent installer; verify it, then extract its payload.
      const signer=JSON.parse(await powershell(root,'InspectQQ',['-Path',installer]));
      if(signer.status!=='Valid' || !/(?:^|,\s*)O=Tencent /i.test(signer.signer))throw Error('QQ installer does not have a valid Tencent signature.');
      const seven=await sevenZip(root,cache,manifest,opt,stage);
      const unpacked=join(stage,'qq-unpacked');
      await command(seven,['x',installer,`-o${unpacked}`,'-y']);
      const candidates=await findQQ(unpacked);
      if(candidates.length!==1)throw Error('Could not uniquely identify QQ.exe in this installer. Supply a compatible QQDirectory.');
      qqSource=candidates[0];
    }
    await inspectQQ(qqSource,manifest.qqVersion,inspect);
    const target=join(stage,'qq');
    console.log('Copying verified QQ program files into an independent directory...');
    await copyQQ(qqSource,target,manifest.qqVersion);
    await inspectQQ(target,manifest.qqVersion,inspect);
    for(const [from,to]of [['release-tools/build/napcat.mjs','napcat.mjs'],['release-tools/build/winmm-v8.dll','winmm.dll'],['release-tools/build/snowcat-boot.js','snowcat-boot.js'],['packages/snowcat-native','native'],['release-tools/webui-static','static'],['LICENSE','SnowCat-LICENSE']]) {
      await cp(join(source,from),join(target,to),{recursive:true,force:false,errorOnExist:true});
    }
    const bundle=join(target,'napcat.mjs');
    const patched=patchBundle(isolatePublicBundle(await readFile(bundle,'utf8')));
    await writeFile(bundle,patched.text);
    for(const name of ['dbghelp.dll','dbgeng.dll']) {
      const path=join(target,'versions',manifest.qqVersion,'resources/app',name);
      if(await exists(path))await rename(path,path+'.disabled');
    }
    for(const name of ['package.json','package-lock.json'])await cp(join(root,'scripts/snowcat',name),join(target,name),{force:false,errorOnExist:true});
    console.log('Installing locked SnowCat runtime dependencies...');
    await script(root,'scripts/snowcat/npm.ps1',['-Directory',target,'-RuntimeOnly',...(opt.offline?['-Offline']:[])]);
    const required=['QQ.exe','napcat.mjs','winmm.dll','snowcat-boot.js','static/index.html',`versions/${manifest.qqVersion}/resources/app/package.json`,
      'native/napi2native/napi2native.win32.x64.node','native/packet/MoeHoo.win32.x64.node','native/ffmpeg/ffmpegAddon.win32.x64.node','package-lock.json'];
    const files={};for(const name of required)files[name]=await fileHash(join(target,name));
    const receipt={schema:1,revision:manifest.revision,qqVersion:manifest.qqVersion,installedAt:new Date().toISOString(),
      sourceArchiveSha256:manifest.source.sha256,imagePatch:'AGY_QQ_LOCAL_IMAGES_V2',dataDirectoryPatch:'AGY_QQ_DATA_DIR_V1',files};
    // Validate config before publishing new binaries. Existing credentials,
    // account data, chat databases and cache folders are never replaced.
    await configure(root);
    const previous=await publishProgram({runtimeParent,runtime,target,receipt,hasPrevious:!!present,templates:()=>installTemplates(root)});
    committed=true;
    if(previous)console.log(`Previous program files retained for rollback: ${previous}`);
    console.log(`Installed and verified: ${runtime}. Image event patch applied. No existing account data was imported.`);
    await launch(root,opt);
    return true;
  } catch(e) {
    if(committed)console.error('Installation files are ready; the startup check failed. Fix the reported issue and rerun without -Repair.');
    throw e;
  } finally { try { if(await exists(stage))await safeRemove(runtimeParent,stage); } finally { await release(); } }
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { const opt=options(process.argv.slice(2));if(!await install(resolve(opt.root||fileURLToPath(new URL('../..',import.meta.url))),opt))process.exitCode=1; }
  catch(e) { console.error(`SnowCat: ${e.message}`);process.exitCode=1; }
}
