import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { request as httpRequest } from 'node:http';
import type { Config } from '../src/config.js';
import type { Coordinator } from '../src/coordinator.js';
import type { Route } from '../src/types.js';

// Even a settings regression must be confined to this test's temporary directory.
const prefix='agy-qq-personas-server-';
const temporaryData=mkdtempSync(join(tmpdir(),prefix));
const previousDataDir=process.env.AGY_QQ_DATA_DIR;
process.env.AGY_QQ_DATA_DIR=temporaryData;
const { Store }=await import('../src/store.js');
const { managementServer }=await import('../src/server.js');
const { configPath }=await import('../src/config.js');
assert.equal(resolve(configPath),resolve(temporaryData,'config.json'));
after(()=>{
  if(previousDataDir===undefined)delete process.env.AGY_QQ_DATA_DIR;
  else process.env.AGY_QQ_DATA_DIR=previousDataDir;
  assert.equal(dirname(resolve(temporaryData)),resolve(tmpdir()));
  assert.ok(basename(temporaryData).startsWith(prefix));
  rmSync(temporaryData,{recursive:true,force:true});
});

let databaseSequence=0;
test('model API changes only the numbered private conversation, validates input and supports global inheritance',async()=>{
  const f=await fixture();
  try{
    const route={selfId:'12345',kind:'private' as const,userId:'54321'},key=[route.selfId,route.kind,route.userId].join(':');
    const first={endpoint:'http://127.0.0.1:9222',targetId:'w',targetTitle:'AGY',conversationKey:'id:11111111-1111-4111-8111-111111111111',conversationTitle:'One'};
    f.store.ensureSession(route);f.store.bindSession(route,first);
    const input={sessionKey:key,number:1,generation:{model:'Power',thinkingLevel:'extra'}},url='/api/sessions/conversations/generation';
    assert.deepEqual(await f.post(url,input),{selection:input});
    assert.deepEqual((await f.status()).conversationGenerations,[input]);
    for(const patch of [{number:2},{number:0},{number:'1'},{generation:{thinkingLevel:'low'}},{generation:{model:'Power',extra:true}},{sessionKey:'12345:group:54321'}]){
      await f.post(url,{...input,...patch},400);
    }
    await f.post(url,{...input,generation:{}});
    assert.deepEqual(f.store.effectiveGeneration(f.store.getSession(key),{model:'Global'}),{});
    await f.post(url,{...input,generation:null});
    assert.deepEqual((await f.status()).conversationGenerations,[]);
    assert.equal(f.sideEffects,0);
  }finally{await f.close();}
});
async function fixture(databasePath=join(temporaryData,`personas-${++databaseSequence}.sqlite`)) {
  const config:Config={port:0,onebotPort:18301,adminToken:'personas-admin-secret',onebotToken:'personas-onebot-secret',allowedUserIds:['54321'],allowedGroupIds:['67890'],enabled:false,endpoints:[],timeoutMs:10000,persona:'Original global text'};
  const store=new Store(databasePath);
  let sideEffects=0;
  const forbidden=()=>{sideEffects++;throw new Error('Persona management must not execute desktop or QQ actions');};
  const coordinator={store,qq:{getStatus:()=>({connectionCount:0,pendingRequests:0,selfIds:[]}),send:forbidden},desktop:{discover:forbidden,run:forbidden,stop:forbidden},getStatus:()=>({blockers:[]}),pump:async()=>{}} as unknown as Coordinator;
  const server=managementServer(config,coordinator,{available:()=>false,logout:async()=>forbidden()},{available:()=>false,refresh:async()=>forbidden()},{readStoredImage:async()=>forbidden()});
  server.listen(0,'127.0.0.1');await once(server,'listening');config.port=(server.address() as {port:number}).port;
  const base=`http://127.0.0.1:${config.port}`,headers={Authorization:`Bearer ${config.adminToken}`,'Content-Type':'application/json'};
  async function post(path:string,input:unknown,expected=200) {
    const response=await fetch(base+path,{method:'POST',headers,body:JSON.stringify(input)});
    const text=await response.text();assert.equal(response.status,expected,`${path}: ${text}`);
    assert.doesNotMatch(text,/personas-admin-secret|personas-onebot-secret/);
    return JSON.parse(text);
  }
  async function status() {const response=await fetch(base+'/api/status',{headers});assert.equal(response.status,200);return response.json();}
  let closed=false;
  return {config,store,base,headers,databasePath,post,status,get sideEffects(){return sideEffects;},close:async()=>{
    if(closed)return;closed=true;server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));store.close();
  }};
}
const privateRoute:Route={selfId:'12345',kind:'private',userId:'54321'};
const nonexistent='00000000-0000-4000-8000-000000000000';

test('persona API creates, updates, lists and deletes persistent profiles without replacing the global persona',async()=>{
  let f=await fixture();
  try {
    assert.deepEqual((await f.status()).personas,[]);
    const {persona:created}=await f.post('/api/personas',{name:'  Friendly  ',content:'Be concise and kind.'});
    assert.equal(created.name,'Friendly');assert.equal(created.content,'Be concise and kind.');
    assert.match(created.id,/^[a-f0-9-]{36}$/);assert.ok(Number.isSafeInteger(created.createdAt));
    const {persona:updated}=await f.post('/api/personas/'+created.id,{name:'Friendly editor',content:'Use plain language.'});
    assert.equal(updated.id,created.id);assert.equal(updated.createdAt,created.createdAt);assert.ok(updated.updatedAt>=created.updatedAt);
    assert.deepEqual((await f.status()).personas,[updated]);assert.equal(f.config.persona,'Original global text');
    const databasePath=f.databasePath;await f.close();f=await fixture(databasePath);
    assert.deepEqual((await f.status()).personas,[updated]);
    assert.deepEqual(await f.post('/api/personas/'+created.id+'/delete',{}),{ok:true});
    assert.deepEqual((await f.status()).personas,[]);assert.equal(f.sideEffects,0);
    await f.post('/api/personas/'+created.id,{name:'Missing',content:'Missing'},400);
    await f.post('/api/personas/'+created.id+'/delete',{},400);
  } finally {await f.close();}
});

test('history persona writes are scoped by private chat and number and inactive dialogue choices protect library profiles',async()=>{
  const f=await fixture(),url='/api/sessions/conversations/persona';
  try {
    const key=f.store.ensureSession(privateRoute).key;
    const binding={endpoint:'http://127.0.0.1:9222',targetId:'fixture',targetTitle:'Window',conversationKey:'id:11111111-1111-4111-8111-111111111111',conversationTitle:'One'};
    const second={...binding,conversationKey:'id:22222222-2222-4222-8222-222222222222'};
    f.store.bindSession(privateRoute,binding);f.store.replaceSessionBinding(privateRoute,second,binding);
    const {persona}=await f.post('/api/personas',{name:'History only',content:'Only one dialogue'});
    const input={sessionKey:key,number:1,personaId:persona.id};
    assert.deepEqual(await f.post(url,input),{selection:input});
    assert.deepEqual((await f.status()).conversationPersonas,[input]);
    for(const patch of [{number:3},{number:0},{number:'1'},{personaId:'missing'},{personaId:false},{sessionKey:'12345:group:54321'}]){
      await f.post(url,{...input,...patch},400);
    }
    await f.post('/api/personas/'+persona.id+'/delete',{},400);
    assert.deepEqual(f.store.getSession(key)?.binding,second);
    await f.post(url,{...input,personaId:null});await f.post('/api/personas/'+persona.id+'/delete',{});
    assert.deepEqual((await f.status()).conversationPersonas,[]);assert.equal(f.sideEffects,0);
  }finally{await f.close();}
});

test('session persona selection isolates account and private/group routes, preserves bindings and persists null versus empty choices',async()=>{
  let f=await fixture();
  try {
    const routes:Route[]=[privateRoute,{...privateRoute,selfId:'99999'},{selfId:'12345',kind:'group',userId:'11111',groupId:'54321'}];
    const sessions=routes.map(route=>f.store.ensureSession(route));
    const binding={endpoint:'http://127.0.0.1:9222',targetId:'fixture',conversationKey:'id:fixture-conversation',conversationTitle:'Existing conversation'};
    f.store.bindSession(privateRoute,binding);
    const {persona}=await f.post('/api/personas',{name:'Session only',content:'Session-specific instructions'});
    const {session}=await f.post('/api/sessions/persona',{sessionKey:sessions[0].key,personaId:persona.id});
    assert.equal(session.personaId,persona.id);assert.deepEqual(session.binding,binding);
    assert.equal(f.store.getSession(sessions[1].key)!.personaId,null);assert.equal(f.store.getSession(sessions[2].key)!.personaId,null);
    await f.post('/api/sessions/persona',{sessionKey:sessions[1].key,personaId:''});
    await f.post('/api/sessions/persona',{sessionKey:sessions[2].key,personaId:null});
    const unknown='12345:private:22222';
    await f.post('/api/sessions/persona',{sessionKey:unknown,personaId:persona.id},400);
    assert.equal(f.store.getSession(unknown),undefined);assert.equal(f.store.listSessions().length,3);
    assert.deepEqual(f.config.allowedUserIds,['54321']);assert.deepEqual(f.config.allowedGroupIds,['67890']);
    assert.equal(f.config.persona,'Original global text');assert.deepEqual(f.store.list(),[]);assert.equal(f.sideEffects,0);
    const databasePath=f.databasePath;await f.close();f=await fixture(databasePath);
    assert.equal(f.store.getSession(sessions[0].key)!.personaId,persona.id);
    assert.equal(f.store.getSession(sessions[1].key)!.personaId,'');assert.equal(f.store.getSession(sessions[2].key)!.personaId,null);
    assert.deepEqual(f.store.getSession(sessions[0].key)!.binding,binding);
  } finally {await f.close();}
});

test('referenced profiles cannot be deleted and updates retain explicit references without changing global copied text',async()=>{
  const f=await fixture();
  try {
    const existing=f.store.ensureSession(privateRoute);
    const {persona}=await f.post('/api/personas',{name:'Referenced',content:'Version one'});
    await f.post('/api/sessions/persona',{sessionKey:existing.key,personaId:persona.id});
    const refused=await f.post('/api/personas/'+persona.id+'/delete',{},400);assert.match(refused.error,/会话/);
    await f.post('/api/personas/'+persona.id,{name:'Renamed',content:'Version two'});
    const updated=await f.status();assert.equal(updated.personas[0].content,'Version two');assert.equal(updated.sessions[0].personaId,persona.id);
    assert.equal(updated.config.persona,'Original global text');
    await f.post('/api/sessions/persona',{sessionKey:existing.key,personaId:null});
    await f.post('/api/personas/'+persona.id+'/delete',{});assert.equal(f.store.getSession(existing.key)!.personaId,null);
    assert.equal(f.sideEffects,0);
  } finally {await f.close();}
});

test('persona API rejects missing fields, wrong types, unknown keys, invalid UUIDs and query parameters without mutations',async()=>{
  const f=await fixture();
  try {
    const session=f.store.ensureSession(privateRoute);
    const {persona}=await f.post('/api/personas',{name:'Existing',content:'Kept'});
    for(const input of [null,[],{}, {name:'Only'}, {content:'Only'}, {name:3,content:'x'}, {name:'Name',content:null}, {name:'Name',content:'x',id:persona.id}, {name:'Name',content:'x',unexpected:true}]) {
      await f.post('/api/personas',input,400);await f.post('/api/personas/'+persona.id,input,400);
    }
    for(const id of ['not-a-uuid','ABCDEFAB-1234-4567-8910-ABCDEFABCDEF','00000000000000000000000000000000',persona.id+'/extra']) {
      await f.post('/api/personas/'+id,{name:'Bad',content:'Bad'},400);
      await f.post('/api/personas/'+id+'/delete',{},400);
    }
    await f.post('/api/personas/'+nonexistent,{name:'Missing',content:'Missing'},400);
    await f.post('/api/personas/'+persona.id+'/delete',{confirm:true},400);
    for(const input of [{sessionKey:session.key},{personaId:null},{sessionKey:3,personaId:null},{sessionKey:'',personaId:null},
      {sessionKey:session.key,personaId:undefined},{sessionKey:session.key,personaId:false},{sessionKey:session.key,personaId:{}},
      {sessionKey:session.key,personaId:'not-a-uuid'},{sessionKey:session.key,personaId:nonexistent},
      {sessionKey:session.key,personaId:persona.id,route:privateRoute}])await f.post('/api/sessions/persona',input,400);
    for(const [path,input] of [['/api/personas',{name:'New',content:'New'}],['/api/personas/'+persona.id,{name:'Changed',content:'Changed'}],['/api/personas/'+persona.id+'/delete',{}],['/api/sessions/persona',{sessionKey:session.key,personaId:persona.id}]] as const)
      await f.post(path+'?unexpected=1',input,400);
    const snapshot=await f.status();assert.equal(snapshot.personas.length,1);assert.equal(snapshot.personas[0].content,'Kept');assert.equal(snapshot.sessions[0].personaId,null);
    assert.equal(f.sideEffects,0);
  } finally {await f.close();}
});

test('persona API enforces unique names and content limits while preserving the last saved profile on failure',async()=>{
  const f=await fixture();
  try {
    const {persona}=await f.post('/api/personas',{name:'Helper',content:'Kept'});
    for(const input of [{name:' helper ',content:'Duplicate'}, {name:'',content:'x'}, {name:' '.repeat(4),content:'x'}, {name:'x'.repeat(61),content:'x'},
      {name:'bad\nname',content:'x'}, {name:'bad\u0000name',content:'x'}, {name:'Other',content:''}, {name:'Other',content:'   '}, {name:'Other',content:'x'.repeat(20001)}])await f.post('/api/personas',input,400);
    const {persona:other}=await f.post('/api/personas',{name:'Other',content:'Other kept'});
    await f.post('/api/personas/'+other.id,{name:'HELPER',content:'Should not overwrite'},400);
    await f.post('/api/personas/'+persona.id,{name:'Renamed',content:''},400);
    assert.equal(f.store.getPersona(persona.id)!.content,'Kept');assert.equal(f.store.getPersona(other.id)!.content,'Other kept');
    assert.equal((await f.status()).personas.length,2);
  } finally {await f.close();}
});

test('all persona mutations require Bearer authentication, local Host, same Origin and JSON bodies',async()=>{
  const f=await fixture();
  try {
    const session=f.store.ensureSession(privateRoute);
    const {persona}=await f.post('/api/personas',{name:'Authorized',content:'Kept'});
    const calls=[['/api/personas',{name:'Unauthorized',content:'Bad'}],['/api/personas/'+persona.id,{name:'Modified',content:'Bad'}],['/api/personas/'+persona.id+'/delete',{}],['/api/sessions/persona',{sessionKey:session.key,personaId:persona.id}]] as const;
    for(const [path,input] of calls) {
      const body=JSON.stringify(input);
      assert.equal((await fetch(f.base+path,{method:'POST',headers:{'Content-Type':'application/json'},body})).status,401);
      assert.equal((await fetch(f.base+path,{method:'POST',headers:{...f.headers,Origin:'https://attacker.invalid'},body})).status,403);
      assert.equal((await fetch(f.base+path,{method:'POST',headers:{...f.headers,'Content-Type':'text/plain'},body})).status,400);
      const wrongHost=await new Promise<number|undefined>((done,reject)=>{
        const request=httpRequest(f.base+path,{method:'POST',headers:{...f.headers,Host:'attacker.invalid'}},response=>{response.resume();done(response.statusCode);});
        request.on('error',reject);request.end(body);
      });assert.equal(wrongHost,403);
    }
    assert.equal(f.store.getPersona(persona.id)!.content,'Kept');assert.equal(f.store.listPersonas().length,1);assert.equal(f.store.getSession(session.key)!.personaId,null);
    assert.equal(f.sideEffects,0);
  } finally {await f.close();}
});

test('saving global persona through existing settings never replaces the library or session selections',async()=>{
  const f=await fixture();
  try {
    const session=f.store.ensureSession(privateRoute);
    const {persona}=await f.post('/api/personas',{name:'Library',content:'Library text'});
    await f.post('/api/sessions/persona',{sessionKey:session.key,personaId:persona.id});
    await f.post('/api/settings',{persona:'A copied global persona'});
    await f.post('/api/settings',{persona:'Later global edit',personas:[]});
    assert.equal(f.config.persona,'Later global edit');assert.equal(f.store.getPersona(persona.id)!.content,'Library text');assert.equal(f.store.getSession(session.key)!.personaId,persona.id);
    const persisted=JSON.parse(readFileSync(configPath,'utf8'));assert.equal(persisted.persona,'Later global edit');assert.equal(Object.hasOwn(persisted,'personas'),false);
    assert.equal(f.sideEffects,0);
  } finally {await f.close();}
});
