# SnowCat 一键安装与修复（Windows x64）

[返回项目首页](../README.md) · [整体安装与首次配置](installation.md) · [日常启停与配置](operations.md)

本项目提供 `scripts/install-snowcat.ps1`，用于部署与 Bridge 配套的独立 SnowCat QQ。它会部署运行文件、安装依赖、生成连接配置，并启动到等待扫码的状态。

固定版本：SnowCat 提交 `e465fbaf7c66e79161c458b457c897cdae6258b4`，QQ **9.9.37-54395 x64**。

## 1. 一键安装

在项目根目录打开普通 PowerShell，不需要管理员权限：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1
```

`ExecutionPolicy Bypass` 只作用于这个 PowerShell 子进程，不修改系统执行策略。脚本需要联网。

脚本依次执行：

1. 检查 Windows x64 和 Node.js 24+；缺少合适 Node 时，从 `nodejs.org` 下载并校验便携版到 `runtime/tools/`，不修改系统 PATH。
2. 下载固定 SnowCat 源码 ZIP 并校验 SHA-256，使用其中已有的 bundle、DLL、原生模块和 WebUI。
3. 从腾讯 CDN 下载指定 QQ 安装包，核验腾讯数字签名，只解压，不执行 QQ 安装器。
4. 没有 7-Zip 时，下载并校验官方 7-Zip，在项目内解出便携工具。
5. 核对 QQ 的实际构建号、x64 架构和程序签名，复制到 `runtime/snowcat/qq/`，不向日常 QQ 目录写入插件。
6. 应用经过版本校验的图片事件和独立数据目录补丁，用独立锁文件安装 SnowCat 的运行依赖。原生引擎、账号会话和媒体 API 使用同一个配置目录。
7. 读取 Bridge 端口和密钥，生成 OneBot11 / v11 反向连接、随机 WebUI 密码及启停脚本。
8. 首次启动时自动安装缺少的 Bridge 依赖、构建并启动 Bridge，再启动独立 QQ。
9. 使用本机密码验证 SnowCat 管理 API，打开 Bridge 管理页供你扫码。

下载安装失败会返回非零退出码。首次安装需下载较大的 QQ 文件，请等待完成提示。

下载 SnowCat 源码、QQ 安装包及便携 7-Zip 时，终端会显示实时进度条、已下载大小、速度，并在已知总大小时显示百分比和预计剩余时间；总大小未知时显示已下载量，不估算百分比。首次需要补装便携 Node.js 时，由 PowerShell 自带下载进度显示。

## 2. 腾讯 CDN 返回 403，或已有安装包

部分网络会拒绝脚本下载QQ。用浏览器从 [QQ 官网](https://im.qq.com/index/#/windows)下载兼容的 Windows x64 安装包，再指定本地文件：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1 -QQInstaller 'D:\Downloads\QQ_9.9.37_261103_x64_01.exe'
```

如果官网以后只提供更高版本，使用自己保存的兼容包或下一节的程序目录方式，不要换用来历不明的安装器。

## 3. 使用现有 QQ 程序或备份

如果电脑已有这个构建的 QQ，可指定**包含 QQ.exe 和 versions 目录的程序根目录**：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1 -QQDirectory 'E:\QQNT'
```

该目录只被读取和复制，不会被修改或停止其中的 QQ。脚本仅复制所需程序文件和受支持版本，不导入原账号数据、聊天数据库、缓存等。

## 4. 参数参考

| 参数 | 作用 |
| --- | --- |
| 无参数 | 联网下载、安装并启动，打开 Bridge 管理页 |
| `-QQInstaller <文件>` | 使用本地腾讯 QQ 安装包，与 `-QQDirectory` 二选一 |
| `-QQDirectory <目录>` | 复制兼容 QQ 程序，省去 QQ 下载与解包 |
| `-SourceArchive <文件>` | 使用固定提交的 SnowCat ZIP |
| `-SevenZip <7z.exe>` | 指定已有解压工具，仅 QQ 安装包解压时需要 |
| `-NoStart` | 仅部署 SnowCat 和配置，不启动 QQ、Bridge，不打开浏览器 |
| `-NoBrowser` | 安装并启动、验证接口，但不打开浏览器 |
| `-CheckOnly` | 只读检查关键安装文件和配置是否存在；不下载、修复或启动，缺失或损坏返回非零退出码 |
| `-Offline` | 不下载安装组件；npm 使用本机缓存 |
| `-Repair` | 重装本安装器管理的程序文件，保留账号数据、密码和 Bridge 配置；先停止本项目 QQ |

仅部署：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1 -QQDirectory 'E:\QQNT' -NoStart
```

只读检查：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1 -CheckOnly
```

离线重用已安装副本：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1 -Offline -NoStart
```

## 5. 扫码登录

默认 Bridge 地址为 `http://127.0.0.1:18300/`。首次配置保持暂停、白名单为空。

1. 在管理页“QQ 登录”显示二维码，用接收账号的手机 QQ 扫码确认。
2. 确认“QQ 已连接”。
3. 在“访问与连接”填写私聊白名单，按需填写管理员 QQ、允许的群号。
4. 按 README 启动 Antigravity 调试模式，确认模型可用，再启用桥接。

独立 SnowCat 管理页默认为 `http://127.0.0.1:18304/webui/`，密码保存在 `runtime/snowcat/data/webui-token.txt`。

## 6. 文件位置与重复安装

| 路径 | 内容 |
| --- | --- |
| `scripts/snowcat/` | 源码管理的版本清单、依赖锁文件、安装逻辑及启停模板 |
| `runtime/snowcat/qq/` | 独立 QQ、SnowCat 插件和运行依赖 |
| `runtime/snowcat/data/config/` | WebUI、OneBot 默认及账号配置 |
| `runtime/snowcat/data/webui-token.txt` | SnowCat 管理密码 |
| `runtime/snowcat/process.json` | QQ 的 PID、启动时间、程序路径 |
| `runtime/snowcat/install.json` | 安装版本、图片补丁及关键文件哈希 |
| `runtime/snowcat/logs/` | 启动输出；也可查看 `qq/nc-boot.log` |
| `runtime/snowcat-downloads/` | 下载缓存，不包含账号状态 |
| `runtime/tools/` | 按需下载的便携 Node / 7-Zip |
| `data/config.json` | Bridge 配置；设置 `AGY_QQ_DATA_DIR` 时使用指定数据目录 |

程序损坏时，先停止本项目，再修复：

```powershell
powershell.exe -NoProfile -File .\scripts\stop-all.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-snowcat.ps1 -Repair
```

## 7. 故障处理

| 提示 | 处理 |
| --- | --- |
| 腾讯 CDN 下载失败、HTTP 403 | 用浏览器取得兼容包后传 `-QQInstaller`，或使用 `-QQDirectory` |
| SHA-256 mismatch | 包不匹配或下载损坏 |
| 腾讯签名、x64 或真实版本不符 | 使用兼容的官方 QQ 程序 |
| npm ci 失败 | 恢复 npm 网络，离线需完整依赖缓存，之后重跑 |
| WebUI 60 秒未就绪 | 查看 `runtime/snowcat/logs/`、`qq/nc-boot.log`，先排查启动，不删除账号数据 |
| WebUI 密码文件不一致 | 核对 `webui.json` 和 `webui-token.txt`，脚本不会擅自重置 |
| Another installer owns …lock | 等待安装结束；进程确实退出但记录无法识别时，核对 `runtime/.snowcat-install.lock` 后处理 |

## 8. 清理为源码后重新部署

`scripts/clean-for-redeploy.ps1` 已与一键安装器同步。它用于重置部署，**会删除项目配置、人设和任务数据库、QQ 登录数据及图片文件**，需要保留的数据请先备份。

先查看将删除的目录：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\clean-for-redeploy.ps1 -Preview
```

实际清理：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\clean-for-redeploy.ps1
```

删除范围为项目内的 `data/`、`dist/`、`node_modules/`、`.reference/`、`review/` 和整个 `runtime/`。因此 `install.json`、下载缓存、便携 Node / 7-Zip、QQ 程序与数据、修复备份、测试副本都会一并清理。`src/`、`public/`、`scripts/`、`tests/`、`docs/`、根目录清单与说明文件、Git 历史保留；安装器的版本清单、依赖锁文件和启停模板保存在 `scripts/snowcat/`，不会丢失。

清理成功后，按第 1 节运行一键安装器即可全新安装，不需要 `-Repair`。之后需要重新扫码、设置白名单和人设。
