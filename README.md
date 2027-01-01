# agent-wechat-flow（CLI-First 微信 & 企业微信读写一体引擎 v5.2.0）

> **v5.2.0 纯离线确定性行动项提炼与 Obsidian 任务清单导出（`im digest --tasks --format obsidian`）**：
> - **零外部 API 确定性提炼引擎（`src/wx/digestAction.ts`）**：跨个人微信 + 企业微信统一消息流，纯离线识别**承诺与行动项**、**截止时间节点**、**拍板决策与审批结论**（自动排除反问/征询伪决策）、**尚未收到回复的 `@提及`**（结合同会话后续回复窗与 `--self` 别名消歧）、**未决问题**（自动识别他人是否已回答）与**流转文件/链接/本地媒体路径**；
> - **确定性去重与全链路溯源引用**：对同会话重复催办/提醒自动归并计数（`duplicateCount`），保留全部原始消息引用 `[msgId | YYYY-MM-DD HH:MM | sender]`，每条结论都可精准回溯原话；
> - **Obsidian 原生 Markdown 导出（`--format obsidian`）**：一键输出带标准 YAML Frontmatter（`title / date / type: im-digest / sources / window / open_tasks / decisions / tags`）与 `- [ ]` 可勾选任务清单的笔记文本（支持 `--out` 安全落盘与 `--push-webhook` 推送）。

> **v5.1.0 发送可靠性与防误发全面加固**：
> - **企微 `@成员` 段解码与批量 `@` 校验**：`decodeWecomRichSegments` 完整解码 `kind=5` `@成员` 段，与群成员名单消歧、去重摘要绑定及双端读库回验对齐；
> - **文件 / 图片 / 撤回严口径回读**：文件支持 `[文件] 名称` / `[文件: 名称]` + 字节大小严格核对，剔除引用/链接伪装；表情贴纸绝不误证静态图片，撤回消息不充当送达证据且撤回/取消后保留原草稿；多图冲突（`newImages > wantImages`）拒绝自动判真；
> - **中断台账 fail-closed 护栏**：损坏或不可读发送台账返回 `LEDGER_UNREADABLE`，绝不猜状态或静默清空；`confirm-policy.json` 及可选 `sensitive_content` 规则不可读时默认强制复核；
> - **Caps Lock 语音按住防打断与单字/短词冲突守卫**：内置 Win32 Helper 严格按高位键态 `0x8000`（不误判大写指示灯 `0x0001`）+ 1200ms 释放保护窗退让人工按住 Caps Lock 语音输入；下拉候选双引擎单字容错禁止数字/序数/分隔符及同位竞品撞车，长群名短查仅在完整唯一目录可证无撞车时启用；
> - **凭据脱敏与按条数加权频控**：`maskSecrets` 统一脱敏日志、错误与台账摘要中的密钥/口令/Token/JWT；频控按批次实际条数累加计数。

> **v5.0.0 双轨架构升级**：默认保持 **`--backend local` 零协议封号风险**底座（官方客户端只读快照 + 企微 4-DB WAL + 防风控桌面发送/Webhook）；同时对齐 `thisnick/agent-wechat` 的 **Hub `/v1` HTTP+SSE 守护进程（`im serve`）**、**SHA-256 分权令牌（`wx tokens`）**、**离线 Linux/macOS/Windows 官方 Profile 探测（`wx profiles`）**、**OpenClaw 22 工具双源扩展包（`packages/openclaw-extension/`）**与**可选外部 `/v1` 协议适配器（`--backend protocol`，默认禁用、不内嵌逆向协议代码、受企业策略硬锁与 `--ack-ban-risk` 双重保护）**。

> 本仓库为个人独立私有项目（基于开源项目 [`zhuobichen/weflow-cli`](https://github.com/zhuobichen/weflow-cli) 与 [`TorbenXiong/wecom-archive`](https://github.com/TorbenXiong/wecom-archive) 技术规范，[MIT License](./LICENSE) / [第三方致谢](./THIRD_PARTY_NOTICES.md)）：同时支持**个人微信（`wx` / `agent-wechat`）**、**企业微信（`wecom` / `wx --source wecom`）**与**跨平台双源聚合（`im` / `--source all`）**本地只读查询及受控安全发送——**单仓零外部依赖自闭环（克隆本仓即可读+多模态+发送+读库回验，无需任何外部桥接器或 `agent-desktop.exe`）**、无 MCP 强绑定、零噪声标准输出、一键自愈（`ready`）、全维能力探针（`doctor`）、并发多群读取（`im read "群A,群B"`）、多模态提取（`--with-media` / `doc` / `voice`）、安全跳转与回复闭环（`open` / `reply` / `send` / `send-log` / `webhook`，默认 `--dry-run`、10 分钟防重、Markdown 自动分片、内置 Win32+WinRT 桌面发送 + 本地库回读四态校验）、简报/日报直推（`briefing/digest --push-webhook`）、上下文检索（`grep -C`）、实时只读流监听（`watch`）、增量 Markdown 本地镜像（`mirror`）、统计画像（`stats`）、媒体提取/定位（`media`）与 `.git` 防泄露门禁，同时保留 `wx raw` 对原版全部命令的向下兼容。

## Windows 3 步快速上手

1. **克隆仓库**（需要 Node.js 22.13+；若需构建企业微信原生桥接器，还需 Rust 工具链与 Visual Studio C++ Build Tools）：

```powershell
git clone https://github.com/linxi27667/agent-wechat-flow.git
cd agent-wechat-flow
```

2. **一键初始化环境**（安装依赖、编译 TypeScript 与 `wecom-bridge.exe`、生成 `wx` / `wecom` / `im` / `agent-wechat` 全局命令并安装 Skill）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-wecom.ps1
```

3. **保持微信 / 企业微信客户端已登录，执行自检与取钥**：

```powershell
wx ready       # 个人微信环境自愈（自动创建 venv、重试自动回退清华 PyPI 镜像）+ 取钥 + 建全文索引
wx ready --rescan  # 换机迁移、用户名变更或微信目录移动后强制重扫并修复失效路径/密钥
wecom ready    # 企业微信 DPAPI 取钥 + 4-DB WAL 增量同步 + 真增量 FTS 索引
im doctor      # 一次检查双源健康状态与可操作诊断（脱敏）
```

### v3.0 极速引擎架构（4 项核心提速）

- **企业微信 4-DB 精简 + `message.base.db` WAL 增量回放**：Rust 原生桥接器仅同步 `message / session / user / company` 4 个核心库；当仅 WAL 变化时直接拷贝基础快照并追加 WAL 回放，免去重解整份大库。
- **Node 零子进程秒级快照复用**：`active-source.json` + `.snapshot-meta.json` v2 直接对比源库及 WAL 字节级时间戳，未变动时 `<1 ms` 跳过派生进程；目录映射写入 `.dir-cache.json`，常见查询在 `110–170 ms` 完成。
- **真增量 FTS5 索引**：`wecom_meta` 跟踪 `maxMessageId` 与 `totalMessageRows`，仅 `WHERE message_id > prevMaxId` 追加新消息行与分词索引。
- **个人微信会话磁盘缓存 + 受控并发**：`session.db` / `contact.db` 签名未变时 `wx ls` 热启动毫秒级命中；`digest / mirror / grep -C` 采用 `concurrency=4` 并发拉取。

### 跨平台聚合入口（`im` / `--source all`）

```powershell
im ls --since 24h -n 20                         # 同时拉取个人微信 + 企微最近活跃会话（带 [微信]/[企微] 标签）
im grep "关键词" -C 2 -n 15                     # 并行双库搜索并按时间合并命中与上下文窗口
im briefing --since 24h --max-sessions 12       # 自动提取 @提及、拍板决策、阻塞异常与近期流转文件/卡片
im digest --since 24h --tasks --format obsidian # 离线提取行动项/决策/待回复@提及/未决问题并导出 Obsidian 任务清单
im digest --since 7d --tasks --with-media --format json --out "%LOCALAPPDATA%\im-tasks.json"
im watch --since 10m --interval 3               # 实时只读流式监听新消息（支持 --keyword / --chats / --format jsonl）
im read "会话或联系人名" --since 24h --with-media
```

### 个人微信（`wx` / `--source wechat`）

```powershell
wx ready                                              # 一键补齐 venv / 内存扫描取钥 / 建全文索引
wx doctor                                             # 只读脱敏体检
wx ls -n 20 --type group --since 7d                   # 列出近期活跃群聊（自动脱敏 wxid_ 发言前缀）
wx contacts -k "关键词"                               # 查通讯录（覆盖长期未聊联系人）
wx read "联系人或群名" --since 24h --with-media        # 按时间正序读消息（支持内联媒体路径与预算截断）
wx grep "关键词" -C 3 --since 7d                      # 跨库毫秒搜索并自动合并上下文窗口
wx digest --since 24h --max-sessions 15               # 聚合近期活跃会话为单份紧凑文本
wx briefing --since 24h                               # 提炼近期重点决策、待办与流转文件简报
wx mirror --out "%LOCALAPPDATA%\wx-mirror" --since 30d # 增量生成按月归档的本地 Markdown 镜像
wx stats "联系人或群名"                               # 会话活跃度、消息类型与发言排行画像
wx media "联系人或群名" -n 100                        # 提取缓存图片/文档/语音并返回绝对路径
wx raw export "联系人" md                             # 透传调用原版完整命令
```

### 企业微信 WXWork 5.x（`wecom` / `wx --source wecom`）

```powershell
wecom ready                                              # 自动取钥 + DPAPI 缓存 + 增量同步 + FTS 索引
wecom doctor                                             # 脱敏自检（零密钥/聊天正文输出）
wecom ls -n 20 --since 7d                                # 列出最近活跃单聊/群聊/应用通知（含 M: 文档真实标题与 JSON 卡片摘要）
wecom contacts -k "姓名或部门"                           # 查企业微信通讯录（自动解析部门与职位）
wecom read "联系人或群名" -n 50 --with-media             # 读会话并关联 WXWork/Cache 明文媒体绝对路径
wecom media "联系人或群名" -n 100                        # 定位群/单聊缓存图片、文件与视频本地真实路径（可加 --out 安全拷贝）
wecom members "群聊名" -n 100                            # 查询群聊活跃成员名单、群昵称、部门职务与发言次数
wecom org "关键词" -n 50                                 # 查询企业本地通讯录组织架构（部门与同事清单）
wecom grep "关键词" -C 2 --since 30d                     # 跨全部历史消息毫秒搜索（支持中文任意子串）
wecom digest --since 24h                                 # 聚合企微近期活跃会话
wecom briefing --since 24h                               # 提取企微 @提及、决策拍板、阻塞异常与文件流转简报
wecom watch --once                                       # 单轮或持续轮询实时新消息
wecom mirror --out "%LOCALAPPDATA%\wecom-mirror" --since 30d --format md
wecom stats                                              # 企微全库会话/消息统计画像
wecom clean                                              # 清理临时解密快照与索引缓存（保留 DPAPI 密钥）
```

> 也可统一通过 `wx --source wecom|all <cmd>` 调用；`wecom` 等价于预置 `WX_SOURCE=wecom`，`im` 等价于预置 `WX_SOURCE=all`，完全共用格式器、字数预算与 `.git` 防泄露门禁。

### v3.2 安全发送与投递闭环（`send` / `webhook`）

- **默认 `--dry-run` 安全门禁**：`send` 默认只做参数校验、目标解析、10 分钟 SHA-256 防重体检与通道就绪检查；仅显式加 `--execute` 才真正发送。
- **双通道架构（读写分离、松耦合）**：
  - **`--via webhook`（企微群机器人）**：毫秒级 HTTP 推送（文本/`@all`/Markdown/图片），本地别名存 `%USERPROFILE%\.weflow-cli\webhooks.json` 并自动脱敏 `key=***xxxx`。
  - **`--via desktop`（私聊/无机器人群，v4.1 单仓内置零外部依赖）**：默认内置 Windows 原生 Win32 + WinRT OCR 发送引擎（首次自动用系统 `.NET 4.0 csc.exe` 编译缓存到 `%LOCALAPPDATA%\agent-wechat-flow\bin\`，无需额外下载外部桥接器或 `agent-desktop.exe`；亦保留 `--backend external --bridge-dir` 兼容），发后等待并**从本地聊天库轮询回读核验**，严格按四态契约返回 `verified` / `executed_unverified` / `not_delivered` / `unknown`（超时/未知严禁自动重发）。

```powershell
wecom webhook add ops-bot "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."
wecom webhook list                                            # 密钥脱敏显示 ***xxxx
wecom send ops-bot --via webhook -m "今日通报" --markdown      # 默认 dry-run 预检
wecom send ops-bot --via webhook -m "今日通报" --execute       # 显式发送 HTTP Webhook
wecom send "联系人或群名" -m "收到请回复"                       # 默认 dry-run
wx send "文件传输助手" -m "测试" --execute                     # 显式触发桌面桥接 + 本地库回读校验
```

### v4.0 闭环工作流与能力探针（`doctor` / `open` / `reply` / `send-log` / `--push-webhook`）

- **全维能力探针（`im doctor`）**：新增 `delivery`（桌面桥接可用性与路径、Webhook 别名数、台账数）与 `multimodal`（Python `fitz/pypdf/openpyxl/docx/pptx`、`ffmpeg`、`.dat` 密钥缓存状态），支持 `--format json`。
- **会话跳转与上下文回复（`open` / `reply`）**：`open <talker>` 基于 `navigateOnly: true` 切到目标窗口并做标题 OCR 校验（绝不发送）；`reply <talker>` 串联“读最近 N 条上下文 → 预览回复草稿 → `--execute` 桌面送达并回读 DB”。
- **简报/日报直推与 Markdown 自动分片（`--push-webhook` / `--auto-chunk`）**：`briefing` / `digest` 支持 `--push-webhook <urlOrAlias>` 将 Markdown 自动按 ≤4096 UTF-8 字节安全分段（中文不断字）推送到企微群机器人；`send` 支持 `--human-guard-ms`、`--restore-cursor`、`--submit-key` 与 `--auto-chunk`。
- **发送台账核查（`send-log`）**：只读查看最近发送四态记录（`verified` / `executed_unverified` / `unknown` / `not_delivered`），重试前先查账避免误重发。

```powershell
im doctor --format json
im open "联系人或群名"                                          # 默认 dry-run；加 --execute 才在桌面切换会话
wecom reply "联系人或群名" --context 6 -m "已核对"               # 默认 dry-run 展示上下文 + 草稿；加 --execute 才发送
im briefing --since 24h --push-webhook ops-bot                  # 默认 dry-run 预检分片与脱敏地址；加 --execute 推送
im send-log -n 20
```

### v4.5.0 发送可靠性底座与企微防风控加固（兼容 v4.0–v4.2 全部能力）

- **原子持久化状态锁与损坏备份（`src/wx/sendStore.ts`）**：台账与冷却状态统一采用同目录临时文件 + `fsync` + 重命名原子落盘；损坏 JSON 自动备份为 `.corrupt.<ts>` 而非静默清空；台账超 500 条裁剪时**永不丢失未决条目**。
- **跨进程全局桌面互斥锁与锁序防 TOCTOU（`src/wx/desktopLock.ts`）**：Windows Named Mutex（`Global/Local\AgentWechatFlowDesktopLock`）+ 原子锁文件串行化所有 `wx` / `wecom` 桌面写操作；频控、风控冷却、防重与预占位检查全部收敛到锁内执行，并发返回 `DESKTOP_BUSY`（`retry=safe`）。
- **崩溃自愈、永久未决防重与 CLI 对账（`send-reconcile`）**：发送前原子写入 `sending` 并绑定进程 PID；死 PID / 超时孤儿记录自动收敛为 `unknown/unsafe`；未决记录跨 30 天仍阻断重复派发，须经 `wx send-reconcile <attemptId> --verify-db` 或人工凭据（`--resolution`/`--evidence`/`--operator`）闭环核销；`send-log --unresolved` 筛选未决条目。
- **预发水位线回验、摘要绑定与必审策略**：派发前采集 `localId` / `createTime` / 已知己方键水位线，发后做 1-to-1 逐条匹配防假阳性；`dry-run` 输出 SHA-256 `confirmDigest`，可通过 `--confirm-digest` 防篡改，并支持 `WX_CONFIRM_POLICY_PATH`（默认 `%LOCALAPPDATA%\agent-wechat-flow\confirm-policy.json`）配置必审目标。
- **附件结构校验与 Webhook 全批前置校验（`src/wx/mediaValidate.ts`）**：拦截敏感路径（`.ssh`/`.env`/`.pem`/密钥/聊天 DB）与伪装可执行文件，校验 PNG/JPEG/GIF/WebP/BMP/PDF/OOXML 魔数与结构，Webhook 在发出第 1 条 HTTP 前完成整批校验并严格解析 JSON `errcode === 0` 回执。
- **低噪桌面发送与 Webhook 优先路由**：企微 `send --via auto` 对已用 `--chat` 绑定群名的内部群优先直推群机器人 Webhook，其余走内置 `builtin-win32`（Per-Monitor V2 DPI、阴影/工具壳窗过滤、`PrintWindow` 后台无感预检、`direct` 低事件模式、分源频控与冷却、多行 `--text-file`/`--stdin` 及 `.ps1` shim、`--stage-only` 半自动草稿、自动还窗还鼠与风控弹窗全窗补扫）；`wecom-bridge` 新增 `--no-probe` / `WECOM_NO_MEMORY_PROBE=1` DPAPI 缓存硬守卫。

```powershell
im send-log --unresolved -n 20                                          # 查看未决/中断发送条目
im send-reconcile --recover-interrupted                                 # 回收已退出进程的孤儿 sending 条目
wx send-reconcile <attemptId> --verify-db                               # 重新回查本地聊天库自动核销
wecom webhook add ops-bot "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..." --chat "示例群"
wecom send "示例群" --text-file draft.txt                               # 推荐：避免 cmd.exe 截断多行正文
wecom send "示例群" --text-file draft.txt --stage-only --execute        # 半自动：仅填入草稿待人工回车
```

---

<div align="center">

  <p>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-dark.svg">
      <img src="./docs/assets/hero.svg" width="620" alt="weflow-cli">
    </picture>
  </p>

  <p><b>简体中文</b> · <a href="./README.en.md">English</a></p>

  <p>
    <a href="https://www.npmjs.com/package/weflow-cli"><img src="https://img.shields.io/npm/v/weflow-cli?style=flat-square" alt="npm"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square" alt="Node.js"></a>
    <a href="#平台与验证状态"><img src="https://img.shields.io/badge/WeChat-4.x%20tested-07C160?style=flat-square&logo=wechat&logoColor=white" alt="WeChat"></a>
    <a href="./SECURITY.md"><img src="https://img.shields.io/badge/local--first-zero%20telemetry-8A2BE2?style=flat-square" alt="local-first"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-f4b400?style=flat-square" alt="License"></a>
  </p>

</div>


**把微信变成你的本地第二大脑。** 聊天记录、公众号、收藏、知识库四件事，全部在本机完成——不登录你的账号，也不上传聊天内容。

**[30 秒看懂](#30-秒看懂)** · **[三分钟上手](#三分钟上手)** · **[能力一览](#能力一览)** · **[文档](#文档)** · **[更新记录](./CHANGELOG.md)** · **[反馈问题](https://github.com/zhuobichen/weflow-cli/issues)** · **[与同类怎么选](#与同类工具怎么选)**

---

## 30 秒看懂

微信只让你在客户端里翻。weflow-cli 把这些数据交回你手里，并且**回答微信自己答不上来的问题**。

装好后，最常用的三件事：

```powershell
weflow-cli export "联系人A" html              # 把一段聊天导出成可分享的网页
weflow-cli search-messages -q "关键词" --since 30d   # 全库找一句话在哪说的
weflow-cli ask "上个月我答应过谁什么"          # 用自然语言问，每条结论挂原话
```

它不做图形界面，把力气花在**让聊天记录变成能被脚本和 AI 调用的数据**：40 个助手工具；MCP 接口共 36 个工具（32 个由助手工具派生 + 4 个手写），接进 Claude Code 等 AI 编辑器。

## 效果一览

**一次问答，结论挂得住原话**（`ask` 的判定与组句都在本机，只有问题本身出网选路由）：

```text
$ weflow-cli ask "上个月我答应过谁什么"

答应过 2 件事，都还没做：
  1. 给「联系人A」发那份报表
     原话 · 2026-11-08 你说：「周五前把报表发你」
  2. 帮「示例群」问场地
     原话 · 2026-11-15 你说：「我去问问场地的事」

看不清的会直说「看不清」，没实现的路由直接说没实现，不凑答案。
```

**微信收藏检索**（读本地 `favorite.db`，支持类型过滤与关键词搜索）：

```text
$ weflow-cli fav list -n 3

收藏列表 (共 1042 条, 显示 3 条):
[2026/8/21 19:42:42] [文章] "豆包型人格"爆火，可千万别学
    来源: 中国研究生
```

它只做一件事：**把已经查得到的东西，整理成你能核对的一段话**。数据怎么流动见 [架构](./ARCHITECTURE.md)。

## 三分钟上手

需要 Node.js 22.13+、Python 3.10+，以及一台已登录微信的电脑。

```powershell
npm install -g weflow-cli
weflow-cli setup        # 建自管 venv 并装 Python 依赖
weflow-cli init         # 关掉微信后运行，按提示重新登录
weflow-cli check        # 体检：依赖、目录、能读几个库
```

`check` 能列出会话就说明真的读到了。想先看一眼再动手：

```powershell
weflow-cli check --report     # 脱敏结论，可直接贴给别人看
weflow-cli sessions
```

安装细节与常见拦截（PowerShell 执行策略、数据目录不在默认位置、Linux 多一步登录授权）见 **[操作与排障手册](./OPERATIONS.md)**；跨电脑部署见 **[部署指南](./docs/SETUP.md)**。

## 能力一览

按你想做的事分组，挑自己的目的跳读：

**导出与检索**

| 你想做的事 | 命令 |
| --- | --- |
| 导出聊天记录（HTML / Markdown / JSON / TXT / Excel） | `weflow-cli export "联系人" html` |
| 查某人某段时间说了什么 | `weflow-cli messages "联系人" -n 20` |
| 找一句话在哪说的（可限时间/群聊） | `weflow-cli search-messages -q "关键词" --since 30d` |
| 微信收藏导出（markdown / json / **csv**） | `weflow-cli fav export csv -o fav.csv` |
| 微信收藏检索 | `weflow-cli fav list -t article -k 关键词` |
| 联系人导出（csv/md/json；**不导出 wxid**） | `weflow-cli contacts --export csv --out ./output` |
| 文件分享汇总（最多的后缀、谁在发；聊天记录卡片单列） | `weflow-cli extras files` · `--days 90 --json` |
| 小程序分享汇总（谁在发、哪些最多；占位文案不当作名字） | `weflow-cli extras mini` · `--days 90 --json` |
| 转账与红包汇总（收了多少、给了谁；红包金额不在消息体里，单列） | `weflow-cli extras money` · `--days 90 --json` |
| 朋友圈归档导出（index.html / posts.json / posts.csv / posts.md；`--media` 把图片视频**落盘**） | `weflow-cli sns export -o output/sns --media` |
| 本地朋友圈动态 / 评论点赞 / 图片视频落地 | `weflow-cli sns timeline --with-comments` · `sns comments` · `sns media --tid <id> --out <目录>` |

**关系洞察**（只读本地库，不联网、不调模型）

| 你想做的事 | 命令 |
| --- | --- |
| 谁在等我回话 | `weflow-cli awaiting --dry-run` |
| 我答应过谁什么，后来做了没有 | `weflow-cli promises --days 180` |
| 和谁的关系在变淡 | `weflow-cli bonds` |
| 那几年的今天我们在聊什么 | `weflow-cli today --years 1,3,5` |
| 我和他共同在哪些群、谁能引荐 | `weflow-cli network --with "联系人A"` · `--intro "联系人A"` |
| 某个号的观点怎么变的 | `weflow-cli timeline --source "某号"` |

**公众号与知识库**

| 你想做的事 | 命令 |
| --- | --- |
| 公众号日报 + AI 摘要分类（可邮件推送） | `weflow-cli daily --date YYYY-MM-DD` |
| 本地日报阅读器 | `weflow-cli daily-server` |
| 知识库语义检索 / RAG 问答 | `weflow-cli search "问题"` · `weflow-cli chat "问题"` |
| 概念图谱（3D / 2D，双击即开） | `weflow-cli wiki graph --open` · `--flat` |

**给 AI 用**

| 你想做的事 | 命令 |
| --- | --- |
| 用自然语言问，每条结论挂原话 | `weflow-cli ask "上个月我答应过谁什么"` |
| 在终端里跟助手对话（记忆与微信共享，同桶时） | `weflow-cli agent "…"` · `agent --json --trace` |
| 接进 Claude Code 等 MCP 客户端 | `weflow-cli mcp-config` |

`ask` 是这些命令的问答外壳：路由 → 取证据 → 判定 → 组句 → 校验。**判不了就写「看不清」**，没实现的路由直接说没实现，不凑答案。默认档位只有你的问题会出网（用于选路由），判定与组句都在本机；`--profile offline` 连问题也不出去。

> **为什么用 Jev 做路由**：助手用一个只做判断、不生成文本的决策模型（Jev）决定"该不该查本机数据、查哪一种"，而不是让生成模型顺手猜。实测 17 问 **0 次路由到错误工具**、单次判断约 1.3s、任何不确定都安全回退（回退与不开时逐字节一致）。数字与边界见 [docs/AGENT.md「为什么用 Jev 做路由」](./docs/AGENT.md)。

## 与同类工具怎么选

| | weflow-cli | [Moect](https://github.com/mofan6/Moect) | [WeFlow](https://weflow.top) |
| --- | --- | --- | --- |
| 形态 | 命令行 + MCP | 桌面 GUI | 桌面 GUI |
| 聊天记录导出 | ✅ HTML/MD/JSON/TXT/Excel/**CSV** | ✅ 七种格式 | ✅ 多种格式 |
| 转账/红包 · 小程序 · 文件汇总 | ✅ `extras money/mini/files` | ❌ | ❌ |
| 公众号日报（抓取＋AI 摘要＋邮件） | ✅ | ❌ | ❌ |
| 个人知识库 / 语义检索 / 概念图谱 | ✅ | ❌ | ❌ |
| MCP / 给 AI 编辑器的工具接口 | ✅ 36 个工具 | ❌ | ❌ |
| 自然语言问答（结果挂证据） | ✅ | ❌ | ❌ |
| Windows | ✅ | ✅ | ✅ |
| Linux | ✅ 已验证 | ❌ | ⚠️ 官方包仅 Windows；有社区构建 |
| macOS | ✅ 已验证 | ❌ | ⚠️ 官方包仅 Windows；站点称多平台 |
| 图形界面 | ❌ | ✅ | ✅ |
| 许可证 | MIT | GPL-3.0 | 未标注 |

> 平台一栏按对方 README / 安装包核对（2026-12-13），**以官方为准**：Moect 确证仅 **Windows x64**（安装包仅 `.exe`/`.zip`）。WeFlow 情况复杂——对比表链接的官方仓库（hicccc77/WeFlow）安装包仅 Windows x64，但 weflow.top 站点宣称多平台、社区分支有 macOS/Linux 构建，故不下硬结论。**weflow-cli 是三平台都官方实测可用的一方**（见下「平台与验证状态」）。

**一条线分清**：想要**双击就能用的图形界面**，选 Moect / WeFlow；想让聊天记录**变成能被脚本和 AI 调用的数据**，选 weflow-cli。我们不做 GUI，把力气花在了导出格式的可用性、公众号日报、知识库和 MCP 工具接口上。

> 注：本项目的名字是 **weflow-cli**，与上表的 WeFlow 是不同的项目，无隶属关系。

## 谁在用（Used by）

weflow-cli 的 CLI / JSON 输出被别的项目当作**微信数据层**来集成——不是"被文章提了一句"，是别人把产品建在它上面。以下均为代码级核实（2026-12 普查）：

| 项目 | 对接方式 |
| --- | --- |
| [WeChatAgent](https://github.com/sourcepro5/WeChatAgent)（2.3k+ ★） | 把 weflow-cli 作为**内置组件**打包（`components/weflow-cli/`） |
| [she-love-me · 她不一样](https://github.com/863401402/she-love-me)（1k+ ★） | 微信聊天恋爱分析 Agent Skill，`scripts/convert_weflow_cli.py` **调 weflow-cli 导出**，并以其为 Windows 首选导出入口 |
| [wechat-bridge](https://github.com/zakir300408/wechat-bridge) | **npm 依赖**钉死 `weflow-cli` 版本，MCP 链接 + 网关 |

> 这类集成的价值高于评测：评测是意见，集成是依赖。如果你的项目也在用 weflow-cli，欢迎提 issue 让我们加进来。

## 平台与验证状态

| 平台 | 已验证的微信版本 | 验证到哪一步 |
| --- | --- | --- |
| Windows 10/11 x64 | **4.1.15.56**（4.2.1.11 亦实测取密钥＋读库） | 读库、导出、日报、收藏、朋友圈、MCP 全部实跑 |
| Linux（Ubuntu 24.04） | **4.1.13.26**、**4.1.13.29** | `capture-passphrase` → 4.1.13.26 实测 21 个库中 20 个通过、4.1.13.29 实测 20/20 通过；会话/消息/日报实跑在 4.1.13.26 上，4.1.13.29 上另实测了会话/消息 |
| macOS（Ventura 13.7.8） | **4.2.1** | 数据目录/账号/版本探测、V2 图片解密、**读库**（`dbkey --scan-macos --save` 拿到 20/21 个库的密钥，`sessions`/`messages` 读到真实数据）都已实跑 |

**没有验证过的**：其他 Linux 发行版（Debian/Fedora/Arch 未实测）、Windows ARM。这些环境不保证可用——先跑 `weflow-cli check`，它会报出卡在哪一步。

macOS 详见 [docs/MACOS.md](./docs/MACOS.md)，Linux 详见 [docs/LINUX.md](./docs/LINUX.md) 与 [English](./docs/LINUX.en.md)。

## 边界与隐私

- **本地优先**：默认在本机处理数据，不内置遥测。只有你显式启用的功能会联网——公众号抓取、微信读书同步、你配置的云端 AI、可选的 Bot 通道。**数据库本身从不作为整体上传。**
- **只读打开**：数据库一律只读，不会在微信的库旁留下文件。读库、查询、导出、日报都不需要管理员权限；只有 Linux 上「捕获口令」那一步会请求一次 `sudo`，可用 `--no-sudo` 禁掉。
- **合法使用**：仅限**你自己拥有并登录的微信账号**、在你自己控制的设备上、处理你本人拥有或明确获授权访问的数据。未经他人明确同意，不得用它监控配偶、员工或任何第三方，也不得部署到他人设备或远程静默运行。请同时留意微信服务条款、账号风控与当地法律——第三方工具可能触发账号限制。本项目不构成法律意见。

完整的安全边界（密钥加密、独立密钥缓存、可选明文缓存之间的差别）见 **[SECURITY.md](./SECURITY.md)**。

## 文档

完整导航（按"我想做 X → 看哪篇"组织，含全部 42 篇）见 **[docs/README.md](./docs/README.md)**。下面是最常用的入口。

**用户指南**（从这里开始）

| 想知道什么 | 去哪看 |
| --- | --- |
| 不知道从哪开始 / 常见问题 | [docs/FAQ.md](./docs/FAQ.md) |
| 全部命令清单 | [docs/COMMANDS.md](./docs/COMMANDS.md) |
| 安装、排障、日常操作 | [OPERATIONS.md](./OPERATIONS.md) |
| 跨电脑部署 | [docs/SETUP.md](./docs/SETUP.md) |
| 朋友圈归档与媒体 | [docs/SNS_GUIDE.md](./docs/SNS_GUIDE.md) |
| AI 助手（记忆、工具、面板、场景、技能） | [docs/AGENT.md](./docs/AGENT.md) |
| MCP 集成（36 个工具、权限边界） | [docs/MCP.md](./docs/MCP.md) |
| macOS / Linux 平台说明 | [docs/MACOS.md](./docs/MACOS.md) · [docs/LINUX.md](./docs/LINUX.md) |
| **在下游项目里接入**（契约 / 退出码 / 三种接法） | [docs/DOWNSTREAM.md](./docs/DOWNSTREAM.md) |
| 升级（跨版本会不会改坏我） | [docs/UPGRADING.md](./docs/UPGRADING.md) |

**深入 / 维护者参考**

| 想知道什么 | 去哪看 |
| --- | --- |
| 架构与模块边界 | [ARCHITECTURE.md](./ARCHITECTURE.md) |
| 项目当前能力与限制 | [docs/PROJECT_STATE.md](./docs/PROJECT_STATE.md) |
| 设计取舍（为什么这么做） | [docs/DECISIONS.md](./docs/DECISIONS.md) |
| 安全与隐私 | [SECURITY.md](./SECURITY.md) |
| 怎么给它加功能 | [docs/EXTENDING.md](./docs/EXTENDING.md) |
| 测试与环境纪律 | [docs/TESTING.md](./docs/TESTING.md) |

AI 成本：日报只有「AI」「学术」两类会送模型生成摘要，其余只打标签；每期日报结尾会写明这一期花了多少（token 数与决策模型费用）。

## 从源码运行

```powershell
git clone https://github.com/zhuobichen/weflow-cli.git
cd weflow-cli
npm install
npm run build
npm run dev -- check
```

跑测试：`npm test`（TypeScript）与 `python -m pytest test/`（Python）。贡献前请读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 致谢

感谢以下开源项目与社区的工作：[sqlcipher](https://github.com/sqlcipher/sqlcipher)、[pywxdump](https://github.com/xaoyaoo/PyWXDump)、[WeChatMsg](https://github.com/LC044/WeChatMsg)、[chatlog](https://github.com/sjzar/chatlog)，以及所有提交过 Issue 与 PR 的人。

> *今人不见古时月，今月曾经照古人*
>
> 夫天地者，万物之逆旅也；光阴者，百代之过客也。

## 许可证

[MIT](./LICENSE)。本项目与微信、腾讯及相关项目不存在官方隶属关系。
