import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Command } from 'commander'
import { chatService } from '../services/chatService.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { evaluateInboundAccess, evaluateToolAccess, DEFAULT_ACCESS_CONTROL_CONFIG } from './accessControl.js'
import {
  DEFAULT_PROTOCOL_HUB_URL,
  disableProtocolBackend,
  enableProtocolBackend,
  inspectProtocolPolicy,
  loadProtocolConfig,
  PROTOCOL_BAN_RISK_NOTICE,
  redactProtocolConfig,
  resolveBackendAccess,
  saveProtocolConfig,
  validateProtocolHubUrl,
} from './backend.js'
import type { WxFormat } from './format.js'
import { startHubServer, DEFAULT_HUB_PORT } from './hubServer.js'
import { formatOfficialProfileReport, inspectOfficialProfiles } from './linuxProfile.js'
import { ProtocolAdapter } from './protocolAdapter.js'
import {
  createScopedToken,
  ensureHubOwnerToken,
  listScopedTokens,
  revokeScopedToken,
} from './tokens.js'

export interface CliV5Helpers {
  failAndExit: (code: string, message: string, format?: WxFormat) => never
  safeParseFormat: (raw: unknown) => WxFormat
  parseIntArg: (raw: unknown, field: string, min: number, max: number, format: WxFormat) => number
  getGlobalBackend: () => 'local' | 'protocol'
  getAckBanRisk: () => boolean
}

function collectList(val: string, prev: string[]): string[] {
  return prev.concat([val])
}

function parseJsonArg(raw: string | undefined, label: string, fmt: WxFormat, helpers: CliV5Helpers): Record<string, any> {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') throw new Error('must be a JSON object')
    return parsed as Record<string, any>
  } catch (e: any) {
    helpers.failAndExit('INVALID_ARGUMENT', `${label} JSON 解析失败: ${String(e?.message || e)}`, fmt)
  }
}

export function resolveProtocolOrExit(helpers: CliV5Helpers, fmt: WxFormat): ProtocolAdapter {
  const res = resolveBackendAccess({
    requested: 'protocol',
    ackBanRisk: helpers.getAckBanRisk(),
  })
  if (!res.ok || !res.config) {
    helpers.failAndExit(res.code || 'PROTOCOL_UNAVAILABLE', res.error || '协议后端不可用', fmt)
  }
  return ProtocolAdapter.fromConfig(res.config)
}

export function registerV5Commands(program: Command, helpers: CliV5Helpers): void {
  // ==================== serve (Unified Local Loopback Hub Daemon) ====================
  program
    .command('serve')
    .description('启动纯本地回环 Hub 守护进程（/v1 REST + SSE 事件流 + Scoped Tokens + 可选零 CDN 只读看板）')
    .option('--host <host>', '绑定回环地址: 127.0.0.1 | localhost | ::1', '127.0.0.1')
    .option('-p, --port <port>', '监听端口 (0-65535)', String(DEFAULT_HUB_PORT))
    .option('--source <src>', '启用本地源: all | wechat | wecom', 'all')
    .option('--token <token>', '覆盖 owner token（默认自动读取或生成 ~/.config/agent-wechat-flow/hub-owner-token）')
    .option('--ui', '启用纯本地零 CDN 只读 Web 工作台 (/ui)')
    .option('--poll-interval <sec>', '本地新消息只读轮询间隔（秒，最小 1）', '5')
    .option('--no-poll', '关闭后台新消息只读轮询')
    .option('--format <fmt>', '启动信息格式: text | json', 'text')
    .action(async (opts) => {
      const fmt = helpers.safeParseFormat(opts.format)
      const port = helpers.parseIntArg(opts.port, 'port', 0, 65535, fmt)
      const pollIntervalSec = helpers.parseIntArg(opts.pollInterval, 'poll-interval', 1, 300, fmt)
      const rawSrc = String(opts.source || 'all').trim().toLowerCase()
      const sources: Array<'wechat' | 'wecom'> = rawSrc === 'wechat'
        ? ['wechat']
        : rawSrc === 'wecom'
          ? ['wecom']
          : ['wecom', 'wechat']

      let server: Awaited<ReturnType<typeof startHubServer>>
      try {
        server = await startHubServer({
          host: String(opts.host || '127.0.0.1'),
          port,
          ownerToken: opts.token ? String(opts.token) : undefined,
          enableUi: Boolean(opts.ui),
          pollIntervalSec,
          disablePolling: opts.poll === false,
          sources,
          onShutdownRequested: () => {
            void server.close().finally(() => process.exit(0))
          },
        })
      } catch (e: any) {
        helpers.failAndExit('HUB_START_FAILED', String(e?.message || e), fmt)
      }

      if (fmt === 'json') {
        console.log(JSON.stringify({
          ok: true,
          url: server.url,
          uiUrl: server.uiUrl,
          ownerTokenPath: server.ownerTokenPath,
          sources,
          polling: opts.poll !== false,
        }))
      } else {
        console.log([
          `agent-wechat-flow Hub v5.0 running at ${server.url}`,
          `  health: ${server.url}/health`,
          `  api:    ${server.url}/v1/accounts`,
          ...(server.uiUrl ? [`  ui:     ${server.uiUrl}`] : []),
          `  owner:  ${server.ownerTokenPath}`,
          `  note:   仅绑回环地址，所有 /v1 接口需 Bearer token；按 Ctrl+C 停止`,
        ].join('\n'))
      }

      await new Promise<void>((resolve) => {
        const stop = () => {
          void server.close().finally(() => resolve())
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
    })

  // ==================== tokens (Scoped Hub API Tokens) ====================
  program
    .command('tokens <action> [nameOrId]')
    .description('管理本地 Hub 分权 API Token（create | list | revoke | owner-path）')
    .option('--scopes <scope>', '授权 scope（可多次传或逗号分隔）: read,media,send,read-state,login,admin,calls', collectList, [] as string[])
    .option('--accounts <account>', '授权账号（可多次传或逗号分隔，默认 *）', collectList, [] as string[])
    .option('--expires-in <days>', '有效天数（可选）')
    .option('--format <fmt>', '输出格式: text | json', 'text')
    .action((action: string, nameOrId: string | undefined, opts) => {
      const fmt = helpers.safeParseFormat(opts.format)
      const act = String(action || '').trim().toLowerCase()

      if (act === 'owner-path') {
        const info = ensureHubOwnerToken()
        if (fmt === 'json') {
          console.log(JSON.stringify({ ok: true, path: info.path, created: info.created }))
        } else {
          console.log(`${info.path}${info.created ? ' (newly created)' : ''}`)
        }
        return
      }

      if (act === 'list') {
        const items = listScopedTokens()
        if (fmt === 'json' || fmt === 'jsonl') {
          console.log(JSON.stringify({ ok: true, count: items.length, items }, null, 2))
          return
        }
        if (items.length === 0) {
          console.log('暂无 Scoped Token（可用 wx tokens create <name> --scopes read 创建）')
          return
        }
        console.log(items.map((t, i) =>
          `${i + 1}. ${t.id}  ${t.name}  [${t.tokenPrefix}...]  scopes=${t.scopes.join(',')}  accounts=${t.accounts.join(',')}${t.revokedAt ? '  [REVOKED]' : ''}${t.expiresAt ? `  exp=${t.expiresAt}` : ''}`,
        ).join('\n'))
        return
      }

      if (act === 'create') {
        if (!nameOrId?.trim()) {
          helpers.failAndExit('INVALID_ARGUMENT', '用法: wx tokens create <name> --scopes read,send [--accounts local:wecom]', fmt)
        }
        const scopes = (opts.scopes as string[]).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean)
        const accounts = (opts.accounts as string[]).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean)
        const expiresInDays = opts.expiresIn !== undefined
          ? helpers.parseIntArg(opts.expiresIn, 'expires-in', 1, 3650, fmt)
          : undefined
        try {
          const created = createScopedToken({
            name: nameOrId.trim(),
            scopes: scopes.length > 0 ? scopes : ['read'],
            accounts: accounts.length > 0 ? accounts : ['*'],
            expiresInDays,
          })
          if (fmt === 'json' || fmt === 'jsonl') {
            console.log(JSON.stringify({ ok: true, token: created.token, ...created.record }, null, 2))
          } else {
            console.log([
              `已创建 Scoped Token（仅本次显示完整值，请妥善保存）:`,
              `  id:       ${created.record.id}`,
              `  name:     ${created.record.name}`,
              `  scopes:   ${created.record.scopes.join(', ')}`,
              `  accounts: ${created.record.accounts.join(', ')}`,
              `  token:    ${created.token}`,
            ].join('\n'))
          }
        } catch (e: any) {
          helpers.failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
        }
        return
      }

      if (act === 'revoke' || act === 'rm' || act === 'del') {
        if (!nameOrId?.trim()) {
          helpers.failAndExit('INVALID_ARGUMENT', '用法: wx tokens revoke <tokenId>', fmt)
        }
        const r = revokeScopedToken(nameOrId.trim())
        if (!r.ok) {
          helpers.failAndExit('NOT_FOUND', `未找到 token: ${nameOrId}`, fmt)
        }
        if (fmt === 'json' || fmt === 'jsonl') {
          console.log(JSON.stringify({ ok: true, token: r.record }, null, 2))
        } else {
          console.log(`已吊销 token: ${nameOrId}`)
        }
        return
      }

      helpers.failAndExit('INVALID_ARGUMENT', `未知 action: ${action}（支持 create | list | revoke | owner-path）`, fmt)
    })

  // ==================== profiles (Offline Linux / macOS / Windows Official Profiles) ====================
  program
    .command('profiles [action] [dir]')
    .description('离线探测官方微信 4.x 数据目录（Linux/macOS/Windows 或异机备份 xwechat_files，零联网零改库）')
    .option('--format <fmt>', '输出格式: text | json', 'text')
    .action((action = 'inspect', dir: string | undefined, opts) => {
      const fmt = helpers.safeParseFormat(opts.format)
      const act = String(action || 'inspect').trim().toLowerCase()
      if (act !== 'inspect' && act !== 'list') {
        helpers.failAndExit('INVALID_ARGUMENT', `未知 action: ${action}（支持 inspect | list）`, fmt)
      }
      const report = inspectOfficialProfiles(dir)
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ ok: report.exists, ...report }, null, 2))
      } else {
        console.log(formatOfficialProfileReport(report))
      }
    })

  // ==================== moments (Local sns.db Read-Only / Protocol Full Read+Write) ====================
  program
    .command('moments [action] [targetId]')
    .description('朋友圈（默认 local 只读 sns.db；--backend protocol 支持发帖/点赞/通知）')
    .option('-n, --limit <number>', '最多返回条数', '20')
    .option('--text <text>', '发帖正文（仅 protocol post）')
    .option('--unlike', '取消点赞（仅 protocol like）')
    .option('--format <fmt>', '输出格式: text | json', 'text')
    .action(async (action = 'list', targetId: string | undefined, opts) => {
      const fmt = helpers.safeParseFormat(opts.format)
      const act = String(action || 'list').trim().toLowerCase()
      const limit = helpers.parseIntArg(opts.limit, 'limit', 1, 200, fmt)

      if (helpers.getGlobalBackend() === 'protocol') {
        const adapter = resolveProtocolOrExit(helpers, fmt)
        try {
          if (act === 'list') {
            const data = await adapter.listMoments({ limit })
            console.log(JSON.stringify(data, null, 2))
            return
          }
          if (act === 'notices') {
            console.log(JSON.stringify(await adapter.listMomentNotices(), null, 2))
            return
          }
          if (act === 'post') {
            if (!opts.text?.trim()) helpers.failAndExit('INVALID_ARGUMENT', 'post 需要 --text', fmt)
            console.log(JSON.stringify(await adapter.postMoment({ text: String(opts.text) }), null, 2))
            return
          }
          if (act === 'like') {
            if (!targetId?.trim()) helpers.failAndExit('INVALID_ARGUMENT', 'like 需要 <momentId>', fmt)
            console.log(JSON.stringify(await adapter.likeMoment(targetId.trim(), Boolean(opts.unlike)), null, 2))
            return
          }
          helpers.failAndExit('INVALID_ARGUMENT', `protocol moments 不支持 action: ${act}`, fmt)
        } catch (e: any) {
          helpers.failAndExit('PROTOCOL_ERROR', String(e?.message || e), fmt)
        }
      }

      // Safe local read-only mode via existing chatService SNS methods
      if (act === 'list') {
        const r = await chatService.getSnsTimeline({ limit })
        if (!r.success) helpers.failAndExit('SNS_UNAVAILABLE', r.error || '本地朋友圈库不可读', fmt)
        if (fmt === 'json' || fmt === 'jsonl') {
          console.log(JSON.stringify(r, null, 2))
          return
        }
        const items = r.timeline || []
        if (items.length === 0) {
          console.log('本地暂无朋友圈缓存数据')
          return
        }
        console.log(items.map((p: any, i: number) =>
          `${i + 1}. [${p.nickname || p.username}] ${String(p.content || '').replace(/\s+/g, ' ').slice(0, 100)}${p.tid ? ` (tid=${p.tid})` : ''}`,
        ).join('\n'))
        return
      }
      if (act === 'comments') {
        const r = await chatService.getSnsComments({ tid: targetId, limit })
        if (!r.success) helpers.failAndExit('SNS_UNAVAILABLE', r.error || '无法读取朋友圈评论', fmt)
        console.log(JSON.stringify(r, null, 2))
        return
      }
      if (act === 'media') {
        if (!targetId?.trim()) helpers.failAndExit('INVALID_ARGUMENT', 'media 需要 <tid>', fmt)
        const r = await chatService.getSnsMedia({ tid: targetId.trim() })
        if (!r.success) helpers.failAndExit('SNS_UNAVAILABLE', r.error || '无法定位朋友圈媒体', fmt)
        console.log(JSON.stringify(r, null, 2))
        return
      }
      if (act === 'stats') {
        const r = await chatService.getSnsExportStats()
        if (!r.success) helpers.failAndExit('SNS_UNAVAILABLE', r.error || '无法统计朋友圈', fmt)
        console.log(JSON.stringify(r, null, 2))
        return
      }
      helpers.failAndExit('PROTOCOL_REQUIRED', `moments ${act} 为写操作，仅在已授权的 --backend protocol 下可用（默认 local 保持只读安全）`, fmt)
    })

  // ==================== fav (Local favorite.db Read-Only / Protocol Full Read+Write) ====================
  program
    .command('fav [action]')
    .description('微信收藏（默认 local 只读 favorite.db；--backend protocol 支持标签与新建）')
    .option('-n, --limit <number>', '最多返回条数', '20')
    .option('-k, --keyword <kw>', '关键词过滤')
    .option('--body <json>', '新建收藏 JSON 体（仅 protocol create）')
    .option('--format <fmt>', '输出格式: text | json', 'text')
    .action(async (action = 'list', opts) => {
      const fmt = helpers.safeParseFormat(opts.format)
      const act = String(action || 'list').trim().toLowerCase()
      const limit = helpers.parseIntArg(opts.limit, 'limit', 1, 200, fmt)

      if (helpers.getGlobalBackend() === 'protocol') {
        const adapter = resolveProtocolOrExit(helpers, fmt)
        try {
          if (act === 'list') {
            console.log(JSON.stringify(await adapter.listFavorites({ limit }), null, 2))
            return
          }
          if (act === 'tags') {
            console.log(JSON.stringify(await adapter.listFavoriteTags(), null, 2))
            return
          }
          if (act === 'create') {
            const body = parseJsonArg(opts.body, '--body', fmt, helpers)
            console.log(JSON.stringify(await adapter.createFavorite(body), null, 2))
            return
          }
          helpers.failAndExit('INVALID_ARGUMENT', `protocol fav 不支持 action: ${act}`, fmt)
        } catch (e: any) {
          helpers.failAndExit('PROTOCOL_ERROR', String(e?.message || e), fmt)
        }
      }

      if (act === 'list') {
        const r = await chatService.getFavorites({ limit, keyword: opts.keyword })
        if (!r.success) helpers.failAndExit('FAV_UNAVAILABLE', r.error || '本地收藏库不可读', fmt)
        if (fmt === 'json' || fmt === 'jsonl') {
          console.log(JSON.stringify(r, null, 2))
          return
        }
        const items = r.favorites || []
        if (items.length === 0) {
          console.log('本地暂无匹配收藏')
          return
        }
        console.log(items.map((it: any, i: number) =>
          `${i + 1}. [${it.type_name || it.type}] ${String(it.title || '(无标题)').replace(/\s+/g, ' ').slice(0, 80)}`,
        ).join('\n'))
        return
      }
      helpers.failAndExit('PROTOCOL_REQUIRED', `fav ${act} 仅在已授权的 --backend protocol 下可用（默认 local 仅只读 list）`, fmt)
    })

  // ==================== protocol (Opt-In External thisnick/agent-wechat /v1 Bridge) ====================
  program
    .command('protocol <action> [arg1] [arg2]')
    .description('管理可选外部协议后端（thisnick/agent-wechat /v1 适配器，默认禁用并受企业策略硬锁保护）')
    .option('--url <url>', '外部 agent-wechat Hub URL（默认 http://127.0.0.1:6174）')
    .option('--account <id>', '默认协议账号 ID')
    .option('--token <token>', 'Bearer Token（建议改用 --token-env 避免明文落盘）')
    .option('--token-env <envName>', '从环境变量读取 Bearer Token')
    .option('--allow-remote', '允许连接非回环地址（默认拒绝）')
    .option('--ack-ban-risk', '显式确认已知晓非官方协议封号风险（含 2026-12-27 同步拉网）')
    .option('--body <json>', 'JSON 请求体')
    .option('--format <fmt>', '输出格式: text | json', 'text')
    .action(async (action: string, arg1: string | undefined, arg2: string | undefined, opts) => {
      const fmt = helpers.safeParseFormat(opts.format)
      const act = String(action || '').trim().toLowerCase()
      const ack = Boolean(opts.ackBanRisk || helpers.getAckBanRisk())

      if (act === 'status') {
        const policy = inspectProtocolPolicy()
        const cfg = loadProtocolConfig()
        const payload = {
          ok: true,
          policyAllowed: policy.allowed,
          policySource: policy.source,
          policyPath: policy.policyPath || null,
          policyReason: policy.reason || null,
          config: redactProtocolConfig(cfg),
          warning: PROTOCOL_BAN_RISK_NOTICE,
        }
        if (fmt === 'json' || fmt === 'jsonl') {
          console.log(JSON.stringify(payload, null, 2))
        } else {
          console.log([
            `protocol backend policy: ${policy.allowed ? 'ALLOWED (opt-in)' : `DISABLED_BY_POLICY (${policy.source})`}`,
            ...(policy.reason ? [`  reason: ${policy.reason}`] : []),
            `  enabled: ${cfg.enabled} | hubUrl: ${cfg.hubUrl} | accountId: ${cfg.accountId || '(auto)'} | banRiskAck: ${cfg.banRiskAcknowledgedAt || 'NO'}`,
            `  token: ${redactProtocolConfig(cfg).hasToken ? String(redactProtocolConfig(cfg).tokenMasked) : '(not set)'}`,
            `  warning: ${PROTOCOL_BAN_RISK_NOTICE}`,
          ].join('\n'))
        }
        return
      }

      if (act === 'disable') {
        const res = disableProtocolBackend()
        if (fmt === 'json') {
          console.log(JSON.stringify({ ok: true, path: res.path, config: redactProtocolConfig(res.config) }, null, 2))
        } else {
          console.log(`已禁用外部协议后端: ${res.path}`)
        }
        return
      }

      if (act === 'configure') {
        const policy = inspectProtocolPolicy()
        if (!policy.allowed) {
          helpers.failAndExit('PROTOCOL_BACKEND_DISABLED_BY_POLICY', `${policy.reason} (${policy.source})`, fmt)
        }
        const prev = loadProtocolConfig()
        const url = opts.url ? String(opts.url) : prev.hubUrl || DEFAULT_PROTOCOL_HUB_URL
        const allowRemote = opts.allowRemote !== undefined ? Boolean(opts.allowRemote) : Boolean(prev.allowRemote)
        const check = validateProtocolHubUrl(url, { allowRemote })
        if (!check.ok || !check.normalized) {
          helpers.failAndExit('PROTOCOL_INVALID_URL', check.error || 'URL 无效', fmt)
        }
        const next = {
          ...prev,
          hubUrl: check.normalized,
          allowRemote,
          ...(opts.account !== undefined ? { accountId: String(opts.account).trim() || undefined } : {}),
          ...(opts.token !== undefined ? { token: String(opts.token).trim() || undefined } : {}),
          ...(opts.tokenEnv !== undefined ? { tokenEnv: String(opts.tokenEnv).trim() || undefined } : {}),
        }
        const saved = saveProtocolConfig(next)
        if (fmt === 'json') {
          console.log(JSON.stringify({ ok: true, path: saved, config: redactProtocolConfig(next) }, null, 2))
        } else {
          console.log(`已保存协议后端配置（未启用，需另跑 enable --ack-ban-risk）: ${saved}`)
        }
        return
      }

      if (act === 'enable') {
        const res = enableProtocolBackend({
          ackBanRisk: ack,
          hubUrl: opts.url ? String(opts.url) : undefined,
          accountId: opts.account ? String(opts.account) : undefined,
          token: opts.token ? String(opts.token) : undefined,
          tokenEnv: opts.tokenEnv ? String(opts.tokenEnv) : undefined,
          allowRemote: opts.allowRemote !== undefined ? Boolean(opts.allowRemote) : undefined,
        })
        if (!res.ok || !res.config) {
          helpers.failAndExit(res.code || 'PROTOCOL_ENABLE_FAILED', res.error || '启用失败', fmt)
        }
        if (fmt === 'json') {
          console.log(JSON.stringify({ ok: true, path: res.path, config: redactProtocolConfig(res.config) }, null, 2))
        } else {
          console.log(`已启用外部协议后端（测试小号专用）: ${res.config.hubUrl} -> ${res.path}\n⚠️ ${PROTOCOL_BAN_RISK_NOTICE}`)
        }
        return
      }

      // All runtime actions enforce policy + ban-risk gate fail-closed
      const gate = resolveBackendAccess({ requested: 'protocol', ackBanRisk: ack })
      if (!gate.ok || !gate.config) {
        helpers.failAndExit(gate.code || 'PROTOCOL_UNAVAILABLE', gate.error || '协议后端不可用', fmt)
      }
      const adapter = ProtocolAdapter.fromConfig(gate.config, {
        ...(opts.url ? { hubUrl: String(opts.url) } : {}),
        ...(opts.account ? { accountId: String(opts.account) } : {}),
      })

      try {
        switch (act) {
          case 'health':
            console.log(JSON.stringify(await adapter.health(), null, 2))
            return
          case 'accounts':
            console.log(JSON.stringify(await adapter.listAccounts(), null, 2))
            return
          case 'login':
            console.log(JSON.stringify(await adapter.startLogin(opts.account ? String(opts.account) : undefined, parseJsonArg(opts.body, '--body', fmt, helpers)), null, 2))
            return
          case 'attach-profile':
            if (!arg1) helpers.failAndExit('INVALID_ARGUMENT', '用法: wx protocol attach-profile <linux_profile_dir>', fmt)
            console.log(JSON.stringify(await adapter.attachOfficialLinuxProfile(arg1), null, 2))
            return
          case 'groups':
            if (arg1) console.log(JSON.stringify(await adapter.getGroup(arg1), null, 2))
            else console.log(JSON.stringify(await adapter.createGroup(parseJsonArg(opts.body, '--body', fmt, helpers)), null, 2))
            return
          case 'group-members':
            if (!arg1) helpers.failAndExit('INVALID_ARGUMENT', '用法: wx protocol group-members <groupId>', fmt)
            console.log(JSON.stringify(await adapter.getGroupMembers(arg1), null, 2))
            return
          case 'contacts':
            console.log(JSON.stringify(await adapter.listContacts(arg1, 50), null, 2))
            return
          case 'contact-requests':
            console.log(JSON.stringify(await adapter.listContactRequests(), null, 2))
            return
          case 'stickers':
            console.log(JSON.stringify(await adapter.listStickerCollections(), null, 2))
            return
          case 'oa':
            console.log(JSON.stringify(await adapter.getOfficialAccountsFeed(), null, 2))
            return
          case 'transfers':
            console.log(JSON.stringify(await adapter.listTransfers(), null, 2))
            return
          case 'calls':
            console.log(JSON.stringify(await adapter.getCurrentCall(), null, 2))
            return
          case 'raw-api': {
            const method = (arg1 || 'GET').toUpperCase()
            const path = arg2 || '/health'
            const body = opts.body ? parseJsonArg(opts.body, '--body', fmt, helpers) : undefined
            console.log(JSON.stringify(await adapter.rawRequest(method, path, { body }), null, 2))
            return
          }
          default:
            helpers.failAndExit(
              'INVALID_ARGUMENT',
              `未知 protocol action: ${act}（支持 status | configure | enable | disable | health | accounts | login | attach-profile | groups | group-members | contacts | contact-requests | stickers | oa | transfers | calls | raw-api）`,
              fmt,
            )
        }
      } catch (e: any) {
        helpers.failAndExit('PROTOCOL_REQUEST_FAILED', String(e?.message || e), fmt)
      }
    })

  // ==================== openclaw (Extension Status, Config Template & ACL Dry-Run) ====================
  program
    .command('openclaw [action]')
    .description('OpenClaw 插件状态、安全配置模板与访问策略预检（status | config | check-access）')
    .option('--hub-url <url>', 'Hub URL（默认 http://127.0.0.1:6175）', `http://127.0.0.1:${DEFAULT_HUB_PORT}`)
    .option('--chat-type <type>', 'check-access: dm | group', 'dm')
    .option('--thread <id>', 'check-access: 会话 ID', 'filehelper')
    .option('--sender <id>', 'check-access: 发送者 ID', 'wxid_unknown')
    .option('--mentioned', 'check-access: 是否 @机器人')
    .option('--tool <name>', 'check-access: 测试工具权限')
    .option('--owner-private', 'check-access: 是否主人私聊上下文')
    .option('--policy-file <path>', 'check-access: 读取 AccessControlConfig JSON 文件')
    .option('--format <fmt>', '输出格式: text | json', 'text')
    .action((action = 'status', opts) => {
      const fmt = helpers.safeParseFormat(opts.format)
      const act = String(action || 'status').trim().toLowerCase()
      const pkgRoot = resolvePackageRoot(import.meta.url)
      const manifestPath = join(pkgRoot, 'packages', 'openclaw-extension', 'openclaw.plugin.json')
      const present = existsSync(manifestPath)

      if (act === 'status') {
        let toolCount = 0
        if (present) {
          try {
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
            toolCount = Array.isArray(manifest?.contracts?.tools) ? manifest.contracts.tools.length : 0
          } catch { /* ignore */ }
        }
        const policy = inspectProtocolPolicy()
        const payload = {
          ok: present,
          extensionPath: join(pkgRoot, 'packages', 'openclaw-extension'),
          manifestExists: present,
          toolsCount: toolCount,
          protocolPolicyAllowed: policy.allowed,
        }
        if (fmt === 'json' || fmt === 'jsonl') console.log(JSON.stringify(payload, null, 2))
        else console.log(`openclaw extension: ${present ? 'READY' : 'MISSING'} | tools=${toolCount} | protocolPolicy=${policy.allowed ? 'allowed' : 'LOCKED'}\npath: ${payload.extensionPath}`)
        return
      }

      if (act === 'config') {
        const snippet = {
          plugins: {
            entries: {
              'agent-wechat-flow': {
                enabled: true,
                config: {
                  hubUrl: String(opts.hubUrl),
                  token: '<REPLACE_WITH_SCOPED_WXK_TOKEN>',
                  dmPolicy: 'disabled',
                  allowFrom: [],
                  groupPolicy: 'disabled',
                  groupAllowFrom: [],
                  groups: {},
                  archiveToolsEnabled: false,
                  protocolToolsEnabled: false,
                },
              },
            },
          },
        }
        console.log(JSON.stringify(snippet, null, 2))
        return
      }

      if (act === 'check-access') {
        let cfg = DEFAULT_ACCESS_CONTROL_CONFIG
        if (opts.policyFile) {
          try {
            cfg = { ...DEFAULT_ACCESS_CONTROL_CONFIG, ...JSON.parse(readFileSync(String(opts.policyFile), 'utf8')) }
          } catch (e: any) {
            helpers.failAndExit('INVALID_ARGUMENT', `读取 policy-file 失败: ${String(e?.message || e)}`, fmt)
          }
        }
        const policy = inspectProtocolPolicy()
        const inbound = evaluateInboundAccess(cfg, {
          chatType: opts.chatType === 'group' ? 'group' : 'dm',
          threadId: String(opts.thread),
          senderId: String(opts.sender),
          mentionedSelf: Boolean(opts.mentioned),
        })
        const tool = opts.tool
          ? evaluateToolAccess(cfg, String(opts.tool), {
              isOwnerPrivateChat: Boolean(opts.ownerPrivate),
              protocolPolicyAllowed: policy.allowed,
            })
          : null
        const payload = { inbound, ...(tool ? { tool } : {}) }
        console.log(JSON.stringify(payload, null, 2))
        return
      }

      helpers.failAndExit('INVALID_ARGUMENT', `未知 openclaw action: ${act}（支持 status | config | check-access）`, fmt)
    })
}
