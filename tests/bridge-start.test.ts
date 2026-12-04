import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const skip=process.platform!=='win32'?'Windows PowerShell is required':false;
async function scenario(name:string) {
  const root=await mkdtemp(join(tmpdir(),'agy-bridge-start-'));
  try {
    await mkdir(join(root,'scripts'));await mkdir(join(root,'data'));
    await writeFile(join(root,'scripts/start.ps1'),await readFile(resolve('scripts/start.ps1')));
    await writeFile(join(root,'scripts/runtime-config.ps1'),String.raw`
function Get-BridgeNodeExecutable { param([string]$ProjectRoot); return 'C:\FixtureNode\node.exe' }
function Get-BridgeRuntimeConfig { param([string]$ProjectRoot);return [pscustomobject]@{dataDir=(Join-Path $ProjectRoot 'data');port=18400;onebotPort=18401} }
`);
    await writeFile(join(root,'run.ps1'),String.raw`
param([string]$Scenario)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$global:scenario=$Scenario
$global:launched=$false
$global:builds=0
$global:starts=0
$global:stopped=@()
$global:refreshes=0
$global:stamp=[DateTime]::Parse('2026-12-03T01:00:00.1234567Z',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind)
$global:fakeProcess=[pscustomobject]@{Id=100;Path='C:\FixtureNode\node.exe';StartTime=$global:stamp;HasExited=$false}
$global:fakeProcess | Add-Member -MemberType ScriptMethod -Name Refresh -Value {
 $global:refreshes++
 if($global:scenario -eq 'exited'){$this.HasExited=$true}
}
$record=Join-Path $PSScriptRoot 'data/bridge-process.json'
$recorded=999
if($Scenario -eq 'reuse'){$recorded=100}
$original=@{pid=$recorded;executable='C:\FixtureNode\node.exe';startedAt=$global:stamp.ToString('o')} | ConvertTo-Json
[IO.File]::WriteAllText($record,$original)
function Get-Process {
 [CmdletBinding()]param([int]$Id)
 if($Id -eq 100 -and -not $global:fakeProcess.HasExited -and ($global:launched -or $global:scenario -eq 'reuse')){return $global:fakeProcess}
}
function Get-NetTCPConnection {
 [CmdletBinding()]param([string]$State)
 if($global:scenario -eq 'occupied' -or ($global:scenario -eq 'race' -and $global:builds -gt 0)) {
  [pscustomobject]@{LocalPort=18400;OwningProcess=222}
  [pscustomobject]@{LocalPort=18401;OwningProcess=222}
 }elseif($global:launched -and $global:scenario -ne 'no-ports') {
  [pscustomobject]@{LocalPort=18400;OwningProcess=100}
  if($global:scenario -eq 'other-owner'){[pscustomobject]@{LocalPort=18401;OwningProcess=222}}
  else{[pscustomobject]@{LocalPort=18401;OwningProcess=100}}
 }
}
function npm.cmd {$global:builds++;$global:LASTEXITCODE=0}
function Start-Process {
 [CmdletBinding()]param([string]$FilePath,[string[]]$ArgumentList,[string]$WorkingDirectory,[string]$WindowStyle,[switch]$PassThru,[string]$RedirectStandardOutput,[string]$RedirectStandardError)
 $global:launched=$true;$global:starts++;return $global:fakeProcess
}
function Stop-Process { [CmdletBinding()]param([int]$Id);$global:stopped+=$Id;$global:fakeProcess.HasExited=$true }
function Start-Sleep {param([int]$Milliseconds)}
$ok=$true;$failure=''
try { & (Join-Path $PSScriptRoot 'scripts/start.ps1') -NoBrowser | Out-Null }catch{$ok=$false;$failure=$_.Exception.Message}
@{ok=$ok;failure=$failure;starts=$global:starts;builds=$global:builds;stopped=@($global:stopped);unchanged=([IO.File]::ReadAllText($record) -ceq $original);record=(Get-Content -LiteralPath $record -Raw | ConvertFrom-Json)} | ConvertTo-Json -Depth 5 -Compress
`);
    const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(root,'run.ps1'),'-Scenario',name],{windowsHide:true,timeout:15000});
    return JSON.parse(stdout.trim());
  } finally {
    assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith('agy-bridge-start-'));
    await rm(root,{recursive:true,force:true});
  }
}
test('occupied Bridge ports reject startup before building and preserve the existing PID record',{skip},async()=>{
  const result=await scenario('occupied');assert.equal(result.ok,false);assert.match(result.failure,/already occupied.*222/);
  assert.equal(result.builds,0);assert.equal(result.starts,0);assert.deepEqual(result.stopped,[]);assert.equal(result.unchanged,true);
});
test('a port conflict appearing during build also preserves the old record without spawning another Bridge',{skip},async()=>{
  const result=await scenario('race');assert.equal(result.ok,false);assert.equal(result.builds,1);assert.equal(result.starts,0);assert.equal(result.unchanged,true);
});
test('an immediately failed Bridge cannot replace the old PID record',{skip},async()=>{
  const result=await scenario('exited');assert.equal(result.ok,false);assert.match(result.failure,/Bridge exited/);
  assert.equal(result.starts,1);assert.equal(result.unchanged,true);assert.deepEqual(result.stopped,[]);
});
test('startup must own both ports and only its own failed process may be stopped',{skip},async()=>{
  for(const name of ['no-ports','other-owner']) {
    const result=await scenario(name);assert.equal(result.ok,false);assert.equal(result.unchanged,true);assert.deepEqual(result.stopped,[100]);
  }
});
test('successful startup publishes the verified PID and an already verified process is reused',{skip},async()=>{
  const fresh=await scenario('healthy');assert.equal(fresh.ok,true,fresh.failure);assert.equal(fresh.record.pid,100);
  assert.equal(fresh.record.startedAt,'2026-12-03T01:00:00.1234567Z');assert.equal(fresh.unchanged,false);assert.deepEqual(fresh.stopped,[]);
  const reuse=await scenario('reuse');assert.equal(reuse.ok,true);assert.equal(reuse.starts,0);assert.equal(reuse.builds,0);assert.equal(reuse.unchanged,true);
});
