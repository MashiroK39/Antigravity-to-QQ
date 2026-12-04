import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export async function installRuntimeConfigHelper(root: string) {
  for (const name of ['src/runtime-config.ts','scripts/runtime-config.mjs','scripts/runtime-config.ps1','scripts/snowcat/clear-code-cache.ps1']) {
    const target = join(root,name);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,await readFile(resolve(name)));
  }
  await writeFile(join(root,'package.json'),JSON.stringify({type:'module'}));
}

export async function installSnowcatConfigureHelper(root:string) {
  for(const [source,name] of [
    ['scripts/snowcat/configure.mjs','scripts/snowcat/configure.mjs'],
    ['scripts/snowcat/lib.mjs','scripts/snowcat/lib.mjs'],
    ['scripts/snowcat/download-progress.mjs','scripts/snowcat/download-progress.mjs'],
    ['scripts/snowcat/configure.ps1','runtime/snowcat/configure.ps1'],
  ]) {
    const target=join(root,name);await mkdir(dirname(target),{recursive:true});
    await writeFile(target,await readFile(resolve(source)));
  }
}
