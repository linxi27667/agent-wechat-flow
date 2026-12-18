---
name: agent-wechat
description: Read, search, mirror, brief, watch, and analyze local WeChat (微信) and Enterprise WeChat (企业微信 / WXWork) chat history, org directory, group members, statistics, and media via CLI-First (`wx` / `wecom` / `im` / `agent-wechat`), without requiring an MCP server. Use when the user asks to check WeChat or Enterprise WeChat (企微) messages, search chat logs, summarize a group, extract action briefings, stream live messages, inspect org/group members, build a local chat mirror, or locate chat media/files.
---

# agent-wechat（微信 & 企业微信本地只读 CLI-First 技能 v3.0）

通过全局零噪声命令 `wx`（个人微信，`agent-wechat` 同义）、`wecom`（企业微信 WXWork 5.x，等价 `wx --source wecom`）与 `im`（跨微信 + 企微双源聚合，等价 `wx --source all`）直接读取本机合法登录账号的本地聊天数据库，**完全不依赖 MCP Server**。

## 1. 环境自检与一键自愈

遇到“未初始化”“数据库不可读”或客户端刚升级时，先只读体检或一键自愈（**绝不重启微信/企微客户端**）：

```powershell
# 个人微信（WeChat 4.x）
wx doctor --format json     # 纯只读检查（已脱敏，绝不打印密钥或聊天内容）
wx ready --format json      # 自动补齐 Python venv、内存扫描取钥并刷新全文索引

# 企业微信（WXWork 5.x）
wecom doctor --format json  # 检查 wecom-bridge.exe、WXWork 账号与 DPAPI 密钥状态
wecom ready --format json   # DPAPI 取钥 + 4-DB WAL 增量快照同步 + 真增量 FTS5 索引

# 双源一次检查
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

# 2) 读取指定会话（默认正序；--with-media 在微信批解密导出，在企微关联 Cache 明文绝对路径）
wx read "会话或联系人名" --since 24h --with-media --max-chars 12000
wecom read "会话或联系人名" -n 50 --with-media --max-chars 12000
im read "唯一会话名" --since 24h --with-media

# 3) 跨全部历史消息毫秒搜索（加 -C N 带出前后 N 条上下文并自动合并重叠窗口）
wx grep "关键词" --since 7d -n 20 --with-text
wecom grep "关键词" -C 2 --since 30d --format text
im grep "关键词" -C 2 -n 15              # 双库并行搜索并按时间合并

# 4) 日报聚合 & 高密行动简报（自动提炼 @提及、决策拍板、阻塞异常、待办与近期文件/卡片）
wecom digest --since 24h --max-sessions 15 --max-per-chat 30 --max-chars 20000
im briefing --since 24h --max-sessions 15 --max-per-chat 50 --format text

# 5) 实时只读流式监听（适合轮询监控特定群/关键词）
wecom watch --since 10m --interval 3
im watch --chats "群名A,群名B" --keyword "异常" --format jsonl --duration 60
wecom watch --once

# 6) 增量同步到本地纯文本/Markdown 镜像目录（按月归档 + INDEX.md，AI 可直接检索/read_file）
wx mirror --out "%LOCALAPPDATA%\agent-wechat-flow\mirror" --since 30d --format md
wecom mirror --out "%LOCALAPPDATA%\agent-wechat-flow\wecom-mirror" --since 30d --format md

# 7) 统计画像 / 媒体定位与导出 / 清理临时快照（不删 DPAPI 密钥）
wecom stats
wecom stats "会话名" -n 2000
wx media "会话名" -n 100 --full-images
wecom media "会话名" -n 100              # 直接定位 WXWork\Cache 下图片/文件/视频本地路径（可加 --out 安全拷贝）
wecom clean
```

## 3. 安全与上下文纪律（硬约束）

1. **`.git` 防泄露门禁**：`mirror`、`media --out` 与所有 `--out <file>` 默认拒绝写入任何 Git 仓库或 Obsidian 知识库（触发 `UNSAFE_OUTPUT_PATH`），导出产物必须放在仓库外部目录。
2. **控制上下文体积**：优先使用 `--since`、`--limit` 与 `--max-chars`（`read`/`grep` 默认 `12000`，`digest` 默认 `20000`，`briefing` 默认 `16000`）；给 AI 总结优先用 `--format text` 或 `md`，脚本解析用 `--format json` / `jsonl`。
3. **只读本地边界**：仅用于读取用户本人在当前电脑合法登录的账号历史，绝不向任何个人或群聊发送消息，绝不将密钥、盐值、DPAPI 密文、账号数字 ID 或聊天正文写入 Git 仓或公开文档；读到聊天记录中若含密码，回复中必须脱敏。
