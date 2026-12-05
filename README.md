# Antigravity ↔ QQ

将普通 QQ 账号的私聊和群聊消息转发到 **Antigravity 桌面 App**，由桌面中的模型生成回复，再通过原 QQ 账号发送回去。

桥接通过 CDP 操作 Antigravity 的实际聊天面板，沿用桌面账号、模型、项目和上下文。

> [!CAUTION]
>
> 项目基于CDP控制桌面会话，不是传统意义上的反代，虽然目前没见过有因为用CDP导致封号的，本人用了一段时间也没出现什么问题，但是仍可能有一定风险，请注意。

> [!NOTE]
>
> 如果只是想像dsh那样在群里养鱼，此项目目前并不合适，因为目前群聊只做了回复功能，没做记忆之类的，可以看一下 [qq-bot-hakimi](https://github.com/hlulu123/qq-bot-hakimi) 这个项目。

## 工作流程

```mermaid
flowchart LR
    Q[QQ 私聊或群聊] --> A[QQ 接入端 / OneBot11]
    A --> B[本机桥接服务]
    B --> C[访问检查 / 群策略 / 持久化队列]
    C --> D[桌面适配器 / CDP]
    D --> E[对应的 Antigravity 对话]
    E --> D
    D --> B
    B --> A
    A --> Q
```

## 主要功能

- 私聊、群聊分别绑定独立对话；私聊支持创建、切换、改名、项目对话，以及接续电脑端已有对话。
- 不同 QQ 私聊与群聊合计最多 **四路并行**。
- 支持文字、图片、图文、多图、分享卡片和左滑引用；私聊还可接收文件、回传生成图片和结果文件。
- 公式、代码、表格及 Mermaid 等自动排版为适合 QQ 阅读的文字或图片，长回复分段发送。
- 全局人设、人设库，以及私聊每个历史对话独立的人设、模型和思考等级。
- 模型提问与权限审批可在 QQ 中处理；私聊默认开启原生输入状态。
- Web管理页，提供访问设置、查询任务、图片缓存清理等功能。

消息路径：QQ → OneBot11 接入端 → Bridge 队列与访问检查 → CDP → Antigravity 对话 → 原 QQ 聊天。

## 环境与范围

- Windows 桌面环境，Antigravity App 已安装、登录且可正常回复，并通过项目脚本以调试端口启动。
- 已适配 Antigravity App **2.38.0**。
- Bridge 需要 **Node.js 24+**、npm 和 PowerShell 5.1／7 。
- QQ 接入端需支持 **OneBot11 反向 WebSocket**。当前推荐固定兼容版本的 SnowCat；日常 QQ 可以同时运行。
- Mermaid 绘图使用 Edge 或 Chrome。
- 无需另装数据库服务、Docker、Python 或浏览器扩展。

群聊固定只开放聊天、理解 QQ 图片和联网搜索，禁止本机文件、命令、审批放行、下载、MCP、定时任务和模型生成文件。语音、视频暂不支持。完整限制见 [消息与文件](docs/messages-and-files.md) 。

软件下载入口：

- [Node.js 官方下载](https://nodejs.org/en/download)：选择 Windows 安装包，安装时保留 npm 和 PATH 选项。
- [Antigravity 官方下载](https://antigravity.google/download)：选择 **Antigravity App** 对应的 Windows 版本，不是 CLI 或 IDE 插件。
- [PowerShell 官方安装说明](https://learn.microsoft.com/en-us/powershell/scripting/install/install-powershell-on-windows?view=powershell-7.6)：已有 Windows PowerShell 5.1 时，不必额外安装 PowerShell 7。
- [SnowCatQQ 项目](https://github.com/DandanLLab/SnowCatQQ)：社区 QQ 接入端。
- [QQ 官网](https://im.qq.com/index/#/windows)：QQ下载，如果官网只能下载新版本可用 [官方9.9.37下载链接](https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.37/release/a2ca1b61/QQ_9.9.37_261103_x64_01.exe?sign=624a0e24177cf330dd14aca2136cbc70&t=1796278790) 下载。

## 快速安装运行

在项目根目录打开 PowerShell，运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1
```

QQ下载大概率会返回403，建议下载QQ安装的exe文件后使用以下命令进行安装：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1 -QQInstaller 'D:\Downloads\QQ_9.9.37_261103_x64_01.exe' ##-QQInstaller后面换成你下载的QQ安装文件的实际路径
```

安装器部署固定兼容的 SnowCat／QQ、配置 OneBot11，默认安装 Bridge 依赖并启动到扫码阶段。国内网络连接Github下载SnowCat(大约50MB)会比较慢，建议科学上网。

**失败可直接重复运行，不会重复下载安装包**。



弹出web页面后用以下命令启动Antigravity App：
```
powershell.exe -NoProfile -File .\scripts\start-antigravity.ps1
```

默认程序位置为：

```text
%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe
```

可自定义安装位置，例如：

```powershell
powershell.exe -NoProfile -File .\scripts\start-antigravity.ps1 -Executable 'D:\Apps\Antigravity\Antigravity.exe'
```

示例路径须换成实际文件路径。

打开后扫码登录接收 QQ、保存访问白名单，再启用桥接即可。

完整步骤：[安装与首次配置](docs/installation.md) · [SnowCat 一键安装与修复](docs/snowcat-one-click-installation.md) 。

## 日常运行

在已完成部署的项目根目录执行。如果 Antigravity 尚未以调试模式启动，先保存工作并完全退出 App，再运行：

```powershell
powershell.exe -NoProfile -File .\scripts\start-antigravity.ps1
```

启动后保持打开即可。然后启动 Bridge 和隔离 QQ：

```powershell
powershell.exe -NoProfile -File .\scripts\start-all.ps1
```

管理页默认地址为 `http://127.0.0.1:18300/`，可直接输入浏览器打开，也可用命令打开：

```powershell
powershell.exe -NoProfile -File .\scripts\open-dashboard.ps1
```

保存私聊／群白名单后启用桥接。



停止 Bridge 与本机隔离 QQ（不会关闭 Antigravity）：

```powershell
powershell.exe -NoProfile -File .\scripts\stop-all.ps1
```

停止前建议暂停并等待活动任务结束。单独启停、端口和目录配置见 [运行维护](docs/operations.md)；首次连接失败见 [故障排查](docs/troubleshooting.md)。

## 文档导航

| 需要做什么 | 文档 |
| --- | --- |
| 安装环境、连接 QQ／Antigravity、首次收发验收 | [安装与首次配置](docs/installation.md) |
| 安装或修复配套 SnowCat | [一键安装与修复](docs/snowcat-one-click-installation.md) |
| 使用管理页、设置模型／人设／群策略 | [管理页与日常使用](docs/usage.md) |
| 查询命令、切换会话、回答提问、处理审批、QQ 运维 | [QQ 命令手册](docs/qq-commands.md) |
| 查看消息支持范围、排版规则、图片和普通文件通道 | [消息、图片与文件](docs/messages-and-files.md) |
| 日常启停、修改端口或可信缓存目录 | [启动、停止与运行配置](docs/operations.md) |
| 查找数据位置、清理图片、导出及恢复数据库 | [数据、缓存与备份](docs/data-and-backup.md) |
| 排查扫码、调试连接、任务等待和回传错误 | [故障排查](docs/troubleshooting.md) |
| 执行完整回归、Doctor、桌面和 QQ 验收 | [项目测试流程](docs/testing.md) |

## 常用测试命令

已安装依赖后，从项目根目录执行：

```powershell
npm.cmd run check
npm.cmd test
npm.cmd run build
```

三项分别执行类型检查、本地自动化测试和生产构建，不要求登录 QQ。首次手动准备依赖用 `npm.cmd ci`；测试层级、独立回归命令、Doctor 参数等完整测试流程见 [完整测试流程](docs/testing.md)。

## 目录结构

```text
agy_to_qq/
├─ src/
│  ├─ main.ts              # 启动与退出
│  ├─ config.ts            # 配置、默认值与校验
│  ├─ runtime-config.ts    # 端口、QQ 数据目录和可信缓存目录的集中解析
│  ├─ onebot.ts            # QQ 协议、提及检测和发送回执
│  ├─ qq-login.ts          # SnowCat 退出登录与扫码就绪核验
│  ├─ qq-refresh.ts        # 待扫码状态检查、新二维码验证与安全错误提示
│  ├─ coordinator.ts       # 访问检查、群策略、队列、人设与回传
│  ├─ media.ts             # 可信图片缓存、格式/大小校验、任务归档和生成图片采集
│  ├─ files.ts             # 私聊普通文件接收、生成文件校验及归档
│  ├─ media-cleanup.ts     # 已知任务归档扫描、安全清理与图片读取锁
│  ├─ qq-media-cleanup.ts  # 隔离 QQ 原始图片缓存扫描、文件验证与保护
│  ├─ media-maintenance.ts # 保留策略、预览计划、自动调度与两类缓存清理
│  ├─ desktop.ts           # CDP、独立会话新建/切换与回复观察
│  ├─ desktop-pool.ts      # 四路专用主窗口池与工作窗口身份记录
│  ├─ doctor.ts            # 只读/临时窗口自检、参数及报告
│  ├─ doctor-dom.ts        # 诊断数据脱敏与临时草稿保护
│  ├─ desktop-dom.ts       # Antigravity 页面识别和操作
│  ├─ desktop-attachments.ts # 真实图片输入控件、附件归属与提交前校验
│  ├─ desktop-model-dom.ts # 实际模型菜单与思考等级的识别和选择
│  ├─ store.ts             # SQLite 任务、会话、人设库和去重记录
│  ├─ personas.ts          # 无副作用的人设文本、名称和 ID 校验
│  ├─ server.ts            # 本地管理 HTTP API
│  ├─ dashboard-assets.ts  # 管理页静态资源清单及版本快照
│  └─ types.ts             # 共享类型
├─ public/
│  ├─ index.html           # 管理页结构
│  ├─ css/dashboard.css    # 样式与响应式布局
│  └─ js/
│     ├─ app.js            # 页面入口、共享状态与统一轮询
│     ├─ core/             # API、DOM、通知
│     ├─ i18n/             # 中英文词条与翻译
│     └─ features/         # 各功能模块及其编辑状态
├─ scripts/                # 启停、安装、清理、自检和人工联调脚本
│  ├─ install-snowcat.ps1  # SnowCat 一键安装与修复入口
│  ├─ clean-for-redeploy.ps1 # 预览并清理部署数据
│  └─ snowcat/             # 安装器源码、模板及锁文件
├─ tests/                  # 自动化测试
├─ docs/
│  ├─ installation.md      # 安装与首次配置
│  ├─ usage.md             # 管理页与日常使用
│  ├─ qq-commands.md       # QQ 命令、问答、审批及运维
│  ├─ messages-and-files.md # 消息排版、图片与文件通道
│  ├─ operations.md        # 启停及集中配置
│  ├─ data-and-backup.md   # 数据、缓存与快照
│  ├─ troubleshooting.md   # 故障排查
│  ├─ development.md       # 开发与项目结构（本文）
│  ├─ snowcat-one-click-installation.md # SnowCat 一键安装与修复
│  ├─ snowcat-installation.md # SnowCat 详细手动安装
│  ├─ testing.md           # 完整测试流程、命令与验收标准
├─ data/                   # 配置/记录，运行时生成，不随源码发布
├─ dist/                   # TypeScript 编译产物
├─ package.json
├─ package-lock.json
└─ THIRD_PARTY_NOTICES.md
```

## 来源与数据

桌面 CDP 方案参考 [LazyGravity](https://github.com/tokyoweb3/LazyGravity)，相关 MIT 归属见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

迁移与备份见 [数据、缓存与备份](docs/data-and-backup.md)。

## 其他

有任何问题或者优化建议可以提issue，项目目前还比较简陋，后续会逐渐优化(大概)😋
