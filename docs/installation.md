# 安装与首次配置

[返回项目首页](../README.md)

从纯源码开始安装 Bridge、连接 QQ 接入端，并完成 Antigravity 调试连接和首轮收发验收。已部署环境的日常启停见 [启动、停止与运行配置](operations.md)。

本文命令均从项目根目录执行，而不是从 `docs/` 目录执行。示例安装路径请替换为实际路径。

## 本页目录

- [软件环境与账号准备](#软件环境与账号准备)
- [推荐安装顺序](#推荐安装顺序)
- [手动安装桥接程序](#手动安装桥接程序)
- [安装和连接 QQ 接入端](#安装和连接-qq-接入端)
- [配置 Antigravity 桌面连接](#配置-antigravity-桌面连接)
- [首次配置与验收](#首次配置与验收)

## 软件环境与账号准备

### 必需软件

| 软件或条件 | 要求 | 已验证环境 / 用途 |
| --- | --- | --- |
| Windows 桌面环境 | Windows | Windows 11；macOS/Linux暂未适配 |
| Node.js | **24 或更高版本**，建议优先使用已验证的 24.x 系列 | `v24.18.0`；运行桥接，提供内置 `node:sqlite` |
| npm | 随 Node.js 安装，终端能找到 `npm.cmd` | `11.16.0`；安装依赖及构建 |
| PowerShell | Windows PowerShell 5.1 或 PowerShell 7 | 已验证 5.1 和 7.6 |
| Antigravity App | 已安装、已登录，能够在桌面正常得到模型回复 | 已更新 2.38.0，须以本地调试端口启动 |
| QQ 接入端 | 能登录普通 QQ，并支持 **OneBot11 反向 WebSocket** | SnowCatQQ，QQ 核心 `9.9.37-54395` |
| 浏览器 | 可访问本机 HTTP 管理页 | 无需浏览器扩展 |
| Mermaid 绘图 | Microsoft Edge 或 Google Chrome | 首次绘图时启动独立无头浏览器，连续绘图复用进程，空闲 3 分钟后自动关闭 |

不需要另装 SQLite 数据库服务、MySQL、Redis、Python、Java 或 Docker。

软件下载入口：

- [Node.js 官方下载](https://nodejs.org/en/download)：选择 Windows 安装包，安装时保留 npm 和 PATH 选项。
- [Antigravity 官方下载](https://antigravity.google/download)：选择 **Antigravity App** 对应的 Windows 版本，不是 CLI 或 IDE 插件。
- [PowerShell 官方安装说明](https://learn.microsoft.com/en-us/powershell/scripting/install/install-powershell-on-windows?view=powershell-7.6)：已有 Windows PowerShell 5.1 时，不必额外安装 PowerShell 7。
- [SnowCatQQ 项目](https://github.com/DandanLLab/SnowCatQQ)：社区 QQ 接入端。

## 推荐安装顺序

首次部署推荐先阅读 [SnowCat 一键安装与修复](snowcat-one-click-installation.md)。在可写的项目源码目录中执行(示例安装路径请替换为实际路径)：

```powershell
Set-Location -LiteralPath 'E:\xxx\agy_to_qq'
或：
cd 'E:\xxx\agy_to_qq'
```

然后：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1
```

安装器在 Windows x64 上部署固定兼容版本，默认还会安装 Bridge 依赖、构建并启动服务。它不会替你登录 Antigravity、扫码登录 QQ、填写访问白名单或启用桥接。也可以按下文手动部署 Bridge，再连接 QQ 接入端。

建议按以下顺序完成首次配置：

1. 准备 Antigravity App 和项目源码，确认桌面模型可正常回复。
2. 运行 SnowCat 安装器，或完成本页的手动安装与 OneBot11 配置。
3. 保存并完全退出 Antigravity，再通过调试启动脚本打开。
4. 在管理页扫码登录接收账号，保存私聊／群白名单及调试地址。
5. 启用桥接，按本页末尾步骤验证首条消息、续聊和隔离。

一键安装的参数、下载失败、重复安装、修复及源码清理详见专门教程，不必重复手工布置其运行目录。

## 手动安装桥接程序

### 第 1 步：安装基础软件并验证命令

先按本页“软件环境与账号准备”的官方下载入口安装 Node.js 和 Antigravity App。安装 Node.js 后重新打开 PowerShell，执行：

```powershell
node --version
```

`node --version` 应为 24 或更高；如果提示找不到命令，先检查 Node.js 的 PATH 设置，不要继续执行安装步骤。

### 第 2 步：准备项目源码

把项目源码放到一个可写目录，例如 `E:\xxx\agy_to_qq`，进入该目录：

```powershell
Set-Location -LiteralPath 'E:\xxx\agy_to_qq'
```

或：

```powershell
cd 'E:\xxx\agy_to_qq'
```

后文命令均从项目根目录执行。

### 第 3 步：安装依赖、检查并构建

依次执行：

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd run build
```

- `npm.cmd ci` 按 `package-lock.json` 安装依赖，适合首次部署和可重复安装。
- `check` 执行 TypeScript 类型检查。
- `build` 生成 `dist/`。
- 使用 `npm.cmd` 可避免 PowerShell 把命令解析为被执行策略拦截的 `npm.ps1`。
- 不要使用 `--omit=dev`；`start.ps1` 在启动新桥接进程前还会重新构建。

### 第 4 步：首次启动桥接

```powershell
powershell.exe -NoProfile -File .\scripts\start.ps1
```

第一次启动会创建 `data/config.json` 和 `data/bridge.sqlite`，生成随机本地访问密钥，并打开管理页面。初始状态为暂停，私聊和群白名单均为空。

此时“QQ 未连接”是正常的，还需要完成接下来的 QQ 接入与 Antigravity 调试连接步骤。

## 安装和连接 QQ 接入端

从纯源码安装 SnowCat，可按 [SnowCatQQ 详细安装与连接教程](snowcat-installation.md) 操作，包含版本选择、QQ 解包、运行文件布置、依赖安装、扫码、OneBot11 配置和故障排查。

推荐使用 [SnowCat 一键安装与修复](snowcat-one-click-installation.md)：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1
```

脚本自动部署固定兼容版本、配置 OneBot11 并启动到扫码阶段。腾讯 CDN 下载受限时，加 `-QQInstaller 'D:\Downloads\QQ安装包.exe'`，或用 `-QQDirectory 'E:\QQNT'` 复制已有兼容程序。`-NoStart` 仅部署，`-CheckOnly` 只读检查。

1. 独立安装一个与当前 QQ 核心兼容、支持 OneBot11 的接入端，并启动它。若使用 SnowCat，可参考上方社区项目。
2. 在接入端自己的窗口或 WebUI 完成 QQ 登录，使用接收消息的账号。
3. 确认 Bridge 已通过安装器或手动步骤启动，`data/config.json` 已生成。
4. 用文本编辑器查看 `data/config.json` 中的 **`onebotToken`**，填入接入端的 Token / access token 字段。不要填 `adminToken`。
5. 在接入端新增并启用以下连接，再保存配置或按该接入端要求重载。

| 连接设置 | 填写内容 |
| --- | --- |
| 协议版本 | **OneBot11 / v11**，不是 OneBot12、Milky 或 MCP |
| 连接类型 | 反向 WebSocket / WebSocket 客户端 |
| 地址 | `ws://127.0.0.1:18301/onebot` |
| 角色 | Universal，兼具消息事件和 API 调用能力 |
| 消息上报格式 | `array` |
| Token | 桥接 `data/config.json` 的 `onebotToken` |
| 自身消息上报 | 关闭 |
| 离线 / 历史消息上报 | 接入端提供该选项时关闭 |
| 重连间隔 | 可设 5 秒 |
| 心跳间隔 | 可设 30 秒 |

6. 在桥接管理页等待“QQ 已连接”。如果已经扫码却仍未连接，优先检查 **v11、反向连接方向、地址和 token**。
7. 继续完成 Antigravity 调试连接、白名单及启用设置。

**通用协议端要在它自己的界面扫码和退出登录。** 当前管理页面的二维码图片接口读取 `runtime/snowcat/data/cache/qrcode.png`；使用外部协议端时，其启停也由你自行管理，`stop-all.ps1` 不会停止任意外部程序。

## 配置 Antigravity 桌面连接

### 第 1 步：带调试端口启动

先保存工作并完全退出 Antigravity。然后在项目根目录执行：

```powershell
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



脚本使用 `--remote-debugging-address=127.0.0.1` 启动 App，调试端口默认读取配置中 `endpoints` 的第一个地址（首次默认 `9222`），不会强制结束已经运行的应用。`-Port` 可覆盖本次启动端口；若该端口尚未出现在 `endpoints` 中，会提示先在管理页加入对应本机地址，不会自动改写配置。若窗口没有自动显示，从任务栏打开它。

默认同时加入以下后台稳定性参数，减少聊天窗口隐藏、最小化或被遮挡时，页面计时器降频与渲染进程降优先级对桥接交互的影响：

```text
--disable-background-timer-throttling
--disable-renderer-backgrounding
```

这两个参数会提高 App 在后台的活跃度，可能增加 CPU 使用和耗电。需要使用 App 原本的后台节流行为时，先完全退出 Antigravity，再执行：

```powershell
powershell.exe -NoProfile -File .\scripts\start-antigravity.ps1 -UseDefaultBackgroundThrottling
```

该选项只取消启动脚本追加的两个参数，不修改 App 内部设置。

计时器参数可参阅 [Chromium 源码](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/public/common/content_switches.cc)，进程优先级参数可参阅 [Electron 文档](https://www.electronjs.org/docs/latest/api/command-line-switches#--disable-renderer-backgrounding)。

### 第 2 步：自动确定窗口，或按需手动选择

在管理页“桌面与桥接”功能处选择窗口。

默认无需点击“选择当前窗口”。配置好本机 CDP 地址和访问白名单即可启用 QQ 桥接。当前默认使用最多四个桥接专用的独立主窗口；桥接从已配置的 CDP 地址发现支持的 Antigravity，按需通过原生“新建窗口”创建工作窗口，并核对窗口身份。找不到支持窗口、无法明确核对目标或工作窗口不可用时会提示处理。

原来选择的窗口被删除不存在，或解决多窗口歧义时，再手动选择：

1. 在 Antigravity 打开一个已有聊天。全新账号没有聊天时，先手动发送一个简单问题并等回复结束。
2. 保持桌面空闲，清空未发送草稿和附件，处理所有待确认提示。
3. 在管理页导航中打开“桌面与桥接”，点击“扫描桌面窗口”。
4. 选择正确的 Antigravity 窗口，点击“选择当前窗口”。

Antigravity 重启后窗口 ID 通常会变化：自动模式会重新发现，旧手动选择则需要更新或解除。已保存的 QQ 会话 UUID 映射保存在 SQLite 中，不会因重选或解除窗口而清空。正常续聊仍使用原对话；若原对话已被删除，下一条 QQ 消息会重建。

## 首次配置与验收

### 设置访问范围

在管理页“访问与连接”中填写并保存：

- **私聊与控制者 QQ 白名单**：填写允许私聊的 QQ 号，多个号码用逗号分隔。
- **允许的群号**：只填群号，多个号码用逗号分隔。留空表示不处理任何群消息。
- **Antigravity 调试地址**：通常保持 `http://127.0.0.1:9222`；自定义端口时添加对应本机地址。

点击“保存访问设置”。确认私聊白名单或群白名单至少有一项，并配置了有效的本机 CDP 地址，再点击“启用桥接”。

### 验证 QQ，并按需进行本地联调（没啥用，可以跳过）

1. 确认页面显示“桥接已启用”“QQ 已连接”，且待核对任务为 0。
2. 用控制账号私聊接收账号：`请只回复 QQ_BRIDGE_OK`。
3. 查看“独立 QQ 会话”和任务记录：首次私聊应创建新的桌面对话；任务完成后 QQ 应收到 `QQ_BRIDGE_OK`。
4. 在同一私聊追问：`请重复你上一轮回复的标记。` 应继续同一桌面对话。
5. 如需验证隔离，用另一个已加入白名单的账号发送消息；应对应另一条会话记录。

本地联调为可选验证：先按上节手动选择一个现有会话，再启用桥接，在“本地联调”发送 `请只回复 LOCAL_OK，不要使用工具。`。核对该桌面对话和管理页任务记录中的 `LOCAL_OK`；此测试不向 QQ 发送消息。

群聊验证时，先加入群白名单并保存，再使用 QQ 的实际 @ 操作选中机器人发送：`@机器人 请只回复 GROUP_OK`。默认概率为 0%，不 @ 的普通消息不应触发回复。这里只是消息格式示例，实际发送时请使用 QQ 的提及选择器。

---

需要清理回源码状态再部署时，先运行 `powershell.exe -NoProfile -File .\scripts\clean-for-redeploy.ps1 -Preview` 查看范围；去掉 `-Preview` 才会实际删除配置、数据库、依赖及整个运行目录。安装器源码和模板会保留，具体范围见 [清理与重新部署](snowcat-one-click-installation.md#8-清理为源码后重新部署)。

相关文档：[启动、停止与运行配置](operations.md) · [故障排查](troubleshooting.md) · [完整测试流程](testing.md)
