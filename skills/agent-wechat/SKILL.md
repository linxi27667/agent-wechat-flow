---
name: agent-wechat
description: Read, search, mirror, and analyze local WeChat (微信) and Enterprise WeChat (企业微信 / WXWork) chat history, contacts, statistics, and media via CLI-First (`wx` / `wecom` / `agent-wechat`), without requiring an MCP server. Use when the user asks to check WeChat or Enterprise WeChat (企微) messages, search chat logs, summarize a group, build a local chat mirror, inspect chat stats, or extract chat media/files.
---

# agent-wechat（微信 & 企业微信本地只读 CLI-First 技能 v2.1）

通过全局零噪声命令 `wx`（个人微信，`agent-wechat` 同义）与 `wecom`（企业微信 WXWork 5.x，等价 `wx --source wecom`）直接读取本机合法登录账号的本地聊天数据库，**完全不依赖 MCP Server**。

## 1. 环境自检与一键自愈

遇到“未初始化”“数据库不可读”或客户端刚升级时，先只读体检或一键自愈（**绝不重启微信/企微客户端**）：

```powershell
# 个人微信（WeChat 4.x）
wx doctor --format json   # 纯只读检查（已脱敏，绝不打印密钥或聊天内容）
wx ready --format json    # 自动补齐 Python venv、内存扫描取钥并刷新全文索引

# 企业微信（WXWork 5.x）
wecom doctor --format json # 检查 wecom-bridge.exe、WXWork 账号与 DPAPI 密钥状态
wecom ready --format json  # 只读扫出 RawWxSqlite3Key（DPAPI 加密缓存）+ 同步快照 + 建全文索引
```

> 若新机器首次使用 `wecom` 且 `native/bin/wecom-bridge.exe` 不存在，先在仓内 `native/wecom-bridge` 执行 `cargo build --release` 并拷贝到 `native/bin/wecom-bridge.exe`。

## 2. 核心命令速查（个人微信 `wx` 与企业微信 `wecom` 命令语法完全一致）

```powershell
# 1) 列出会话 / 通讯录（--type: all | group | dm | official）
wx ls -n 30 --since 7d
wecom ls -n 30 --since 7d
wecom contacts -k "姓名或部门" -n 20

# 2) 读取指定会话（默认按时间正序；个人微信额外支持 --with-media 内联图片/文件绝对路径）
wx read "会话或联系人名" --since 24h --with-media --max-chars 12000
wecom read "联系人或群名" -n 50 --max-chars 12000

# 3) 跨全部历史消息毫秒搜索（加 -C N 带出前后 N 条上下文并自动合并重叠窗口）
wx grep "关键词" --since 7d -n 20 --with-text
wecom grep "质量闭环" -C 2 --since 30d --format text

# 4) 聚合近期多个活跃会话（写日报/周报前一把拉齐）
wecom digest --since 24h --max-sessions 15 --max-per-chat 30 --max-chars 20000

# 5) 增量同步到本地纯文本/Markdown 镜像目录（按月归档 + INDEX.md，AI 可直接 rg/read_file）
wx mirror --out "%LOCALAPPDATA%\agent-wechat-flow\mirror" --since 30d --format md
wecom mirror --out "%LOCALAPPDATA%\agent-wechat-flow\wecom-mirror" --since 30d --format md

# 6) 查看全库或指定会话统计画像（消息数、类型分布、发言排行、日分布）
wecom stats
wecom stats "会话名" -n 2000

# 7) 个人微信提取媒体 / 企业微信清理临时解密快照（不删 DPAPI 密钥）
wx media "会话名" -n 100 --full-images
wecom clean

# 8) 个人微信完整向下兼容原版命令（HTML/Excel 导出、收藏、朋友圈等）
wx raw export "会话名" md --output "<外部目录>"
wx raw fav list -n 20
```

## 3. 安全与上下文纪律（硬约束）

1. **`.git` 防泄露门禁**：`mirror`、`media` 与所有 `--out <file>` 默认拒绝写入任何 Git 仓库或 Obsidian 知识库（触发 `UNSAFE_OUTPUT_PATH`），避免私人或公司聊天记录误入版本控制；导出产物必须放在仓库外部目录。
2. **控制上下文体积**：优先使用 `--since`、`--limit` 与 `--max-chars`（`read`/`grep` 默认 `12000`，`digest` 默认 `20000`）；给 AI 总结优先用 `--format text` 或 `md`，脚本解析用 `--format json` / `jsonl`。
3. **只读本地边界**：仅用于读取用户本人在当前电脑合法登录的账号历史，绝不向任何个人或群聊发送消息，绝不将密钥、盐值、DPAPI 密文、账号数字 ID 或聊天正文写入 Git 仓或公开文档；读到聊天记录中若含密码，回复中必须脱敏。
