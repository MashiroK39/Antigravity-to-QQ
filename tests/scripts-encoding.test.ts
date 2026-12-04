import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { installRuntimeConfigHelper, installSnowcatConfigureHelper } from './runtime-config-fixture.js';

const entries = [
  'runtime/snowcat/configure.ps1',
  'scripts/open-dashboard.ps1',
  'scripts/llbot-configure.ps1',
  'scripts/open-llbot.ps1',
] as const;
const unavailable = process.platform !== 'win32' ? 'Windows PowerShell 5.1 is required' : false;
const prefix = 'agy-scripts-encoding-';
const bridgeRelative = 'data/config.json';
const llbotRelative = 'runtime/llbot/bin/llbot/default_config.json';
const bridge = {
  port: 18300, onebotPort: 18301,
  adminToken: 'ADMIN_SECRET_SENTINEL'.padEnd(32,'x'), onebotToken: 'ONEBOT_SECRET_SENTINEL'.padEnd(32,'x'),enabled:false,
  persona: '中文人设：你好，世界！🌏',
  desktop: { targetTitle: 'QQ 群聊问候 - Outside of Project - Antigravity', conversationTitle: 'QQ 群聊问候' },
};
const llbot = { webui: { port: 18302 }, milky: { enable: true }, satori: { enable: true }, ob11: {}, label: '中文配置', token: 'LLBOT_SECRET_SENTINEL' };

async function fixture(bom: boolean, action: (root: string) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), prefix));
  const root = join(temporary, '中文项目');
  try {
    await installRuntimeConfigHelper(root);
    await installSnowcatConfigureHelper(root);
    for (const entry of entries) {
      if(entry==='runtime/snowcat/configure.ps1')continue;
      const destination = join(root, entry);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, await readFile(resolve(entry)));
    }
    await mkdir(join(root, 'data'), { recursive: true });
    await mkdir(join(root, 'runtime/snowcat/data/config'), { recursive: true });
    await mkdir(dirname(join(root, llbotRelative)), { recursive: true });
    await writeFile(join(root, bridgeRelative), (bom ? '\ufeff' : '') + JSON.stringify(bridge));
    await writeFile(join(root, llbotRelative), (bom ? '\ufeff' : '') + JSON.stringify(llbot));
    // Capture browser launches inside the disposable fixture; never open a real page.
    await writeFile(join(root, 'run.ps1'), String.raw`
param([string]$Entry)
$ErrorActionPreference = 'Stop'
$global:fixtureRoot = $PSScriptRoot
function Start-Process {
    param([string]$FilePath)
    [IO.File]::WriteAllText((Join-Path $global:fixtureRoot 'opened-url.txt'), $FilePath)
}
& (Join-Path $PSScriptRoot $Entry)
`);
    await action(root);
  } finally {
    assert.equal(dirname(resolve(temporary)), resolve(tmpdir()));
    assert.ok(basename(temporary).startsWith(prefix));
    await rm(temporary, { recursive: true, force: true });
  }
}

async function run(root: string, entry: string) {
  return promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'run.ps1'), '-Entry', entry,
  ], { windowsHide: true, timeout: 15_000, env:{...process.env,AGY_QQ_DATA_DIR:''} });
}

function assertNoSecrets(output: string) {
  for (const secret of [bridge.adminToken, bridge.onebotToken, llbot.token, bridge.persona]) {
    assert.equal(output.includes(secret), false, 'Script output must not contain configuration values');
  }
}

for (const entry of entries) {
  test(`${entry} reads Chinese UTF-8 JSON with and without BOM under Windows PowerShell 5.1`, { skip: unavailable }, async () => {
    for (const bom of [false, true]) {
      await fixture(bom, async (root) => {
        const before = await readFile(join(root, bridgeRelative));
        const { stdout, stderr } = await run(root, entry);
        assertNoSecrets(stdout + stderr);
        assert.deepEqual(await readFile(join(root, bridgeRelative)), before, 'Reading must not rewrite bridge settings or credentials');
        if (entry === 'runtime/snowcat/configure.ps1') {
          const ob = JSON.parse(await readFile(join(root, 'runtime/snowcat/data/config/onebot11.json'), 'utf8'));
          assert.equal(ob.network.websocketClients[0].token, bridge.onebotToken);
          assert.equal(ob.network.websocketClients[0].url, 'ws://127.0.0.1:18301/onebot');
        } else if (entry === 'scripts/llbot-configure.ps1') {
          const configured = JSON.parse(await readFile(join(root, llbotRelative), 'utf8'));
          assert.equal(configured.label, llbot.label, 'Unicode fields must survive read/write without mojibake');
          assert.equal(configured.ob11.connect[0].token, bridge.onebotToken);
        } else {
          const url = await readFile(join(root, 'opened-url.txt'), 'utf8');
          assert.equal(url, entry === 'scripts/open-dashboard.ps1' ? 'http://127.0.0.1:18300/' : 'http://127.0.0.1:18302');
        }
      });
    }
  });
}

const failures = [
  { entry: entries[0], input: bridgeRelative },
  { entry: entries[1], input: bridgeRelative },
  { entry: entries[2], input: bridgeRelative },
  { entry: entries[2], input: llbotRelative },
  { entry: entries[3], input: llbotRelative },
];
for (const { entry, input } of failures) {
  test(`${entry} fails without exposing tokens or writing output when ${input} is malformed`, { skip: unavailable }, async () => {
    await fixture(false, async (root) => {
      const invalid = JSON.stringify({ ...bridge, ...llbot }).slice(0, -1) + ',"broken":"unterminated';
      await writeFile(join(root, input), invalid);
      const originalBridge = await readFile(join(root, bridgeRelative));
      const originalLLBot = await readFile(join(root, llbotRelative));
      // Existing output must survive failed reads, too.
      const output = join(root, 'runtime/snowcat/data/config/onebot11.json');
      await writeFile(output, 'existing-output');
      await assert.rejects(run(root, entry), (error: any) => {
        assert.notEqual(error.code, 0);
        const message = `${error.stdout}\n${error.stderr}`;
        assert.match(message, /UTF-8 JSON/);
        assert.match(message, /Configuration contents are omitted/);
        assertNoSecrets(message);
        assert.equal(message.includes('"broken"'), false);
        return true;
      });
      assert.deepEqual(await readFile(join(root, bridgeRelative)), originalBridge);
      assert.deepEqual(await readFile(join(root, llbotRelative)), originalLLBot);
      assert.equal(await readFile(output, 'utf8'), 'existing-output');
      assert.equal(existsSync(join(root, 'opened-url.txt')), false);
      assert.equal(existsSync(join(root, 'runtime/snowcat/data/webui-token.txt')), false);
    });
  });
}
