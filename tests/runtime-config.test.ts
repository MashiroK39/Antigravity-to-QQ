import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { basename, dirname, join, resolve, parse } from 'node:path';
import { promisify } from 'node:util';
import { normalizeQQAdapter, qqAdapterPaths, resolveRuntimeSettings } from '../src/runtime-config.js';
import { installRuntimeConfigHelper, installSnowcatConfigureHelper } from './runtime-config-fixture.js';

const prefix='agy-runtime-config-';
async function fixture(t:any) {
  const root=await mkdtemp(join(tmpdir(),prefix));
  t.after(async()=>{assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith(prefix));await rm(root,{recursive:true,force:true});});
  await installRuntimeConfigHelper(root);await mkdir(join(root,'data'),{recursive:true});
  return root;
}
const changed={port:18400,onebotPort:18401,endpoints:['http://127.0.0.1:19222','http://127.0.0.1:19223'],
  qqAdapter:normalizeQQAdapter({webuiPort:18404,dataDir:'自定义缓存/QQ数据',cacheRoots:['自定义缓存/QQ数据','只读缓存']})};
async function run(root:string,entry:string,args:string[]=[]) {
  return promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(root,entry),...args],
    {windowsHide:true,timeout:15000,env:{...process.env,AGY_QQ_DATA_DIR:''}});
}

test('legacy defaults, custom cache read roots and the first configured debug endpoint share one resolver',()=>{
  const root=resolve('runtime-config-fixture'),defaults=resolveRuntimeSettings({},root);
  assert.equal(defaults.onebotPort,18301);assert.equal(defaults.qqAdapter.webuiPort,18304);assert.equal(defaults.defaultDebugPort,9222);
  const custom=resolveRuntimeSettings(changed,root);
  assert.equal(custom.defaultDebugPort,19222);assert.equal(custom.qqApiBase,'http://127.0.0.1:18404/api');
  assert.equal(custom.qqDataDir,join(root,'自定义缓存/QQ数据'));
  assert.deepEqual(custom.qqCacheRoots,[join(root,'自定义缓存/QQ数据'),join(root,'只读缓存')]);
  assert.equal(resolveRuntimeSettings({endpoints:[]},root).defaultDebugPort,null);
});

test('service/debug port collisions, type coercion and remote endpoints are rejected before launch',()=>{
  const root=resolve('runtime-config-fixture');
  for(const input of [
    {port:18301},{onebotPort:18304},{port:18304},{endpoints:['http://127.0.0.1:18300']},
    {port:0},{onebotPort:65536},{qqAdapter:{webuiPort:'18404'}},{qqAdapter:{webuiPort:18404.5}},
    {endpoints:['https://127.0.0.1:19222']},{endpoints:['http://example.com:19222']},
    {endpoints:['http://127.0.0.1:19222/path']},{endpoints:['http://user:secret@127.0.0.1:19222']},
  ]) assert.throws(()=>resolveRuntimeSettings(input as any,root));
});

test('QQ path settings reject broad delete roots, traversal, network paths and missing read permissions',()=>{
  const root=resolve('runtime-config-fixture');
  for(const dataDir of ['.',dirname(root),parse(root).root,homedir(),'../other','\\\\server\\share','bad\npath'])
    assert.throws(()=>qqAdapterPaths(root,normalizeQQAdapter({dataDir})));
  for(const input of [null,[],{other:1},{cacheRoots:[]},{cacheRoots:[123]},{webuiPort:null}])assert.throws(()=>normalizeQQAdapter(input));
  assert.throws(()=>qqAdapterPaths(root,normalizeQQAdapter({dataDir:'qq-data',cacheRoots:['elsewhere']})));
  assert.equal(qqAdapterPaths(root,normalizeQQAdapter({dataDir:join(tmpdir(),'dedicated-qq-data')})).dataDir,join(tmpdir(),'dedicated-qq-data'));
});

test('the pre-build Node helper honors AGY_QQ_DATA_DIR, BOM and Unicode without returning any secret fields',async t=>{
  const root=await fixture(t),data=join(root,'独立配置');await mkdir(data);
  await writeFile(join(data,'config.json'),'\ufeff'+JSON.stringify({...changed,adminToken:'ADMIN_SENTINEL',onebotToken:'ONEBOT_SENTINEL',persona:'PRIVATE_ROLE_SENTINEL'}));
  const {stdout,stderr}=await promisify(execFile)(process.execPath,[join(root,'scripts/runtime-config.mjs'),root],{env:{...process.env,AGY_QQ_DATA_DIR:'独立配置'}});
  const settings=JSON.parse(stdout);
  assert.equal(settings.port,18400);assert.equal(settings.configPath,join(data,'config.json'));assert.equal(settings.qqDataDir,join(root,'自定义缓存/QQ数据'));
  assert.doesNotMatch(stdout+stderr,/ADMIN_SENTINEL|ONEBOT_SENTINEL|PRIVATE_ROLE_SENTINEL/);
  await writeFile(join(data,'config.json'),'BROKEN_SECRET_JSON');
  await assert.rejects(promisify(execFile)(process.execPath,[join(root,'scripts/runtime-config.mjs'),root],{env:{...process.env,AGY_QQ_DATA_DIR:data}}),error=>{
    assert.doesNotMatch(String((error as any).stderr),/BROKEN_SECRET_JSON/);return true;
  });
  const stop=await promisify(execFile)(process.execPath,[join(root,'scripts/runtime-config.mjs'),root,'--data-dir-only'],{env:{...process.env,AGY_QQ_DATA_DIR:data}});
  assert.equal(JSON.parse(stop.stdout).dataDir,data,'Emergency stop can locate its PID record even with invalid JSON');
});

test('PowerShell generates matching adapter ports and decodes custom UTF-8 paths without modifying source config', {skip:process.platform!=='win32'},async t=>{
  const root=await fixture(t);await mkdir(join(root,'runtime/snowcat/data/config'),{recursive:true});
  await installSnowcatConfigureHelper(root);
  const source='\ufeff'+JSON.stringify({...changed,enabled:false,adminToken:'ADMIN_SENTINEL'.padEnd(32,'x'),onebotToken:'ONEBOT_SENTINEL'.padEnd(32,'x')});await writeFile(join(root,'data/config.json'),source);
  const {stdout,stderr}=await run(root,'runtime/snowcat/configure.ps1');
  assert.doesNotMatch(stdout+stderr,/ONEBOT_SENTINEL/);
  const webui=JSON.parse(await readFile(join(root,'runtime/snowcat/data/config/webui.json'),'utf8'));
  const onebot=JSON.parse(await readFile(join(root,'runtime/snowcat/data/config/onebot11.json'),'utf8'));
  assert.equal(webui.port,18404);assert.equal(onebot.network.websocketClients[0].url,'ws://127.0.0.1:18401/onebot');
  assert.equal(await readFile(join(root,'data/config.json'),'utf8'),source);
  await writeFile(join(root,'inspect.ps1'),`. (Join-Path $PSScriptRoot 'scripts/runtime-config.ps1')\n$s = Get-BridgeRuntimeConfig -ProjectRoot $PSScriptRoot\n[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'resolved.txt'), $s.qqDataDir)\n`);
  await run(root,'inspect.ps1');assert.equal(await readFile(join(root,'resolved.txt'),'utf8'),join(root,'自定义缓存/QQ数据'));
});

test('Antigravity launcher uses the configured default port and keeps explicit overrides visible', {skip:process.platform!=='win32'},async t=>{
  const root=await fixture(t);await writeFile(join(root,'data/config.json'),JSON.stringify(changed));
  await writeFile(join(root,'scripts/start-antigravity.ps1'),await readFile('scripts/start-antigravity.ps1'));
  await writeFile(join(root,'fake-app.exe'),'not executable; launch is simulated');
  await writeFile(join(root,'scripts/launch-detached.mjs'),`import{appendFileSync}from'node:fs';appendFileSync(new URL('../launches.jsonl',import.meta.url),JSON.stringify(process.argv.slice(2))+'\\n');`);
  await writeFile(join(root,'run.ps1'),String.raw`
param([int]$Override)
function Get-CimInstance { @() }
function Invoke-RestMethod { throw 'simulated unavailable endpoint' }
function Start-Sleep { }
$launchOptions = @{ Executable = (Join-Path $PSScriptRoot 'fake-app.exe') }
if ($Override) { $launchOptions.Port = $Override }
& (Join-Path $PSScriptRoot 'scripts/start-antigravity.ps1') @launchOptions
`);
  await run(root,'run.ps1');
  let launches=(await readFile(join(root,'launches.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(launches[0].includes('--remote-debugging-port=19222'));assert.ok(launches[0].includes('--disable-background-timer-throttling'));
  const override=await run(root,'run.ps1',['-Override','19225']);
  assert.match(override.stdout,/not in configured endpoints/);
  launches=(await readFile(join(root,'launches.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(launches[2].includes('--remote-debugging-port=19225'));
});

test('one-click startup checks all configured endpoints and ignores an unrelated HTTP service', {skip:process.platform!=='win32'},async t=>{
  const root=await fixture(t);await writeFile(join(root,'data/config.json'),JSON.stringify(changed));
  await mkdir(join(root,'runtime/snowcat'),{recursive:true});
  await writeFile(join(root,'scripts/start-all.ps1'),await readFile('scripts/start-all.ps1'));
  await writeFile(join(root,'scripts/start.ps1'),'param([switch]$NoBrowser)\n');
  await writeFile(join(root,'runtime/snowcat/start.ps1'),'# no real QQ in this fixture\n');
  await writeFile(join(root,'run.ps1'),String.raw`
$global:calls = @()
function Invoke-RestMethod {
    param([string]$Uri,[int]$TimeoutSec)
    $global:calls += $Uri
    if ($Uri -match ':19223/') { return [pscustomobject]@{ Browser='fixture';webSocketDebuggerUrl='ws://127.0.0.1/fixture' } }
    return [pscustomobject]@{ StatusCode=200 }
}
& (Join-Path $PSScriptRoot 'scripts/start-all.ps1') -NoBrowser | Out-Null
$global:calls | ConvertTo-Json -Compress
`);
  const result=await run(root,'run.ps1');
  assert.deepEqual(JSON.parse(result.stdout),['http://127.0.0.1:19222/json/version','http://127.0.0.1:19223/json/version']);
});
