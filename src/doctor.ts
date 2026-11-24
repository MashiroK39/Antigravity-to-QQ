import {readRuntimeSettings} from './runtime-config.js';
import {DesktopBridge,type Locator} from './desktop.js';
import type {DoctorCheck,DoctorWindow} from './doctor-dom.js';

export type DoctorOptions={interactive:boolean;json:boolean;timeoutMs:number;help:boolean};
export type DoctorReport={
  version:1;at:string;mode:'readonly'|'interactive';durationMs:number;
  endpoints:Array<{endpoint:string;status:'pass'|'skip';targets:number}>;
  checks:DoctorCheck[];windows:DoctorWindow[];interactive?:DoctorWindow;
  summary:{pass:number;fail:number;skip:number};ok:boolean;
};
type DiagnosticDesktop=Pick<DesktopBridge,'doctorTargets'|'doctorWindow'|'doctorInteractive'|'close'>;
export const doctorUsage=`Antigravity 桌面兼容性自检（不调用模型）
  npm run doctor
  npm run doctor -- --json
  npm run doctor -- --interactive
  npm run doctor -- --timeout-ms 5000

默认只读：读取运行配置及所有可发现主窗口，不绑定、切换、输入、发送或写文件。
交互模式：新建临时独立窗口，检查模型/思考菜单、发送控件及 @rules 联想，随后清理并关闭。
不会使用已有个人窗口或 QQ 工作窗口的输入框，不选择模型、不上传文件，不创建会话或规则文件。
--timeout-ms 是单个连接/窗口只读检查的时限，范围 500–30000，默认 5000。
交互检查另有 45 秒时限，失败时仍尝试核验并清理自己的临时窗口。
退出码：0 未发现失败（可能含跳过）；1 兼容性/连接/清理失败；2 参数或配置错误。
JSON 输出建议直接运行：node --import tsx scripts/doctor.mjs --json`;

export function parseDoctorArgs(args:string[]):DoctorOptions {
  const result:DoctorOptions={interactive:false,json:false,timeoutMs:5000,help:false};const seen=new Set<string>();
  for(let index=0;index<args.length;index++) {
    const arg=args[index];if(seen.has(arg))throw Error('参数不能重复。');seen.add(arg);
    if(arg==='--interactive')result.interactive=true;
    else if(arg==='--json')result.json=true;
    else if(arg==='--help'||arg==='-h')result.help=true;
    else if(arg==='--timeout-ms') {
      const value=args[++index];if(!value||!/^\d+$/.test(value)||Number(value)<500||Number(value)>30000)throw Error('--timeout-ms 须为 500–30000 的整数。');
      result.timeoutMs=Number(value);
    }else throw Error('未知参数，请使用 --help 查看用法。');
  }
  return result;
}

export async function runDoctor(root:string,options:DoctorOptions,desktop:DiagnosticDesktop=new DesktopBridge()):Promise<DoctorReport> {
  const started=Date.now();
  try {
    // Unlike loadConfig(), this reader never creates configuration or touches SQLite.
    const settings=readRuntimeSettings(root),checks:DoctorCheck[]=[],windows:DoctorWindow[]=[];
    const listed=await Promise.all([...new Set(settings.endpoints)].map(async endpoint=>{
      try{return {endpoint,status:'pass' as const,targets:await desktop.doctorTargets(endpoint,AbortSignal.timeout(options.timeoutMs))};}
      catch{return {endpoint,status:'skip' as const,targets:[]};}
    }));
    const targets=listed.flatMap(item=>item.targets);
    checks.push({id:'discovery',status:targets.length?'pass':'fail',detail:targets.length?`发现 ${targets.length} 个候选页面；未启动或未使用的备用调试地址可跳过。`:'没有可检查的页面。请用调试启动脚本打开 Antigravity，并核对运行配置中的 CDP 地址。'});
    // Bound concurrent inspection, including when the App advertises many auxiliary views.
    for(let offset=0;offset<targets.length;offset+=4)windows.push(...await Promise.all(targets.slice(offset,offset+4).map(({endpoint,targetId})=>desktop.doctorWindow({endpoint,targetId},AbortSignal.timeout(options.timeoutMs)))));
    const supported=windows.filter(window=>window.native&&window.checks.some(check=>check.id==='layout'&&check.status==='pass'));
    checks.push({id:'native-windows',status:supported.length?'pass':'fail',detail:supported.length?`生产适配器识别 ${supported.length} 个独立主窗口。`:'未找到生产适配器可识别的独立主窗口。'});
    let interactive:DoctorWindow|undefined;
    if(options.interactive) {
      const anchor=supported.find(window=>!window.checks.some(check=>check.status==='fail'));
      if(anchor)interactive=await desktop.doctorInteractive({endpoint:anchor.endpoint,targetId:anchor.targetId},AbortSignal.timeout(45000));
      else checks.push({id:'interactive',status:'skip',detail:'没有通过基础检查的主窗口，不触发新建。'});
    }
    const all=[...checks,...windows.flatMap(window=>window.checks),...(interactive?.checks??[])];
    const summary={pass:0,fail:0,skip:0};for(const check of all)summary[check.status]++;
    return {version:1,at:new Date().toISOString(),mode:options.interactive?'interactive':'readonly',durationMs:Date.now()-started,
      endpoints:listed.map(item=>({endpoint:item.endpoint,status:item.status,targets:item.targets.length})),checks,windows,...(interactive?{interactive}:{}),summary,ok:summary.fail===0};
  }finally{await desktop.close();}
}

export function formatDoctor(report:DoctorReport):string {
  const names={pass:'通过',fail:'失败',skip:'跳过'};
  const line=(check:DoctorCheck)=>`  [${names[check.status]}] ${check.id}：${check.detail}`;
  const lines=[`Antigravity Doctor · ${report.mode==='readonly'?'只读':'含临时窗口交互'} · ${report.durationMs} ms`];
  for(const endpoint of report.endpoints)lines.push(`[${endpoint.status==='pass'?'连接':'跳过'}] ${endpoint.endpoint} · 候选页面 ${endpoint.targets}`);
  lines.push(...report.checks.map(line));
  for(const window of report.windows)lines.push(`窗口 ${window.targetId} · ${window.endpoint}`,...window.checks.map(line));
  if(report.interactive)lines.push(`临时诊断窗口 ${report.interactive.targetId}`,...report.interactive.checks.map(line));
  lines.push(`通过 ${report.summary.pass} · 失败 ${report.summary.fail} · 跳过 ${report.summary.skip}`,
    '未发送模型消息。跳过不代表已验证；真实上传、发送、模型服务和 QQ 回传仍需原有 smoke 验收。');
  return lines.join('\n');
}
