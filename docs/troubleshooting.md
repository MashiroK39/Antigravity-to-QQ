# 故障排查

[返回项目首页](../README.md)

按现象检查环境、QQ 接入、Antigravity 调试连接、队列保护和回传结果。

本文命令均从项目根目录执行，而不是从 `docs/` 目录执行。示例安装路径请替换为实际路径。



## 常见问题

| 现象 | 检查与处理 |
| --- | --- |
| `node` / `npm.cmd` 找不到 | 安装 Node.js 后重新打开终端，检查 PATH 和 `Get-Command node.exe` |
| `node:sqlite` 不可用或 Node 版本不支持 | 使用 Node.js 24+；确认启动脚本找到的是正确版本，而不是 PATH 中的旧版本 |
| `tsc` 找不到 / 构建失败 | 在项目根目录重新执行 `npm.cmd ci`，保留开发依赖，并检查前面的错误信息 |
| PowerShell 拒绝运行脚本 | 核对脚本来源及本机执行策略 |
| `An unverified instance of the project QQ is already running` | 同一项目的 QQ 程序已运行，但记录无法核验；检查 `runtime/snowcat/process.json`，不要重复启动。其他安装目录的日常 QQ 可以保持运行 |
| 扫码成功，但“QQ 未连接” | 检查协议端仍在运行，协议为 v11、方向为反向 WebSocket、端口/token 正确 |
| QQ 二维码不存在 | 本机 SnowCat 需先启动并生成二维码；其他 OneBot 接入端应在它自己的界面登录 |
| 扫描不到 Antigravity | 检查 `/json/version`；保存并完全退出 App，再通过调试启动脚本启动；自定义路径用 `-Executable` |
| 私聊无回复 | 检查控制账号是否在私聊白名单、是否真的发给接收账号，以及是否误用接收账号向自己发送 |
| 群里不回复 | 检查群白名单、实际 @、默认 0% 概率、冷却及同群未结束任务 |
| 图片缓存路径不受信任 | 检查 `get_image` 返回的是可信目录内的本机文件；使用其他接入端时调整专用 `qqAdapter.cacheRoots` 并检查 `local_only` 参数兼容性，仅有图片 URL 不足以转发 |
| 任务停在“等待确认” | 已支持的权限审批由控制者用 `/approval` 查看，再用卡片提供的 `/appr A编号 范围` 或 `/deny A编号` 处理；未识别的交互仍在 Antigravity 处理 |

查看默认端口占用：

```powershell
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Where-Object { $_.LocalPort -in @(18300, 18301, 18304, 9222) } |
  Select-Object LocalAddress, LocalPort, OwningProcess
```

### Antigravity 已打开，但桌面调试连接失败

从普通快捷方式重新启动的 App 可能没有携带调试参数。此时窗口正常显示、模型也可以手工使用，但桥接访问 `127.0.0.1:9222` 会被拒绝。

1. 暂停桥接，核对未完成任务并保存桌面工作，通过 App 自身的退出操作完全退出，不能只最小化窗口。
2. 从项目根目录执行 `powershell.exe -NoProfile -File .\scripts\start-antigravity.ps1`。脚本遇到仍在运行的主窗口会拒绝重复启动，不会强行终止它。

---

相关文档：[启动、停止与运行配置](operations.md) · [安装与首次配置](installation.md) · [QQ 命令手册](qq-commands.md) · [完整测试流程](testing.md)
