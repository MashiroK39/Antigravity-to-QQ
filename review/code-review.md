# agy-to-qq 代码审查与优化清单

> 审查范围：`src/`、`public/js/` 及核心 `scripts/`
> 审查重点：过度防御（Over-defensive）、潜在 Bug / 死代码 / 性能与资源隐患、代码重复与架构可维护性。

---

## 一、过度防御的地方（Over-defensive）

项目整体呈现典型的“按高危多租户生产环境标准去防御单机本机 loopback 桥接”的风格，导致大量非必要开销、维护复杂度以及可用性反噬。

### 1. 文件清理模块的多轮 TOCTOU 偏执校验（直接拖垮性能）
- **位置**：
  - [`src/media-cleanup.ts#L112-L136`](../src/media-cleanup.ts#L112-L136)、[`src/media-cleanup.ts#L240-L247`](../src/media-cleanup.ts#L240-L247)、[`src/media-cleanup.ts#L285-L319`](../src/media-cleanup.ts#L285-L319)
  - [`src/qq-media-cleanup.ts#L98-L122`](../src/qq-media-cleanup.ts#L98-L122)、[`src/qq-media-cleanup.ts#L153-L170`](../src/qq-media-cleanup.ts#L153-L170)、[`src/qq-media-cleanup.ts#L226-L255`](../src/qq-media-cleanup.ts#L226-L255)
  - [`src/media-maintenance.ts#L35-L38`](../src/media-maintenance.ts#L35-L38)、[`src/media-maintenance.ts#L88-L102`](../src/media-maintenance.ts#L88-L102)
- **问题表现**：
  - `MediaCleanup.cleanup()` 清理单个 `data/media/<uuid>` 目录前，连续执行 **4 次 `verifyBase` + 4 次全目录树 `inspect`（而 `inspect` 内部还会把所有目录再 `lstat + readdir` 二次复查）+ 3 次 `guard` + 重命名到隔离目录**。进入 `remove()` 后，删除每一个文件和目录前都要 `yieldTurn()` → 同步 `finalAuthorization` → `ancestors()` 对全部祖先和子目录同步执行 `lstatSync + realpathSync` → 再校验文件的 `dev/ino/birthtimeNs/size/mtimeNs/ctimeNs/nlink === 1n` → 才 `unlinkSync`。
  - `SnowCatMediaCleanup.preview()` 逐层向下遍历时，每深入一层就从盘符根目录重新校验全部祖先目录（`O(depth^2)`），且每个文件都打开读取头尾魔数并前后两次全祖先复查。
  - `SnowCatMediaCleanup.cleanup()` 删除**每一张** QQ 缓存图时，重复调用 **3 次 `guard()`、3 次 `protectedFiles()`**、重新打开文件读魔数和双倍祖先校验、再同步执行 `finalIdentityCheck()`。
  - **叠加性能灾难**：`MediaMaintenance` 传入的 `guard` 和 `protectedFiles` 回调每次都会执行 **SQLite 全表扫描**（`mediaCleanupInventory()` / `mediaCleanupCandidates()`）。清理 1000 张 QQ 图片就会触发 ~3000 次 `tasks` 全表查询 + 数万次同步磁盘系统调用。
- **优化建议**：
  - 保留路径边界检查（确保在目标根目录下、拒绝符号链接、校验文件名白名单），移除重复多轮 `inspect` 与逐文件祖先全链同步校验。
  - 在单次清理开始前预加载受保护集合与允许任务集合，或在 `guard` 中仅查单条记录状态（`SELECT status FROM tasks WHERE id=?`），避免在逐文件循环中扫全表。

### 2. 媒体/文件在同一进程毫秒内反复重读、重算 SHA-256 与魔数
- **位置**：
  - [`src/media.ts#L46-L63`](../src/media.ts#L46-L63)、[`src/media.ts#L224-L262`](../src/media.ts#L224-L262)
  - [`src/desktop-attachments.ts#L8-L33`](../src/desktop-attachments.ts#L8-L33)、[`src/desktop.ts#L938`](../src/desktop.ts#L938)
  - [`src/coordinator.ts#L883-L893`](../src/coordinator.ts#L883-L893)、[`src/files.ts#L94`](../src/files.ts#L94)、[`src/files.ts#L215-L232`](../src/files.ts#L215-L232)
- **问题表现**：
  - **入站图片**：`MediaStore.cacheIncoming()` 刚校验完魔数、算完 SHA-256 并写入归档与 `manifest.json`，几毫秒后 `DesktopBridge.execute()` 调用 `validateDesktopImages()` 把同一个文件再次完整读入内存重算 SHA-256 和魔数。
  - **出站图片与文件**：`MediaStore.collectOutputs()` / `FileStore.collectOutputs()` 刚归档完生成物，`Coordinator.sendParts()` 发送前又调用 `readStoredImage()` / `readStored()` 把最大 10–20 MiB 的文件完整读进内存、解析 `manifest.json`、重算 SHA-256，随后**直接丢弃 Buffer**（OneBot 发送只传路径）。
  - **过严且脆弱的 `mtimeMs < since - 2` 检查**：`media.ts#L244` 和 `files.ts#L94` 校验输出文件修改时间不能早于目录创建时间 - 2ms。但该目录是由不带 `recursive` 的 `mkdir` 为本次任务 UUID 独占新建的，本身就不可能残留历史文件；且 Windows NTFS 文件时间精度（~15.6ms）和保留原时间戳的复制/解压操作都会被此检查误伤。
  - **过严的图片尾字节校验**：`media.ts#L47-L54` 强制要求 PNG 末尾 12 字节为 `IEND`、JPEG 末尾 2 字节为 `FFD9`，会误拒携带尾部填充字节或附加元数据的合法真实图片。
- **优化建议**：
  - 同一任务链路内信任本进程刚刚归档的结果，不再重读重算哈希；仅在对外 HTTP 预览接口或跨重启读取历史文件时做路径归属与存在性检查。
  - 移除 `mtimeMs < since - 2` 检查；放宽图片格式识别为标准文件头检测（或使用成熟的轻量魔数判定）。

### 3. Antigravity 桌面操作每微步都重新序列化并全量扫描 DOM
- **位置**：
  - [`src/desktop-dom.ts#L41-L418`](../src/desktop-dom.ts#L41-L418)、[`src/desktop-dom.ts#L466-L539`](../src/desktop-dom.ts#L466-L539)
  - [`src/desktop.ts#L1020-L1060`](../src/desktop.ts#L1020-L1060)
  - [`src/desktop-model-dom.ts#L88-L90`](../src/desktop-model-dom.ts#L88-L90)、[`src/desktop-attachments.ts#L36-L50`](../src/desktop-attachments.ts#L36-L50)、[`src/desktop-project-dom.ts#L37-L47`](../src/desktop-project-dom.ts#L37-L47)、[`src/desktop-command-dom.ts#L4-L28`](../src/desktop-command-dom.ts#L4-L28)、[`src/desktop-persona-dom.ts#L27-L41`](../src/desktop-persona-dom.ts#L27-L41)
- **问题表现**：
  - `inspectDesktopDom()` 长达 377 行，会在页面内对整个对话的**全部历史消息**做深克隆与 HTML/Markdown/表格/公式/代码解析。
  - 但所有微操作脚本都把 `inspectDesktopDom.toString()`（约 20 KB JS 源码）完整打包发给 CDP 并执行——即使它们根本不使用 `state.messages`（如读取模型菜单、聚焦输入框、校验项目、上传控件、发送前确认等）。
  - 在 `desktop.ts#L1020-L1060` 一次消息发送前，连续串行触发 `snapshotExpression` → `modelExpression('read-selection')` → `verifyNativeCommandExpression` → `modelExpression('read-selection')` → `verifyProjectExpression` → `actionExpression('prepare-submit')` → `actionExpression('submit')`，单次提交可引发 **10～20 次** 全对话 DOM 克隆。
- **优化建议**：
  - 给 `inspectDesktopDom` 增加 `includeMessages = false`（或拆分出轻量的 `inspectComposerState()`），仅在真正需要读取/比对回复内容时才提取消息列表。
  - 合并发送前的多次独立校验为单次 CDP `Runtime.evaluate` 调用。

### 4. 脆弱的精确文案、Tailwind 类名与内部枚举硬匹配
- **位置**：
  - [`src/desktop-command-dom.ts#L5-L7`](../src/desktop-command-dom.ts#L5-L7)、[`src/desktop-command-dom.ts#L22`](../src/desktop-command-dom.ts#L22)：硬匹配 `/compact` 和 `/schedule` 菜单描述的完整英文原文，上游改动一个词或标点即失效。
  - [`src/desktop-dom.ts#L447-L450`](../src/desktop-dom.ts#L447-L450)：检测会话不存在时硬匹配英文 toast 全文及 `.font-medium.leading-normal` 等 Tailwind 样式类。
  - [`src/approvals.ts#L32-L41`](../src/approvals.ts#L32-L41)：对 Antigravity 内部 protobuf 枚举（`persistSuggestionType`、`approvalScopeFilter`、`triggerSource.type`）采用封闭白名单，上游新增任一枚举即抛错阻断审批。
  - [`src/desktop-delivery.ts#L25-L29`](../src/desktop-delivery.ts#L25-L29)：遇到未知的 `queuedMessageDeliveryStrategy` 枚举直接抛错停止发送，而不是降级为普通点击发送按钮（`{ kind: 'ordinary' }`）。
  - [`src/group-guard-policy.ts#L43-L48`](../src/group-guard-policy.ts#L43-L48)：`search_web` 与 `read_url_content` 校验 `!Object.keys(other).length`，上游新增任何可选字段都会导致群聊联网能力失效。
  - [`src/desktop-replies.ts#L28-L55`](../src/desktop-replies.ts#L28-L55)：`structuredReplySource()` 要求原始 Markdown 与 DOM 反推结果在每个公式/代码/表格单元格上完全深相等，渲染略有差异即整体退化为 DOM 文本。
- **优化建议**：
  - 菜单/toast 定位优先依赖 `data-testid`、`data-notification-tag` 和命令名本身，不绑定易变英文说明文案或 CSS 布局类。
  - 对上游新增的未知枚举采取安全降级（审批未知策略默认仅允许 `once`；发送策略未知默认走按钮点击；群聊工具放宽对未知非敏感可选参数的拒绝或明确做白名单过滤而非直接失败）。

### 5. 单机场景下过度的安全仪式与硬限制
- **全项目 `nlink !== 1` 与 `realpath(p) === p` 硬拒绝**：
  - 见 [`src/group-guard.ts#L24`](../src/group-guard.ts#L24)、[`scripts/group-guard.mjs#L13`](../scripts/group-guard.mjs#L13)、[`src/database-backup.ts#L75`](../src/database-backup.ts#L75)、[`src/database-backup.ts#L129`](../src/database-backup.ts#L129)、[`src/media.ts#L173-L174`](../src/media.ts#L173-L174) 等。
  - 同 OS 用户下已可直接读写源码和进程，检查 `nlink !== 1` 和禁止路径链中出现符号链接/NTFS Junction/`subst` 映射盘几乎不提供额外安全边界，反而容易在 Windows 常见开发目录布局下直接报错。
- **每次发群消息重读源码文件比对字节指纹**：
  - [`src/desktop.ts#L804-L807`](../src/desktop.ts#L804-L807) 与 [`src/desktop.ts#L1038`](../src/desktop.ts#L1038) 每条群消息调用两次 [`groupGuard.assertReady()`](../src/group-guard.ts#L54-L60)，每次从磁盘读取 `hooks.json`、`scripts/group-guard.mjs`、`src/group-guard-policy.ts` 并做逐字节比对。
- **数据库备份导出流程过重**：
  - [`src/database-backup.ts#L19-L44`](../src/database-backup.ts#L19-L44) 为检查自己刚通过 `node:sqlite` `backup()` 导出的快照专门 `eval` 启动一个 `Worker` 线程跑 `PRAGMA integrity_check`；同时在 [`L68-L82`](../src/database-backup.ts#L68-L82) 为删除自己 `mkdtemp` 建的临时目录设计了 `.owner` 哨兵文件和 `ownedFiles` 清单。
- **前端对自家 `127.0.0.1` 后端响应的过度防御**：
  - [`public/js/features/backup.js#L39-L45`](../public/js/features/backup.js#L39-L45)：校验 `Content-Disposition` 正则、`Content-Length`，甚至切片读前 16 字节验证 `'SQLite format 3\0'`。
  - [`public/js/features/history.js#L86`](../public/js/features/history.js#L86)、[`L190`](../public/js/features/history.js#L190)：硬编码断言 `result.pageSize === 50`（修改后端分页大小会直接导致前端报错），并对自家图片接口返回的 Blob 复核 MIME 和大小。
  - [`public/js/features/media.js#L67`](../public/js/features/media.js#L67)、[`L130`](../public/js/features/media.js#L130)、[`sessions.js#L36`](../public/js/features/sessions.js#L36)、[`L114`](../public/js/features/sessions.js#L114)、[`L304`](../public/js/features/sessions.js#L304)、[`personas.js#L112`](../public/js/features/personas.js#L112)、[`L154`](../public/js/features/personas.js#L154)、[`qq.js#L61`](../public/js/features/qq.js#L61)、[`L100`](../public/js/features/qq.js#L100)：每次 POST 后逐字段复查后端是否回显了完全一致的值。
- **HTTP 接口与配置的机械式严格限制**：
  - [`src/server.ts#L25`](../src/server.ts#L25) 强制无参 POST（如 `/api/qq/refresh`、`/api/unbind`、`/api/tasks/:id/cancel`）也必须带 `Content-Type: application/json` 和 `{}`；且几乎每个接口都手写 `if (url.search)` 与 `Object.keys(input).some(...)` 拒收多余字段。
  - [`src/server.ts#L96`](../src/server.ts#L96) 对 Cookie 会话的所有请求（含 GET 预览图）强校验 `Sec-Fetch-Site === 'same-origin'`，新标签页直接打开图片或非标准客户端会 403。
  - [`src/config.ts#L47-L51`](../src/config.ts#L47-L51) 把 `privateDebounceMs` 写死为 11 个枚举值数组（`0, 1500, 2000, ..., 6000`），而非合理的数值范围；手动改成 `1000` 会导致启动直接崩溃。
  - [`src/desktop-pool.ts#L85`](../src/desktop-pool.ts#L85)、[`L96`](../src/desktop-pool.ts#L96)：工作窗口创建失败一次就永久锁死 `failedCreation`，无冷却恢复或重置机制，只能重启 Bridge。

---

## 二、潜在 Bug、死代码与性能/资源隐患

### 1. 明确的逻辑 Bug 与死代码

1. **IPv6 公网判定正则 Bug（误杀大量正常公网站点 + 死代码）**
   - **位置**：[`src/group-guard-policy.ts#L20`](../src/group-guard-policy.ts#L20)
   - **现状**：
     ```ts
     return /^[23][0-9a-f]{3}:/.test(normalized)
       && !/^200[12]:/.test(normalized)
       && !/^2001:(?:0*:|0?db8:)/.test(normalized);
     ```
   - **问题**：`!/^200[12]:/` 直接封禁了整个 `2001::/16`（Google `2001:4860::/32`、CERNET `2001:da8::/32`、大量公网 ISP/CDN 均在此段），同时让后面的 `!/^2001:(?:0*:|0?db8:)/` 成为 **100% 死代码**。在双栈环境下，只要目标域名存在一个 `2001:` 的 AAAA 记录，`addresses.every(publicAddress)` 就会判定为非公网并拒绝访问。
   - **建议**：仅排除特殊用途前缀（如 `2002::/16` 6to4、`2001::/32` Teredo、`2001:db8::/32` 文档、`2001:2::/48` 基准测试、`2001:10::/28` ORCHID 等），不要封杀整个 `2001::/16`。

2. **工作池窗口筛选中的不可达死代码**
   - **位置**：[`src/desktop-pool.ts#L55-L56`](../src/desktop-pool.ts#L55-L56)、[`src/desktop-pool.ts#L73-L74`](../src/desktop-pool.ts#L73-L74)
   - **问题**：[`desktop-dom.ts#L384`](../src/desktop-dom.ts#L384) 定义 `ready = !busy && !waiting && ...`，因此 `dom.busy === true` 时 `!dom.ready` 必然为 `true`。第 73 行已经把 `!dom.ready` 全部 `continue`（且加上了 1.5s 冷却），导致第 74 行 `if (dom.busy && dom.conversationKey !== expected) continue;` **永远不会执行**，第 55–56 行计算 `expected` 也是死工作。

3. **UTF-8 多字节流分块拼接乱码隐患**
   - **位置**：[`src/server.ts#L27`](../src/server.ts#L27)、[`scripts/group-guard.mjs#L10`](../scripts/group-guard.mjs#L10)
   - **问题**：使用 `value += chunk` 直接拼接 `Buffer` 与字符串，如果流分包落在中文字符的多字节边界内，会破坏 UTF-8 解码产生 `\uFFFD`；同时每次循环都对整串重算 `Buffer.byteLength(value)`。
   - **建议**：收集 `Buffer[]` 并用整型变量累计字节长度，读取完毕后统一 `Buffer.concat(chunks).toString('utf8')`。

4. **`AGY_QQ_DATA_DIR` 与 `qqAdapter` 配置未完全贯穿**
   - **位置**：[`src/media.ts#L168`](../src/media.ts#L168)、[`L271`](../src/media.ts#L271)；[`src/files.ts#L57`](../src/files.ts#L57)、[`L216`](../src/files.ts#L216)；[`src/media-cleanup.ts#L169`](../src/media-cleanup.ts#L169)；[`src/server.ts#L191`](../src/server.ts#L191)
   - **问题**：`config.ts`、`main.ts`、`database-backup.ts` 均使用 `bridgeDataDir()` 支持 `AGY_QQ_DATA_DIR`，但 `media.ts`、`files.ts`、`media-cleanup.ts` 全部硬编码 `data/media`；`server.ts#L191` 也硬编码 `runtime/snowcat/data/cache/qrcode.png`，未跟随 `config.qqAdapter`。

5. **Windows 路径大小写敏感不一致**
   - **位置**：[`src/media.ts#L173-L174`](../src/media.ts#L173-L174)、[`L218`](../src/media.ts#L218)、[`L242`](../src/media.ts#L242)、[`L275`](../src/media.ts#L275)；[`src/files.ts#L67`](../src/files.ts#L67)、[`L90`](../src/files.ts#L90)
   - **问题**：清理模块和备份模块在 Windows 上都用 `.toLowerCase()` 做 `samePath` 比较，但 `media.ts` 和 `files.ts` 用严格 `realpath(p) !== p`，一旦盘符或目录名大小写不一致（如 `e:\` vs `E:\`）即误判失败。

6. **`reply-split.ts` 多行保护正则范围过大，与注释意图不符**
   - **位置**：[`src/reply-split.ts#L30-L33`](../src/reply-split.ts#L30-L33)
   - **问题**：注释写的是保护单独成行的命令，但正则 `/[^\r\n]+/g` 实际把多行文本中的**每一整行**都加入不可拆分区间。只要单行不超过 3000 字，句末标点/空格/逗号断行评分永远不会生效，且在图文混排（`firstRoom < limit`）时容易为了不拆某一段落而强行拆出极短消息。

7. **其他复制粘贴与小缺陷**
   - [`src/onebot.ts#L479-L481`](../src/onebot.ts#L479-L481)、[`L395`](../src/onebot.ts#L395)、[`L440`](../src/onebot.ts#L440)：`get_file` / `typing` 异常或断连时的报错文案误写为 `get_image` / `fetching image information`。
   - [`src/question-relay.ts#L128`](../src/question-relay.ts#L128) 与 [`L135`](../src/question-relay.ts#L135)：第 135 行的关闭问题循环与第 128 行完全重复且不可达有效变化。
   - [`src/coordinator.ts#L217`](../src/coordinator.ts#L217)、[`L404`](../src/coordinator.ts#L404)、[`L453`](../src/coordinator.ts#L453)、[`L473`](../src/coordinator.ts#L473)：多处直接调用 `Date.now()` 而未复用注入时钟 `this.options.now`。
   - [`public/js/features/notifications.js#L16-L19`](../public/js/features/notifications.js#L16-L19)：`receiptDirty` 和 `typingDirty` 置 `true` 后在保存回调中从未重置为 `false`。

### 2. 明显的性能瓶颈与内存/存储泄漏

1. **管理页每 3 秒触发 ~200 次 SQLite 查询并整页重置任务 DOM**
   - **位置**：[`public/js/app.js#L24`](../public/js/app.js#L24)、[`L98-L101`](../public/js/app.js#L98-L101)；[`src/server.ts#L234-L236`](../src/server.ts#L234-L236)；[`public/js/features/history.js#L267-L311`](../public/js/features/history.js#L267-L311)
   - **问题**：
     - `/api/status` 每 3 秒查 50 条任务并逐条查 `approvalAudit` + `deliveries`（**101 次 SQL 查询** + 全量任务正文 JSON 序列化），但前端因为已有 `bridge.hasUnfinishedTasks`，**实际上完全没有使用 `status.tasks`**。
     - `history.js#L270` 每 3 秒用 `$('tasks').replaceChildren()` 整块销毁重建任务卡片，同时第 287 行无条件把“回复” `<details>` 设为 `d.open = true`，导致用户**无法持续选中复制文本，也无法折叠长回复**（3 秒后自动弹回展开）。
   - **建议**：`/api/status` 移除未使用的 `tasks` 全量列表；任务历史接口增加数据签名/版本号（或仅在状态变更时增量更新 DOM），并保留用户折叠状态。

2. **CDP WebSocket 频繁短连接建连/断开**
   - **位置**：[`src/desktop.ts#L902`](../src/desktop.ts#L902) vs [`L925`](../src/desktop.ts#L925)；[`src/coordinator.ts#L260-L262`](../src/coordinator.ts#L260-L262)；[`src/desktop.ts#L118-L135`](../src/desktop.ts#L118-L135)
   - **问题**：
     - `withConversation()` 切换会话后在第 902 行主动断开 WebSocket，下一行 `execute()` 在第 925 行立即对同一窗口重新 HTTP `/json/list` + WS 建连 + `Runtime.enable` + 全量 `readContext()`。
     - `describePrivateHistories()` 对同一窗口先开一次 WS 读标题、关闭后再开一次 WS 读项目列表；且外层 `histories.some(...)` 判断条件未按当前 batch 过滤。
     - 后台轮询（提问每 2 秒、后续回复每 5 秒）每次都从头建连/断开 CDP。

3. **公式渲染同步阻塞主线程 + 重复初始化 MathJax 文档**
   - **位置**：[`src/formula-renderer.ts#L83-L84`](../src/formula-renderer.ts#L83-L84)、[`L121-L122`](../src/formula-renderer.ts#L121-L122)
   - **问题**：`code-renderer.ts` 和 `table-renderer.ts` 都使用异步 `renderAsync`，唯独 `formula-renderer.ts` 使用同步 `new Resvg(...).render().asPng()`，渲染期间会直接阻塞 Node 事件循环（影响 OneBot 心跳和 HTTP 响应）。同时每次转换都新建整套 `TeX` + `SVG` + `mathjax.document`。

4. **无界增长的内存 `Map` 与 SQLite 历史表**
   - **内存泄漏**：
     - [`src/media.ts#L70`](../src/media.ts#L70) (`outputs`) 与 [`src/files.ts#L44`](../src/files.ts#L44) (`outputs`)：`createOutputDirectory` 写入后从未清理。
     - [`src/coordinator.ts#L74-L76`](../src/coordinator.ts#L74-L76) (`replyCandidates`, `replyBackfillAttempts`)：长期运行只增不删。
     - [`src/desktop-pool.ts#L27-L28`](../src/desktop-pool.ts#L27-L28) (`unavailableUntil`, `checkedBlockedAt`)：工作窗口移除时未同步清理。
   - **SQLite 表无限增长**：
     - [`src/store.ts#L86`](../src/store.ts#L86) (`inbound`)、[`L90`](../src/store.ts#L90) (`group_guard_tickets`)、[`L92`](../src/store.ts#L92) (`group_guard_audit`)、[`L136`](../src/store.ts#L136) (`group_decisions`，活跃群每条未回复消息都会落库一行) 均无过期清理策略。

5. **SQLite N+1 查询与未复用 Prepared Statement**
   - **位置**：[`src/store.ts#L648-L652`](../src/store.ts#L648-L652)、[`L705-L710`](../src/store.ts#L705-L710)；[`src/coordinator.ts#L456`](../src/coordinator.ts#L456)
   - **问题**：`questionRuns()` 和 `replyWatches()` 已经 `JOIN tasks`，却仍对每条结果调用 `this.get(task_id)` 单独再查一次；全库所有方法每次都重新 `this.db.prepare()`；`coordinator.ts#L456` 在同一 `if` 里对 `taskConversation(task)` 和 `taskProject(task)` 各调用两次。

---

## 三、代码结构与可维护性优化

### 1. 大量跨文件复制粘贴逻辑待抽离

| 重复模块 | 分布位置 | 优化方向 |
| --- | --- | --- |
| **本地文件归档引擎** | [`src/media.ts`](../src/media.ts) (319行) vs [`src/files.ts`](../src/files.ts) (233行) | 抽离公共 `TaskStorage`，仅注入格式/文件名校验器 |
| **Antigravity RPC / Connect 流** | `GetCascadeTrajectory` 分页循环在 [`desktop-replies.ts#L65-L83`](../src/desktop-replies.ts#L65-L83)、[`desktop-questions.ts#L25-L45`](../src/desktop-questions.ts#L25-L45)、[`desktop-permission-children.ts#L28-L40`](../src/desktop-permission-children.ts#L28-L40)、[`admin-dom.ts#L8-L13`](../src/admin-dom.ts#L8-L13) 重复 4 处；Connect-JSON 5 字节帧解析在 [`desktop-delivery.ts#L8-L37`](../src/desktop-delivery.ts#L8-L37) 和 [`desktop-recents.ts#L41-L65`](../src/desktop-recents.ts#L41-L65) 重复 2 处 | 统一抽离为 `desktop-rpc.ts` 注入脚本片段 |
| **SnowCat WebUI 客户端** | [`src/qq-login.ts`](../src/qq-login.ts) 与 [`src/qq-refresh.ts`](../src/qq-refresh.ts) 重复鉴权、`post`、`releaseCredential`、`connectionRefused`、`waitingForScan`、`fileInfo` | 抽离共享 `SnowCatWebUIClient`，并统一 1 秒内凭据重试逻辑 |
| **基础校验与文件系统工具** | UUID 正则散落 12+ 文件且写法不统一；`localEndpoint` 在 [`config.ts#L74`](../src/config.ts#L74)、[`runtime-config.ts#L59`](../src/runtime-config.ts#L59)、[`desktop.ts#L49`](../src/desktop.ts#L49)、[`desktop-pool.ts#L37`](../src/desktop-pool.ts#L37) 写 4 遍；图片魔数写 4 遍；`samePath`/`within`/`missing` 写 4 遍 | 建立 `src/shared/`（`validators.ts`、`fs-utils.ts`、`image-format.ts`） |
| **斜杠命令重复解析** | 同一命令在 [`coordinator.ts#L292-L398`](../src/coordinator.ts#L292-L398) 解析一次 → [`store.ts#L200-L220`](../src/store.ts#L200-L220) 入队再解析一次 → 执行期（[`coordinator.ts#L610`](../src/coordinator.ts#L610)、[`L732`](../src/coordinator.ts#L732)、[`L763`](../src/coordinator.ts#L763)）又重新从文本解析一次 | 统一命令路由器并将结构化参数随任务落库 |
| **DOM 辅助函数** | `visible()` 在 5 处重复定义；`theme-standalone && .agy-shell` 重复 10+ 次 | 统一 DOM 辅助片段，减少 `.toString()` 拼接冗余 |
| **PowerShell 辅助函数** | `ConvertTo-ProcessStartUtcTicks` 在 [`scripts/start.ps1`](../scripts/start.ps1)、[`scripts/stop.ps1`](../scripts/stop.ps1)、[`scripts/qq-logout.ps1`](../scripts/qq-logout.ps1) 重复 3 次 | 抽入 `scripts/runtime-config.ps1` 或公共 helper |

### 2. 超大“上帝文件”与压缩式单行代码可读性问题
- **[`src/desktop.ts`](../src/desktop.ts)（1183 行）**：混合 CDP 协议客户端、窗口发现、工作池创建、Doctor 诊断、Admin 截图/清理、模型菜单、会话切换、消息提交与轮询。建议拆分为 `cdp-client.ts`、`desktop-doctor.ts`、`desktop-admin.ts`、`desktop-model.ts`、`desktop-runner.ts`。
- **[`src/store.ts`](../src/store.ts)（917 行）**：单类管理 22 张表与全部业务读写；`enqueueGroup`（[`L390`](../src/store.ts#L390)）和 `personaWrite`（[`L875`](../src/store.ts#L875)）重复手写事务而非复用 `transaction()`（[`L583`](../src/store.ts#L583)），且 `transaction()` 不支持嵌套（需用 `SAVEPOINT`）；`deliveries()` 返回 `unknown[]`（[`L812`](../src/store.ts#L812)）。建议拆分数据库基础层与分域 Repository。
- **[`src/coordinator.ts`](../src/coordinator.ts)（900 行）**：`receive()`（145 行）与 `executeTask()`（188 行）过长，且 `coordinator.ts`、`admin-relay.ts`、`question-relay.ts`、`media-maintenance.ts` 中存在大量无空格、多语句挤在同一行的压缩风格代码，建议引入统一格式化工具（如 Prettier / Biome）。
- **[`src/server.ts`](../src/server.ts)（338 行）**：20+ 路由平铺在单个 `if` 瀑布流中，末尾 `.catch()` 将所有错误（含 500/404/409）统一映射为 HTTP `400`。建议抽象轻量路由分发与带状态码的 `HttpError`。

### 3. 其他细节优化
- **配置写入临时文件名冲突**：[`src/config.ts#L90-L92`](../src/config.ts#L90-L92) 与 [`src/desktop-pool.ts#L44`](../src/desktop-pool.ts#L44) 使用固定 `.tmp` 文件名，并发写入时可能互相覆盖，建议改为带随机后缀的临时文件（同 `group-guard.ts`）。
- **OneBot 参数类型统一**：[`src/onebot.ts#L371`](../src/onebot.ts#L371) 发消息传 `Number(userId)`/`Number(groupId)`，但 `setInputStatus`、`sendFile`、`getQuotedMessage` 传字符串，建议统一转换规范。

---

## 四、建议整改优先级

1. **P0 — 先修明确 Bug 与核心性能热点**
   - 修复 `group-guard-policy.ts` IPv6 正则误杀 `2001::/16` 的 Bug。
   - 修复 `server.ts` / `group-guard.mjs` 的 UTF-8 多字节流拼接问题。
   - 消除 `media-maintenance.ts` 清理期间的 N×M 全表 SQLite 扫描。
   - 移除 `/api/status` 中前端未使用的 `tasks` 全量查询，并修复 `history.js` 每 3 秒整页重绘导致选区丢失和折叠重置的问题。
   - 将 `formula-renderer.ts` 的 `Resvg` 改为异步 `renderAsync`。
   - 清理 `desktop-pool.ts` 不可达死代码，修复 `media.ts`/`files.ts` 的 `AGY_QQ_DATA_DIR` 与 Windows 大小写路径一致性，释放 `outputs` 等无界 `Map`。

2. **P1 — 精简过度防御，提升稳定性与响应速度**
   - 给 `inspectDesktopDom` 增加轻量化模式，减少单次发送的重复全量 DOM 扫描，并让 `withConversation` 与 `execute` 复用同一个 CDP 连接。
   - 合并入站/出站图片与文件的重复哈希和魔数校验，移除冗余的 `mtimeMs < since - 2` 检查与多轮重复目录 `inspect`。
   - 放宽对上游英文文案、Tailwind 类名和新增 protobuf 枚举的硬阻断，改为安全降级。
   - 简化前端对本机后端的过度字段复核（尤其是去除 `pageSize === 50` 硬耦合）。

3. **P2 — 去重与模块化重构**
   - 抽离 `src/shared/` 公共校验/文件系统工具、`TaskStorage`、`SnowCatWebUIClient`、`desktop-rpc.ts`。
   - 拆分 `desktop.ts`、`store.ts`、`coordinator.ts`、`server.ts` 并统一代码格式化，全程配合 `npm test` 回归验证。
