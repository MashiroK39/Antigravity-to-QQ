import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRuntimeSettings } from '../../src/runtime-config.ts';
import { atomicText, exists, json, noLinks } from './lib.mjs';

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
function checkToken(value) { if (typeof value !== 'string' || value.length < 32 || /\s/.test(value)) throw Error('Invalid Bridge connection token. Configuration contents are omitted.'); }
export async function bridgeConfiguration(root, {create = false} = {}) {
  const settings = readRuntimeSettings(root);
  await noLinks(settings.configPath);
  if (!await exists(settings.configPath)) {
    if (!create) return {settings,bridge:null};
    const initial = {
      port:settings.port, onebotPort:settings.onebotPort,
      adminToken:randomBytes(32).toString('hex'),onebotToken:randomBytes(32).toString('hex'),
      allowedUserIds:[],allowedGroupIds:[],adminUserIds:[],enabled:false,
      endpoints:settings.endpoints,qqAdapter:settings.qqAdapter,timeoutMs:600_000,
    };
    await mkdir(settings.dataDir,{recursive:true});
    // Exclusive creation: never replace a configuration created concurrently.
    try { await writeFile(settings.configPath,JSON.stringify(initial,null,2)+'\n',{flag:'wx',mode:0o600}); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const bridge = await json(settings.configPath);
  checkToken(bridge.onebotToken);
  checkToken(bridge.adminToken);
  if (typeof bridge.enabled !== 'boolean') throw Error('Invalid Bridge enabled flag.');
  return {settings:readRuntimeSettings(root),bridge};
}

export async function configure(root) {
  const {settings,bridge} = await bridgeConfiguration(root,{create:true});
  const runtime = join(root,'runtime/snowcat'), folder = join(runtime,'data/config');
  await noLinks(folder);
  await noLinks(settings.qqDataDir);
  const passwordPath = join(runtime,'data/webui-token.txt');
  const webuiPath = join(folder,'webui.json');
  const onebotPath = join(folder,'onebot11.json');
  for (const path of [passwordPath,webuiPath,onebotPath]) await noLinks(path);
  const webui = await exists(webuiPath) ? await json(webuiPath) : {};
  if (!object(webui)) throw Error('Invalid existing SnowCat WebUI configuration; preserved unchanged.');
  const savedPassword = await exists(passwordPath) ? (await readFile(passwordPath,'utf8')).trim() : '';
  const password = savedPassword || webui.token || randomBytes(24).toString('base64url');
  if (typeof password !== 'string' || password.length < 16 || password.length > 16384 || /\s/.test(password) || (webui.token && savedPassword && webui.token !== savedPassword)) {
    throw Error('SnowCat WebUI password files disagree or are invalid. Existing passwords were preserved.');
  }
  const onebot = await exists(onebotPath) ? await json(onebotPath) : {network:{}};
  if (!object(onebot) || !object(onebot.network) || (onebot.network.websocketClients !== undefined && !Array.isArray(onebot.network.websocketClients))) {
    throw Error('Invalid existing OneBot configuration; preserved unchanged.');
  }
  const clients = onebot.network.websocketClients || [];
  if (clients.some(client => !object(client))) throw Error('Invalid OneBot client; preserved unchanged.');
  const managed = clients.filter(client => client.name === 'antigravity');
  if (managed.length > 1) throw Error('Multiple antigravity OneBot clients found; resolve the duplicate configuration first.');
  const connection = {
    ...(managed[0] || {}),name:'antigravity',protocol:'v11',enable:true,
    url:`ws://127.0.0.1:${settings.onebotPort}/onebot`,messagePostFormat:'array',reportSelfMessage:false,
    reconnectInterval:5000,heartInterval:30000,token:bridge.onebotToken,debug:false,
  };
  const nextWebui = {...webui,host:'127.0.0.1',port:settings.qqAdapter.webuiPort,token:password,
    autoLoginAccount:webui.autoLoginAccount ?? '',disableWebUI:false,enableXForwardedFor:false,
    accessControlMode:'whitelist',ipWhitelist:['127.0.0.1','::1']};
  const nextOnebot = {...onebot,network:{httpServers:[],httpSseServers:[],httpClients:[],websocketServers:[],mcpServers:[],plugins:[],
    ...onebot.network,websocketClients:[...clients.filter(client=>client.name !== 'antigravity'),connection]}};
  const updates=[[webuiPath,nextWebui],[onebotPath,nextOnebot]];
  // Accounts copy the default on first login. Synchronize only our named client
  // when the Bridge port/token changes; retain other clients and account options.
  if(await exists(folder))for(const name of await readdir(folder)) {
    if(!/^onebot11_\d+\.json$/.test(name))continue;
    const path=join(folder,name);await noLinks(path);
    const account=await json(path);
    if(!object(account) || !object(account.network) || !Array.isArray(account.network.websocketClients))throw Error('Invalid per-account OneBot configuration; no SnowCat settings were replaced.');
    const accountClients=account.network.websocketClients;
    if(accountClients.some(client=>!object(client)))throw Error('Invalid per-account OneBot client.');
    if(accountClients.filter(client=>client.name==='antigravity').length>1)throw Error('Duplicate per-account antigravity connection.');
    if(accountClients.some(client=>client.name==='antigravity'))updates.push([path,{...account,network:{...account.network,
      websocketClients:accountClients.map(client=>client.name==='antigravity'?{...client,...connection}:client)}}]);
  }
  // Validate every input before publishing any SnowCat configuration.
  await mkdir(folder,{recursive:true});
  for (const path of [join(runtime,'logs'),join(runtime,'data/cache'),settings.qqDataDir]) await mkdir(path,{recursive:true});
  if (!savedPassword) await writeFile(passwordPath,password+'\n',{flag:'wx',mode:0o600});
  for (const [path,value] of updates) {
    if (!await exists(path) || JSON.stringify(await json(path)) !== JSON.stringify(value)) await atomicText(path,JSON.stringify(value,null,2)+'\n');
  }
  return {settings,passwordPath,webuiUrl:`http://127.0.0.1:${settings.qqAdapter.webuiPort}/webui/`};
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  if(args.length !== 2 || args[0] !== '--root') throw Error('Usage: configure.mjs --root <project>');
  try {
    const {webuiUrl}=await configure(resolve(args[1]));
    console.log(`SnowCat configuration ready: ${webuiUrl}. Credentials are stored locally.`);
  } catch(e) { console.error(e.message);process.exitCode=1; }
}
