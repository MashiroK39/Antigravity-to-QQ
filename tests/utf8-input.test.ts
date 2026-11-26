import assert from 'node:assert/strict';
import test from 'node:test';
import {readUtf8Input,Utf8InputError} from '../src/utf8-input.js';

async function* chunks(...values:Array<Uint8Array|string>){yield* values;}

test('UTF-8 input preserves mixed text across every byte boundary and one-byte chunks',async()=>{
  const text=JSON.stringify({persona:'你好，世界😀𠮷e\u0301',reason:'请换一种方法\n保留“报告.csv”。'}),bytes=Buffer.from(text);
  for(let cut=0;cut<=bytes.length;cut++)assert.equal(await readUtf8Input(chunks(bytes.subarray(0,cut),bytes.subarray(cut)),bytes.length),text,'split at byte '+cut);
  assert.equal(await readUtf8Input(chunks(...Array.from(bytes,byte=>Uint8Array.of(byte))),bytes.length),text);
  assert.equal(await readUtf8Input(chunks('你好','😀'),10),'你好😀');
  assert.equal(await readUtf8Input(chunks(),0),'');
});

test('UTF-8 limits count source bytes rather than characters and reject before requesting another chunk',async()=>{
  assert.equal(await readUtf8Input(chunks(Buffer.from('你')),3),'你');
  let advanced=false;
  async function* oversized(){yield Buffer.from('你');advanced=true;yield Buffer.from('extra');}
  await assert.rejects(readUtf8Input(oversized(),2),error=>error instanceof Utf8InputError&&error.reason==='size');
  assert.equal(advanced,false);
  await assert.rejects(readUtf8Input(chunks('😀'),3),error=>error instanceof Utf8InputError&&error.reason==='size');
});

test('invalid, overlong, surrogate and truncated UTF-8 are rejected rather than silently replaced',async()=>{
  for(const bytes of [[0x80],[0xc0,0xaf],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0xe4,0xbd],[0xf0,0x9f,0x98]])
    await assert.rejects(readUtf8Input(chunks(Buffer.from(bytes)),100),error=>error instanceof Utf8InputError&&error.reason==='encoding');
  assert.equal(await readUtf8Input(chunks(Buffer.from('\uFEFF{}')),100),'\uFEFF{}','Do not silently strip a BOM before JSON parsing');
});

test('source interruptions propagate and invalid size limits are rejected',async()=>{
  const interruption=new Error('source disconnected');
  async function* interrupted(){yield Buffer.from('partial');throw interruption;}
  await assert.rejects(readUtf8Input(interrupted(),100),error=>error===interruption);
  for(const limit of [-1,NaN,Infinity,1.5])await assert.rejects(readUtf8Input(chunks(),limit),RangeError);
});
