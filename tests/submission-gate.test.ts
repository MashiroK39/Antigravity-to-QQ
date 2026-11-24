import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {SubmissionGate} from '../src/submission-gate.js';

test('submission preparation is serialized per backend and releasing it permits a second ongoing generation',async()=>{
  const gate=new SubmissionGate(),one=await gate.acquire('9222');let second=false;
  const pending=gate.acquire('9222').then(release=>{second=true;return release;});await delay(2);assert.equal(second,false);
  one();const two=await pending;assert.equal(second,true);two();two();const three=await gate.acquire('9222');three();
});

test('a cancelled waiting submission never lets later work overtake the still-active owner',async()=>{
  const gate=new SubmissionGate(),first=await gate.acquire('9222'),abort=new AbortController();
  const middle=gate.acquire('9222',abort.signal);abort.abort();await assert.rejects(middle);
  let last=false;const pending=gate.acquire('9222').then(release=>{last=true;return release;});await delay(2);assert.equal(last,false);
  first();const release=await pending;assert.equal(last,true);release();
});

test('independent backends do not share the submission gate and an already-aborted request owns nothing',async()=>{
  const gate=new SubmissionGate(),first=await gate.acquire('9222'),second=await gate.acquire('9000');
  const abort=new AbortController();abort.abort();await assert.rejects(gate.acquire('9222',abort.signal));first();second();
  const next=await gate.acquire('9222');next();
});
