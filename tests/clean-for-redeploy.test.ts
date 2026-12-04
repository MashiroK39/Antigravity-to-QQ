import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { installRuntimeConfigHelper } from './runtime-config-fixture.ts';

const skip=process.platform!=='win32'?'Windows PowerShell is required':false;
const generated=[
  'data/config.json','data/bridge.sqlite','data/media/task/image.png','dist/main.js','node_modules/dependency/index.js',
  '.reference/source.txt','review/generated.md','runtime/snowcat/install.json','runtime/snowcat/install-manifest.json',
  'runtime/snowcat/data/config/webui.json','runtime/snowcat/qq/QQ.exe','runtime/snowcat/qq-data/account.db',
  'runtime/snowcat/qq-profile/Code Cache/entry','runtime/snowcat/start.ps1','runtime/snowcat/configure.ps1',
  'runtime/snowcat/stop.ps1','runtime/snowcat-downloads/source.zip','runtime/tools/node-v24.11.1-win-x64/node.exe',
  'runtime/snowcat-backup-123/qq/QQ.exe','runtime/snowcat-smoke-data/config.json','runtime/snowcat-source/README.md',
  'runtime/snowcat/qq/versions/9.9.37-54395/resources/app/application.asar','runtime/readonly.txt',
];
const kept=['src/main.ts','public/index.html','docs/keep.md','tests/keep.test.ts','README.md','.git/HEAD'];
async function exists(path:string) {try{await readFile(path);return true;}catch(e:any){if(e.code==='ENOENT')return false;throw e;}}

async function fixture(run:(root:string)=>Promise<void>) {
  const temporary=await mkdtemp(join(tmpdir(),'agy-cleanup-'));
  const root=join(temporary,'project');
  try {
    await installRuntimeConfigHelper(root);
    for(const name of ['clean-for-redeploy.ps1','install-snowcat.ps1','patch-snowcat-local-images.mjs','cleanup-file-locks.ps1']) {
      await writeFile(join(root,'scripts',name),await readFile(resolve('scripts',name)));
    }
    for(const name of await readdir(resolve('scripts/snowcat'))) {
      const source=resolve('scripts/snowcat',name);
      if(name==='node_modules')continue;
      await writeFile(join(root,'scripts/snowcat',name),await readFile(source));
    }
    for(const name of [...generated,...kept]) {
      const path=join(root,name);await mkdir(dirname(path),{recursive:true});await writeFile(path,`fixture ${name}`);
    }
    // A valid settings fixture; no actual Bridge or QQ is ever launched.
    await writeFile(join(root,'data/config.json'),JSON.stringify({port:18400,onebotPort:18401,qqAdapter:{webuiPort:18404}}));
    await writeFile(join(root,'scripts/stop-all.ps1'),`[IO.File]::WriteAllText((Join-Path (Split-Path -Parent $PSScriptRoot) 'stop-called.txt'),'called')\n`);
    await mkdir(join(root,'hooks'),{recursive:true});
    await writeFile(join(root,'hooks/hooks.json'),JSON.stringify({unrelated:{keep:true}}));
    await writeFile(join(root,'run.ps1'),String.raw`
param([string]$Scenario,[switch]$Preview)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
Get-Command Get-FileHash -ErrorAction Stop | Out-Null
$global:cleanupFixtureRoot=$PSScriptRoot
$global:cleanupScenario=$Scenario
function Get-NetTCPConnection {
 [CmdletBinding()]param([string]$State)
 if($global:cleanupScenario -eq 'port') { [pscustomobject]@{LocalPort=18401;OwningProcess=765432} }
}
function Get-CimInstance {
 [CmdletBinding()]param([Parameter(Position=0)][string]$ClassName)
 [pscustomobject]@{ProcessId=333;ExecutablePath='C:\OrdinaryQQ\QQ.exe'}
 [pscustomobject]@{ProcessId=334;ExecutablePath='C:\Antigravity\Antigravity.exe'}
 if($global:cleanupScenario -eq 'runtime-process') {
  [pscustomobject]@{ProcessId=444;ExecutablePath=(Join-Path $global:cleanupFixtureRoot 'runtime/snowcat/qq/QQ.exe')}
 }
}
function Get-Process {
 [CmdletBinding()]param([int]$Id)
 if($global:cleanupScenario -eq 'installer' -and $Id -eq 424242) { [pscustomobject]@{Id=424242} }
}
function Stop-Process { throw 'The cleanup test must never stop a real process.' }
function Start-Sleep { param([int]$Milliseconds) }
if($Scenario -eq 'readonly') { [IO.File]::SetAttributes((Join-Path $PSScriptRoot 'runtime/readonly.txt'),[IO.FileAttributes]::ReadOnly) }
function Remove-Item {
 [CmdletBinding()]param([string]$LiteralPath,[switch]$Recurse,[switch]$Force)
 if($global:cleanupScenario -eq 'late-file-lock' -and $LiteralPath -eq (Join-Path $global:cleanupFixtureRoot 'runtime')) {
  $asar=Join-Path $LiteralPath 'snowcat/qq/versions/9.9.37-54395/resources/app/application.asar'
  $global:lateFileLock=[IO.File]::Open($asar,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)
 }
 Microsoft.PowerShell.Management\Remove-Item @PSBoundParameters
}
& (Join-Path $PSScriptRoot 'scripts/clean-for-redeploy.ps1') -Preview:$Preview -HooksPath (Join-Path $PSScriptRoot 'hooks/hooks.json')
`);
    await run(root);
  } finally {
    assert.equal(dirname(resolve(temporary)),resolve(tmpdir()));assert.ok(basename(temporary).startsWith('agy-cleanup-'));
    await rm(temporary,{recursive:true,force:true});
  }
}
async function clean(root:string,scenario='none',preview=false) {
  // pwsh adjusts PSModulePath when it launches Windows PowerShell; Node does not.
  // Avoid importing PowerShell 7 modules into the PowerShell 5.1 fixture process.
  const env={...process.env,AGY_QQ_DATA_DIR:''};
  for(const key of Object.keys(env))if(key.toLowerCase()==='psmodulepath')delete env[key];
  env.PSModulePath=join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/Modules');
  return promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(root,'run.ps1'),'-Scenario',scenario,...(preview?['-Preview']:[])],
    {windowsHide:true,timeout:20000,env});
}

test('cleanup preview includes all generated runtime files and changes neither data, hooks nor source',{skip},async()=>fixture(async root=>{
  const before=await readFile(join(root,'hooks/hooks.json'));
  const {stdout}=await clean(root,'none',true);
  assert.match(stdout,/Delete: runtime\b/);assert.match(stdout,/Preview only/);
  assert.equal(await exists(join(root,'stop-called.txt')),false);
  for(const file of [...generated,...kept])assert.ok(await exists(join(root,file)),file);
  assert.deepEqual(await readFile(join(root,'hooks/hooks.json')),before);
}));

test('cleanup removes the complete runtime while preserving installer source and allows a fresh installation check',{skip},async()=>fixture(async root=>{
  await writeFile(join(root,'runtime/.snowcat-install.lock'),JSON.stringify({pid:424242})); // dead owner in this fixture
  const protectedNames=[...kept,'scripts/install-snowcat.ps1','scripts/snowcat/install.mjs','scripts/snowcat/manifest.json','scripts/snowcat/package-lock.json','scripts/snowcat/start.ps1'];
  const originals=await Promise.all(protectedNames.map(name=>readFile(join(root,name))));
  const {stdout}=await clean(root);
  assert.match(stdout,/Cleanup completed/);assert.ok(await exists(join(root,'stop-called.txt')));
  for(const file of generated)assert.equal(await exists(join(root,file)),false,file);
  for(let i=0;i<protectedNames.length;i++)assert.deepEqual(await readFile(join(root,protectedNames[i])),originals[i]);
  await assert.rejects(promisify(execFile)(process.execPath,[join(root,'scripts/snowcat/install.mjs'),'--root',root,'--check-only'],
    {windowsHide:true,timeout:10000,env:{...process.env,AGY_QQ_DATA_DIR:''}}),(e:any)=>{
      assert.equal(e.code,1);const status=JSON.parse(e.stdout);assert.equal(status.installed,false);assert.equal(status.bridgeConfig,false);
      assert.doesNotMatch(e.stderr,/repair|Unknown SnowCat installation/i);return true;
    });
  // Running a second cleanup is harmless even with no runtime/data left.
  assert.match((await clean(root)).stdout,/Cleanup completed/);
}));

test('cleanup remains reachable through the real stop scripts when no Bridge PID record exists',{skip},async()=>fixture(async root=>{
  for(const name of ['stop.ps1','stop-all.ps1'])await writeFile(join(root,'scripts',name),await readFile(resolve('scripts',name)));
  await writeFile(join(root,'runtime/snowcat/stop.ps1'),`[IO.File]::WriteAllText((Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'stop-called.txt'),'QQ stop reached')\n`);
  const {stdout}=await clean(root);
  assert.match(stdout,/Bridge process record not found/);assert.match(stdout,/Cleanup completed/);
  assert.equal(await readFile(join(root,'stop-called.txt'),'utf8'),'QQ stop reached');
  assert.equal(await exists(join(root,'runtime/snowcat/install.json')),false);
}));

test('cleanup refuses incomplete reinstallation source before stopping anything',{skip},async()=>fixture(async root=>{
  await rm(join(root,'scripts/snowcat/install.mjs'));
  await assert.rejects(clean(root),/Reinstallation source is missing/);
  assert.ok(await exists(join(root,'runtime/snowcat/install.json')));assert.equal(await exists(join(root,'stop-called.txt')),false);
}));

test('an external editor holding a QQ file is reported before any directory or hook is removed',{skip},async()=>fixture(async root=>{
  const asar=join(root,'runtime/snowcat/qq/versions/9.9.37-54395/resources/app/application.asar');
  const holderPath=join(root,'hold-file.ps1');
  await writeFile(holderPath,String.raw`
param([string]$File)
$stream=[IO.File]::Open($File,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)
try { [Console]::WriteLine('READY');$null=[Console]::ReadLine() } finally { $stream.Dispose() }
`);
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',holderPath,'-File',asar],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let stderr='';child.stderr.on('data',b=>{stderr+=b;});
  const ended=new Promise<void>((accept,reject)=>{child.on('error',reject);child.on('close',code=>code===0?accept():reject(Error(`Holder failed (${code}): ${stderr}`)));});
  try {
    await new Promise<void>((accept,reject)=>{
      const timeout=setTimeout(()=>reject(Error('File holder did not become ready')),10000);
      child.once('error',e=>{clearTimeout(timeout);reject(e);});
      child.stdout.on('data',b=>{if(b.toString().includes('READY')){clearTimeout(timeout);accept();}});
    });
    const hooks=await readFile(join(root,'hooks/hooks.json'));
    await assert.rejects(clean(root),(error:any)=>{
      assert.match(error.stderr,/Cleanup refused before deletion/);assert.match(error.stderr,/application\.asar/);
      assert.ok(error.stderr.includes(`PID ${child.pid}`));return true;
    });
    for(const file of generated)assert.ok(await exists(join(root,file)),file);
    assert.deepEqual(await readFile(join(root,'hooks/hooks.json')),hooks);
  } finally { child.stdin.end('\n');await ended; }
  assert.match((await clean(root)).stdout,/Cleanup completed/);
}));

test('a lock acquired after preflight reports partial progress and cleanup can be resumed',{skip},async()=>fixture(async root=>{
  await assert.rejects(clean(root,'late-file-lock'),(error:any)=>{
    assert.match(error.stderr,/Cleanup interrupted at 'runtime'/);assert.match(error.stderr,/Completed targets: data, dist, node_modules/);
    assert.match(error.stderr,/Some files in the current target may already be removed/);assert.match(error.stderr,/application\.asar/);return true;
  });
  assert.equal(await exists(join(root,'data/config.json')),false);
  assert.equal(await exists(join(root,'runtime/snowcat/qq/versions/9.9.37-54395/resources/app/application.asar')),true);
  assert.match((await clean(root)).stdout,/Cleanup completed/);
}));

test('ordinary read-only files remain cleanable with Force after the non-destructive lock probe',{skip},async()=>fixture(async root=>{
  assert.match((await clean(root,'readonly')).stdout,/Cleanup completed/);
  assert.equal(await exists(join(root,'runtime/readonly.txt')),false);
}));

test('remaining unrecorded service, project executable or active installer blocks deletion',{skip},async()=>{
  for(const scenario of ['port','runtime-process','installer'])await fixture(async root=>{
    if(scenario==='installer')await writeFile(join(root,'runtime/.snowcat-install.lock'),JSON.stringify({pid:424242}));
    const original=await readFile(join(root,'hooks/hooks.json'));
    await assert.rejects(clean(root,scenario),/remain active|installer may still be running/);
    assert.ok(await exists(join(root,'data/bridge.sqlite')));assert.ok(await exists(join(root,'runtime/snowcat/install.json')));
    assert.deepEqual(await readFile(join(root,'hooks/hooks.json')),original);
    if(scenario==='installer')assert.equal(await exists(join(root,'stop-called.txt')),false);
  });
});

test('linked targets and links inserted during stopping are rejected before hooks or generated files are removed',{skip},async()=>{
  for(const phase of ['before','during-stop'])await fixture(async root=>{
    const external=join(root,'external');await mkdir(external);await writeFile(join(external,'keep.txt'),'do not delete');
    if(phase==='before')await symlink(external,join(root,'runtime/linked-cache'),'junction');
    else await writeFile(join(root,'scripts/stop-all.ps1'),String.raw`
$root=Split-Path -Parent $PSScriptRoot
New-Item -ItemType Junction -Path (Join-Path $root 'runtime/linked-cache') -Target (Join-Path $root 'external') | Out-Null
`);
    const hooks=await readFile(join(root,'hooks/hooks.json'));
    await assert.rejects(clean(root),/contains links|linked cleanup target/);
    assert.equal(await readFile(join(external,'keep.txt'),'utf8'),'do not delete');assert.ok(await exists(join(root,'data/bridge.sqlite')));
    assert.deepEqual(await readFile(join(root,'hooks/hooks.json')),hooks);
  });
});

test('cleanup removes only this workspace native hook, with a backup, and preserves another workspace registration',{skip},async()=>{
  for(const owner of ['own','other'])await fixture(async root=>{
    const ownerRoot=owner==='own'?root:join(root,'different-project');
    const command=`node "${join(ownerRoot,'scripts/group-guard.mjs')}" --database "${join(ownerRoot,'data/bridge.sqlite')}"`;
    const encoded=Buffer.from(command,'utf16le').toString('base64');
    const registration={PreInvocation:[{command:`powershell.exe -EncodedCommand ${encoded}`}],PreToolUse:[{hooks:[{command}]}]};
    const content=JSON.stringify({'agy-qq-group-chat-only':registration,unrelated:{keep:true}});
    await writeFile(join(root,'hooks/hooks.json'),content);
    await clean(root);
    const after=JSON.parse(await readFile(join(root,'hooks/hooks.json'),'utf8'));
    assert.deepEqual(after.unrelated,{keep:true});
    if(owner==='own') {
      assert.equal(after['agy-qq-group-chat-only'],undefined);
      const backups=(await readdir(join(root,'hooks'))).filter(name=>name.startsWith('hooks.before-agy-qq-cleanup-'));
      assert.equal(backups.length,1);assert.equal(await readFile(join(root,'hooks',backups[0]),'utf8'),content);
    } else assert.equal(await readFile(join(root,'hooks/hooks.json'),'utf8'),content);
  });
});
