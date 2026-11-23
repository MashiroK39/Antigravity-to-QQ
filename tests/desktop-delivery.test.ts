import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {immediateDeliveryExpression} from '../src/desktop-delivery.js';
const frame=(value:unknown,flags=0)=>{
  const payload=Buffer.from(JSON.stringify(value)),bytes=Buffer.alloc(5+payload.length);bytes[0]=flags;bytes.writeUInt32BE(payload.length,1);payload.copy(bytes,5);return bytes;
};
function fixture(chunks:Uint8Array[],ok=true){
  const dom=new JSDOM('<body class="theme-standalone"><div class="agy-shell"></div></body>',{url:'https://127.0.0.1:12345/',runScripts:'outside-only'});
  const calls:Array<{url:string;init:any}>=[];
  (dom.window as any).TextDecoder=TextDecoder;(dom.window as any).__APP_CONFIG__={csrfToken:'PRIVATE-CSRF'};
  (dom.window as any).fetch=async(url:string,init:any)=>{calls.push({url,init});let offset=0;return {ok,body:{getReader:()=>({read:async()=>offset<chunks.length?{done:false,value:chunks[offset++]}:{done:true}})}};};
  return {dom,calls,read:()=>dom.window.eval(immediateDeliveryExpression())};
}
for(const strategy of [undefined,'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE','MESSAGE_DELIVERY_STRATEGY_UNSPECIFIED',0,2,'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION',1])test(`native immediate shortcut respects effective desktop preference: ${strategy}`,async t=>{
  const f=fixture([frame({userConfig:{userSettings:{queuedMessageDeliveryStrategy:strategy},secret:'PRIVATE-CONFIG'}})]);t.after(()=>f.dom.window.close());
  const value=await f.read();assert.deepEqual(JSON.parse(JSON.stringify(value)),{kind:'keyboard',altKey:!['MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION',1].includes(strategy as any)});
  assert.equal(f.calls.length,1);assert.ok(f.calls[0].url.endsWith('/JetboxSubscribeToState'));assert.equal(f.calls[0].init.headers['Content-Type'],'application/connect+json');
  assert.deepEqual(Array.from(f.calls[0].init.body),[0,0,0,0,2,123,125]);assert.equal(f.calls[0].init.signal.aborted,true);
  assert.doesNotMatch(JSON.stringify(value),/PRIVATE/);
});
test('Connect reader handles split frame headers and payloads and waits for user settings rather than app state',async t=>{
  const bytes=Buffer.concat([frame({appState:{}}),frame({userConfig:{userSettings:{queuedMessageDeliveryStrategy:'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION'}}})]);
  const f=fixture([bytes.subarray(0,2),bytes.subarray(2,8),bytes.subarray(8,19),bytes.subarray(19)]);t.after(()=>f.dom.window.close());
  assert.equal((await f.read()).altKey,false);
});
for(const [name,chunks,ok] of [
  ['unknown preference',[frame({userConfig:{userSettings:{queuedMessageDeliveryStrategy:'FUTURE'}}})],true],
  ['incomplete frame',[frame({userConfig:{}}).subarray(0,7)],true],
  ['empty stream',[],true],['HTTP failure',[],false],['unsupported compressed frame',[frame({userConfig:{}},1)],true],
] as const)test(`preference read fails without a default send fallback: ${name}`,async t=>{
  const f=fixture([...chunks],ok);t.after(()=>f.dom.window.close());await assert.rejects(f.read());assert.equal(f.calls.length,1);assert.equal(f.calls[0].init.signal.aborted,true);
});
test('legacy IDE uses its existing send path without requesting standalone preferences',async t=>{
  const f=fixture([]);t.after(()=>f.dom.window.close());f.dom.window.document.body.classList.remove('theme-standalone');
  assert.equal((await f.read()).kind,'ordinary');assert.equal(f.calls.length,0);
});
