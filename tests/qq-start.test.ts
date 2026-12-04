import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { installRuntimeConfigHelper } from './runtime-config-fixture.js';

const source = resolve('scripts/snowcat/start.ps1');
const unavailable = process.platform !== 'win32' ? 'Windows PowerShell is required' : false;

async function runStartScenario(scenario: string) {
  const prefix = 'agy-qq-start-test-';
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const runtime = join(directory, 'runtime/snowcat');
  const runner = join(directory, 'mock-start.ps1');
  try {
    await installRuntimeConfigHelper(directory);
    if(scenario==='custom') {
      await mkdir(join(directory,'data'),{recursive:true});
      await writeFile(join(directory,'data/config.json'),JSON.stringify({onebotPort:18401,qqAdapter:{webuiPort:18404,dataDir:'自定义缓存/QQ数据'}}));
    }
    await mkdir(join(runtime, 'qq'), { recursive: true });
    await writeFile(join(runtime,'qq/QQ.exe'),'fixture only; Start-Process is mocked');
    await mkdir(join(runtime, 'data'), { recursive: true });
    await mkdir(join(runtime, 'logs'), { recursive: true });
    // The actual startup script runs only inside this disposable directory.
    // Its configure dependency is a fixture and cannot access production config.
    await writeFile(join(runtime, 'start.ps1'), await readFile(source));
    await writeFile(join(runtime, 'configure.ps1'), "$global:testConfigureCount++\nSet-Content -LiteralPath (Join-Path $PSScriptRoot 'configured.txt') -Value 'fixture configuration only'\n");
    await writeFile(runner, String.raw`
param([string]$RuntimePath, [string]$Scenario)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$global:testExe = [IO.Path]::GetFullPath((Join-Path $RuntimePath 'qq\QQ.exe'))
$global:testStamp = [DateTime]::Parse('2026-11-16T01:00:00.1234567Z', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
$global:testConfigureCount = 0
$global:testStartCount = 0
$global:testStopCount = 0
$global:testLaunch = $null
$global:testProcesses = @{
    200 = [pscustomobject]@{ Id = 200; Path = 'C:\OrdinaryQQ\QQ.exe'; StartTime = $global:testStamp.AddSeconds(-5) }
}
$recordPath = Join-Path $RuntimePath 'process.json'
if ($Scenario -eq 'recorded-reuse' -or $Scenario -eq 'orphan' -or $Scenario -eq 'changed-start') {
    $global:testProcesses[100] = [pscustomobject]@{ Id = 100; Path = $global:testExe; StartTime = $global:testStamp }
}
if ($Scenario -eq 'recorded-reuse' -or $Scenario -eq 'changed-start') {
    $recordedStamp = $global:testStamp
    if ($Scenario -eq 'changed-start') { $recordedStamp = $recordedStamp.AddTicks(-1) }
    @{ pid = 100; exe = $global:testExe; started = $recordedStamp.ToUniversalTime().ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8
}
if ($Scenario -eq 'stale-record-ordinary') {
    # PID 200 now belongs to the ordinary installation, even if a stale record
    # once described it as the isolated process. It must be ignored, not stopped.
    @{ pid = 200; exe = $global:testExe; started = $global:testStamp.ToUniversalTime().ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8
}
function Get-Process {
    [CmdletBinding()] param([Parameter(Position=0)][string]$Name, [int]$Id)
    if ($PSBoundParameters.ContainsKey('Id')) { return $global:testProcesses[$Id] }
    if ($Name -ne 'QQ') { throw 'Unexpected process enumeration in startup fixture.' }
    return @($global:testProcesses.Values)
}
function Stop-Process {
    [CmdletBinding()] param([int]$Id)
    $global:testStopCount++
    throw 'Startup must never stop an existing QQ process.'
}
function Start-Process {
    [CmdletBinding()] param([string]$FilePath, [string[]]$ArgumentList, [string]$WorkingDirectory, [string]$WindowStyle, [switch]$PassThru, [string]$RedirectStandardOutput, [string]$RedirectStandardError)
    $global:testStartCount++
    $global:testLaunch = @{
        exe = $FilePath; arguments = @($ArgumentList); cwd = $WorkingDirectory; windowStyle = $WindowStyle; passThru = [bool]$PassThru
        stdout = $RedirectStandardOutput; stderr = $RedirectStandardError
        workdir = $env:NAPCAT_WORKDIR; qqData = $env:NAPCAT_QQ_DATA_PATH
        localImages = $env:AGY_QQ_EVENT_LOCAL_IMAGES
        ffmpeg = $env:NAPCAT_DISABLE_FFMPEG_DOWNLOAD; multiProcess = $env:NAPCAT_DISABLE_MULTI_PROCESS
        pipe = $env:NAPCAT_DISABLE_PIPE; timeSync = $env:NAPCAT_DISABLE_TIME_SYNC; bypass = $env:NAPCAT_DISABLE_BYPASS
        dump = $env:SC_V8_DUMP; logdir = $env:SC_V8_DIR; patch = $env:SC_V8_PATCH; match = $env:SC_V8_MATCH
    }
    $created = [pscustomobject]@{ Id = 100; Path = $global:testExe; StartTime = $global:testStamp }
    $global:testProcesses[100] = $created
    return $created
}
# Deliberately wrong inherited paths must be replaced by the isolated ones.
$env:NAPCAT_WORKDIR = 'C:\WrongSharedQQData'
$env:NAPCAT_QQ_DATA_PATH = 'C:\WrongSharedQQData'
$env:AGY_QQ_EVENT_LOCAL_IMAGES = '0'
$env:SC_V8_PATCH = 'C:\WrongSharedQQData\wrong.js'
$ok = $true
$failure = ''
$messages = @()
try {
    $messages += & (Join-Path $RuntimePath 'start.ps1')
    if ($Scenario -eq 'repeat') { $messages += & (Join-Path $RuntimePath 'start.ps1') }
} catch { $ok = $false; $failure = $_.Exception.Message }
$record = $null
if (Test-Path -LiteralPath $recordPath) { $record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json }
@{
    ok = $ok; failure = $failure; startCount = $global:testStartCount; stopCount = $global:testStopCount
    configureCount = $global:testConfigureCount; launch = $global:testLaunch; record = $record
    ordinaryPresent = $global:testProcesses.ContainsKey(200); messages = @($messages)
} | ConvertTo-Json -Depth 8 -Compress
`);
    const { stdout } = await promisify(execFile)('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner, '-RuntimePath', runtime, '-Scenario', scenario,
    ], { windowsHide: true, timeout: 15_000, env:{...process.env,AGY_QQ_DATA_DIR:''} });
    return { result: JSON.parse(stdout.trim()), runtime };
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    await rm(directory, { recursive: true, force: true });
  }
}

function assertIsolatedLaunch(result: any, runtime: string) {
  assert.equal(result.ok, true, result.failure);
  assert.equal(result.startCount, 1);
  assert.equal(result.configureCount, 1);
  assert.equal(result.stopCount, 0);
  assert.equal(result.ordinaryPresent, true);
  const launch = result.launch;
  assert.equal(launch.exe, join(runtime, 'qq/QQ.exe'));
  assert.equal(launch.cwd, join(runtime, 'qq'));
  assert.equal(launch.windowStyle, 'Hidden');
  assert.equal(launch.passThru, true);
  assert.deepEqual(launch.arguments, ['--enable-logging', `--user-data-dir="${join(runtime, 'qq-profile')}"`]);
  assert.equal(launch.stdout, join(runtime, 'logs/stdout.log'));
  assert.equal(launch.stderr, join(runtime, 'logs/stderr.log'));
  assert.equal(launch.workdir, join(runtime, 'data'));
  assert.equal(launch.qqData, join(runtime, 'qq-data'));
  assert.equal(launch.localImages, '1', 'Every isolated cold start must opt into local image events even with a disabled inherited flag');
  assert.equal(launch.logdir, join(runtime, 'logs'));
  assert.equal(launch.patch, join(runtime, 'qq/snowcat-boot.js'));
  for (const key of ['ffmpeg', 'multiProcess', 'pipe', 'timeSync', 'bypass']) assert.equal(launch[key], '1', key);
  assert.equal(launch.dump, '0');
  assert.equal(launch.match, 'internal_index');
  assert.equal(result.record.pid, 100);
  assert.equal(result.record.exe, join(runtime, 'qq/QQ.exe'));
  assert.equal(result.record.started, '2026-11-16T01:00:00.1234567Z');
}

test('isolated QQ cold-starts alongside ordinary QQ with its own hidden process, data and injection environment', { skip: unavailable }, async () => {
  const { result, runtime } = await runStartScenario('cold');
  assertIsolatedLaunch(result, runtime);
});

test('calling startup twice reuses the verified process without reconfiguring or launching twice', { skip: unavailable }, async () => {
  const { result, runtime } = await runStartScenario('repeat');
  assertIsolatedLaunch(result, runtime);
  assert.match(result.messages.join('\n'), /already running/i);
});

test('QQ launcher uses configured data directories and WebUI ports without touching an ordinary QQ', {skip:unavailable}, async()=>{
  const {result,runtime}=await runStartScenario('custom');
  assert.equal(result.ok,true,result.failure);assert.equal(result.stopCount,0);assert.equal(result.ordinaryPresent,true);
  assert.equal(result.launch.qqData,resolve(runtime,'../../自定义缓存/QQ数据'));
  assert.match(result.messages.join('\n'),/18404/);
});

test('a pre-existing PID/path/full-precision start-time match is reused without configuring', { skip: unavailable }, async () => {
  const { result } = await runStartScenario('recorded-reuse');
  assert.equal(result.ok, true, result.failure);
  assert.equal(result.startCount, 0);
  assert.equal(result.configureCount, 0);
  assert.equal(result.stopCount, 0);
  assert.equal(result.ordinaryPresent, true);
});

test('a stale recorded PID now belonging to ordinary QQ does not prevent isolated startup or stop ordinary QQ', { skip: unavailable }, async () => {
  const { result, runtime } = await runStartScenario('stale-record-ordinary');
  assertIsolatedLaunch(result, runtime);
});

test('an unrecorded same-path QQ instance or one-tick start-time mismatch is rejected without touching processes or config', { skip: unavailable }, async () => {
  for (const scenario of ['orphan', 'changed-start']) {
    const { result } = await runStartScenario(scenario);
    assert.equal(result.ok, false, scenario);
    assert.ok(result.failure, scenario);
    assert.equal(result.startCount, 0, scenario);
    assert.equal(result.configureCount, 0, scenario);
    assert.equal(result.stopCount, 0, scenario);
    assert.equal(result.ordinaryPresent, true, scenario);
  }
});

test('start-all always delegates QQ identity checking to the adapter launcher instead of trusting HTTP 200', { skip: process.platform !== 'win32' }, async () => {
  const prefix = 'agy-qq-start-all-test-';
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const scripts = join(directory, 'scripts');
  const runtime = join(directory, 'runtime/snowcat');
  const runner = join(directory, 'mock-start-all.ps1');
  try {
    await installRuntimeConfigHelper(directory);
    await mkdir(scripts, { recursive: true });
    await mkdir(runtime, { recursive: true });
    await writeFile(join(scripts, 'start-all.ps1'), await readFile(resolve('scripts/start-all.ps1')));
    await writeFile(join(scripts, 'start.ps1'), 'param([switch]$NoBrowser)\n$global:testBridgeCount++\n$global:testBridgeNoBrowser = [bool]$NoBrowser\n');
    await writeFile(join(runtime, 'start.ps1'), '$global:testAdapterCount++\n');
    await writeFile(join(scripts, 'open-dashboard.ps1'), '$global:testBrowserCount++\n');
    await writeFile(runner, String.raw`
param([string]$ProjectRoot)
$ErrorActionPreference = 'Stop'
$global:testBridgeCount = 0
$global:testAdapterCount = 0
$global:testBrowserCount = 0
$global:testBridgeNoBrowser = $false
$global:testRequests = @()
function Invoke-RestMethod {
    [CmdletBinding()] param([string]$Uri, [int]$TimeoutSec)
    $global:testRequests += $Uri
    return [pscustomobject]@{ Browser = 'fixture'; webSocketDebuggerUrl = 'ws://127.0.0.1/fixture' }
}
function Invoke-WebRequest {
    [CmdletBinding()] param([string]$Uri, [int]$TimeoutSec, [switch]$UseBasicParsing)
    $global:testRequests += $Uri
    return [pscustomobject]@{ StatusCode = 200 }
}
& (Join-Path $ProjectRoot 'scripts\start-all.ps1') -NoBrowser | Out-Null
@{
    bridge = $global:testBridgeCount; adapter = $global:testAdapterCount; browser = $global:testBrowserCount
    bridgeNoBrowser = $global:testBridgeNoBrowser; requests = @($global:testRequests)
} | ConvertTo-Json -Compress
`);
    const { stdout } = await promisify(execFile)('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner, '-ProjectRoot', directory,
    ], { windowsHide: true, timeout: 15_000, env:{...process.env,AGY_QQ_DATA_DIR:''} });
    const result = JSON.parse(stdout.trim());
    assert.equal(result.bridge, 1);
    assert.equal(result.bridgeNoBrowser, true);
    assert.equal(result.adapter, 1, 'A successful HTTP response must not bypass the identity-aware QQ launcher');
    assert.equal(result.browser, 0);
    assert.deepEqual(result.requests, ['http://127.0.0.1:9222/json/version']);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    await rm(directory, { recursive: true, force: true });
  }
});
