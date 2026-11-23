import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const prefix = 'agy-qq-config-test-';
const temporaryData = mkdtempSync(join(tmpdir(), prefix));
const previousDataDir = process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR = temporaryData;
const { loadConfig, configPath, normalizePersona, normalizeGeneration, normalizeGroupReply, normalizeGroupOverrides, normalizeReplyOnReceipt, normalizeTypingIndicator, normalizePrivateDebounce, defaultMediaRetention, normalizeMediaRetention } = await import('../src/config.js');
assert.equal(resolve(configPath), resolve(temporaryData, 'config.json'));

after(() => {
  if (previousDataDir === undefined) delete process.env.AGY_QQ_DATA_DIR;
  else process.env.AGY_QQ_DATA_DIR = previousDataDir;
  // Only remove the specific temporary directory this test created.
  assert.equal(dirname(resolve(temporaryData)), resolve(tmpdir()));
  assert.ok(basename(temporaryData).startsWith(prefix));
  rmSync(temporaryData, { recursive: true, force: true });
});

function validConfig(): Record<string, unknown> {
  return {
    port: 18300, onebotPort: 18301, adminToken: 'a'.repeat(64), onebotToken: 'b'.repeat(64),
    allowedUserIds: ['123456789'], allowedGroupIds: [], enabled: false,
    endpoints: ['http://127.0.0.1:9222'], timeoutMs: 600_000,
  };
}
function writeConfig(value: Record<string, unknown>) {
  writeFileSync(configPath, JSON.stringify(value), 'utf8');
}

test('config accepts a valid explicit false enabled value in the isolated data directory', () => {
  writeConfig(validConfig());
  const config = loadConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.adminToken, 'a'.repeat(64));
  assert.equal(config.persona,'');
  assert.equal(config.replyOnReceipt,false);
  assert.equal(config.typingIndicator,true);
  assert.deepEqual(config.generation,{});
  assert.deepEqual(config.groupReply,{probability:0,cooldownSeconds:60});
  assert.deepEqual(config.groupOverrides,{});
  assert.deepEqual(config.mediaRetention,{enabled:false,days:30});
});

test('private merge settings accept off and half-second steps from 1.5 through 6 seconds, including after reload',()=>{
  for(const value of [0,1500,2000,2500,3000,3500,4000,4500,5000,5500,6000]){
    assert.equal(normalizePrivateDebounce(value),value);
    writeConfig({...validConfig(),privateDebounceMs:value});assert.equal(loadConfig().privateDebounceMs,value);
  }
  for(const value of [-1,500,1000,1250,3001,3501,6001,6500,Infinity,NaN,'6000',null])
    assert.throws(()=>normalizePrivateDebounce(value),/私聊合并时间/);
});

test('loaded adapter settings preserve custom ports and paths, default old configs and reject conflicting services',()=>{
  writeConfig(validConfig());
  const old=loadConfig();assert.equal(old.qqAdapter?.webuiPort,18304);assert.equal(old.qqAdapter?.dataDir,'runtime/snowcat/qq-data');
  writeConfig({...validConfig(),onebotPort:18401,endpoints:['http://127.0.0.1:19222'],qqAdapter:{webuiPort:18404,dataDir:'custom-cache/qq'}});
  const custom=loadConfig();assert.equal(custom.onebotPort,18401);assert.equal(custom.qqAdapter?.webuiPort,18404);
  assert.deepEqual(custom.qqAdapter?.cacheRoots,['custom-cache/qq','runtime/snowcat/data/cache']);
  for(const qqAdapter of [{webuiPort:18301},{webuiPort:'18404'},{dataDir:'..'},{dataDir:'.'},{cacheRoots:['unrelated']}]){
    writeConfig({...validConfig(),qqAdapter});assert.throws(()=>loadConfig());
  }
});

test('media retention defaults to off for old and newly generated configs and preserves explicit settings', () => {
  assert.deepEqual(defaultMediaRetention, { enabled: false, days: 30 });
  writeConfig(validConfig());
  const old = loadConfig();
  assert.deepEqual(old.mediaRetention, defaultMediaRetention);
  assert.notEqual(old.mediaRetention, defaultMediaRetention, 'Loaded settings must not alias the exported defaults');
  rmSync(configPath);
  assert.deepEqual(loadConfig().mediaRetention, { enabled: false, days: 30 });
  assert.deepEqual(loadConfig().mediaRetention, { enabled: false, days: 30 }, 'Generated settings persist');
  for (const value of [{ enabled: true, days: 1 }, { enabled: false, days: 3650 }]) {
    assert.deepEqual(normalizeMediaRetention(value), value);
    writeConfig({ ...validConfig(), mediaRetention: value });
    assert.deepEqual(loadConfig().mediaRetention, value);
  }
});

test('media retention rejects unknown keys, incomplete settings and boolean/day coercion', () => {
  for (const value of [null, [], '30', {}, { days: 30 }, { enabled: true },
    { enabled: false, days: 30, extra: true }, ...['true', 'false', 0, 1, null].map(enabled => ({ enabled, days: 30 })),
    ...[0, -1, 3651, 1.5, NaN, Infinity, '30', null].map(days => ({ enabled: true, days }))]) {
    assert.throws(() => normalizeMediaRetention(value), /图片缓存/);
    writeConfig({ ...validConfig(), mediaRetention: value });
    assert.throws(() => loadConfig(), /图片缓存/);
  }
});

test('receipt notice defaults off for old configs, preserves saved choices, and requires a boolean', () => {
  assert.equal(normalizeReplyOnReceipt(true), true);
  assert.equal(normalizeReplyOnReceipt(false), false);
  for (const invalid of ['false', 'true', 0, 1, null, {}, []]) {
    assert.throws(() => normalizeReplyOnReceipt(invalid), /boolean/);
    writeConfig({...validConfig(), replyOnReceipt:invalid});
    assert.throws(() => loadConfig(), /boolean/);
  }
  writeConfig({...validConfig(), replyOnReceipt:false});
  assert.equal(loadConfig().replyOnReceipt, false);
  writeConfig(validConfig());
  assert.equal(loadConfig().replyOnReceipt, false);
  writeConfig({...validConfig(),replyOnReceipt:true});
  assert.equal(loadConfig().replyOnReceipt,true);
});

test('typing indicator defaults on and accepts only explicit boolean preferences',()=>{
  writeConfig(validConfig());assert.equal(loadConfig().typingIndicator,true);
  writeConfig({...validConfig(),typingIndicator:false});assert.equal(loadConfig().typingIndicator,false);
  for(const invalid of ['false',0,1,null,{},[]]) {
    assert.throws(()=>normalizeTypingIndicator(invalid),/boolean/);
    writeConfig({...validConfig(),typingIndicator:invalid});assert.throws(()=>loadConfig(),/boolean/);
  }
});

test('generation defaults preserve desktop choice and reject incomplete or malformed settings', () => {
  assert.deepEqual(normalizeGeneration({}), {});
  assert.deepEqual(normalizeGeneration({model:' Example Model ',thinkingLevel:' High '}), {model:'Example Model',thinkingLevel:'High'});
  assert.deepEqual(normalizeGeneration({model:'Example Model'}), {model:'Example Model'});
  for (const invalid of [null, [], 'model', {thinkingLevel:'High'}, {model:''}, {model:2}, {model:'x'.repeat(201)},
    {model:'Model\nName'}, {model:'Model\u200bName'}, {model:'Model',thinkingLevel:'x'.repeat(81)},
    {model:'Model',thinkingLevel:null}, {model:'Model',thinkingLevel:''}, {model:'Model',other:'High'}]) {
    assert.throws(() => normalizeGeneration(invalid), /模型|思考/);
  }
  writeConfig({...validConfig(),generation:{model:'Example Model',thinkingLevel:'High'}});
  assert.deepEqual(loadConfig().generation, {model:'Example Model',thinkingLevel:'High'});
  writeConfig({...validConfig(),generation:null});
  assert.throws(() => loadConfig(), /模型设置格式无效/);
});

test('persona and group policy validate numeric boundaries without coercion and allow clearing',()=>{
  assert.equal(normalizePersona('  温和地回答  '),'温和地回答');
  assert.equal(normalizePersona(''),'');
  assert.throws(()=>normalizePersona('x'.repeat(20001)));
  assert.throws(()=>normalizePersona(null));
  assert.deepEqual(normalizeGroupReply({probability:1,cooldownSeconds:0}),{probability:1,cooldownSeconds:0});
  for (const invalid of [-0.01,1.01,NaN,Infinity,'0.5']) assert.throws(()=>normalizeGroupReply({probability:invalid,cooldownSeconds:60}));
  for (const invalid of [-1,86401,NaN,Infinity,'60']) assert.throws(()=>normalizeGroupReply({probability:0.5,cooldownSeconds:invalid}));
  assert.deepEqual(normalizeGroupOverrides({}),{});
  assert.deepEqual(normalizeGroupOverrides({'12345':{probability:.3,cooldownSeconds:20}}),{'12345':{probability:.3,cooldownSeconds:20}});
  assert.throws(()=>normalizeGroupOverrides({'bad':{probability:.3,cooldownSeconds:20}}));
});

for (const field of ['adminToken', 'onebotToken']) {
  for (const invalid of [undefined, null, 123456789, 'a'.repeat(31), `${'a'.repeat(32)} `]) {
    const label = invalid === undefined ? 'missing' : invalid === null ? 'null' : typeof invalid === 'number' ? 'number' : invalid.length === 31 ? 'short' : 'whitespace';
    test(`config rejects ${label} ${field} instead of allowing a predictable bearer credential`, () => {
      const config = validConfig();
      if (invalid === undefined) delete config[field];
      else config[field] = invalid;
      writeConfig(config);
      assert.throws(() => loadConfig(), /配置无效/);
    });
  }
}

for (const value of ['false', 'true']) {
  test(`config rejects enabled string ${JSON.stringify(value)} rather than treating it as truthy`, () => {
    writeConfig({ ...validConfig(), enabled: value });
    assert.throws(() => loadConfig(), /配置无效/);
  });
}
