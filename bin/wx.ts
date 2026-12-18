import { execFile, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Command } from 'commander'
import { chatService } from '../src/services/chatService.js'
import { configService } from '../src/services/configService.js'
import { exportService, readMediaManifest, type MediaRecord } from '../src/services/exportService.js'
import type { Message } from '../src/types.js'
import { resolvePackageRoot } from '../src/utils/packageRoot.js'
import { getPythonCommand } from '../src/utils/python.js'
import { createPythonProcessEnv } from '../src/utils/pythonProcessEnv.js'
import { buildContextBlocks, formatContextBlocks, type ContextBlock } from '../src/wx/context.js'
import { collectDigestSections, formatDigest } from '../src/wx/digest.js'
import {
  classifyChatType,
  formatContacts,
  formatMessages,
  formatSearchHits,
  formatSessions,
  parseChatType,
  parseFormat,
  parseSinceToTimestamp,
  parseUntilToTimestamp,
  sanitizeFileName,
  type SearchPayload,
  type WxChatType,
  type WxFormat,
} from '../src/wx/format.js'
import { runMirror, type MirrorFormat } from '../src/wx/mirror.js'
import { runDoctor, runReady, type DoctorReport, type ReadyReport } from '../src/wx/ready.js'
import type { ChatDataProvider } from '../src/wx/provider.js'
import { resolveWxTalker } from '../src/wx/resolver.js'
import { assertSafeOutputPath, defaultExternalMediaDir, writeSafeOutputFile } from '../src/wx/safety.js'
import { computeGlobalStats, computeTalkerStats, formatGlobalStats, formatTalkerStats } from '../src/wx/stats.js'
import { cleanWecomSnapshot } from '../src/wecom/bridge.js'
import { runWecomDoctor, runWecomReady, type WecomDoctorReport, type WecomReadyReport } from '../src/wecom/ready.js'
import { cleanWecomSearchIndex } from '../src/wecom/search.js'
import { wecomService } from '../src/wecom/service.js'

const execFileAsync = promisify(execFile)

// 必须在 Commander 解析前拦截 `wx raw ...`，防止 Commander 抢吃 `-h`/`-n` 等子命令参数
if (process.argv[2] === 'raw') {
  const pkgRoot = resolvePackageRoot(import.meta.url)
  const rawCli = join(pkgRoot, 'cli.cjs')
  const res = spawnSync(
    process.execPath,
    ['--no-warnings=ExperimentalWarning', rawCli, ...process.argv.slice(3)],
    { stdio: 'inherit', windowsHide: true },
  )
  process.exit(res.status ?? 1)
}

function failAndExit(code: string, message: string, format: WxFormat = 'text'): never {
  if (format === 'json' || format === 'jsonl') {
    console.log(JSON.stringify({ success: false, code, error: message }))
  } else {
    console.error(`ERROR [${code}]: ${message}`)
  }
  process.exit(1)
}

function safeParseFormat(raw: unknown): WxFormat {
  try {
    return parseFormat(raw)
  } catch (e: any) {
    failAndExit('INVALID_ARGUMENT', String(e?.message || e), 'text')
  }
}

function safeParseChatType(raw: unknown, fmt: WxFormat): WxChatType {
  try {
    return parseChatType(raw)
  } catch (e: any) {
    failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
  }
}

function parseIntArg(raw: unknown, field: string, min: number, max: number, format: WxFormat): number {
  const n = Number(raw)
  if (Number.isInteger(n) && n >= min && n <= max) return n
  failAndExit('INVALID_ARGUMENT', `${field} 必须是 ${min}-${max} 的整数`, format)
}

type WxSource = 'wechat' | 'wecom'

function resolveSource(raw: unknown, fmt: WxFormat = 'text'): WxSource {
  const val = String(raw ?? program.opts().source ?? process.env.WX_SOURCE ?? 'wechat').trim().toLowerCase()
  if (val === 'wechat' || val === 'wx') return 'wechat'
  if (val === 'wecom' || val === 'wxwork' || val === 'qywx') return 'wecom'
  failAndExit('INVALID_ARGUMENT', `--source 必须是 wechat 或 wecom，收到: ${val}`, fmt)
}

function getProvider(source: WxSource): ChatDataProvider {
  return source === 'wecom' ? wecomService : chatService
}

async function ensureConfigured(source: WxSource, fmt: WxFormat): Promise<void> {
  if (source === 'wecom') return
  if (!configService.isConfigured()) {
    failAndExit('NOT_INITIALIZED', '尚未完成初始化，请先运行: wx ready', fmt)
  }
}

function emitOutput(
  rendered: string,
  fmt: WxFormat,
  opts: { out?: string; allowGitRepo?: boolean },
): void {
  if (!opts.out) {
    console.log(rendered)
    return
  }
  try {
    const absPath = writeSafeOutputFile(String(opts.out), rendered + (rendered.endsWith('\n') ? '' : '\n'), {
      allowGitRepo: Boolean(opts.allowGitRepo),
    })
    if (fmt === 'json' || fmt === 'jsonl') {
      console.log(JSON.stringify({ success: true, outPath: absPath, chars: rendered.length }))
    } else {
      console.log(`已写入: ${absPath} (${rendered.length} chars)`)
    }
  } catch (e: any) {
    failAndExit('UNSAFE_OUTPUT_PATH', String(e?.message || e), fmt)
  }
}

function renderDoctorText(d: DoctorReport): string {
  return [
    `status: ${d.ok ? 'OK' : 'NOT_READY'}`,
    `runtime: Node ${d.nodeVersion} (${d.platform}) | Python ${d.python.managedVenv ? 'managed-venv' : 'system'} | missing_deps=${d.python.missing.length ? d.python.missing.join(',') : 'none'}`,
    `config: configured=${d.config.configured} version=${d.config.dataVersion || '-'} dbPath=${d.config.hasDbPath} ntDb=${d.config.hasNtDbPath} contactDb=${d.config.hasContactDbPath} dbKeyMap=${d.config.hasDbKeyMap} contactKey=${d.config.hasContactKey}`,
    `database: readable=${d.database.readable}${d.database.error ? ` error="${d.database.error}"` : ''}`,
    `search_index: built=${d.searchIndex.built} rows=${d.searchIndex.rows ?? 0} stale=${Boolean(d.searchIndex.stale)}${d.searchIndex.builtAt ? ` builtAt=${d.searchIndex.builtAt}` : ''}`,
  ].join('\n')
}

function renderReadyText(r: ReadyReport): string {
  const lines = [
    `ready: ${r.ok ? 'OK' : 'FAILED'}`,
    `  1. venv: [${r.steps.venv.action}] ${r.steps.venv.detail}`,
    `  2. keys_and_db: [${r.steps.keysAndDb.action}] ${r.steps.keysAndDb.detail}`,
    `  3. search_index: [${r.steps.searchIndex.action}] ${r.steps.searchIndex.detail}`,
  ]
  if (!r.ok && r.doctor.database.error) {
    lines.push(`  hint: ${r.doctor.database.error}`)
  }
  return lines.join('\n')
}

function renderWecomDoctorText(d: WecomDoctorReport): string {
  return [
    `status: ${d.ok ? 'OK' : 'NOT_READY'} (source=wecom)`,
    `runtime: Node ${d.nodeVersion} (${d.platform}) | bridge=${d.bridge.available ? 'OK' : 'MISSING'}`,
    `account: found=${d.account.found} sourceId=${d.account.sourceId || '-'} cachedKey=${d.account.hasCachedKey} valid=${d.account.cachedKeyValid} fp=${d.account.keyFingerprint || '-'} procs=${d.account.runningProcesses}(trusted=${d.account.trustedProcesses})`,
    `database: readable=${d.database.readable}${d.database.error ? ` error="${d.database.error}"` : ''}`,
    `search_index: built=${d.searchIndex.built} rows=${d.searchIndex.rows ?? 0} stale=${Boolean(d.searchIndex.stale)}${d.searchIndex.builtAt ? ` builtAt=${d.searchIndex.builtAt}` : ''}`,
  ].join('\n')
}

function renderWecomReadyText(r: WecomReadyReport): string {
  const lines = [
    `ready: ${r.ok ? 'OK' : 'FAILED'} (source=wecom)`,
    `  1. bridge: [${r.steps.bridge.ok ? 'ok' : 'failed'}] ${r.steps.bridge.detail}`,
    `  2. key_probe: [${r.steps.keyProbe.action}] ${r.steps.keyProbe.detail}`,
    `  3. snapshot_sync: [${r.steps.snapshotSync.action}] ${r.steps.snapshotSync.detail}`,
    `  4. search_index: [${r.steps.searchIndex.action}] ${r.steps.searchIndex.detail}`,
  ]
  if (!r.ok && r.doctor.database.error) {
    lines.push(`  hint: ${r.doctor.database.error}`)
  }
  return lines.join('\n')
}

const program = new Command()

const defaultSrc: WxSource = String(process.env.WX_SOURCE || 'wechat').toLowerCase() === 'wecom' ? 'wecom' : 'wechat'

program
  .name(defaultSrc === 'wecom' ? 'wecom' : 'wx')
  .description('AI-Native CLI-First 微信与企业微信本地只读数据引擎（agent-wechat-flow）')
  .option('--source <src>', '数据源: wechat | wecom', defaultSrc)
  .version('2.1.0-wx')

program
  .command('doctor')
  .description('只读体检：检查运行时依赖、配置/密钥状态、数据库可读性与索引状态（已脱敏）')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    if (src === 'wecom') {
      const report = await runWecomDoctor()
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(renderWecomDoctorText(report))
      }
      if (!report.ok) process.exit(1)
      return
    }
    const report = await runDoctor()
    if (fmt === 'json' || fmt === 'jsonl') {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(renderDoctorText(report))
    }
    if (!report.ok) process.exit(1)
  })

program
  .command('ready')
  .description('一键自愈：自动取钥（个人微信/企业微信）、同步只读快照并构建本地全文索引')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('--rescan', '即使当前库可读，也强制重新扫描内存密钥')
  .option('--skip-index', '跳过全文索引构建/检查')
  .option('--no-fix-venv', '不要自动安装缺失的 Python 依赖（仅个人微信）')
  .option('--time-budget <sec>', '内存扫描时间上限（秒，仅个人微信）', '120')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    if (src === 'wecom') {
      const report = await runWecomReady({
        rescan: Boolean(opts.rescan),
        skipIndex: Boolean(opts.skipIndex),
      })
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(renderWecomReadyText(report))
      }
      if (!report.ok) process.exit(1)
      return
    }
    const timeBudget = parseIntArg(opts.timeBudget, 'time-budget', 5, 900, fmt)
    const report = await runReady({
      rescan: Boolean(opts.rescan),
      skipIndex: Boolean(opts.skipIndex),
      timeBudget,
      fixVenv: opts.fixVenv !== false,
    })
    if (fmt === 'json' || fmt === 'jsonl') {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(renderReadyText(report))
    }
    if (!report.ok) process.exit(1)
  })

program
  .command('ls')
  .description('列出本地会话（紧凑格式，默认隐藏原始 ID）')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('-n, --limit <number>', '最大返回条数', '30')
  .option('-k, --keyword <keyword>', '按会话名/摘要过滤')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('--since <expr>', '仅看该时间后活跃的会话，如 24h / 7d / YYYY-MM-DD')
  .option('--show-id', '显示原始会话 ID')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const provider = getProvider(src)
    const limit = parseIntArg(opts.limit, 'limit', 1, 1000, fmt)
    const chatType = safeParseChatType(opts.type, fmt)
    let sinceSec: number | undefined
    if (opts.since) {
      try {
        sinceSec = parseSinceToTimestamp(String(opts.since))
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
      }
    }
    await ensureConfigured(src, fmt)

    const detailed = await provider.listSessionsDetailed(opts.keyword, sinceSec !== undefined || chatType !== 'all' ? Math.max(limit, 1000) : limit)
    if (detailed.failure) {
      const hint = src === 'wecom' ? 'wecom ready' : 'wx ready'
      failAndExit('READ_FAILED', `${detailed.failure.message}（建议运行 ${hint}）`, fmt)
    }
    let sessions = detailed.sessions
    if (sinceSec !== undefined) {
      sessions = sessions.filter((s) => (s.lastTimestamp || s.sortTimestamp || 0) >= sinceSec!)
    }
    if (chatType !== 'all') {
      sessions = sessions.filter((s) => classifyChatType(s.username) === chatType)
    }
    sessions = sessions.slice(0, limit)
    emitOutput(formatSessions(sessions, fmt, { showId: Boolean(opts.showId) }), fmt, opts)
  })

program
  .command('contacts')
  .description('查询本地通讯录联系人（支持关键词、类型过滤与外部落盘）')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('-n, --limit <number>', '最大返回条数', '50')
  .option('-k, --keyword <keyword>', '按备注/昵称/ID 过滤')
  .option('--type <kind>', '联系人类型: all | group | dm | official', 'all')
  .option('--show-id', '显示原始 ID')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const provider = getProvider(src)
    const limit = parseIntArg(opts.limit, 'limit', 1, 2000, fmt)
    const chatType = safeParseChatType(opts.type, fmt)
    await ensureConfigured(src, fmt)

    let contacts = await provider.listContacts(opts.keyword, limit * 2)
    if (chatType !== 'all') {
      contacts = contacts.filter((c) => classifyChatType(c.username) === chatType)
    }
    contacts = contacts.slice(0, limit)
    emitOutput(formatContacts(contacts, fmt, { showId: Boolean(opts.showId) }), fmt, opts)
  })

program
  .command('read <talker>')
  .description('读取指定会话消息（支持时间范围、正/倒序、提取媒体路径与字数预算）')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('-n, --limit <number>', '最多读取条数', '50')
  .option('--since <expr>', '起始时间，如 30m / 24h / 7d / 2w / YYYY-MM-DD')
  .option('--until <expr>', '结束时间，如 YYYY-MM-DD / YYYY-MM-DD HH:MM')
  .option('--order <dir>', '排序方向: asc（时间正序）| desc（最新在前）', 'asc')
  .option('--with-media', '同时提取该会话缓存图片/文档到本地并返回可读绝对路径（个人微信）')
  .option('--full-images', '配合 --with-media：尝试解密高清原图')
  .option('--show-ids', '输出每条消息的 localId/serverId')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '12000')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const provider = getProvider(src)
    const limit = parseIntArg(opts.limit, 'limit', 1, 5000, fmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 500_000, fmt)
    const order = String(opts.order || 'asc').toLowerCase()
    if (order !== 'asc' && order !== 'desc') {
      failAndExit('INVALID_ARGUMENT', '--order 必须是 asc 或 desc', fmt)
    }

    let sinceSec: number | undefined
    let untilSec: number | undefined
    try {
      if (opts.since) sinceSec = parseSinceToTimestamp(String(opts.since))
      if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
    }
    if (sinceSec !== undefined && untilSec !== undefined && sinceSec > untilSec) {
      failAndExit('INVALID_ARGUMENT', '--since 不能晚于 --until', fmt)
    }
    await ensureConfigured(src, fmt)

    let resolved
    try {
      resolved = await resolveWxTalker(talkerInput, provider)
    } catch (e: any) {
      failAndExit('TALKER_RESOLUTION_FAILED', String(e?.message || e), fmt)
    }
    const talker = resolved.talker

    let messages: Message[] = []
    if (sinceSec !== undefined && untilSec === undefined && provider.getMessagesWithShards) {
      const sharded = await provider.getMessagesWithShards(talker, limit, 0, sinceSec)
      const needsFallback = sharded.messages.length === 0 &&
        Boolean(sharded.shards?.items?.some((s) => s.reason === 'WINDOW_UNAVAILABLE'))
      messages = needsFallback
        ? await provider.getMessagesInRange(talker, limit, sinceSec, undefined)
        : sharded.messages.filter((m) => m.createTime >= sinceSec!)
    } else if (sinceSec !== undefined || untilSec !== undefined) {
      messages = await provider.getMessagesInRange(talker, limit, sinceSec, untilSec)
    } else {
      const detailed = await provider.getMessagesDetailed(talker, limit, 0)
      if (detailed.failure) {
        failAndExit('READ_FAILED', `${detailed.failure.message}${detailed.failure.detail ? ` (${detailed.failure.detail})` : ''}`, fmt)
      }
      messages = detailed.messages
    }

    let mediaMap: Record<string, MediaRecord> | undefined
    let mediaBaseDir: string | undefined
    if (src === 'wechat' && opts.withMedia && messages.length > 0) {
      try {
        mediaBaseDir = assertSafeOutputPath(
          defaultExternalMediaDir(sanitizeFileName(resolved.displayName)),
          { allowGitRepo: Boolean(opts.allowGitRepo) },
        )
        await exportService.extractMedia(talker, mediaBaseDir, true, { fullImages: Boolean(opts.fullImages) }, limit)
        mediaMap = readMediaManifest(mediaBaseDir, talker)
      } catch (e: any) {
        failAndExit('MEDIA_EXTRACT_FAILED', String(e?.message || e), fmt)
      }
    }

    const out = formatMessages(resolved.displayName, messages, fmt, {
      maxChars,
      order: order as 'asc' | 'desc',
      mediaMap,
      mediaBaseDir,
      showIds: Boolean(opts.showIds),
    })
    emitOutput(out, fmt, opts)
  })

program
  .command('grep <query>')
  .description('跨全部本地聊天记录毫秒检索关键词（支持 -C 上下文窗口与字数预算）')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('-C, --context <N>', '同时输出每条命中前后 N 条上下文消息（并自动合并重叠窗口）', '0')
  .option('--since <expr>', '起始时间，如 2026-01-01 或 30d / 12h / 2w')
  .option('--until <expr>', '结束时间，如 2026-12-18')
  .option('--chat <talker>', '仅限指定会话（显示名或 ID 子串，逗号分隔）')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('-n, --limit <number>', '最多命中条数', '20')
  .option('--all', '所有空格分隔词都必须同时命中（默认任一命中）')
  .option('--with-text', '返回完整正文而非 160 字片段')
  .option('--with-media', '补充标注图片/文件/语音等媒体类型')
  .option('--expand-forward', '展开合并转发记录内容（个人微信）')
  .option('--show-id', '显示会话原始 ID')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '12000')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (query: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const provider = getProvider(src)
    const limit = parseIntArg(opts.limit, 'limit', 1, 100, fmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 500_000, fmt)
    const contextRadius = parseIntArg(opts.context, 'context', 0, 20, fmt)
    const chatType = safeParseChatType(opts.type, fmt)

    if (!String(query || '').trim()) {
      failAndExit('MISSING_QUERY', '检索关键词不能为空', fmt)
    }
    await ensureConfigured(src, fmt)

    let parsed: SearchPayload & { error?: string; code?: string }
    if (src === 'wecom') {
      let sinceSec: number | undefined
      let untilSec: number | undefined
      try {
        if (opts.since) sinceSec = parseSinceToTimestamp(String(opts.since))
        if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
      }
      try {
        parsed = await wecomService.search({
          query: String(query),
          scope: chatType,
          chat: opts.chat ? String(opts.chat) : undefined,
          sinceSec,
          untilSec,
          limit,
          matchAll: Boolean(opts.all),
          withText: Boolean(opts.withText),
        })
      } catch (e: any) {
        failAndExit('SEARCH_FAILED', String(e?.message || e), fmt)
      }
    } else {
      const scopeMap: Record<typeof chatType, string> = {
        all: 'all',
        group: 'chatroom',
        dm: 'private',
        official: 'official',
      }

      const pkgRoot = resolvePackageRoot(import.meta.url)
      const script = join(pkgRoot, 'scripts', 'search_messages.py')
      const args = ['--query', String(query), '--scope', scopeMap[chatType], '--limit', String(limit), '--json']
      if (opts.since) args.push('--since', String(opts.since))
      if (opts.until) args.push('--until', String(opts.until))
      if (opts.chat) args.push('--talker', String(opts.chat))
      if (opts.all) args.push('--all')
      if (opts.withText) args.push('--with-text')
      if (opts.withMedia) args.push('--with-media')
      if (opts.expandForward) args.push('--expand-forward')

      try {
        const { stdout } = await execFileAsync(getPythonCommand(), [script, ...args], {
          timeout: 120_000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          env: createPythonProcessEnv({}),
        })
        const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        const jsonLine = [...lines].reverse().find((l) => l.startsWith('{')) || '{}'
        parsed = JSON.parse(jsonLine) as SearchPayload & { error?: string; code?: string }
        if (!parsed.success) {
          failAndExit(parsed.code || 'SEARCH_FAILED', parsed.error || '检索失败', fmt)
        }
      } catch (e: any) {
        failAndExit('SEARCH_FAILED', String(e?.message || e).slice(0, 240), fmt)
      }
    }

    if (contextRadius > 0 && parsed.hits.length > 0) {
      const byTalker = new Map<string, { label: string; hits: Array<{ localId: number; createTime: number }> }>()
      for (const h of parsed.hits) {
        const entry = byTalker.get(h.talker) || { label: h.displayName || h.talker, hits: [] }
        entry.hits.push({ localId: h.localId, createTime: h.time })
        byTalker.set(h.talker, entry)
      }
      const blocks: ContextBlock[] = []
      for (const [talker, entry] of byTalker.entries()) {
        const times = entry.hits.map((x) => x.createTime).filter((t) => Number.isFinite(t) && t > 0)
        const minTs = times.length ? Math.max(0, Math.min(...times) - 7 * 86400) : undefined
        const maxTs = times.length ? Math.max(...times) + 7 * 86400 : undefined
        const msgs = await provider.getMessagesInRange(talker, 500, minTs, maxTs)
        blocks.push(...buildContextBlocks(entry.label, msgs, entry.hits, contextRadius))
      }
      emitOutput(formatContextBlocks(blocks, fmt, { maxChars, query: parsed.query }), fmt, opts)
      return
    }

    emitOutput(formatSearchHits(parsed, fmt, { maxChars, showId: Boolean(opts.showId) }), fmt, opts)
  })

program
  .command('digest')
  .description('聚合近期多个活跃会话的新消息为单份紧凑日报文本')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('--since <expr>', '起始时间，如 24h / 7d / YYYY-MM-DD', '24h')
  .option('--until <expr>', '结束时间')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('--chats <list>', '仅聚合指定会话（显示名或 ID 子串，逗号分隔）')
  .option('--max-sessions <number>', '最多聚合会话数', '15')
  .option('--max-per-chat <number>', '每个会话最多提取条数', '30')
  .option('--show-id', '显示会话原始 ID')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '20000')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const provider = getProvider(src)
    const chatType = safeParseChatType(opts.type, fmt)
    const maxSessions = parseIntArg(opts.maxSessions, 'max-sessions', 1, 200, fmt)
    const maxPerChat = parseIntArg(opts.maxPerChat, 'max-per-chat', 1, 500, fmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 500_000, fmt)

    let sinceSec: number
    let untilSec: number | undefined
    try {
      sinceSec = parseSinceToTimestamp(String(opts.since || '24h'))
      if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
    }
    if (untilSec !== undefined && sinceSec > untilSec) {
      failAndExit('INVALID_ARGUMENT', '--since 不能晚于 --until', fmt)
    }
    await ensureConfigured(src, fmt)

    const chats = opts.chats ? String(opts.chats).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    try {
      const sections = await collectDigestSections({
        sinceSec,
        untilSec,
        type: chatType,
        chats,
        maxSessions,
        maxPerChat,
      }, provider)
      const rendered = formatDigest(sections, fmt, {
        maxChars,
        showId: Boolean(opts.showId),
        sinceSec,
        untilSec,
      })
      emitOutput(rendered, fmt, opts)
    } catch (e: any) {
      failAndExit('DIGEST_FAILED', String(e?.message || e), fmt)
    }
  })

program
  .command('mirror')
  .description('增量同步聊天记录为按会话/月份组织的本地纯文本镜像目录（自动防写入 Git 仓库）')
  .option('--source <src>', '数据源: wechat | wecom')
  .requiredOption('--out <dir>', '外部镜像根目录（如 %LOCALAPPDATA%\\wechat-mirror）')
  .option('--since <expr>', '首次或全量拉取起点，如 30d / YYYY-MM-DD', '30d')
  .option('--until <expr>', '截止时间')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('--chats <list>', '仅同步指定会话（显示名或 ID 子串，逗号分隔）')
  .option('--max-sessions <number>', '最多同步会话数', '30')
  .option('--max-per-chat <number>', '每个会话每次最多拉取条数', '2000')
  .option('--format <fmt>', '镜像文件格式: md | text | jsonl', 'md')
  .option('--full', '忽略增量状态，按 --since 重新拉取合并')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .option('--json', '以 JSON 打印执行结果')
  .action(async (opts) => {
    const outFmt: WxFormat = opts.json ? 'json' : 'text'
    const src = resolveSource(opts.source, outFmt)
    const provider = getProvider(src)
    const chatType = safeParseChatType(opts.type, outFmt)
    const maxSessions = parseIntArg(opts.maxSessions, 'max-sessions', 1, 500, outFmt)
    const maxPerChat = parseIntArg(opts.maxPerChat, 'max-per-chat', 1, 20000, outFmt)
    const fileFmt = String(opts.format || 'md').toLowerCase()
    if (fileFmt !== 'md' && fileFmt !== 'text' && fileFmt !== 'jsonl') {
      failAndExit('INVALID_ARGUMENT', 'mirror --format 必须是 md / text / jsonl', outFmt)
    }

    let sinceSec: number | undefined
    let untilSec: number | undefined
    try {
      if (opts.since) sinceSec = parseSinceToTimestamp(String(opts.since))
      if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), outFmt)
    }
    await ensureConfigured(src, outFmt)

    const chats = opts.chats ? String(opts.chats).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    try {
      const report = await runMirror({
        outDir: String(opts.out),
        sinceSec,
        untilSec,
        type: chatType,
        chats,
        maxSessions,
        maxPerChat,
        format: fileFmt as MirrorFormat,
        full: Boolean(opts.full),
        allowGitRepo: Boolean(opts.allowGitRepo),
      }, provider)
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(
          `mirror: OK | 会话=${report.sessionsProcessed} | 新增=${report.newMessagesWritten} | 更新文件=${report.filesWritten.length} | 索引=${report.indexPath}`,
        )
      }
    } catch (e: any) {
      failAndExit('MIRROR_FAILED', String(e?.message || e), outFmt)
    }
  })

program
  .command('stats [talker]')
  .description('查看全库或指定会话的活跃度、消息类型与发言分布画像')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('--since <expr>', '统计起点（指定 talker 时生效）')
  .option('--until <expr>', '统计终点（指定 talker 时生效）')
  .option('-n, --limit <number>', '单会话最大采样消息数', '2000')
  .option('--format <fmt>', '输出格式: text | md | json', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (talkerInput: string | undefined, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const provider = getProvider(src)
    const limit = parseIntArg(opts.limit, 'limit', 1, 20000, fmt)
    await ensureConfigured(src, fmt)

    if (!talkerInput) {
      const detailed = await provider.listSessionsDetailed(undefined, 1000)
      if (detailed.failure) {
        const hint = src === 'wecom' ? 'wecom ready' : 'wx ready'
        failAndExit('READ_FAILED', `${detailed.failure.message}（建议运行 ${hint}）`, fmt)
      }
      const stats = computeGlobalStats(detailed.sessions)
      emitOutput(formatGlobalStats(stats, fmt), fmt, opts)
      return
    }

    let sinceSec: number | undefined
    let untilSec: number | undefined
    try {
      if (opts.since) sinceSec = parseSinceToTimestamp(String(opts.since))
      if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
    }

    let resolved
    try {
      resolved = await resolveWxTalker(talkerInput, provider)
    } catch (e: any) {
      failAndExit('TALKER_RESOLUTION_FAILED', String(e?.message || e), fmt)
    }

    const messages = sinceSec !== undefined || untilSec !== undefined
      ? await provider.getMessagesInRange(resolved.talker, limit, sinceSec, untilSec)
      : await provider.getMessages(resolved.talker, limit, 0)
    const stats = computeTalkerStats(resolved.displayName, messages)
    emitOutput(formatTalkerStats(stats, fmt), fmt, opts)
  })

program
  .command('media <talker>')
  .description('提取指定会话的图片/文档/语音到本地安全目录并返回可读绝对路径清单')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('-n, --limit <number>', '扫描最近多少条消息的媒体', '100')
  .option('--full-images', '尝试解密高清原图')
  .option('--out <dir>', '外部输出目录（默认落在 %LOCALAPPDATA%\\agent-wechat-flow\\media）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    if (src === 'wecom') {
      failAndExit(
        'UNSUPPORTED_OPERATION',
        '企业微信媒体文件以明文/原生缓存存放在 WXWork 账号目录下，请先通过 wecom read "<会话>" 查看文件名并按需定位，暂不通过 media 命令批解密',
        fmt,
      )
    }
    const limit = parseIntArg(opts.limit, 'limit', 1, 5000, fmt)
    await ensureConfigured(src, fmt)

    let resolved
    try {
      resolved = await resolveWxTalker(talkerInput, chatService)
    } catch (e: any) {
      failAndExit('TALKER_RESOLUTION_FAILED', String(e?.message || e), fmt)
    }

    let targetDir: string
    try {
      const rawDir = opts.out ? String(opts.out) : defaultExternalMediaDir(sanitizeFileName(resolved.displayName))
      targetDir = assertSafeOutputPath(rawDir, { allowGitRepo: Boolean(opts.allowGitRepo) })
    } catch (e: any) {
      failAndExit('UNSAFE_OUTPUT_PATH', String(e?.message || e), fmt)
    }

    const res = await exportService.extractMedia(
      resolved.talker,
      targetDir,
      true,
      { fullImages: Boolean(opts.fullImages) },
      limit,
    )
    if (!res.success) {
      failAndExit('MEDIA_EXTRACT_FAILED', res.error || '媒体提取失败', fmt)
    }

    const manifest = readMediaManifest(targetDir, resolved.talker)
    const items = Object.entries(manifest).map(([key, rec]) => ({
      key,
      kind: rec.kind,
      ...(rec.name ? { name: rec.name } : {}),
      path: join(targetDir, rec.path),
    }))

    if (fmt === 'json' || fmt === 'jsonl') {
      console.log(JSON.stringify({
        success: true,
        talker: resolved.displayName,
        outDir: targetDir,
        count: items.length,
        items,
      }, null, 2))
      return
    }

    if (items.length === 0) {
      console.log(`[${resolved.displayName}] 最近 ${limit} 条消息中未发现可提取本地媒体（输出目录: ${targetDir}）`)
      return
    }
    const lines = items.map((it, i) => `${String(i + 1).padStart(2)}. [${it.kind}] ${it.name ? `${it.name} -> ` : ''}${it.path}`)
    console.log(`[${resolved.displayName}] 已提取 ${items.length} 项媒体 (${targetDir}):\n${lines.join('\n')}`)
  })

program
  .command('clean')
  .description('清理临时缓存（如企业微信本地只读解密快照与索引缓存；不删除已保存的 DPAPI 密钥）')
  .option('--source <src>', '数据源: wechat | wecom')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    if (src === 'wecom') {
      wecomService.clearCache()
      const snap = await cleanWecomSnapshot()
      const idxRemoved = cleanWecomSearchIndex()
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ success: true, source: 'wecom', snapshotRemoved: snap.removed, indexRemoved: idxRemoved }, null, 2))
      } else {
        console.log(`clean (wecom): OK | snapshot=${snap.removed ? 'removed' : 'none'} | index=${idxRemoved ? 'removed' : 'none'}`)
      }
      return
    }
    if (fmt === 'json' || fmt === 'jsonl') {
      console.log(JSON.stringify({ success: true, source: 'wechat', note: '个人微信按库直读无企业微信类解密快照目录' }))
    } else {
      console.log('clean (wechat): 个人微信按库直读，无企业微信类临时解密快照需要清理')
    }
  })

program
  .command('raw [args...]')
  .description('透传调用完整底层命令行（如 export / fav / sns / mcp-config）')
  .action(() => {
    // 正常执行路径已在脚本最顶部直接同步透传并退出
  })

program.parseAsync(process.argv).catch((err) => {
  console.error(`ERROR [UNEXPECTED]: ${String(err?.message || err)}`)
  process.exit(1)
})
