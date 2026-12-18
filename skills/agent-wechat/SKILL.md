---
name: agent-wechat
description: Read, search, mirror, and analyze local WeChat (微信) chat history, contacts, statistics, and media via CLI-First (`wx` / `agent-wechat`), without requiring an MCP server. Use when the user asks to check WeChat messages, search WeChat chat logs, summarize a WeChat group, build a local chat mirror, inspect chat stats, or extract chat media/files.
---

# agent-wechat（微信本地只读 CLI-First 技能 v2.0）

通过全局零噪声命令 `wx`（同义入口 `agent-wechat`）直接读取本机已解密的微信 4.x 本地数据库，**完全不依赖 MCP Server**。

## 1. 环境自检与一键自愈

遇到“未初始化”“数据库不可读”或微信刚升级版本时，先只读体检或一键自愈（不重启微信）：

```powershell
wx doctor --format json   # 纯只读检查（已脱敏，绝不打印密钥或聊天内容）
wx ready --format json    # 自动补齐 Python venv、内存扫描取钥并刷新全文索引
```

## 2. 核心命令速查（10 大 AI-Native 命令 + `raw` 透传）

```powershell
# 1) 列出会话 / 通讯录（--type: all | group | dm | official）
wx ls -n 30 --since 7d
wx ls -k "关键词" --type group --show-id
wx contacts -k "姓名" -n 20

# 2) 读取指定会话（默认按时间正序；支持 --order desc、--with-media 内联图片/文件绝对路径）
wx read "会话或联系人名" --since 24h --max-chars 12000
wx read "联系人" -n 40 --with-media --format md

# 3) 跨全部本地分片毫秒搜索（加 -C N 带出前后 N 条上下文并自动合并重叠窗口）
wx grep "关键词" --since 7d -n 20 --with-text
wx grep "报价 交期" --all --chat "客户群" -C 3 --format text

# 4) 聚合近期多个活跃会话（写日报/周报前一把拉齐）
wx digest --since 24h --max-sessions 15 --max-per-chat 30 --max-chars 20000

# 5) 增量同步到本地纯文本/Markdown 镜像目录（按月归档 + INDEX.md，AI 可直接 rg/read_file）
wx mirror --out "%LOCALAPPDATA%\agent-wechat-flow\mirror" --since 30d --format md

# 6) 查看全库或指定会话统计画像（消息数、类型分布、发言排行、日分布）
wx stats
wx stats "会话名" -n 2000

# 7) 提取指定会话图片/文档/语音到本地外部目录并返回绝对路径
wx media "会话名" -n 100 --full-images

# 8) 完整向下兼容原版全部功能（HTML/Excel 导出、收藏、朋友圈、微信读书等）
wx raw export "会话名" md --output "<外部目录>"
wx raw fav list -n 20
```

## 3. 安全与上下文纪律（硬约束）

1. **`.git` 防泄露门禁**：`wx mirror`、`wx media` 与所有 `--out <file>` 默认拒绝写入任何 Git 仓库或 Obsidian 知识库（触发 `UNSAFE_OUTPUT_PATH`），避免私人聊天记录误入版本控制；导出产物必须放在仓库外部目录。
2. **控制上下文体积**：优先使用 `--since`、`--limit` 与 `--max-chars`（`read`/`grep` 默认 `12000`，`digest` 默认 `20000`）；给 AI 总结优先用 `--format text` 或 `md`，脚本解析用 `--format json` / `jsonl`。
3. **只读本地边界**：仅用于读取用户本人在当前电脑合法登录的微信账号历史，绝不向任何个人或群聊发送消息，严禁将密钥、盐值、`wxid` 或私人聊天正文写入 Git 仓或公开文档。
