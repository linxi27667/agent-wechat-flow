---
name: agent-wechat
description: Read, search, and summarize local WeChat (微信) chat history, contacts, and exported files via CLI-First (`wx` / `agent-wechat`), without requiring an MCP server. Use when the user asks to check WeChat messages, search WeChat chat logs, summarize a WeChat group, find what someone said on WeChat, or export WeChat conversations/media.
---

# agent-wechat（微信本地只读 CLI-First 技能）

通过全局命令 `wx`（同义入口 `agent-wechat`）直接读取本机已解密的微信 4.x 本地数据库，像读纯文本一样处理聊天记录，**无需加载或依赖 MCP Server**。

## 1. 环境自检与一键自愈

遇到“未初始化”“数据库不可读”或微信刚升级版本时，先执行只读体检或一键自愈：

```powershell
wx doctor --format json   # 纯只读检查（已脱敏，绝不打印密钥或聊天内容）
wx ready --format json    # 自动补齐 Python venv、内存扫描取钥并刷新全文索引（不重启微信）
```

## 2. 日常三板斧（默认输出紧凑纯文本，极省上下文）

```powershell
# 1) 列出会话（--type: all | group | dm | official）
wx ls -n 30
wx ls -k "项目" --type group -n 20

# 2) 按时间正序读取指定会话（支持相对时间 30m/24h/7d/2w 或 YYYY-MM-DD）
wx read "会话或联系人名" --since 24h --max-chars 12000
wx read "群聊名" -n 50 --format md

# 3) 跨全部本地分片毫秒关键词搜索（空格分隔默认 OR；加 --all 为 AND）
wx grep "关键词" --since 7d -n 20 --with-text
wx grep "报价 交期" --chat "客户群" --with-media --expand-forward
```

## 3. 完整导出与媒体提取（透传原版能力）

需要生成可分享 HTML、带图片/文档附件目录或查微信收藏/朋友圈时，使用 `wx raw` 透传：

```powershell
wx raw export "会话名" md --output "<外部目录>"
wx raw media --help
wx raw fav list -n 20
```

## 4. 上下文与隐私安全红线

1. **控制上下文体积**：优先使用 `--since`、`--limit` 与 `--max-chars`（默认 `12000`），避免一次拉取数万条历史刷爆上下文窗口；默认使用 `--format text`（比 JSON 更紧凑），仅需脚本解析时用 `--format json` 或 `jsonl`。
2. **只读本地边界**：本工具仅用于读取用户本人在当前电脑合法登录的微信账号历史，不具备向个人联系人或群聊发消息的能力。
3. **隐私零泄露**：严禁将本地密钥、盐值、`wxid`、或未脱敏的私人聊天原文写入 Git 公开仓库或未授权的团队文档；导出文件必须放在知识库之外的外部目录。
