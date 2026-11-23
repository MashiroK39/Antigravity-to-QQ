import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { attachNumber, parseNativeConversations, recentConversationsExpression } from '../src/desktop-recents.js';

test('native summaries use real titles and deterministic modification order while excluding subagents and unknown projects', () => {
  const ids=Array.from({length:9},()=>randomUUID()),project={id:'p1',name:'Project one'};
  const summary=(extra:Record<string,unknown>={})=>({trajectoryType:'CORTEX_TRAJECTORY_TYPE_CASCADE',summary:'Fallback summary',lastModifiedTime:'2026-11-20T00:00:00Z',...extra});
  const rows=parseNativeConversations({
    [ids[0]]:summary({annotations:{title:' Real\nTitle '},lastModifiedTime:'2026-11-22T00:00:00Z',trajectoryMetadata:{projectId:project.id,rootConversationId:ids[0]}}),
    [ids[1]]:summary({trajectoryMetadata:{projectId:'outside-of-project'}}),
    [ids[2]]:summary({trajectoryMetadata:{parentConversationId:ids[0]}}),
    [ids[3]]:summary({trajectoryMetadata:{rootConversationId:ids[0]}}),
    [ids[4]]:summary({trajectoryMetadata:{isBattleModeFork:true}}),
    [ids[5]]:summary({trajectoryMetadata:{projectId:'unknown-project'}}),
    [ids[6]]:summary({trajectoryType:'OTHER'}),
    [ids[7]]:summary({annotations:{title:''},lastModifiedTime:'invalid'}),
    [ids[8]]:null,
    'not-a-uuid':summary(),
  },[project]);
  assert.deepEqual(rows.map(row=>row.conversationKey),[ids[0],ids[1],ids[7]].map(id=>'id:'+id));
  assert.equal(rows[0].conversationTitle,'Real Title');assert.deepEqual(rows[0].project,project);
  assert.equal(rows[1].conversationTitle,'Fallback summary');assert.equal(rows[1].project,undefined);
  assert.equal(rows[2].updatedAt,0);
  assert.deepEqual(parseNativeConversations({},[]),[]);
  for(const value of [undefined,null,[],true])assert.throws(()=>parseNativeConversations(value,[]),/格式/);
});

test('attach parser accepts only a positive safe list number',()=>{
  assert.equal(attachNumber(' /attach 12 '),12);
  for(const text of ['/attach','/attach 0','/attach -1','/attach 1x','/attach 1 2','/attach 9007199254740992','/attach1'])assert.equal(attachNumber(text),undefined,text);
});

test('native list protocol failures close the local read stream and never fall back to invented choices',async()=>{
  for(const mode of ['http','missing','flags','large','truncated','json','error']) {
    const dom=new JSDOM('<body class="theme-standalone"><div class="agy-shell"></div></body>',{url:'https://127.0.0.1/',runScripts:'outside-only'});
    const win=dom.window as any;win.__APP_CONFIG__={csrfToken:'test-only'};win.TextDecoder=TextDecoder;
    let signal:AbortSignal|undefined;
    win.fetch=async(url:string,options:any)=>{
      assert.equal(url,'/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries');
      signal=options.signal;
      assert.equal(options.credentials,'same-origin');assert.equal(options.headers['x-codeium-csrf-token'],'test-only');
      if(mode==='error')throw new Error('Transport error');
      if(mode==='http')return {ok:false};
      const payload=Buffer.from(mode==='json'?'invalid':JSON.stringify({unexpected:{}}));
      const frame=Buffer.alloc(5+payload.length);frame[0]=mode==='flags'?2:0;frame.writeUInt32BE(mode==='large'?9*1024*1024:payload.length,1);payload.copy(frame,5);
      let read=false;
      return {ok:true,body:mode==='missing'?null:{getReader:()=>({read:async()=>{if(read)return {done:true};read=true;return {done:false,value:mode==='truncated'?frame.subarray(0,7):frame};}})}};
    };
    try {
      await assert.rejects(()=>Promise.resolve(win.eval(recentConversationsExpression([]))),undefined,mode);
      assert.equal(signal?.aborted,true,mode);
    } finally {dom.window.close();}
  }
});
