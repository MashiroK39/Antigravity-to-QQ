/** Runs only inside the local desktop page. The session never leaves that page. */
export function readNativeCsrf():string|undefined {
  if(location.protocol!=='https:'||location.hostname!=='127.0.0.1')throw new Error('桌面本机交互凭据来源不受支持。');
  const configured=(window as Window & {__APP_CONFIG__?:{csrfToken?:string}}).__APP_CONFIG__?.csrfToken;
  if(typeof configured==='string'&&configured)return configured;
  // Standalone 2.38 stores its authenticated session here after bootstrap and
  // uses it when a subsequent navigation no longer injects csrfToken.
  try{return window.localStorage.getItem('agy_session_csrf_token')||undefined;}catch{return undefined;}
}
