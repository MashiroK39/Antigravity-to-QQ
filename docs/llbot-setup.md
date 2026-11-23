# LLBot 本地接入

本项目已准备 LLBot 官方 Windows CLI v8.3.2，安装目录为 `runtime/llbot`。使用随包提供的 `bin/llbot/node.exe` 运行 `llbot.js`，不传 `--pmhq-port`，即可使用发行包内的 Direct 协议模式，无需额外安装 QQ 客户端。`LuckyLillia.exe` 是上游 CLI 启动器；本项目脚本直接启动 Node 入口，避免启动器自动选择 PMHQ 路线。

## 配置与启动

先启动一次桥接程序以生成 `data/config.json`，然后在项目目录执行：

```powershell
./scripts/llbot-configure.ps1
./scripts/llbot-start.ps1
./scripts/open-llbot.ps1
```

脚本从桥接配置读取 `onebotToken` 与 `onebotPort`，写入 LLBot 的 `default_config.json`。首次登录账号会继承默认配置；已有账号需要额外传入 `-BotQQ 接收指令的QQ号`，更新该账号配置（自动保存备份）。账号号必须是桥接登录的账号，不是白名单控制者号码。

默认本地入口：

- Bridge OneBot11：`ws://127.0.0.1:18301/onebot`
- LLBot WebUI：`http://127.0.0.1:18302`
- LLBot WebUI 密码：本地 `runtime/llbot/bin/llbot/data/webui_token.txt`

WebUI 密码随机生成，脚本不会在终端打印。所有端口只绑定回环地址。反向 WS 使用 `messageFormat: "array"`，关闭自身消息、离线消息上报。

当前发行包的 WebUI 不支持通过页面 query/hash 参数自动登录；`open-llbot.ps1` 只打开本地网页并提示密码文件位置，不把密码写入 URL、剪贴板或终端。

## 用户需要完成的登录

此发行包的 Direct 模式要求上游 LLBot 服务的 **Auth Token**。它与本项目自动生成的 OneBot token 及 WebUI 密码是三个不同凭据。

2026-11-15 核查上游公开配置接口 `https://api-auth.luckylillia.com/v1/auth/config` 时，`registration_enabled` 为 `false`：新用户注册关闭，已有账号仍可登录。若你没有现有服务账号或有效 Auth Token，当前无法仅靠扫码完成 LLBot 接入；需等待上游开放或选择其他兼容 OneBot11 的协议端。公开页面未给出需要购买的确切信息，勿据此购买非官方 token。

授权站点的公开前端说明：使用服务 Token 登录 QQ 后会自动绑定该 QQ，绑定数量受账号 `max_uins` 限制。

1. 由用户访问上游授权站点 <https://auth.luckylillia.com>，按其流程获得 Auth Token。
2. 用户在 LLBot WebUI 内录入该授权，或者自行存入 `runtime/llbot/bin/llbot/data/auth_token.txt`。无需把凭据发给聊天助手。
3. 完成授权后，用户用手机 QQ 扫描 WebUI 显示的登录二维码并确认。
4. QQ 登录完成后，LLBot 才会连接 Bridge 的反向 WS。Bridge 白名单仍需单独配置。

程序在等待授权/扫码时可以保持后台运行。关闭浏览器不会停止后台进程。停止服务：

```powershell
./scripts/llbot-stop.ps1
```

运行日志在 `runtime/llbot/logs`。上游日志可能包含登录信息，不要公开上传完整日志。二维码过期可在 LLBot WebUI 中刷新；登录失败不会由本项目自动改用其他 QQ 账号。

## 来源与校验

- 官方发行：<https://github.com/LuckyLilliaDev/LuckyLilliaBot/releases/tag/v8.3.2>
- 文件：`LuckyLillia-CLI-win-x64.zip`
- SHA256：`3b29f2bdaafbbb1e0e494e42d81da7566aeb16114e9eb42a5d168c59dbcadcb7`
- 已与 GitHub Release API 的 `digest` 字段比对。
- 配置文档：<https://luckylillia.com/guide/config>

安装验证只证明发行包完整且本地配置正确；真正 QQ 登录、消息接收和发送仍需完成用户授权与扫码后联调。
