import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { runInNewContext } from 'node:vm';
import { isolatePublicBundle, patchCapturedDataPaths, publicBundleSha256 } from '../scripts/patch-snowcat-local-images.mjs';

const fixture=JSON.parse(readFileSync(new URL('./fixtures/snowcat-data-path-audited.json',import.meta.url),'utf8'));
function harness(configured:string|undefined,nativePath:string) {
  assert.equal(fixture.bundleSha256,publicBundleSha256);
  const code=patchCapturedDataPaths(fixture.getter+'\n'+fixture.shell);
  const writes:string[]=[];
  let calls=0;
  const wrapper={NodeQQNTWrapperUtil:{getNTUserDataInfoConfig(){calls++;return nativePath;}}};
  const fileSystem={mkdirSync(directory:string){writes.push(directory);}};
  const os={platform:()=> 'win32',homedir:()=> 'C:\\Users\\Fixture'};
  const methods=runInNewContext(`class Core {${code.slice(0,code.indexOf('\nfunction '))}}\n${code.slice(code.indexOf('\nfunction '))}\n({Core,lookup:${fixture.shellName}})`,
    {process:{env:configured?{NAPCAT_QQ_DATA_PATH:configured}:{}},xe:path,ve:path,qe:fileSystem,fe:fileSystem,gt:os,Ln:os});
  const core=new methods.Core();core.context={wrapper};
  const root=core.dataPath;
  const shell=Array.from(methods.lookup(wrapper));
  return {root,shell,writes,calls};
}
test('native engine, account session and Core all use the isolated configured QQ data root',()=>{
  const result=harness('E:\\Project\\QQ data','C:\\DailyQQData');
  assert.equal(result.root,'E:\\Project\\QQ data');
  assert.deepEqual(result.shell,['E:\\Project\\QQ data','E:\\Project\\QQ data\\nt_qq\\global']);
  assert.equal(result.calls,0,'Must not consult the ordinary QQ data root when an isolated one was configured');
  assert.deepEqual(result.writes,[]);
});
test('without the opt-in data directory the native root and original empty-root fallback remain available',()=>{
  const native=harness(undefined,'C:\\NativeQQ');
  assert.equal(native.root,'C:\\NativeQQ');assert.equal(native.calls,2);
  const fallback=harness(undefined,'');
  assert.equal(fallback.root,'C:\\Users\\Fixture\\.config\\QQ');
  assert.deepEqual(fallback.shell,[fallback.root,path.join(fallback.root,'nt_qq/global')]);
  assert.deepEqual(fallback.writes,[fallback.root,fallback.root]);
});
test('partial or unknown public bundles cannot receive the installation data-directory patch',()=>{
  assert.throws(()=>isolatePublicBundle(fixture.getter+'\n'+fixture.shell),/Unknown public SnowCat/);
});
