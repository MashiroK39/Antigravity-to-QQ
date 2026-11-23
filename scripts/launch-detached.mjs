import { spawn } from 'node:child_process';
import { dirname, isAbsolute } from 'node:path';

// Detach both the Windows console and standard handles. Hiding a window alone
// does not give an Electron process an independent console lifetime.
const [executable, ...args] = process.argv.slice(2);
if (!executable || !isAbsolute(executable)) {
  console.error('An absolute executable path is required.');
  process.exitCode = 1;
} else {
  const child = spawn(executable, args, {
    cwd: dirname(executable),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.once('error', error => {
    console.error(`Detached launch failed (${error.code || 'UNKNOWN'}).`);
    process.exitCode = 1;
  });
  child.once('spawn', () => {
    console.log(child.pid);
    child.unref();
  });
}
