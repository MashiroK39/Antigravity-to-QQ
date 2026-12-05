import {readNativeCsrf} from './desktop-native-auth.js';
/** Read only the effective queue preference. Credentials and other settings stay in the page. */
async function readDeliveryPreference():Promise<{kind:'keyboard';altKey:boolean}>{
  const csrf=readNativeCsrf();
  if(!csrf)throw new Error('未取得桌面消息发送设置的本机读取凭据。');
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),4000);
  try{
    // The standalone App publishes its current preference in the initial Connect stream.
    const response=await fetch('/exa.language_server_pb.LanguageServerService/JetboxSubscribeToState',{
      method:'POST',credentials:'same-origin',signal:abort.signal,
      headers:{'Content-Type':'application/connect+json','Connect-Protocol-Version':'1','x-codeium-csrf-token':csrf},
      body:new Uint8Array([0,0,0,0,2,123,125]),
    });
    if(!response.ok||!response.body)throw new Error('无法读取 Antigravity 的消息发送方式，未发送。');
    const reader=response.body.getReader();
    let bytes=new Uint8Array(0),frames=0;
    while(frames<20){
      while(bytes.length>=5&&frames<20){
        const flags=bytes[0],length=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(1);
        if(length>4*1024*1024)throw new Error('桌面发送设置响应过大，未发送。');
        if(bytes.length<5+length)break;
        if(flags!==0)throw new Error('桌面发送设置响应格式不受支持，未发送。');
        const state=JSON.parse(new TextDecoder().decode(bytes.slice(5,5+length)));
        bytes=bytes.slice(5+length);frames++;
        if(state.userConfig){
          const strategy=state.userConfig.userSettings?.queuedMessageDeliveryStrategy;
          if(strategy==='MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION'||strategy===1)return {kind:'keyboard',altKey:false};
          if(strategy===undefined||strategy==='MESSAGE_DELIVERY_STRATEGY_UNSPECIFIED'||strategy==='MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE'||strategy===0||strategy===2)
            return {kind:'keyboard',altKey:true};
          throw new Error('无法确认桌面的消息发送设置，未发送。');
        }
      }
      const chunk=await reader.read();
      if(chunk.done)break;
      if(bytes.length+chunk.value.length>4*1024*1024+5)throw new Error('桌面发送设置响应过大，未发送。');
      const next=new Uint8Array(bytes.length+chunk.value.length);next.set(bytes);next.set(chunk.value,bytes.length);bytes=next;
    }
    throw new Error('未取得桌面的消息发送设置，未发送。');
  }catch(error){
    if(abort.signal.aborted)throw new Error('读取桌面消息发送设置超时，未发送。');
    throw error;
  }finally{abort.abort();clearTimeout(timer);}
}

/** The explicit native shortcut changes only this message, never the global preference. */
export function immediateDeliveryExpression():string{
  return `(async()=>{const __name=value=>value;const readNativeCsrf=${readNativeCsrf.toString()};
    if(!document.body.classList.contains('theme-standalone')||!document.querySelector('.agy-shell'))return {kind:'ordinary'};
    if(location.protocol!=='https:'||location.hostname!=='127.0.0.1')throw new Error('桌面消息发送设置来源不受支持。');
    return (${readDeliveryPreference.toString()})();})()`;
}
