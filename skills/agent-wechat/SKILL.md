---
name: agent-wechat
description: Read, search, mirror, brief, watch, extract documents/media/voices, open/reply safely, and push chunked Markdown webhooks for WeChat (微信) and Enterprise WeChat (企业微信 / WXWork) via CLI-First (`wx` / `wecom` / `im` / `agent-wechat`), without requiring an MCP server. Use when the user asks to check WeChat or Enterprise WeChat messages, read multiple groups at once, extract PDF/Office/scanned-PDF attachments, inspect voice transcripts, push briefing/digest to group bots, open/reply to a chat safely, inspect send-log, or dispatch verified UI messages with explicit confirmation.
---

# agent-wechat（微信 & 企业微信读写一体 CLI-First 技能 v5.0.0）

> **v5.0.0 双轨架构**：默认 **`--backend local`**（官方客户端本地快照 + 企微 4-DB WAL + 防风控桌面/Webhook，零协议封号风险）；新增本地回环 Hub 守护进程（`im serve --ui`）、SHA-256 分权令牌（`wx tokens`）、离线官方 Profile 探测（`wx profiles inspect`）、统一 `moments`/`fav` 只读查询、OpenClaw 22 工具扩展（`wx openclaw status|config|check-access`），以及默认禁用、受策略硬锁与 `--ack-ban-risk` 保护的可选外部协议适配器（`wx protocol ...` / `--backend protocol`）。

通过全局零噪声命令 `wx`（个人微信，`agent-wechat` 同义）、`wecom`（企业微信 WXWork 5.x，等价 `wx --source wecom`）与 `im`（跨微信 + 企微双源聚合，等价 `wx --source all`）读取本机合法登录账号的本地聊天数据库、媒体与文档附件，**完全不依赖 MCP Server 或任何外部桌面仓库**；企微发送采用 **Webhook 优先 + 低噪顺滑桌面通道**（已绑定群机器人 Webhook 自动直推，其余走内置零外部依赖 Win32+WinRT OCR 原生引擎 `builtin-win32`：Per-Monitor V2 DPI、阴影/无激活壳窗过滤、跨进程全局桌面互斥锁与锁序防 TOCTOU、原子持久化台账、崩溃自愈与永久未决防重、预发水位线回验、摘要绑定与必审策略、附件结构校验、`PrintWindow` 后台无感预检、`direct` 低事件模式、自动防突发间隔、`--stage-only` 半自动草稿、全窗风控补扫与分源冷却熔断），形成**“探针自检 → 读与多模态解析 → Webhook/草稿预检 → 显式确认投递 → 水位线回验与对账闭环”**单仓自闭环。

## 1. 环境自检与一键自愈

遇到“未初始化”“数据库不可读”或客户端刚升级时，先只读体检或一键自愈（**绝不重启微信/企微客户端**）：

```powershell
# 个人微信（WeChat 4.x）
wx doctor --format json     # 纯只读检查（已脱敏，自动诊断换机密钥不匹配、失效路径、微信未运行与缺依赖）
wx ready --format json      # 自动补齐 Python venv（重试回退清华镜像）、内存扫描取钥并刷新全文索引
wx ready --rescan           # 更换电脑、用户名变更或微信数据目录移动后强制重扫并覆盖失效配置

# 企业微信（WXWork 5.x）
wecom doctor --format json  # 检查 wecom-bridge.exe、WXWork 账号与 DPAPI 密钥状态
wecom ready --format json   # DPAPI 取钥 + 4-DB WAL 增量快照同步 + 真增量 FTS5 索引

# 双源一次检查（含多模态引擎 fitz/pypdf/openpyxl/docx/pptx、ffmpeg、.dat 密钥与桌面桥接/Webhook 能力探针）
im doctor
im doctor --format json
```

> 若新机器首次使用 `wecom` 且 `native/bin/wecom-bridge.exe` 不存在，先在仓内 `native/wecom-bridge` 执行 `cargo build --release` 并拷贝到 `native/bin/wecom-bridge.exe`（或直接运行 `scripts/setup-wecom.ps1`）。

## 2. 核心命令速查（`wx` / `wecom` / `im` 语法统一）

```powershell
# 1) 列出会话 / 通讯录 / 企微群成员与组织架构（--type: all | group | dm | official）
wx ls -n 30 --since 7d
wecom ls -n 30 --since 7d
im ls --since 24h -n 20                 # 同时聚合微信 + 企微最近会话（带 [微信]/[企微] 标签）
wecom contacts -k "姓名或部门" -n 20
wecom members "群名" -n 100              # 企微群聊活跃成员、群昵称、部门职务与发言数
wecom org "部门或姓名" -n 50             # 企微本地通讯录组织架构清单

# 2) 单群或并发多群读取（逗号分隔多个群可跨微信+企微并发拉取；--with-media 自动绑定图片/文档/语音路径）
wx read "会话或联系人名" --since 24h --with-media --max-chars 12000
wecom read "会话或联系人名" -n 50 --with-media --extract-files --max-chars 12000
im read "企微群A,企微群B,微信群C,微信群D" -n 12 --with-media --max-chars 16000

# 3) 文档正文提取（PDF/Word/Excel/PPT/Markdown；扫描件 PDF 自动检测并用 --render-scanned 转高清 PNG）
im doc "文件名关键词" --max-chars 12000
wecom doc "实盘表扫描件" --render-scanned --max-pages 3
wx doc "C:\path\to\file.pdf"

# 4) 语音消息汇总与原生/离线转文字（企微 msg_voice2text + 微信 4.x 原生转文字 + .silk/.opus 路径）
wecom voice "会话名" -n 100
wx voice "会话名" -n 500
im voice "唯一会话名" --transcribe

# 5) 跨全部历史消息毫秒搜索（加 -C N 带出前后 N 条上下文并自动合并重叠窗口）
wx grep "关键词" --since 7d -n 20 --with-text
wecom grep "关键词" -C 2 --since 30d --format text
im grep "关键词" -C 2 -n 15              # 双库并行搜索并按时间合并

# 6) 日报聚合 & 高密行动简报（支持 --with-media 及 --push-webhook 自动分片推送，默认 dry-run）
im digest --type group --since 24h --with-media --max-sessions 10 --max-chars 20000
im briefing --since 24h --max-sessions 15 --max-per-chat 50 --format text
im briefing --since 24h --push-webhook ops-bot               # 默认 dry-run 预检分片数与脱敏目标
im digest --since 24h --push-webhook ops-bot --execute      # 显式分片推送 Markdown 日报到企微群机器人

# 7) 实时只读流式监听（适合轮询监控特定群/关键词）
wecom watch --since 10m --interval 3
im watch --chats "群名A,群名B" --keyword "异常" --format jsonl --duration 60
wecom watch --once

# 8) 安全打开会话 / 上下文联动回复 / 安全发送 / 台账核查与对账（默认全部 dry-run！）
#    企微发送优先匹配已绑定群机器人 Webhook（--chat 绑定群名），其余走低噪顺滑桌面通道（需个人实名加 --personal）
wecom webhook add ops-bot "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..." --chat "示例群"
wecom webhook list                                      # 始终脱敏显示 ***xxxx
wecom open "联系人或群名"                               # 仅预检桌面会话跳转（navigateOnly，加 --execute 才切窗，绝不发消息）
wecom reply "联系人或群名" --context 6 --text-file draft.txt  # 先读最近 6 条上下文 + 预检草稿（加 --execute 才发送并回验）
wecom send ops-bot --via webhook -m "今日日报..." --markdown --auto-chunk  # 支持 >4096B Markdown 自动安全分段
wecom send ops-bot --via webhook -m "今日日报..." --execute
wecom send "联系人或群名" --text-file draft.txt --stage-only --execute     # 半自动安全模式：仅填草稿待人工按回车
wecom send "联系人或群名" --text-file draft.txt --confirm-digest <12位前缀> --execute # 必审目标须绑定 dry-run 摘要
wx send "文件传输助手" -m "测试文本" --image "C:\...\a.png" --submit-key return --execute # 内置引擎发送 + 水位线回读核验
im send-log -n 20                                       # 查看本地发送台账与状态（sending/verified/executed_unverified/unknown/not_delivered）
im send-log --unresolved -n 20                          # 仅看未决/中断发送条目
im send-reconcile --recover-interrupted                 # 回收已退出进程的孤儿 sending 记录并收敛为 unknown/unsafe
wx send-reconcile <attemptId> --verify-db               # 重新回查本地聊天库自动核销未决记录

# 9) 增量本地镜像 / 统计画像 / 单独提取媒体 / 清理快照
wx mirror --out "%LOCALAPPDATA%\agent-wechat-flow\mirror" --since 30d --format md
wecom mirror --out "%LOCALAPPDATA%\agent-wechat-flow\wecom-mirror" --since 30d --format md
wecom stats
wx media "会话名" -n 100 --types image,file,video,voice
wecom media "会话名" -n 100
wecom clean
```

## 3. 安全与上下文纪律（硬约束）

1. **Webhook 优先 + 后台预检连贯突击桌面（企微/微信）**：`wecom send --via auto` 对已用 `--chat` 绑定群名的内部群自动直推群机器人 Webhook，其余走加固后的本地桌面通道——非最小化窗口先经 `PrintWindow` 后台无感完成 OCR 预检与定位，再以紧凑连贯批处理（`direct` 低事件模式、自动还窗还鼠，避免与人工操作长期拉扯）；确需保留聊天窗不切回时加 `--no-restore-focus`，敏感内容可先用 `--stage-only` 填草稿由人工按回车。
2. **多行正文禁裸走 `cmd.exe -m`**：多行文本务必使用 `--text-file <utf8文件>` 或 `--stdin`（Windows 下优先通过 `.ps1` shim 调用，避免 `cmd.exe %*` 在首个换行符截断后续参数与 `--execute`）。
3. **原子台账、全局锁串行、永久未决防重与摘要必审**：`send` 默认 `--dry-run`，须人工或用户明确确认后才加 `--execute`；所有 `wx` / `wecom` 桌面写操作经跨进程全局互斥锁串行化（并发返回 `DESKTOP_BUSY`、`retry=safe`），频控/冷却/防重与 `sending` 预占位均在锁内完成；未决记录跨重启永久阻断同内容重发，须通过 `send-reconcile` 核销后放行；支持 `WX_CONFIRM_POLICY_PATH`（默认 `%LOCALAPPDATA%\agent-wechat-flow\confirm-policy.json`）配置必审目标并强制校验 `--confirm-digest`；附件外发前强制校验敏感路径、魔数结构与 SHA-256。分源滑动窗口频控（`wechat`: 5/分·25/时·120/日；`wecom`: 3/分·18/时·60/日）、自动防突发间隔（`wechat` 1s / `wecom` 4s）、连续失败保护冷却（`wecom` 3 次 / 300s）与风控弹窗全窗补扫熔断（`wechat` 1800s / `wecom` 3600s）；返回 `delivery=unknown` / `retry=unsafe` 或超时时，**严禁自动重发**。
4. **`.git` 防泄露门禁**：`mirror`、`media --out`、`doc --render-scanned`、`send --save-shot` 与所有 `--out <file>` 默认拒绝写入任何 Git 仓库或 Obsidian 知识库（触发 `UNSAFE_OUTPUT_PATH`），导出产物必须放在仓库外部目录。
5. **控制上下文体积**：优先使用 `--since`、`--limit` 与 `--max-chars`（`read`/`grep`/`doc`/`voice` 默认 `12000`，`digest` 默认 `20000`，`briefing` 默认 `16000`）；给 AI 总结优先用 `--format text` 或 `md`，脚本解析用 `--format json` / `jsonl`。
6. **本地边界与凭据脱敏**：绝不将 DB 密钥、盐值、DPAPI 密文、Webhook `key=` 全文、账号数字 ID 或聊天正文写入 Git 仓或公开文档；读到聊天记录中若含密码，回复中必须脱敏。
