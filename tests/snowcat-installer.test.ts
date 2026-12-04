import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installRuntimeConfigHelper } from './runtime-config-fixture.js';
import { configure, bridgeConfiguration } from '../scripts/snowcat/configure.mjs';
import { download, exists, hash, safeRemove } from '../scripts/snowcat/lib.mjs';
import { options, inspectQQ, copyQQ, publishProgram } from '../scripts/snowcat/install.mjs';

async function fixture(run:(root:string)=>Promise<void>) {
  const root=await mkdtemp(join(tmpdir(),'agy-snowcat-install-'));
  try { await run(root); }
  finally {
    assert.equal(dirname(resolve(root)),resolve(tmpdir()));
    assert.ok(basename(root).startsWith('agy-snowcat-install-'));
    await rm(root,{recursive:true,force:true});
  }
}
const runtime=(root:string)=>join(root,'runtime/snowcat');

test('fresh SnowCat configuration creates independent secrets and leaves Bridge disabled with empty allowlists',async()=>fixture(async root=>{
  const configured=await configure(root);
  const {settings,bridge}=await bridgeConfiguration(root);
  assert.equal(bridge.enabled,false);
  assert.deepEqual(bridge.allowedUserIds,[]);
  assert.deepEqual(bridge.allowedGroupIds,[]);
  assert.notEqual(bridge.adminToken,bridge.onebotToken);
  const password=(await readFile(configured.passwordPath,'utf8')).trim();
  assert.notEqual(password,bridge.onebotToken);
  const webui=JSON.parse(await readFile(join(runtime(root),'data/config/webui.json'),'utf8'));
  const onebot=JSON.parse(await readFile(join(runtime(root),'data/config/onebot11.json'),'utf8'));
  assert.equal(webui.host,'127.0.0.1');
  assert.equal(webui.port,settings.qqAdapter.webuiPort);
  assert.deepEqual(webui.ipWhitelist,['127.0.0.1','::1']);
  assert.equal(onebot.network.websocketClients[0].protocol,'v11');
  assert.equal(onebot.network.websocketClients[0].token,bridge.onebotToken);
  assert.equal(onebot.network.websocketClients[0].url,`ws://127.0.0.1:${settings.onebotPort}/onebot`);
}));

test('repeat configuration preserves Bridge bytes, credentials, account login and unrelated network settings',async()=>fixture(async root=>{
  await configure(root);
  const bridgePath=join(root,'data/config.json');
  const bridge=JSON.parse(await readFile(bridgePath,'utf8'));
  bridge.onebotPort=18401;bridge.qqAdapter.webuiPort=18404;bridge.qqAdapter.dataDir='独立目录/QQ 缓存';
  bridge.qqAdapter.cacheRoots=[bridge.qqAdapter.dataDir];bridge.allowedUserIds=['487533832'];
  const original=JSON.stringify(bridge,null,4)+'\n';await writeFile(bridgePath,original);
  const webPath=join(runtime(root),'data/config/webui.json');
  const web=JSON.parse(await readFile(webPath,'utf8'));web.autoLoginAccount='123456789';web.customSetting={value:42};await writeFile(webPath,JSON.stringify(web));
  const onebotPath=join(runtime(root),'data/config/onebot11.json');
  const onebot=JSON.parse(await readFile(onebotPath,'utf8'));
  onebot.network.websocketClients.push({name:'other-service',url:'ws://127.0.0.1:19001',token:'unrelated'});
  onebot.network.httpServers=[{name:'keep-me'}];await writeFile(onebotPath,JSON.stringify(onebot));
  const password=await readFile(join(runtime(root),'data/webui-token.txt'),'utf8');
  await configure(root);await configure(root);
  assert.equal(await readFile(bridgePath,'utf8'),original);
  assert.equal(await readFile(join(runtime(root),'data/webui-token.txt'),'utf8'),password);
  const updatedWeb=JSON.parse(await readFile(webPath,'utf8'));
  assert.equal(updatedWeb.autoLoginAccount,'123456789');assert.deepEqual(updatedWeb.customSetting,{value:42});assert.equal(updatedWeb.port,18404);
  const clients=JSON.parse(await readFile(onebotPath,'utf8')).network.websocketClients;
  assert.equal(clients.length,2);assert.equal(clients.find((x:any)=>x.name==='antigravity').url,'ws://127.0.0.1:18401/onebot');
  assert.equal(clients.find((x:any)=>x.name==='other-service').token,'unrelated');
  assert.ok(await exists(join(root,'独立目录/QQ 缓存')));
}));

test('invalid or conflicting existing credentials fail without replacing configuration',async()=>fixture(async root=>{
  await configure(root);
  const path=join(runtime(root),'data/config/webui.json');
  const web=JSON.parse(await readFile(path,'utf8'));web.token='different-password-from-existing-file';
  const content=JSON.stringify(web);await writeFile(path,content);
  await assert.rejects(configure(root),/password files disagree/);
  assert.equal(await readFile(path,'utf8'),content);
}));

test('per-account OneBot connections track the configured port without replacing unrelated clients',async()=>fixture(async root=>{
  await configure(root);
  const folder=join(runtime(root),'data/config'),base=JSON.parse(await readFile(join(folder,'onebot11.json'),'utf8'));
  base.accountOption='keep';base.network.websocketClients.push({name:'unrelated',token:'keep',url:'ws://127.0.0.1:19999'});
  const account=join(folder,'onebot11_123456789.json');await writeFile(account,JSON.stringify(base));
  const path=join(root,'data/config.json'),bridge=JSON.parse(await readFile(path,'utf8'));bridge.onebotPort=18401;await writeFile(path,JSON.stringify(bridge));
  await configure(root);
  const changed=JSON.parse(await readFile(account,'utf8'));
  assert.equal(changed.accountOption,'keep');
  assert.equal(changed.network.websocketClients.find((x:any)=>x.name==='antigravity').url,'ws://127.0.0.1:18401/onebot');
  assert.equal(changed.network.websocketClients.find((x:any)=>x.name==='unrelated').token,'keep');
  await writeFile(account,'broken JSON');
  const webui=await readFile(join(folder,'webui.json'),'utf8');
  await assert.rejects(configure(root),/UTF-8 JSON/);
  assert.equal(await readFile(join(folder,'webui.json'),'utf8'),webui);
}));

test('verified download is cached, retries corrupt content and never publishes an incomplete file',async()=>fixture(async root=>{
  const cache=join(root,'downloads'),payload='pinned asset bytes';
  const asset={name:'source.zip',url:'https://example.invalid/source.zip',sha256:hash(payload)};
  let requests=0;
  const request=async()=>{requests++;return new Response(payload);};
  const path=await download(asset,cache,{request,log:()=>{}});
  await download(asset,cache,{offline:true,request,log:()=>{}});
  assert.equal(requests,1);assert.equal(await readFile(path,'utf8'),payload);
  await writeFile(path,'corrupt');
  await assert.rejects(download(asset,cache,{offline:true,log:()=>{}}),/corrupt/);
  await assert.rejects(download(asset,cache,{request:async()=>new Response('wrong'),log:()=>{}}),/SHA-256 mismatch/);
  assert.deepEqual(await readdir(cache),['source.zip']);assert.equal(await readFile(path,'utf8'),'corrupt');
  await download(asset,cache,{request,log:()=>{}});assert.equal(requests,2);
}));

test('cleanup rejects escape paths and junctions instead of deleting outside its owned staging area',async()=>fixture(async root=>{
  const own=join(root,'runtime'),outside=join(root,'unrelated');
  await mkdir(own);await mkdir(outside);await writeFile(join(outside,'keep.txt'),'keep');
  await assert.rejects(safeRemove(own,outside),/outside/);
  await symlink(outside,join(own,'linked'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(safeRemove(own,join(own,'linked')),/symlink\/junction/);
  assert.equal(await readFile(join(outside,'keep.txt'),'utf8'),'keep');
}));

test('QQ directory validation rejects wrong build, wrong signer and wrong CPU architecture',async()=>fixture(async root=>{
  const folder=join(root,'versions/9.9.37-54395/resources/app');await mkdir(folder,{recursive:true});
  await writeFile(join(root,'QQ.exe'),'fake');await writeFile(join(folder,'package.json'),JSON.stringify({version:'9.9.37-54395'}));
  const valid={status:'Valid',signer:'CN=Tencent, O=Tencent Technology (Shenzhen) Company Limited, C=CN',machine:0x8664};
  assert.equal((await inspectQQ(root,'9.9.37-54395',async()=>valid)).exe,join(root,'QQ.exe'));
  for(const invalid of [{...valid,status:'NotSigned'},{...valid,signer:'O=Unrelated Ltd'},{...valid,machine:0x14c}]) {
    await assert.rejects(inspectQQ(root,'9.9.37-54395',async()=>invalid),/Tencent Authenticode/);
  }
  await writeFile(join(root,'versions/config.json'),JSON.stringify({curVersion:'9.9.38-12345'}));
  await assert.rejects(inspectQQ(root,'9.9.37-54395',async()=>valid),/different version/);
}));

test('QQ copy takes program files and the supported version without importing account/cache folders',async()=>fixture(async root=>{
  const source=join(root,'daily QQ'),target=join(root,'new QQ');
  for(const name of ['versions/9.9.37-54395/resources/app','versions/9.9.36-1','data','qq-profile','logs','node_modules','native'])await mkdir(join(source,name),{recursive:true});
  for(const [name,text]of [['QQ.exe','program'],['test.dll','dll'],['winmm.dll','old SnowCat proxy'],['secret.txt','private'],['data/account.db','private'],['napcat.mjs','old plugin'],['versions/9.9.37-54395/resources/app/package.json','{}'],['versions/config.json','{}']])await writeFile(join(source,name),text);
  await copyQQ(source,target,'9.9.37-54395');
  assert.equal(await readFile(join(target,'QQ.exe'),'utf8'),'program');
  assert.deepEqual((await readdir(target)).sort(),['QQ.exe','test.dll','versions']);
  assert.deepEqual((await readdir(join(target,'versions'))).sort(),['9.9.37-54395','config.json']);
  assert.equal(await readFile(join(source,'data/account.db'),'utf8'),'private');
}));

test('installer argument parsing rejects ambiguous inputs and preserves paths with spaces',()=>{
  assert.equal(options(['--qq-directory','C:\\QQ copy','--no-start'])['qq-directory'],'C:\\QQ copy');
  assert.throws(()=>options(['--qq-directory','x','--qq-installer','y']),/not both/);
  assert.throws(()=>options(['--root','x','--root','y']),/repeated/);
  assert.throws(()=>options(['--root']),/incomplete/);
});

test('failed repair publication restores old program files and never deletes a directory it failed to move',async()=>{
  for(const failure of ['old-directory-busy','template-failure'])await fixture(async root=>{
    const parent=join(root,'runtime'),active=runtime(root),target=join(parent,'stage/qq');
    await mkdir(join(active,'qq'),{recursive:true});await mkdir(target,{recursive:true});
    await writeFile(join(active,'qq/QQ.exe'),'old program');await writeFile(join(active,'install.json'),'original receipt');
    await writeFile(join(active,'account.db'),'keep account data');await writeFile(join(target,'QQ.exe'),'new program');
    const {rename}=await import('node:fs/promises');
    await assert.rejects(publishProgram({runtimeParent:parent,runtime:active,target,hasPrevious:true,receipt:{schema:1},
      move:async(from:string,to:string)=>{if(failure==='old-directory-busy' && from===join(active,'qq'))throw Error('busy');await rename(from,to);},
      templates:async()=>{throw Error('template failure');},
    }),/busy|template failure/);
    assert.equal(await readFile(join(active,'qq/QQ.exe'),'utf8'),'old program');
    assert.equal(await readFile(join(active,'install.json'),'utf8'),'original receipt');
    assert.equal(await readFile(join(active,'account.db'),'utf8'),'keep account data');
  });
});

test('CheckOnly reports a fresh checkout without creating runtime or configuration files',{skip:process.platform!=='win32'},async()=>fixture(async root=>{
  // Invoke the module against a fixture while keeping all installer source files
  // and import dependencies in the real repository. No real QQ process is started.
  await mkdir(join(root,'scripts/snowcat'),{recursive:true});
  await writeFile(join(root,'scripts/snowcat/manifest.json'),await readFile(resolve('scripts/snowcat/manifest.json')));
  try {
    await promisify(execFile)(process.execPath,[resolve('scripts/snowcat/install.mjs'),'--root',root,'--check-only'],{windowsHide:true,env:{...process.env,AGY_QQ_DATA_DIR:''}});
    assert.fail('A missing installation must return non-zero.');
  } catch(e:any) { assert.equal(e.code,1);assert.match(e.stdout,/"installed": false/); }
  assert.equal(await exists(join(root,'runtime')),false);assert.equal(await exists(join(root,'data')),false);
}));

test('Windows extraction rejects a traversal archive before writing any entries',{skip:process.platform!=='win32'},async()=>fixture(async root=>{
  const runner=join(root,'zip-fixture.ps1');
  await writeFile(runner,String.raw`
param([string]$Root,[string]$Helper)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$zip=Join-Path $Root 'unsafe.zip'
$archive=[IO.Compression.ZipFile]::Open($zip,[IO.Compression.ZipArchiveMode]::Create)
try { $null=$archive.CreateEntry('good.txt'); $null=$archive.CreateEntry('../escaped.txt') } finally { $archive.Dispose() }
try { & $Helper -Action ExpandZip -Path $zip -Destination (Join-Path $Root 'output'); throw 'Unsafe archive was accepted' }
catch { if ($_.Exception.Message -eq 'Unsafe archive was accepted') { throw }; Write-Output 'Rejected unsafe archive' }
`);
  const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',runner,'-Root',root,'-Helper',resolve('scripts/snowcat/windows.ps1')],{windowsHide:true,timeout:15000});
  assert.match(stdout,/Rejected unsafe archive/);assert.equal(await exists(join(root,'escaped.txt')),false);assert.equal(await exists(join(root,'output/good.txt')),false);
}));

test('code cache cleanup removes only the project compiled cache and rejects a redirected cache',{skip:process.platform!=='win32'},async()=>fixture(async root=>{
  const cache=join(runtime(root),'qq-profile/Code Cache'),account=join(runtime(root),'qq-data/account.db');
  await mkdir(cache,{recursive:true});await writeFile(join(cache,'compiled.bin'),'cached internal_index');
  await mkdir(dirname(account),{recursive:true});await writeFile(account,'keep account');
  const helper=resolve('scripts/snowcat/clear-code-cache.ps1');
  const args=['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper,'-ProjectRoot',root];
  await promisify(execFile)('powershell.exe',args,{windowsHide:true,timeout:15000});
  assert.equal(await exists(cache),false);assert.equal(await readFile(account,'utf8'),'keep account');
  const outside=join(root,'unrelated');await mkdir(outside);await writeFile(join(outside,'keep.txt'),'keep');
  await symlink(outside,cache,'junction');
  await assert.rejects(promisify(execFile)('powershell.exe',args,{windowsHide:true,timeout:15000}),/reparse point/);
  assert.equal(await readFile(join(outside,'keep.txt'),'utf8'),'keep');
}));

test('QQ stop template stops only verified descendants, handles stale records and refuses unknown project instances',{skip:process.platform!=='win32'},async()=>{
  for(const scenario of ['valid','stale-ordinary','unverified-project'])await fixture(async root=>{
    await installRuntimeConfigHelper(root);
    await writeFile(join(root,'scripts/qq-logout.ps1'),await readFile(resolve('scripts/qq-logout.ps1')));
    await mkdir(runtime(root),{recursive:true});
    await writeFile(join(runtime(root),'stop.ps1'),await readFile(resolve('scripts/snowcat/stop.ps1')));
    const runner=join(root,'stop-fixture.ps1');
    await writeFile(runner,String.raw`
param([string]$Root,[string]$Scenario)
$ErrorActionPreference='Stop'
$exe=Join-Path $Root 'runtime/snowcat/qq/QQ.exe'
$stamp=[DateTime]::Parse('2026-12-03T01:00:00Z').ToUniversalTime()
$global:processes=@{200=[pscustomobject]@{Id=200;Path='C:\DailyQQ\QQ.exe';StartTime=$stamp.AddSeconds(-10)}}
if($Scenario -ne 'stale-ordinary') {
    $global:processes[100]=[pscustomobject]@{Id=100;Path=$exe;StartTime=$stamp}
    $global:processes[101]=[pscustomobject]@{Id=101;Path=$exe;StartTime=$stamp.AddSeconds(1)}
}
$record=Join-Path $Root 'runtime/snowcat/process.json'
$recordedId=100
if($Scenario -ne 'valid'){$recordedId=200}
@{pid=$recordedId;exe=$exe;started=$stamp.ToString('o')} | ConvertTo-Json | Set-Content -LiteralPath $record -Encoding utf8
$global:stopped=@()
function Get-Process {
 [CmdletBinding()]param([Parameter(Position=0)][string]$Name,[int]$Id)
 if($PSBoundParameters.ContainsKey('Id')){return $global:processes[$Id]}
 return @($global:processes.Values)
}
function Get-CimInstance {
 [CmdletBinding()]param([Parameter(Position=0)][string]$ClassName,[string]$Filter)
 foreach($p in $global:processes.Values){
  $parentId=0;if($p.Id -eq 101){$parentId=100}
  [pscustomobject]@{ProcessId=$p.Id;ParentProcessId=$parentId;ExecutablePath=$p.Path;CreationDate=$p.StartTime}
 }
}
function Stop-Process { [CmdletBinding()]param([int]$Id);$global:stopped+= $Id;$global:processes.Remove($Id) }
function Wait-Process { [CmdletBinding()]param([int]$Id,[int]$Timeout) }
$ok=$true
try { & (Join-Path $Root 'runtime/snowcat/stop.ps1') | Out-Null }catch{$ok=$false}
@{ok=$ok;stopped=@($global:stopped);ordinary=$global:processes.ContainsKey(200);recordExists=(Test-Path -LiteralPath $record)} | ConvertTo-Json -Compress
`);
    const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',runner,'-Root',root,'-Scenario',scenario],{windowsHide:true,timeout:15000,env:{...process.env,AGY_QQ_DATA_DIR:''}});
    const result=JSON.parse(stdout.trim());
    assert.equal(result.ordinary,true);
    if(scenario==='valid'){assert.equal(result.ok,true);assert.deepEqual(result.stopped,[100,101]);assert.equal(result.recordExists,false);}
    if(scenario==='stale-ordinary'){assert.equal(result.ok,true);assert.deepEqual(result.stopped,[]);assert.equal(result.recordExists,false);}
    if(scenario==='unverified-project'){assert.equal(result.ok,false);assert.deepEqual(result.stopped,[]);assert.equal(result.recordExists,true);}
  });
});
