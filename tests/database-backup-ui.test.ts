import {dashboardHtml} from './dashboard-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { taskHistoryFixture } from './task-history-fixture.js';

const fileName='agy-qq-20261123T100000Z-12345678.sqlite';
function response(){const bytes=Buffer.alloc(512);bytes.write('SQLite format 3\0');return new Response(bytes,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(bytes.length),'Content-Disposition':`attachment; filename="${fileName}"`}});}
async function until(check:()=>boolean){const end=Date.now()+2500;while(!check()){if(Date.now()>end)assert.fail('Backup UI did not settle');await delay(3);}}
function dashboard(reply:(signal:AbortSignal)=>Promise<Response>=async()=>response()){
  const state={config:{enabled:true,allowedUserIds:[],allowedGroupIds:[],endpoints:[],persona:''},qq:{connectionCount:1},bridge:{blockers:[],activeTaskId:'running',hasUnfinishedTasks:true},sessions:[],personas:[],tasks:[]};
  const requests:Array<{url:string;method:string;signal?:AbortSignal}>=[],downloads:Array<{href:string;name:string}>=[],created:Blob[]=[],revoked:string[]=[],errors:string[]=[];
  let poll!:()=>Promise<void>;
  const dom=new JSDOM(dashboardHtml(),{url:'http://127.0.0.1:18300/#token=backup-fixture',runScripts:'dangerously',beforeParse(window){
    window.addEventListener('error',event=>{errors.push(event.message);event.preventDefault();});
    window.setInterval=((callback:()=>Promise<void>)=>{poll=callback;return 1;}) as any;
    window.URL.createObjectURL=((blob:Blob)=>{created.push(blob);return 'blob:backup-'+created.length;}) as any;
    window.URL.revokeObjectURL=url=>{revoked.push(url);};
    window.HTMLAnchorElement.prototype.click=function(){downloads.push({href:this.href,name:this.download});};
    (window as any).fetch=async(url:string,init:RequestInit={})=>{
      assert.equal((init.headers as any).Authorization,'Bearer backup-fixture');requests.push({url,method:init.method??'GET',signal:init.signal as AbortSignal});
      if(url==='/api/backups/database'){assert.equal(init.method,'POST');assert.equal(init.body,'{}');return reply(init.signal as AbortSignal);}
      const value=url==='/api/status/summary'?state:url.startsWith('/api/tasks?')?taskHistoryFixture(url,[]):{bytes:0,fileCount:0,taskCount:0,protectedTaskCount:0,unmanagedDirectories:0,skippedDirectories:0,running:false};
      return {ok:true,json:async()=>structuredClone(value)};
    };
  }});
  const element=(id:string)=>dom.window.document.getElementById(id)!;
  const button=()=>element('export-database') as HTMLButtonElement;
  const language=(value:string)=>{const control=element('ui-language') as HTMLSelectElement;control.value=value;control.dispatchEvent(new dom.window.Event('change'));};
  const exports=()=>requests.filter(request=>request.url==='/api/backups/database');
  return {dom,state,requests,downloads,created,revoked,errors,element,button,language,exports,poll:()=>poll(),ready:()=>until(()=>!button().disabled)};
}

test('backup has its own entry and exports while a task is running without sending settings or QQ actions',async()=>{
  const h=dashboard();try{
    await h.ready();h.dom.window.document.querySelector<HTMLButtonElement>('[data-panel="data-backup"]')!.click();
    assert.equal(h.element('data-backup').hidden,false);assert.equal(h.exports().length,0);
    h.button().click();await until(()=>h.downloads.length===1&&!h.button().disabled);
    assert.deepEqual(h.downloads,[{href:'blob:backup-1',name:fileName}]);assert.equal(h.created.length,1);
    assert.deepEqual(h.requests.filter(request=>request.method==='POST').map(request=>request.url),['/api/backups/database']);
    assert.equal(h.state.config.enabled,true);assert.match(h.element('database-backup-state').textContent!,/已交给浏览器下载/);
    h.language('en');assert.match(h.element('database-backup-state').textContent!,/handed to your browser/);
    h.dom.window.dispatchEvent(new h.dom.window.Event('pagehide'));assert.deepEqual(h.revoked,['blob:backup-1']);assert.deepEqual(h.errors,[]);
  }finally{h.dom.window.close();}
});

test('duplicate clicks, polling, navigation and language changes keep one export and cancellation releases controls',async()=>{
  const h=dashboard(signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true})));
  try{
    await h.ready();h.button().click();await h.dom.window.eval('__dashboard.backup.exportDatabase()');assert.equal(h.exports().length,1);
    assert.equal(h.button().disabled,true);await h.poll();assert.equal(h.button().disabled,true);
    h.language('en');assert.equal(h.button().textContent,'Exporting…');assert.match(h.element('database-backup-state').textContent!,/Creating and verifying/);
    h.dom.window.document.querySelector<HTMLButtonElement>('[data-panel="task-history"]')!.click();
    h.dom.window.document.querySelector<HTMLButtonElement>('[data-panel="data-backup"]')!.click();assert.equal(h.exports().length,1);
    h.element('cancel-database-export').click();await until(()=>!h.button().disabled);
    assert.equal(h.downloads.length,0);assert.equal(h.created.length,0);assert.equal(h.exports()[0].signal!.aborted,true);
    assert.match(h.element('database-backup-state').textContent!,/cancelled/);assert.deepEqual(h.errors,[]);
  }finally{h.dom.window.close();}
});

test('HTTP errors and malformed or truncated responses never become downloads and the UI allows retry',async()=>{
  for(const bad of [
    ()=>new Response(JSON.stringify({error:'已有数据库快照正在导出，请稍候再试。'}),{status:409}),
    ()=>new Response('not sqlite',{headers:{'Content-Type':'application/octet-stream','Content-Length':'10','Content-Disposition':`attachment; filename="${fileName}"`}}),
    ()=>{const good=response();good.headers.set('Content-Length','9999');return good;},
    ()=>{const good=response();good.headers.set('Content-Disposition','attachment; filename="../private.sqlite"');return good;},
  ]){
    let failed=true;const h=dashboard(async()=>failed?bad():response());
    try{
      await h.ready();h.button().click();await until(()=>!h.button().disabled);
      assert.equal(h.downloads.length,0);assert.equal(h.created.length,0);assert.match(h.element('database-backup-state').textContent!,/失败/);
      assert.equal(h.exports()[0].signal!.aborted,true);
      h.language('en');assert.match(h.element('database-backup-state').textContent!,/Export failed/);
      failed=false;h.button().click();await until(()=>h.downloads.length===1&&!h.button().disabled);
      assert.equal(h.exports().length,2);assert.deepEqual(h.errors,[]);
    }finally{h.dom.window.close();}
  }
});
