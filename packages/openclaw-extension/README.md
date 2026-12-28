# `@agent-wechat-flow/openclaw-extension`

OpenClaw channel and 22-tool extension connecting to the local loopback `agent-wechat-flow` Hub (`wx serve` / `im serve`, default `http://127.0.0.1:6175`).

## Features

- **Dual-source by default**: works with both Personal WeChat (`local:wechat`) and Enterprise WeChat (`local:wecom`).
- **Fail-closed security**: `dmPolicy` and `groupPolicy` default to `"disabled"`; `im_archive_*` and `im_protocol_*` tools default off; `im_send` defaults to `dryRun: true`.
- **Protocol policy respect**: automatically blocks all `im_protocol_*` tools when the Hub reports `protocolPolicyAllowed: false` (e.g. enterprise policy lockout).

## Quick Setup

1. Start the local Hub:
   `im serve --port 6175`
2. Issue a scoped token:
   `wx tokens create openclaw --scopes read,send --accounts local:wecom,local:wechat`
3. Print the config snippet:
   `wx openclaw config --hub-url http://127.0.0.1:6175`

Replace `<REPLACE_WITH_SCOPED_WXK_TOKEN>` with your issued `wxk_` token and explicitly opt in only to the DMs/groups you want your agent to answer.
