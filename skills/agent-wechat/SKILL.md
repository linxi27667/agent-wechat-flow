---
name: agent-wechat
description: Read, search, mirror, brief, watch, extract documents/media/voices, open/reply safely, and push chunked Markdown webhooks for WeChat (微信) and Enterprise WeChat (企业微信 / WXWork) via CLI-First (`wx` / `wecom` / `im` / `agent-wechat`), without requiring an MCP server. Use when the user asks to check WeChat or Enterprise WeChat messages, read multiple groups at once, extract PDF/Office/scanned-PDF attachments, inspect voice transcripts, push briefing/digest to group bots, open/reply to a chat safely, inspect send-log, or dispatch verified UI messages with explicit confirmation.
---

# agent-wechat（微信 & 企业微信读写一体 CLI-First 技能 v4.1）

通过全局零噪声命令 `wx`（个人微信，`agent-wechat` 同义）、`wecom`（企业微信 WXWork 5.x，等价 `wx --source wecom`）与 `im`（跨微信 + 企微双源聚合，等价 `wx --source all`）读取本机合法登录账号的本地聊天数据库、媒体与文档附件，**完全不依赖 MCP Server 或任何外部桌面仓库**；发送端默认内置零外部依赖 Win32+WinRT OCR 原生引擎（`builtin-win32`，同时兼容企微群机器人 Webhook 自动分片与可选 `--bridge-dir`），形成**“探针自检 → 读与多模态解析 → 简报分片/回复预览 → 显式确认投递 → 本地库与台账核验”**单仓自闭环。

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

# 8) 安全打开会话 / 上下文联动回复 / 安全发送 / 台账核查（默认全部 dry-run！）
wecom webhook add ops-bot "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."
wecom webhook list                                      # 始终脱敏显示 ***xxxx
wecom open "联系人或群名"                               # 仅预检桌面会话跳转（navigateOnly，加 --execute 才切窗，绝不发消息）
wecom reply "联系人或群名" --context 6 -m "收到，马上核对"  # 先读最近 6 条上下文 + 预检草稿（加 --execute 才发送并回验）
wecom send ops-bot --via webhook -m "今日日报..." --markdown --auto-chunk  # 支持 >4096B Markdown 自动安全分段
wecom send ops-bot --via webhook -m "今日日报..." --execute
wecom send "联系人或群名" -m "确认收到" --human-guard-ms 400 --restore-cursor
wx send "文件传输助手" -m "测试文本" --image "C:\...\a.png" --submit-key return --execute # 默认内置零依赖引擎发送并回读 DB 核验 (`verified`)
im send-log -n 20                                       # 查看本地发送台账与四态（决定可否安全重发）

# 9) 增量本地镜像 / 统计画像 / 单独提取媒体 / 清理快照
wx mirror --out "%LOCALAPPDATA%\agent-wechat-flow\mirror" --since 30d --format md
wecom mirror --out "%LOCALAPPDATA%\agent-wechat-flow\wecom-mirror" --since 30d --format md
wecom stats
wx media "会话名" -n 100 --types image,file,video,voice
wecom media "会话名" -n 100
wecom clean
```

## 3. 安全与上下文纪律（硬约束）

1. **发送默认预检、严禁超时自动重发**：`send` 默认 `--dry-run` 不产生任何发送副作用，必须人工或用户明确确认后才加 `--execute`；内部带 10 分钟同内容 SHA-256 幂等防重；当返回 `delivery=unknown` / `retry=unsafe` 或超时时，**严禁自动重发**，必须先通过 `read` 或截图核实实际状态。
2. **`.git` 防泄露门禁**：`mirror`、`media --out`、`doc --render-scanned`、`send --save-shot` 与所有 `--out <file>` 默认拒绝写入任何 Git 仓库或 Obsidian 知识库（触发 `UNSAFE_OUTPUT_PATH`），导出产物必须放在仓库外部目录。
3. **控制上下文体积**：优先使用 `--since`、`--limit` 与 `--max-chars`（`read`/`grep`/`doc`/`voice` 默认 `12000`，`digest` 默认 `20000`，`briefing` 默认 `16000`）；给 AI 总结优先用 `--format text` 或 `md`，脚本解析用 `--format json` / `jsonl`。
4. **本地边界与凭据脱敏**：绝不将 DB 密钥、盐值、DPAPI 密文、Webhook `key=` 全文、账号数字 ID 或聊天正文写入 Git 仓或公开文档；读到聊天记录中若含密码，回复中必须脱敏。
