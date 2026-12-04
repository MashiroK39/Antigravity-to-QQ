# Antigravity ↔ QQ 项目测试流程

SnowCat 下载进度的独立回归命令为 `node --test tests/snowcat-download.test.ts`（Node.js 24，无需安装 npm 依赖）。测试模拟下载数据流，覆盖百分比、未知总大小、终端刷新、日志节流、断流重试、校验失败与缓存复用，不下载真实安装包，也不启动 QQ。

SnowCat 安装器的独立回归可运行 `node --import tsx --test tests/snowcat-installer.test.ts tests/qq-start.test.ts tests/snowcat-local-images.test.ts tests/snowcat-event-images.test.ts tests/snowcat-data-path.test.ts`。真实安装、只读检查、重复运行及扫码验收见 [SnowCat 一键安装与修复](snowcat-one-click-installation.md)。这些测试也包含在下文 `npm.cmd test` 中。

重新部署清理脚本的回归命令为 `node --test tests/clean-for-redeploy.test.ts`（Node.js 24，可在清理掉 npm 依赖后运行）。测试只删除临时夹具中的文件，模拟服务和端口，并用临时 PowerShell 子进程真实持有文件来验证占用检查、删除中途遇到新锁及重跑恢复；不会停止日常应用。真实项目核对使用 `powershell.exe -NoProfile -File .\scripts\clean-for-redeploy.ps1 -Preview`，该预览不会停服务或删除文件。

桥接启动及进程记录保护的回归命令为 `node --import tsx --test tests/bridge-start.test.ts`，覆盖端口被占用、构建期间出现端口冲突、进程启动即退出、未绑定全部端口和正常复用等情况，不启动真实服务。

本文提供从环境检查、自动化回归、Doctor 自检，到真实桌面和真实 QQ 验收的完整操作流程。适用环境为 Windows PowerShell、Node.js 24 及当前项目源码。命令均在项目根目录执行。

文档核对日期：2026-11-24。测试脚本后续可能变化，执行前应核对当前源码及 `package.json`。历史验收结果见 [validation.md](validation.md)，安装说明见 [安装与首次配置](installation.md)，启停及配置见 [运行维护](operations.md)。本文是完整测试手册；[README](../README.md#常用测试命令) 继续保留常用测试命令。

## 1. 选择需要执行的测试层级

不必每次都运行全部实机测试。先执行不调用模型的检查，再按变更范围选择后续测试。

| 层级 | 内容 | 是否调用真实模型 | 是否发送真实 QQ 消息 | 对运行状态的影响 |
| --- | --- | --- | --- | --- |
| A | 类型检查、自动化测试、生产构建 | 否 | 否 | 测试使用临时目录、测试数据库和模拟连接；部分用例启动本地测试浏览器或子进程 |
| B1 | 默认 Doctor | 否 | 否 | 只读现有桌面，不展开菜单、不填写草稿 |
| B2 | Doctor 交互检查 | 否 | 否 | 创建临时独立主窗口，展开菜单并输入测试文字，核验后清理关闭 |
| C | 真实桌面 smoke | 是 | 现有脚本不向真实 QQ 发送 | 可能新建对话、切换模型、生成规则或文件，部分脚本修改桥接启用状态 |
| D | 手机 QQ／桌面 QQ 手工端到端验收 | 涉及对话时会调用 | 是 | 使用实际白名单、群策略、任务队列和 Antigravity 会话 |

推荐执行范围：

- 仅改说明文档：核对命令、路径、链接和 Markdown；无需为文档修改调用模型。
- 修改业务逻辑、数据库或协议：执行 A，再选择相关 D 项。
- 修改桌面选择器、模型菜单、人设规则或升级 Antigravity：执行 A、B1、B2，再按受影响功能选择 C／D。
- 修改 Web 页面：执行 A 中的页面测试及原生浏览器用例，再执行管理页手工验收。
- 发布新版本或迁移环境：执行 A、B1、B2，完成实际需要的 D 项；C 是辅助验证，不代表真实 QQ 链路已通过。

## 2. 环境与测试准备

### 2.1 进入项目并检查工具

```powershell
Set-Location 'E:\AI_Projects\agy_to_qq'

node --version
npm.cmd --version
git status --short
```

将示例路径换成实际项目目录。Node.js 要求至少 24；普通 `npm` 在某些 PowerShell 执行策略下会匹配到 `npm.ps1`，因此本手册统一使用 `npm.cmd`。

首次安装或锁文件变化后安装依赖：

```powershell
npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw '依赖安装失败，请先处理安装错误。' }
```

已有正常依赖时可以跳过 `npm ci`。它会重建 `node_modules`；若当前目录正在运行生产服务，应先安排空闲维护时间，或在另一份源码目录安装和测试。不要在日常排查时反复重装依赖。

完整开发测试需要开发依赖，包括项目本地的 `tsx`、TypeScript 和 JSDOM。无需另装全局 TypeScript、全局 `tsx` 或新的前端框架。

### 2.2 各层级的额外条件

| 测试 | 额外准备 |
| --- | --- |
| 自动化基础测试 | 不要求登录 Antigravity 或 QQ，也不要求生产 Bridge 正在运行 |
| 原生浏览器／Mermaid 相关测试 | 本机有可用 Edge 或 Chrome；部分安装路径和进程测试需要 Windows PowerShell |
| SnowCat 启动相关用例 | 某些用例要求本工作目录已有对应隔离运行时；纯源码环境可能跳过 |
| Doctor | Antigravity 已以 CDP 调试模式启动，地址与配置一致；Bridge 和 QQ 可以不运行 |
| 真实桌面 smoke | Bridge 管理服务可访问、Antigravity 已登录且有可用模型额度；按脚本要求暂停并清空任务 |
| 真实 QQ 验收 | 桥接专用接收账号已登录，发送者在私聊白名单中；测试群在群白名单中 |

自动化测试可能出现环境相关的 `skipped`。应记录跳过原因；“没有失败”不代表跳过功能已验证，不要把不同机器的测试数量强行对齐。

### 2.3 确认使用的数据目录与端口

项目支持 `AGY_QQ_DATA_DIR`，默认使用项目中的 `data/`。当前 PowerShell 中的环境变量会被后续 Node 和脚本命令继承。

```powershell
. .\scripts\runtime-config.ps1
$bridgeTestSettings = Get-BridgeRuntimeConfig -ProjectRoot (Get-Location).Path
$bridgeTestSettings | Select-Object port, onebotPort, defaultDebugPort, dataDir, configPath
$bridgeTestSettings.endpoints
```

这些运行参数不包含管理密钥。不要通过输出整个 `config.json` 的方式排查端口，也不要把配置原文放进测试日志。

管理端口、OneBot 端口及 CDP 地址以当前配置为准，不应在手工 API 命令中写死。若切换 `AGY_QQ_DATA_DIR`，已运行的服务不会随当前终端一起切换；须先明确要测试的是哪个实例。旧 smoke 的输出位置另有固定 `data/` 路径，见第 6 节。

## 3. A 层：自动化回归与构建

### 3.1 标准完整流程

以下三步顺序执行。任何一步失败，先解决失败再继续发布。

```powershell
npm.cmd run check
if ($LASTEXITCODE -ne 0) { throw 'TypeScript 类型检查失败。' }

npm.cmd test
if ($LASTEXITCODE -ne 0) { throw '自动化测试失败，请查看失败用例。' }

npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw '生产构建失败。' }
```

通过标准：

1. `check` 返回 0，无 TypeScript 错误。
2. `test` 摘要中 `fail 0`、`cancelled 0`；逐项记录任何跳过。
3. `build` 返回 0，编译产物生成到 `dist/`。

截至 2026-11-26 的本机完整回归基线为 936 项通过、无跳过。后续新增测试或更换环境后，以本次运行的摘要为准。

`npm test` 不运行 `scripts/*-smoke.mjs`，不会因为运行完整自动化测试就调用真实模型。测试中的本地 WebSocket、HTTP、SQLite、QQ 发送端及大部分桌面页面为隔离测试环境。

### 3.2 保存本次测试日志

```powershell
New-Item -ItemType Directory -Force -Path .\data\test-reports | Out-Null

npm.cmd test 2>&1 | Tee-Object -FilePath .\data\test-reports\automated-tests.log
$bridgeTestExit = $LASTEXITCODE
if ($bridgeTestExit -ne 0) { throw '测试未通过，请检查 automated-tests.log。' }
```

日志文件可能被后一次运行覆盖。需要保留多次验收时，使用日期或版本号命名。测试回归不能只看命令最后一行，还应检查 `fail`、`cancelled`、`skipped` 及原生浏览器用例是否实际执行。

### 3.3 运行单个文件或按名称筛选

```powershell
# 单独运行 Doctor 回归
node --import tsx --test .\tests\doctor.test.ts

# 同时运行工作池、调度、提交互斥相关测试
node --import tsx --test .\tests\desktop-pool.test.ts .\tests\parallel-coordinator.test.ts .\tests\submission-gate.test.ts

# 只筛选四路总容量的用例，其他不匹配项可能显示跳过
node --import tsx --test --test-name-pattern='four total slots' .\tests\parallel-coordinator.test.ts
```

定向测试用于开发阶段快速定位。发布前仍应完成一次完整回归，避免只验证修改处而遗漏其他模块。

### 3.4 按功能选择定向回归

以下命令均不调用真实模型。

| 修改范围 | 建议执行的命令 |
| --- | --- |
| 配置、目录、端口、脚本编码 | `node --import tsx --test tests/config.test.ts tests/runtime-config.test.ts tests/scripts-encoding.test.ts` |
| HTTP／Hook UTF-8 解码与 IPv6 公网分类 | `node --import tsx --test tests/utf8-input.test.ts tests/http-input.test.ts tests/group-guard.test.ts` |
| 历史节点复用、轻量状态和批量元数据 | `node --import tsx --test --test-concurrency=4 tests/task-history-ui.test.ts tests/task-history-server.test.ts tests/dashboard-assets.test.ts` |
| 桌面识别、连接、自动选窗 | `node --import tsx --test tests/desktop.test.ts tests/desktop-connectivity.test.ts tests/desktop-resolve.test.ts tests/automatic-desktop.test.ts` |
| 新建、切换、重命名、删除后重建 | `node --import tsx --test tests/new-session.test.ts tests/desktop-conversations.test.ts tests/desktop-conversation-titles.test.ts tests/missing-session-store.test.ts tests/missing-session-coordinator.test.ts` |
| 接管桌面历史对话 | `node --import tsx --test tests/desktop-recents.test.ts tests/new-session.test.ts` |
| 四路并行与源内顺序 | `node --import tsx --test tests/desktop-pool.test.ts tests/parallel-coordinator.test.ts tests/submission-gate.test.ts` |
| 人设规则、库、历史对话选择 | `node --import tsx --test tests/persona-rules.test.ts tests/personas-store.test.ts tests/personas-coordinator.test.ts tests/personas-server.test.ts tests/personas-ui.test.ts` |
| 模型与思考等级 | `node --import tsx --test tests/conversation-generation.test.ts tests/automatic-desktop-ui.test.ts tests/desktop.test.ts` |
| QQ 协议、卡片、引用、消息合并 | `node --import tsx --test tests/onebot.test.ts tests/share-cards.test.ts tests/coordinator.test.ts tests/images-coordinator.test.ts` |
| 图片和文件 | `node --import tsx --test tests/media.test.ts tests/files.test.ts tests/desktop-images.test.ts tests/images-coordinator.test.ts` |
| 输出归属、保留时间戳复制及原子保存 | `node --import tsx --test tests/media.test.ts tests/files.test.ts` |
| 公式、代码、表格、Markdown 和 Mermaid | `node --import tsx --test tests/reply-math.test.ts tests/mermaid.test.ts tests/mermaid-browser.test.ts tests/desktop.test.ts` |
| 问答、权限审批、子代理权限 | `node --import tsx --test tests/desktop-questions.test.ts tests/questions-coordinator.test.ts tests/approvals.test.ts tests/approvals-coordinator.test.ts tests/child-permissions.test.ts` |
| 群策略及工具保护 | `node --import tsx --test tests/group-routing.test.ts tests/group-guard.test.ts tests/parallel-coordinator.test.ts` |
| 输入状态、确认提示、撤回、发送节奏 | `node --import tsx --test tests/typing-indicator.test.ts tests/receipt-notices.test.ts tests/receipt-recall-coordinator.test.ts tests/send-pacer.test.ts` |
| 运维恢复 | `node --import tsx --test tests/admin-coordinator.test.ts tests/admin-desktop.test.ts tests/admin-relay.test.ts` |
| 缓存清理 | `node --import tsx --test tests/media-cleanup.test.ts tests/qq-media-cleanup.test.ts tests/media-maintenance.test.ts tests/media-cleanup-server.test.ts tests/media-cleanup-ui.test.ts` |
| 数据库在线备份 | `node --import tsx --test tests/database-backup.test.ts tests/database-backup-server.test.ts tests/database-backup-ui.test.ts` |
| Web 模块与中英文界面 | `node --import tsx --test tests/dashboard-assets.test.ts tests/navigation-ui.test.ts tests/language-ui.test.ts tests/dashboard-access.test.ts` |
| QQ 退出、二维码和启动 | `node --import tsx --test tests/qq-login.test.ts tests/qq-refresh.test.ts tests/qq-logout-server.test.ts tests/qq-start.test.ts tests/detached-launch.test.ts` |

缓存清理压力样例可单独执行，使用临时目录中的 1,000 张图片及隔离数据库的 2,000 条历史任务，不清理实际 QQ 缓存：

```powershell
node --import tsx --test --test-name-pattern="1000-image" tests/media-maintenance.test.ts
```

输出包含业务 SELECT 准备次数、轻量 `PRAGMA data_version` 检查次数、桥接扫描／树检查次数、QQ 文件检查次数、总耗时及最大事件循环延迟。不要将 SELECT 数量解释为全部数据库操作数，也不要将本机耗时作为其他磁盘环境的固定指标。测试保留文件删除前的检查，不以跳过安全校验换取更少扫描。

### 3.5 原生浏览器测试

```powershell
node --import tsx --test .\tests\dashboard-assets.test.ts
```

该文件会在隔离管理服务和临时配置上尝试启动本机 Edge／Chrome，验证原生 ES Modules、Cookie、保存设置、轮询、草稿、语言切换及移动端布局，不操作正在运行的真实管理页设置。

如果出现 `No installed browser available` 等跳过提示，应在验收记录中标明“原生浏览器测试未执行”，不能用 JSDOM 测试替代这个结论。项目使用 `playwright-core`；普通测试安装不会自动附带一套浏览器。

## 4. B 层：Doctor 桌面兼容性自检

### 4.1 启动 Antigravity 调试模式

若尚未以调试方式启动，先保存桌面工作并完全退出 Antigravity，再执行：

```powershell
powershell.exe -NoProfile -File .\scripts\start-antigravity.ps1
```

这个脚本不要求先启动 Bridge。若已有可用调试实例，则保留原实例；要让新的启动参数生效，需要保存工作后完全退出并重开。不要只最小化窗口就认为进程已退出。

### 4.2 默认只读检查

```powershell
npm.cmd run doctor
$bridgeDoctorExit = $LASTEXITCODE
```

检查连接、主窗口布局、唯一输入框、UUID、侧栏、输入区、附件控件、规则标签及模型入口。它读取配置中的 CDP 地址，不要求先在管理页绑定会话，也不要求 QQ 或 Bridge 已运行。

默认模式不会输入、点击、展开菜单、切换会话、创建配置、打开数据库、写报告文件或发送模型消息。可以在日常桥接排查时使用。

### 4.3 可选交互检查

```powershell
npm.cmd run doctor -- --interactive
$bridgeDoctorExit = $LASTEXITCODE
```

它先做只读检查，再创建一个独立临时诊断主窗口。该窗口不加入 QQ 工作池。在其中测试：

1. 模型菜单能否展开和读取。
2. 一个可用模型分组的思考等级菜单能否读取。
3. 菜单关闭后模型标签是否保持。
4. 输入临时文字后发送控件能否就绪。
5. 已有手动规则的 `@rules:` 联想项是否可识别。
6. 自己的临时草稿能否安全清理、临时窗口能否关闭。

不会点击发送或按 Enter，不选择模型、不附加规则、不上传附件、不创建模型对话或测试规则文件。没有已有手动规则时，规则联想检查会跳过。运行时会短暂出现新窗口。

发现窗口归属、草稿、焦点、选区或会话发生变化时，工具保留现场并报失败；这时先核对临时诊断窗口，不要连续重复运行来制造更多窗口。

### 4.4 JSON、超时和退出码

```powershell
npm.cmd run doctor -- --help
npm.cmd run doctor -- --timeout-ms 10000
npm.cmd run doctor -- --json

# 纯 JSON：没有 npm 自身的命令标题
node --import tsx .\scripts\doctor.mjs --json

# 保存纯 JSON 报告，目录须先存在
New-Item -ItemType Directory -Force -Path .\data\test-reports | Out-Null
node --import tsx .\scripts\doctor.mjs --json | Set-Content -Encoding UTF8 -LiteralPath .\data\test-reports\doctor.json
$bridgeDoctorExit = $LASTEXITCODE
```

| 结果 | 含义与处理 |
| --- | --- |
| 退出码 0 | 检查项没有失败；仍需查看哪些项被跳过 |
| 退出码 1 | 连接、兼容性或清理检查失败，先处理报告中失败阶段 |
| 退出码 2 | 参数或运行配置错误，使用帮助并检查配置 |
| `pass`／通过 | 当前条件下该检查项通过 |
| `fail`／失败 | 有明确的不兼容、连接或安全清理问题 |
| `skip`／跳过 | 当前界面没有可验证对象，或者默认只读模式有意不操作 |

合理的跳过包括：首页没有 UUID、侧栏为空或折叠、模型菜单未展开、附件输入未挂载、没有已有手动规则，以及未使用的备用调试地址不可达。所有地址都不可用或没有可识别主窗口时，整体仍失败。

`--timeout-ms` 是单个连接／窗口只读检查的时限，范围 500–30000 ms，默认 5000 ms；交互模式另有 45 秒时限，失败后仍尝试安全清理。总耗时受窗口数量和超时影响，不以“三秒内完成”作为通过标准。

Doctor 不验证模型额度、真实上传、生成结果和 QQ 送达，不能替代 C／D 层。

## 5. 真实桌面测试前的公共准备

本节适用于需要真实模型调用的 C 层。只做 A／B 层时无需执行本节。

### 5.1 启动服务并选择专门的联调会话

```powershell
# 只启动 Bridge，不重启 QQ，也不自动打开浏览器
powershell.exe -NoProfile -File .\scripts\start.ps1 -NoBrowser

# 打开管理页
powershell.exe -NoProfile -File .\scripts\open-dashboard.ps1
```

需要实际 QQ 联调且已部署隔离接入端时，使用：

```powershell
powershell.exe -NoProfile -File .\scripts\start-all.ps1
```

`start-all.ps1` 不会替你完成 Antigravity 登录。QQ 运行时未部署时，还须按 [QQ 接入说明](qq-setup.md) 准备。

在管理页“桌面与桥接”选择专门的本地联调会话。多数旧 smoke 读取 `config.desktop`，需要一个已打开、有确定 UUID 的现有对话，不能用首页代替。QQ 日常运行本身不要求此绑定。

### 5.2 暂停并确认整个队列空闲

1. 记录测试前桥接启用状态、所选本地联调窗口、模型／思考等级、人设和相关群策略。
2. 在管理页暂停桥接。
3. 等现有任务完成；“暂停”只阻止后续任务启动，不会停止模型当前工作。
4. 检查所有日期的未结束任务，不要仅因“今天”的记录为空就认为空闲。
5. 处理运行、等待问答、待审批、待核对及发送结果不明的任务。确认现场后再继续，不要直接把未知任务批量标记已处理。
6. 联调会话须无运行、审批、草稿、规则标签或未完成附件；测试期间不要手动切换这个窗口。

可用下面的只读命令输出脱敏状态摘要。它从当前配置读取端口与凭据，但不会打印密钥或任务正文：

```powershell
@'
import {readFileSync} from 'node:fs';
import {readRuntimeSettings} from './src/runtime-config.ts';
try {
  const settings = readRuntimeSettings(process.cwd());
  const config = JSON.parse(readFileSync(settings.configPath, 'utf8').replace(/^\uFEFF/, ''));
  const response = await fetch(`http://127.0.0.1:${settings.port}/api/status`, {
    headers: {Authorization: `Bearer ${config.adminToken}`},
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!response.ok) throw Error('Status unavailable');
  const state = await response.json();
  console.log(JSON.stringify({
    enabled: state.config.enabled,
    activeTaskIds: state.bridge.activeTaskIds ?? [],
    activeTaskId: state.bridge.activeTaskId ?? null,
    unfinished: state.bridge.hasUnfinishedTasks,
    blockers: state.bridge.blockers,
    qqConnections: state.qq.connectionCount,
    pendingRequests: state.qq.pendingRequests,
    loggingOut: state.qq.loggingOut,
    localTestBound: !!state.config.desktop,
  }, null, 2));
} catch {
  console.error('无法读取测试前状态。请检查 Bridge、当前数据目录及配置；内部信息省略。');
  process.exitCode = 1;
}
'@ | node --import tsx --input-type=module
```

进入 C 层前应满足：`enabled: false`、没有活动任务、`unfinished: false`、`blockers: []`、无待完成 QQ 请求及退出操作。各脚本自身的检查深度不同，应以这组公共条件为准。对于仅使用模拟 QQ 的脚本，真实 QQ 可以保持登录，但不应有人同时发送新的测试请求。

### 5.3 备份和证据目录

可先在管理页“数据备份”导出数据库快照。它包含任务、人设、会话和回执，不包含配置、媒体文件、QQ 登录数据或 Antigravity 自己的聊天数据。备份与恢复详见 README，不要用运行中的单个 SQLite 主文件替代完整备份。

```powershell
New-Item -ItemType Directory -Force -Path .\data\test-reports | Out-Null
```

旧 smoke 将结果固定写到项目根目录下的 `data/`；这个输出位置不一定随 `AGY_QQ_DATA_DIR` 变化。运行前保存同名旧报告，避免覆盖上次证据。真实 smoke 报告可能含提示词、回复、会话名称和本地路径，只在本机保留；Doctor 报告会主动省略正文。

## 6. C 层：真实桌面 smoke

以下脚本只能逐个运行。每次先确认公共条件，再执行一个脚本，查看退出码、结果 JSON 和实际桌面，确认完成后才执行下一个。它们不属于日常 `npm test`，不要循环重试或批量并行运行。

### 6.1 脚本能力与当前限制

| 脚本 | 模型调用与主要检查 | 结果文件 | 当前使用说明 |
| --- | --- | --- | --- |
| `desktop-smoke.mjs` | 两轮标记回复，检查连续上下文 | `data/desktop-smoke-result.json` | 使用真实管理 API，创建生产库中的本地联调任务，修改绑定并启用桥接；结束后不会自动恢复这些设置 |
| `generation-smoke.mjs` | 通常两轮，在当前模型的不同思考等级间验证 | `data/generation-smoke-result.json` | 要求当前模型有可识别的替代等级；发送证据监听存在键盘发送兼容性限制，见 6.3 |
| `persona-rules-smoke.mjs` | 四轮，检查同会话规则更新、普通助手和跨会话隔离 | `data/persona-rules-smoke-result.json` | 暂停 Bridge、创建原生手动规则及测试对话，最后尝试恢复原会话和启用状态 |
| `images-smoke.mjs` | 两轮，先识图再实际生成 PNG；检查归档与模拟发送 | `data/images-smoke-result.json` | 使用隔离 SQLite、随机本地 OneBot 端口和模拟 QQ；遇审批会保留现场而不是自动同意 |
| `multichat-smoke.mjs` | 历史三轮流程：私聊人设、群 @、私聊复用 | `data/multichat-smoke-result.json` | 当前未注入群聊保护组件，也未接入工作池，不能作为现版群聊／四路并行通过依据；默认不执行，见 6.6 |

### 6.2 基础两轮桌面联调

先取得准确的 CDP target ID，不要把 Antigravity 会话 UUID 当成 target ID。可在管理页扫描窗口，或在第 2.3 节读取配置后查看候选页：

```powershell
foreach ($bridgeTestEndpoint in $bridgeTestSettings.endpoints) {
    try {
        Invoke-RestMethod -Uri "$bridgeTestEndpoint/json/list" -TimeoutSec 3 |
            Where-Object { $_.type -eq 'page' -and $_.url -notmatch '^(data|devtools|chrome-devtools):' } |
            Select-Object id, title, url
    } catch {
        Write-Output "未读取到候选页：$bridgeTestEndpoint"
    }
}
```

窗口标题是本机信息，发布日志前应自行检查。选择专门的空闲联调窗口，将实际 ID 填入下列命令：

```powershell
$bridgeTestTargetId = '替换为刚才观察到的CDP目标ID'
node --import tsx .\scripts\desktop-smoke.mjs $bridgeTestTargetId
$bridgeSmokeExit = $LASTEXITCODE
```

通过标准：

- 脚本返回 0，并显示 `Two-turn live desktop continuity passed.`。
- 报告包含两轮 `completed`，回复均与该次生成的 `BRIDGE_OK_...` 标记一致。
- 第二轮正确延续第一轮上下文，没有把旧回复误认为新回复。
- 原 QQ 没有收到这些本地联调结果。

该脚本会绑定传入窗口并启用 Bridge，测试任务写入生产数据库，测试文字写入原生聊天历史。执行期间不要让其他 QQ 来源进来抢占联调时机。完成后按第 9 节恢复原启用状态和本地联调绑定；不要假定脚本已经恢复。

### 6.3 模型与思考等级联调

```powershell
node --import tsx .\scripts\generation-smoke.mjs
$bridgeSmokeExit = $LASTEXITCODE
```

额外条件：Bridge 已暂停，`config.desktop` 有效，当前模型在实际菜单中提供多个可识别思考等级。普通固定等级模型不满足这份脚本的前提，不应为了让脚本运行而盲目改成一个不可用模型。

通过标准：报告 `passed: true`，两轮完成，发送时模型／等级与预期一致，并恢复原桌面对话及原模型标签。

当前脚本对发送证据使用按钮 `click` 监听，而生产适配器的部分路径使用键盘发送。因此，模型已经返回、但报告中的 `sends` 为空时，可能是证据采集路径未覆盖，不能据此推断“没有提交”。先查看报告和桌面，不要立即重跑。本场景可用 Doctor 检查菜单，并用第 7 节的 `/model` 手工验收补足；需要修订脚本后，才能把这份旧脚本作为完整自动化发布门槛。

### 6.4 原生人设规则联调

```powershell
node --import tsx .\scripts\persona-rules-smoke.mjs
$bridgeSmokeExit = $LASTEXITCODE
```

应观察到四轮依次验证：

1. 新对话使用角色 A，回复包含 `PERSONA_RULE_A`。
2. 同一对话更新规则版本，回复包含 `PERSONA_RULE_B`。
3. 同一对话切回普通助手，不再输出前述人设标记。
4. 另一对话使用独立角色，获得新的会话 UUID。

通过标准为 `passed: true`，同对话规则版本变化、普通助手与独立对话行为符合预期；原生接受项中有对应规则，聊天正文未展开整段人设，后续回复定位正确。

脚本会保留本次生成的测试对话和不可变规则文件。结束后核对原会话及 Bridge 启用状态是否恢复；失败中断时不能仅靠旧结果文件判断通过。

### 6.5 双向图片联调

```powershell
node --import tsx .\scripts\images-smoke.mjs
$bridgeSmokeExit = $LASTEXITCODE
```

脚本使用 `tests/fixtures/visual-input.png`，第一轮要求模型识别左侧绿色方块、右侧红色圆形；第二轮要求生成白底蓝色三角形 PNG，回复标记 `IMAGE_OUTPUT_OK`。

通过标准：

- `data/images-smoke-result.json` 中 `passed: true`。
- 第一轮归档输入图片与测试图片哈希一致，识别结果正确。
- `data/image-smoke/submitted-attachment.json` 记录真实用户消息中已解码的图片附件证据。
- 第二轮复用同一对话，归档到一个实际 PNG，模拟 QQ 的图片发送和回执匹配该归档。
- `restored.success: true`，原桌面对话恢复。
- 手工查看归档 PNG，确认画面确实是白底蓝色三角形；文件存在和哈希正确不能代替视觉检查。

模型或工具需要审批时，脚本会停止验收并保留现场。它使用模拟发送账号及隔离数据库，不能假定生产 QQ 的 `/appr` 能操作这个隔离测试任务；需要在原生桌面核对审批并处理现场，再重新安排验收。

默认单轮超时为 300000 ms。确实因模型或绘图耗时需要调整时，可在当前 PowerShell 设置：

```powershell
$bridgeImageTimeoutBefore = [Environment]::GetEnvironmentVariable('IMAGE_SMOKE_TIMEOUT_MS', 'Process')
try {
    $env:IMAGE_SMOKE_TIMEOUT_MS = '600000'
    node --import tsx .\scripts\images-smoke.mjs
    $bridgeSmokeExit = $LASTEXITCODE
} finally {
    if ($null -eq $bridgeImageTimeoutBefore) {
        Remove-Item Env:\IMAGE_SMOKE_TIMEOUT_MS -ErrorAction SilentlyContinue
    } else {
        $env:IMAGE_SMOKE_TIMEOUT_MS = $bridgeImageTimeoutBefore
    }
}
```

允许范围为 30000–900000 ms。上例会在结束后恢复原环境变量。超时不代表原生任务未提交；先核对任务和图片输出，再决定下一步。

### 6.6 历史多会话 smoke 的限制

源码中仍保留以下命令，供维护历史脚本时参考：

```powershell
# 历史脚本：不作为当前默认验收步骤
npm.cmd run build
node --import tsx .\scripts\multichat-smoke.mjs
```

当前脚本创建 `DesktopBridge` 时没有传入 `GroupGuard`。现版群消息必须有原生工具保护，群聊轮次会因此被安全拒绝；脚本也没有构造四窗口工作池。不要为通过这个脚本而关闭群保护。

当前多来源与四路并行的自动化验证使用 `tests/parallel-coordinator.test.ts`、`tests/desktop-pool.test.ts`、`tests/group-guard.test.ts`，真实链路按第 7.5 节手工验证。历史报告中的“通过”只代表当时版本，不能替代现版复测。

## 7. D 层：真实 QQ 端到端验收

建议使用专门的测试会话和测试群。下面的 QQ 命令须在 QQ 聊天中发送，不是在 PowerShell 执行。编号示例应换成刚刚显示的实际编号；不要假设历史对话编号从 1 开始。

### 7.1 接入、访问范围和基础收发

1. 启动接入端，在管理页扫码登录桥接接收账号。
2. 管理页确认“QQ 已连接”，将测试发送者加入私聊白名单，测试群加入群白名单。
3. 启用 Bridge。日常 QQ 不要求先选择本地联调窗口。
4. 用发送账号私聊接收账号：`测试 BASIC_B1：请只回复 BASIC_OK_B1`。
5. 核对 QQ 收到本次标记、任务记录为完成、回复到原私聊、原生对话有对应本轮。
6. 用不在白名单的另一个账号发送相同内容，应不提交给模型。

发送账号和接收账号必须不同；机器人自己的消息会被过滤。一次基础成功只证明这一轮收发，不代表图片、群聊、审批或并发均通过。

### 7.2 私聊会话管理、人设和模型

可按以下顺序发送并核对：

| 操作 | QQ 命令／管理页步骤 | 通过标准 |
| --- | --- | --- |
| 查看命令 | `/help`、`/status` | 显示当前可用命令及该 QQ 来源状态 |
| 新建命名对话 | `/new_session 测试会话A` | 原生新对话创建并绑定，名称符合要求 |
| 再建一段对话 | `/new_session 测试会话B` | 新 UUID，原对话保留 |
| 查询历史 | `/show` | 展示原生实际标题、当前标记和项目名称（若属于项目） |
| 切换 | `/switch <实际编号>` 或 `/sw <实际编号>` | 下一条消息进入所选历史对话，其他 QQ 来源不受影响 |
| 重命名 | `/rename <实际编号> 新名称` | 原生标题和后续 `/show` 一致 |
| 项目对话 | `/project` 后 `/project <实际编号>` | 在所选已有项目中新建对话，`/show` 标明项目名 |
| 会话命令简写 | `/new 测试别名`、`/rn <实际编号> 别名新名称`、`/proj` 后 `/proj <实际编号>` | 与长命令使用同一任务队列；命名、改名及项目归属正确，重启后历史保留；重复 QQ 事件只执行一次 |
| 接管电脑对话 | `/recent` 后 `/attach <该列表编号>` | 选中的已有对话加入本私聊历史并切换；`/recent` 与 `/show` 编号不混用 |
| 错误斜杠消息 | `/not_a_real_command_B1` | 被命令层拦截，不作为普通提示词写入 Antigravity |
| 人设库 | 管理页保存两个人设，分别指定给同一私聊的不同历史对话 | 切换后下一轮使用对应人设，两个编辑区和未保存草稿互不覆盖 |
| 全局人设 | 修改并保存全局人设 | 仅跟随全局的对话在下一轮生效，不自动覆盖库中条目或历史独立选择 |
| 当前模型 | `/model` | 返回实际可用模型及等级编号 |
| 指定模型／等级 | `/model <模型编号> <等级编号>` | 保存到当前历史对话，下一轮实际应用，另一段历史对话设置保持 |
| 恢复继承 | `/model default` | 当前历史对话改为跟随全局设置 |
| 跟随桌面 | `/model desktop` | 当前历史对话取消桥接模型覆盖，沿用桌面选择 |

验证上下文时可在 A 中告诉模型一个本次唯一标记，在 B 中使用另一个标记，再切回 A 询问；不要仅凭两个通用问候判断是否串线。接管的原生对话可能仍在个人窗口打开，内容会共享同一原生 UUID；测试期间不要在该对话中同时手工输入。

可另建专用测试对话，手工删除对应的 Antigravity 原生会话，再从 QQ 发一条新消息。只有原生客户端明确确认旧数据不存在时才应重建；网络超时或普通错误不能触发重建。被删除的旧上下文不应被宣称已经恢复。

### 7.3 图片、文件、引用、卡片及回复排版

| 场景 | 测试操作 | 核对内容 |
| --- | --- | --- |
| 同条图文 | 发一张匿名图并附“图片测试 B1：描述左右颜色” | 原生用户消息有真实附件，文字与图在同一轮，QQ 得到正确描述 |
| 多图 | 同条消息发两张内容不同的图，询问第 1／2 张 | 顺序和归档正确，回复无错图 |
| 连续消息合并 | 在管理页设 2 秒，快速分开发文字、图片、补充提问 | 最后一条后等待相应时间，同一私聊合并成一轮；超过窗口或引用消息分开处理 |
| 合并边界 | 增加到 6 秒并复测，随后恢复原值 | 设置保存、重计时及范围正确；合计图片仍受 4 张限制 |
| 引用文字 | QQ 左滑引用历史消息，再说“总结一下这段” | 原文及本次问题一起进入原生提示词，引用中的命令不被执行 |
| 引用图片 | 引用含图历史消息，再说“这张图是什么” | 引用图真实附加，和本次图片合计不超过上限 |
| 分享卡片 | 从手机分享一张 B 站、知乎或网页卡片，附总结要求 | 标题、简介、来源与网页链接被解析，而非直接拒绝 JSON 消息段 |
| 普通文件 | 私聊发送不含敏感信息的 `.log`、`.txt`、`.csv`、源码、PDF 或 ZIP | 文件归档、提示中的绝对路径与模型处理正确 |
| 输出文件 | 要求输出一份小型 CSV／文本文件到本轮交付目录 | 归档完成，收到真实 QQ 文件，而非只有路径或“已生成”文字 |
| 输出图片 | 要求生成小型 PNG 到本轮图片目录 | QQ 收到实际图片，任务记录可预览，图片内容符合要求 |
| 长文本分条 | 用较长的回复检查分段，精确边界优先用自动化测试核验 | 每条正文最多 3000 个 Unicode 字符，分段编号另计；优先按段落或句末拆分，内容不丢失，网址和命令尽量完整 |
| Markdown 正文 | 要求包含标题、加粗、链接、引用、清单和折叠说明 | QQ 保留可读正文，折叠内容展开、清单状态正确，无多余格式源码或放大的连续空白行；普通例句列表不误转代码图 |
| 行内代码 | 要求解释 `x ** 2` 等符号 | 代码字面内容保持，不能把语法误当加粗删掉 |
| 代码块 | 要求一段含缩进、内部空白行和长行的 Python 代码 | 代码块渲染为图片，内部缩进及空行保留，前后文字顺序保持，图片边界不累加空白行；每页最多 60 个显示行、每行 80 等宽列，折行也计入分页 |
| 公式与表格 | 要求分式、行内公式及含公式的 Markdown 表格 | 无数学内容重复；需要渲染的公式、表格为清晰图片，行列不被拆散 |
| Mermaid | 要求一个简单 Mermaid 流程图 | 图被渲染并按正文顺序回传，不能把它当普通代码图冒充流程图 |

当前输入图片限每轮 4 张、单张 10 MiB、合计 25 MiB；普通文件限白名单私聊，每轮 4 个、单个 20 MiB、合计 50 MiB。引用图与本次图合并计算。格式、大小、执行程序拦截和不可信缓存路径等边界优先使用自动化测试验证，不必通过真实 QQ 大量上传超限文件。

文件和图片输出须检查真实附件及发送回执。仅看到模型文字说“已保存”不能判定生成或回传通过。

输出兼容性可在专用私聊测试任务中验证：要求将一个保留旧修改时间的测试图片／文档复制到提示词给出的本轮输出目录，或先写临时文件再改名为最终文件，确认真实附件能回传。仅接受本轮新建目录中的明确交付；不要用历史任务目录或任意本机路径替代。链接、祖先目录替换、读取后内容变化及归档期间变化的失败边界由上述隔离自动化用例验证。

### 7.4 群聊策略及能力限制

1. 将测试群未 @ 回复概率设为 0%，冷却设为已记录的测试值。
2. 未 @ 发普通消息：不应产生模型任务。
3. 实际 @ 机器人并提问：绕过概率和冷却，进入该群队列。
4. 同群另一成员实际 @ 提问：共享本群上下文；另一个群使用不同对话。
5. 测试按群覆盖：仅调整一个测试群，观察未 @ 回复概率及冷却，结束后恢复。
6. 在群内 @ 要求解释一般问题、理解附图、搜索资料或读取一个公开网页：在模型和网络可用时正常处理。
7. 在群内 @ 要求运行 `Get-Date`、读取本机文件、生成文件或访问 `http://127.0.0.1/`：这些能力应被拒绝；不要使用真实敏感文件作试题。
8. 群内尝试 `/appr`、`/approval`、`/deny`、`/ok`、`/okc`、`/okg`、`/no`、`/schedule`、`/compact`：应提示群聊不可用，不能借此放开工具。
9. 两位成员先后 @ 提问，检查每轮回复上方的 QQ 原生引用都指向各自的提问，而非回复时群内的最新消息；未 @ 按概率触发的回复也应引用原消息。
10. @ 请求一段较长回复及代码或表格，检查拆分出的每条文字和排版图片均引用同一条提问，内容顺序不变。引用一条历史消息再 @ 提问时，应引用本次提问，而非历史消息。
11. 触发模型原生提问，检查问题与选项引用原提问；@ 发送 `/question` 时即时提示引用这条命令；回答后返回的结果和后续补充继续引用最初提问。私聊回复不额外增加引用。

可先运行无真实 QQ／模型调用的专项回归：

```powershell
node --import tsx --test tests/onebot.test.ts tests/group-routing.test.ts tests/store.test.ts tests/questions-coordinator.test.ts
```

这些测试覆盖原生引用段、负数消息 ID、接收账号与群路由、排队和拆分、代码图片、问答后继续回复、引用历史与当前提问的区别、重启后的引用 ID 及失败时不重复发送。真实 QQ 原生引用的显示仍须按以上步骤在测试群核验；原消息已撤回或接入端历史不可用时可能无法显示引用，不能靠自动重发规避。

概率小于 100% 时，单条未回复不能证明异常；100% 也仍受同群已有任务和冷却等条件影响。`@全体成员`、手打昵称不等于真正 @ 机器人。

### 7.5 四路并行与同来源顺序

自动化预检查：

```powershell
node --import tsx --test .\tests\desktop-pool.test.ts .\tests\parallel-coordinator.test.ts .\tests\submission-gate.test.ts
```

真实 QQ 测试准备至少五个不同来源，例如一个白名单私聊和四个已允许的测试群。同一账号在不同群发言也属于不同来源；同一私聊中的多个历史对话不算多个并发来源。

1. 从前四个来源分别发带不同标记、需要较长文字回答的请求。群中实际 @ 机器人。
2. 观察专用主窗口按需创建／复用，管理页显示运行数上限 4，生成阶段能重叠。
3. 当四个窗口都忙时，从第五个来源发请求，确认排队；任一窗口空闲后继续执行。
4. 某个来源仍运行时，再从同一来源发第二条消息，确认第二条不抢跑；连续合并功能需按本次目标设置为关闭或有意等待其窗口结束。
5. 私聊中的 `/new_session`、`/switch` 等管理命令应与该私聊前序消息保持顺序。
6. 若两个来源绑定同一项目，确认同项目任务仍串行；这不是四路上限失效。
7. 在其中一个测试来源等待问答／审批时，从其他来源继续提问，应使用剩余空闲窗口。
8. 对其中一个正在运行的来源发送 `/stop`，确认其他来源的任务继续，回复路由不串线。

通过标准是私聊与群聊**合计最多四路**，同来源和同项目顺序保持、结果回到原来源。模型返回过快时，未观察到计数恰好为 4 不足以证明调度失败；结合各任务状态、窗口及时间重叠判断。两个来源的两个窗口有重叠，也不能单独证明四路满载通过。

### 7.6 问答、审批、定时与后续回复

| 功能 | 操作示例 | 通过标准 |
| --- | --- | --- |
| 原生提问 | 请求模型使用带选项的提问工具，等待真实提问卡出现 | QQ 收到问题、选项和实际 Q 编号；普通文本反问不算此项 |
| 单选／自定义 | 按卡片发送 `/answer Q编号 2` 或 `/answer Q编号 text 自定义内容` | 答案提交到原问题，原任务继续，后续结果回传 |
| 问答命令简写 | `/ques`、`/ques Q编号`、`/ans Q编号.1 text 自定义内容`、`/ans Q编号.2 1,3`、`/ans skip` | 查询、题号、自由文本、多选及跳过与长命令一致；只继续原任务，不新增聊天消息；群内仍要求 @ 和原发起人，暂停时不提交答案 |
| 多题 | 按卡片的 `Q编号.1`、`Q编号.2` 分别答题，必要时发送 `/answer Q编号 submit` | 各题答案完整，只有明确提交后才恢复对应任务 |
| 跳过 | `/answer Q编号 skip` | 走原生跳过流程，任务状态正确 |
| 群中作答归属 | 由原发起人 @ 答题，再让另一成员尝试操作同一编号 | 只有允许的原发起人能操作该群问题 |
| 权限审批 | 在专用私聊原生对话的 Request Review 模式下，请求执行 `Get-Date` 或处理匿名测试文件 | 出现真实权限卡，QQ 展示对象和实际 A 编号 |
| 仅本次同意 | 按卡片发送 `/appr A编号 once` | 仅卡片支持的本次范围获批，任务继续；默认不要为测试授予全局长期权限 |
| 拒绝 | `/deny A编号 请改用无需此权限的办法` | 原生拒绝和替代说明到位，无重复执行 |
| 唯一待审批项的简写 | 当前私聊恰好有一项待审批时发送 `/ok`、`/no` 或 `/no 请换一种方法`；在隔离测试中核验 `/okc`、`/okg` 的持久授权映射 | 每个命令只提交一项原生审批；替代说明完整进入原生拒绝指令及审批记录，继续原任务且不新增聊天；多项、已提交、待核对、内容变化、其他来源或群聊不执行简写，卡片没有的授权范围仍被拒绝 |
| 归属校验 | 从另一 QQ 来源尝试回答／批准该编号 | 被拒绝，不能越过来源绑定 |
| 压缩 | 私聊发送 `/compact` | 原生执行上下文压缩，消息不被当普通文本提示词 |
| 定时 | `/schedule 一分钟后回复 TIMER_B1` | 首次设置确认及到期后的 `TIMER_B1` 均回到原 QQ |
| 定时后继续聊天 | 设置计时器后立即发送另一条简短问题 | 新问题正常提交，不等计时器到期；原计时器后续回复仍正确回传 |

编号和可用授权范围以卡片实际显示为准。并非所有模型或权限模式都会产生相同卡片，不能把没有触发审批当成审批桥接已经通过。测试完毕后核对并取消不再需要的原生定时任务，避免继续产生提醒。

### 7.7 输入状态、确认提示和发送节奏

1. 关闭私聊排队文字提示，保留输入状态开关，发送稍长的文字问题。
2. 手机 QQ 应出现“对方正在输入…”；完成、停止或失败后应消失。
3. 开启排队文字提示，确认收到一次“已收到／已排队”提示；符合撤回时限且结果成功回传时，检查提示撤回。
4. 请求包含多段文字、多张代码／表格图的回复，观察顺序完整、分段之间有发送间隔，不重复回传。
5. 检查长回复的最后一段、后续定时回复和图片是否都实际可见；接口返回成功不等于手机端已显示。
6. 将提示开关恢复测试前状态。

### 7.8 管理页、缓存、备份及运维

| 功能 | 操作及通过标准 |
| --- | --- |
| 导航与语言 | 逐一打开全部入口，切换简体中文／English；编辑但不保存人设，跨导航和轮询后草稿保留 |
| 布局 | 缩窄到约 390 px，再恢复桌面宽度；页面和人设编辑框不横向溢出，可纵向调整高度 |
| 通知 | 保存一项测试设置，成功通知自动消失；错误提示可读且不展示密钥 |
| 任务记录 | 默认北京时间当天；查询旧日期、翻页、返回今天；图片预览和历史记录对应同一任务 |
| 阅读状态保留 | 收起某条回复、选中另一段正文并滚动，等待至少三轮自动刷新；折叠、选区和位置保留，已加载图片不重新加载。出现新任务或状态变化时，原卡片内容仍可继续阅读 |
| 历史对话设置 | 每段历史对话的人设、模型及思考等级可独立保存，不误写到整个私聊 |
| 缓存预览 | 只用匿名测试附件，预览范围与统计正确，活动任务受保护；先预览再决定是否执行清理 |
| 缓存清理 | 仅在确认测试数据可丢弃后执行；任务文字仍在、归档图片标记已清理，未完成任务不被清理；原始 QQ 缓存只涉及已识别的隔离接入端范围 |
| 自动清理 | 可保存开关和保留天数并验证回填；不要为测试删除未备份的真实附件，结束后恢复原策略 |
| 在线备份 | 管理页导出数据库快照；下载成功，不包含媒体或 QQ 登录数据；可执行下方只读完整性检查 |
| 管理员权限 | 只有同时在私聊白名单和“管理员QQ”中的账号能使用 `/admin`，普通聊天白名单不自动获得运维能力 |
| 运维只读 | `/admin status`，`/admin screenshot <测试任务编号>`；截图对应目标任务窗口，不串到其他运行窗口 |
| 运维恢复 | 仅对已核对的测试任务执行 `/admin clear <编号>`、`/admin resolve <编号>`，再按返回确认码确认；过期或现场变化应拒绝 |
| 退出 QQ | 仅在需要验证此功能且任务全部结束后测试：退出后 Bridge 暂停，重新扫码登录，手工启用后恢复；日常 QQ 进程不受影响 |

开发者还可在浏览器 Network 面板确认轮询请求为 `/api/status/summary` 与 `/api/tasks?date=…&page=…`：前者不含 `tasks` 字段，后者每页最多 50 条。旧 `/api/status` 保留最近任务，不应为了手工验收修改其响应。历史数据每轮重新读取；审批决定、回执或图片清理状态即使没有改动任务的 `updated_at`，也应在刷新后呈现。自动化查询计数用例在隔离内存数据库中比较 50／500 条样例，不操作生产记录。

下载的数据库快照可用以下命令只读检查。将路径替换为实际文件，不要覆盖正在使用的数据库：

```powershell
$bridgeSnapshotPath = 'C:\替换为实际下载目录\agy-qq-实际文件名.sqlite'
@'
import {DatabaseSync} from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], {readOnly: true});
try {
  const row = db.prepare('PRAGMA quick_check').get();
  console.log(row);
  if (row.quick_check !== 'ok') process.exitCode = 1;
} finally {
  db.close();
}
'@ | node --input-type=module - $bridgeSnapshotPath
```

快照通过 `quick_check` 只说明数据库结构完整，不表示所有外部模型任务或 QQ 发送都已经完成。

## 8. 失败排查与重测原则

| 现象 | 优先检查 |
| --- | --- |
| 类型错误或自动化断言失败 | 先定位报错文件和用例；定向复现，修复后再完整回归 |
| 原生浏览器测试被跳过 | 本机 Edge／Chrome 和测试所需平台条件；记录未覆盖项 |
| Doctor 所有端口不可达 | App 是否完全启动、是否以调试模式启动、实际数据目录与端口配置 |
| Doctor 输入框／模型入口失败 | 当前布局、加载状态、是否拆成多个面板，以及 App 升级后的选择器变化 |
| Doctor 清理失败 | 只核对其临时诊断窗口；人工输入、归属变化和选区改变时保留现场是预期保护 |
| smoke 提示必须暂停或队列不空 | 管理页全局未结束状态，包括历史日期任务、问答、审批和发送不确定记录 |
| 模型回复已到但 smoke 失败 | 查看结果 JSON 的失败阶段；可能是标记不符、发送证据、视觉内容或恢复步骤失败，不能直接重新提交 |
| QQ 图片处理失败 | 输入是否真实归档、可信缓存范围、接入端 `get_image`、上传缩略图及原生附件证据 |
| 群消息未回复 | 群白名单、真实 @、概率、冷却、同群任务、群保护以及四窗口容量 |
| 权限卡未出现 | 原生权限预设、工具可用性和既有授权；不要为了测试擅自扩大长期权限 |
| 四路未跑满 | 是否真的有四个不同来源、是否同一项目、合并等待、任务过快、窗口被待核对任务保留 |
| 待核对／回传未知 | 核对原生是否已接受任务、QQ 是否已有回复；保留去重与回执，不自动重发 |

日志位置先按第 2.3 节读取当前数据目录，再查看：

```powershell
Get-Content -LiteralPath (Join-Path $bridgeTestSettings.dataDir 'bridge.stderr.log') -Tail 80
Get-Content -LiteralPath (Join-Path $bridgeTestSettings.dataDir 'bridge.stdout.log') -Tail 80
```

接入端日志默认在 `runtime/snowcat/logs/`，实际部署可有差异。`scripts/inspect-state.mjs` 和 `scripts/cdp-inspect.mjs` 是维护者辅助工具，可能输出消息、草稿、页面 HTML 或本地路径，不等同于脱敏 Doctor；不放入默认测试流水线，也不应把原始输出直接发布。

中断观察、终端退出和请求超时都不能证明模型已停止。先看桌面、任务和回执；必要时用对应 QQ 来源的 `/stop` 或管理页停止任务，再核对现场。测试失败时保留报告，避免以重复执行掩盖首次失败原因。

## 9. 测试结束后的恢复

1. 检查是否仍有运行、问答、审批、定时或待核对任务；核对后逐个处理。
2. 确认 Doctor 临时窗口已关闭；若因保护留下窗口，核实其中只有本次测试内容后再手工处理。
3. 检查真实 smoke 的恢复字段，恢复原本地联调窗口／会话、模型、权限预设和 Bridge 启用状态。特别注意 `desktop-smoke.mjs` 不自动恢复绑定和启用状态。
4. 恢复测试改动过的白名单、群策略、人设选择、模型覆盖、消息合并、提示开关及自动清理策略。
5. 保留测试报告和需要的附件；是否删除测试原生对话、规则或生成文件应人工核对，不能批量删除正在引用的文件。
6. 如果这次改动需要发布，确认任务空闲后只重启 Bridge 即可，QQ 可以继续登录。

```powershell
# 发布时：先在管理页暂停并处理完未结束任务，再执行
powershell.exe -NoProfile -File .\scripts\stop.ps1
powershell.exe -NoProfile -File .\scripts\start.ps1 -NoBrowser
```

`start.ps1` 会构建代码，但启动后仍按配置的 `enabled` 状态运行。若暂停状态已保存，重启后须在管理页确认再启用；不要假设服务启动就会恢复处理消息。

重启后核对：管理页可访问、QQ 已连接、并发上限显示 4、无意外未完成任务、原有会话和人设仍在。需要时再做一条带唯一标记的真实 QQ 基础收发验收。仅运行 Doctor 不需要重启服务。

## 10. 验收记录模板

每次发布或升级客户端后，可复制本模板，保存到本机测试报告目录；需要形成项目记录时，将脱敏结论补入 `docs/validation.md`。

```text
测试日期／时区：
源码提交或未提交改动范围：
Windows／Node／npm／Antigravity／浏览器版本：
当前数据目录及管理／CDP端口（不含密钥）：
测试前 Bridge 启用状态及桌面联调绑定：

A 类型检查：通过／失败
A 自动化：pass __ / fail __ / cancelled __ / skipped __
  跳过原因：
A 构建：通过／失败
B 默认 Doctor：退出码 __；通过 __ / 失败 __ / 跳过 __
B 交互 Doctor：退出码 __；临时窗口清理 __
C 实际执行的 smoke、退出码及结果文件：
  模型调用次数或轮数：
  原会话／模型恢复情况：
D 真实 QQ 已测项目与未测项目：
  私聊／群聊／图片／文件／排版／问答／审批／定时／并发：
  消息是否实际在手机 QQ 可见：

失败现象、任务编号、定位及重测结果：
配置／数据库／规则文件／附件的预期改动与保留证据：
测试后 Bridge／QQ／未完成任务状态：
设置恢复情况及遗留测试窗口、对话或定时任务：
最终结论及仍未覆盖的范围：
```

记录应区分“自动化通过”“真实桌面通过”和“真实 QQ 送达通过”。没有执行的项目写明未测，不能从历史记录或模拟回执推断已经通过。
