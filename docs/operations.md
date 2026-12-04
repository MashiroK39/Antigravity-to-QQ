# 启动、停止与运行配置

[返回项目首页](../README.md)

已部署环境的日常启停、暂停语义、端口与 QQ 数据目录配置。首次安装及扫码步骤见 [安装与首次配置](installation.md)。

本文命令均从项目根目录执行，而不是从 `docs/` 目录执行。示例安装路径请替换为实际路径。

## 本页目录

- [已部署：快速运行](#已部署快速运行)
- [日常启动、暂停与停止](#日常启动暂停与停止)
- [默认端口和改动限制](#默认端口和改动限制)
- [集中配置端口与缓存目录](#集中配置端口与缓存目录)
- [进程记录与重新部署](#进程记录与重新部署)

## 已部署：快速运行

适用于已经完成部署的环境；首次部署请先看 [安装与首次配置](installation.md)。

### 1. 进入项目目录

在 PowerShell 中执行：

```powershell
Set-Location -LiteralPath '项目所在目录'
```

或者：

```powershell
cd 项目目录
```

### 2. 准备 Antigravity

如果 Antigravity 已通过调试脚本启动且连接正常，保持它打开即可。否则，先保存工作并完全退出 Antigravity，再运行：

```powershell
powershell.exe -NoProfile -File .\scripts\start-antigravity.ps1
```

### 3. 启动桥接与本机 QQ 接入端

```powershell
powershell.exe -NoProfile -File .\scripts\start-all.ps1
```

该脚本会启动桥接并打开管理页。

### 4. 检查管理页

可以直接在本机浏览器输入 `http://127.0.0.1:18300/` 或 `http://localhost:18300/` 打开管理页。

也可以用脚本重新打开管理页：

```powershell
powershell.exe -NoProfile -File .\scripts\open-dashboard.ps1
```

## 日常启动、暂停与停止

以下命令均从项目根目录执行：

| 操作 | 命令 |
| --- | --- |
| 启动桥接及已经部署的本机 SnowCat，并打开管理页 | `powershell.exe -NoProfile -File .\scripts\start-all.ps1` |
| 启动上述组件，不打开浏览器 | `powershell.exe -NoProfile -File .\scripts\start-all.ps1 -NoBrowser` |
| 仅启动桥接 | `powershell.exe -NoProfile -File .\scripts\start.ps1` |
| 重新打开本机管理页 | `powershell.exe -NoProfile -File .\scripts\open-dashboard.ps1` |
| 仅停止桥接 | `powershell.exe -NoProfile -File .\scripts\stop.ps1` |
| 停止桥接及本机隔离 SnowCat | `powershell.exe -NoProfile -File .\scripts\stop-all.ps1` |

`start.ps1` 会识别已有的桥接进程；新进程启动前会重新构建。已经运行时再次调用启动脚本，不会自动热更新后端代码。修改代码后，需要在任务空闲时先停止再启动。

`stop-all.ps1` 不会关闭 Antigravity。

## 默认端口和改动限制

| 用途 | 地址 | 修改时需要同步的地方 |
| --- | --- | --- |
| 桥接管理页 | `http://127.0.0.1:18300` | `config.json` 的 `port`；打开脚本会读取该字段 |
| OneBot 反向连接 | `ws://127.0.0.1:18301/onebot` | `onebotPort` 与 QQ 协议端的反向连接地址 |
| Antigravity CDP | `http://127.0.0.1:9222` | 默认读 `endpoints` 的首项；本次启动用 `-Port` 覆盖时，管理页中也应配置该地址 |
| SnowCat 管理 API | `http://127.0.0.1:18304/api` | `qqAdapter.webuiPort`，并同步本机接入端配置 |

## 集中配置端口与缓存目录

默认配置文件为 `data/config.json`。PowerShell 启停、配置和扫码脚本读取同一运行配置；以下只是相关字段的片段，**不要用它覆盖完整配置文件**，应保留现有密钥、白名单、人设等字段：

```json
{
  "port": 18300,
  "onebotPort": 18301,
  "endpoints": [
    "http://127.0.0.1:9222",
    "http://127.0.0.1:9000",
    "http://127.0.0.1:9001",
    "http://127.0.0.1:9223"
  ],
  "qqAdapter": {
    "webuiPort": 18304,
    "dataDir": "runtime/snowcat/qq-data",
    "cacheRoots": [
      "runtime/snowcat/qq-data",
      "runtime/snowcat/data/cache"
    ]
  }
}
```

- `port` 是管理页端口，`onebotPort` 是 OneBot 反向连接监听端口；后者变更后须同步接入端的反向连接地址。
- `endpoints` 是允许发现 Antigravity 的本机 HTTP 调试地址；调试启动脚本默认使用第一项中的端口。
- `qqAdapter.webuiPort` 是本机 SnowCat 管理 API 端口；变更后用配置脚本同步接入端，不能只改 Bridge 一边。
- `qqAdapter.dataDir` 是隔离 QQ 的账号数据目录，`cacheRoots` 是允许读取的本机缓存目录列表（1–8 项，必须包含 `dataDir`）。相对路径按项目根目录解析；不接受路径穿越、网络目录或整个磁盘／用户目录等过宽范围。

## 进程记录与重新部署

需要回到仅源码状态时，使用 [清理为源码后重新部署](snowcat-one-click-installation.md#8-清理为源码后重新部署) 中的预览、停止、占用检查和删除流程。

---

相关文档：[安装与首次配置](installation.md) · [故障排查](troubleshooting.md) · [数据、缓存与备份](data-and-backup.md) · [QQ 命令手册](qq-commands.md)
