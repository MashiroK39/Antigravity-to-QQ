import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const launcher = resolve('scripts/launch-detached.mjs');
const prefix = 'agy-detached-launch-';
const skip = process.platform !== 'win32';

for (const terminateParent of [false, true]) {
  test(`detached child keeps running after PowerShell ${terminateParent ? 'is terminated' : 'exits normally'}`, { skip }, async () => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    const status = join(dir, 'status.json');
    const stop = join(dir, 'stop');
    let parent: ReturnType<typeof spawn> | undefined;
    let parentClosed: Promise<unknown> | undefined;
    try {
      const fixture = join(dir, '中文 child.mjs');
      await writeFile(fixture, `import fs from 'node:fs';
const [status, stop, ...args] = process.argv.slice(2);
let ticks=0;
setInterval(()=>{
  if(fs.existsSync(stop)) process.exit(0);
  fs.writeFileSync(status, JSON.stringify({pid:process.pid,ticks:++ticks,args}));
},100);
setTimeout(()=>process.exit(0),12000);
`);
      const shell = join(dir, 'parent.ps1');
      await writeFile(shell, `param($NodeExe,$Launcher,$Fixture,$Status,$Stop,$Mode)
$ErrorActionPreference='Stop'
& $NodeExe $Launcher $NodeExe $Fixture $Status $Stop 'space argument' 'a&b' | Out-Null
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Mode -eq 'hold') { Start-Sleep -Seconds 20 }
`);
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      parent = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', shell,
        process.execPath, launcher, fixture, status, stop, terminateParent ? 'hold' : 'exit'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
      parentClosed = once(parent, 'exit');
      const deadline = Date.now() + 7000;
      let before: any;
      while (Date.now() < deadline) {
        try { before = JSON.parse(await readFile(status, 'utf8')); break; } catch { await delay(50); }
      }
      assert.ok(before?.pid, 'Fixture must start');
      assert.deepEqual(before.args, ['space argument', 'a&b']);
      if (terminateParent) parent.kill();
      // Windows PowerShell can pass extra inheritable pipe handles to descendants;
      // process lifetime is determined by exit, not by all ancestor pipes closing.
      const result = await Promise.race([parentClosed.then(() => 'closed'), delay(1500).then(() => 'timeout')]);
      assert.equal(result, 'closed', 'The PowerShell process must exit independently');
      await delay(400);
      const after = JSON.parse(await readFile(status, 'utf8'));
      assert.equal(after.pid, before.pid);
      assert.ok(after.ticks > before.ticks, 'Detached process must still be executing');
    } finally {
      await writeFile(stop, 'stop');
      if (parent && parent.exitCode === null && parent.signalCode === null) parent.kill();
      if (parentClosed) await parentClosed;
      await delay(200);
      assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
      assert.ok(basename(dir).startsWith(prefix));
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
}

test('detached launcher returns an error for an unavailable executable', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, [launcher, resolve('missing-app-for-launch-test.exe')],
    { windowsHide: true, timeout: 3000 }), (error: any) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Detached launch failed \(ENOENT\)/);
    return true;
  });
});
