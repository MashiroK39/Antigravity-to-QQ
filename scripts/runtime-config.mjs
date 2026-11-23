import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
// Node 24 strips the types in this dependency-free module, even before build.
import { readRuntimeSettings, bridgeDataDir } from '../src/runtime-config.ts';
try {
  const args = process.argv.slice(2);
  const roots = args.filter(arg => arg !== '--data-dir-only');
  if (roots.length > 1 || roots.some(arg => arg.startsWith('--'))) throw new Error('Invalid arguments');
  const root = resolve(roots[0] || fileURLToPath(new URL('..', import.meta.url)));
  const dataDir = bridgeDataDir(root);
  console.log(JSON.stringify(args.includes('--data-dir-only') ? {dataDir,configPath:resolve(dataDir,'config.json')} : readRuntimeSettings(root)));
} catch {
  console.error('Cannot load runtime configuration. Check ports, local cache paths and UTF-8 JSON. Configuration contents are omitted.');
  process.exitCode = 1;
}
