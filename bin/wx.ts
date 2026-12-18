import { execFile, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Command } from 'commander'
import { chatService } from '../src/services/chatService.js'
import { configService } from '../src/services/configService.js'
import { resolvePackageRoot } from '../src/utils/packageRoot.js'
import { getPythonCommand } from '../src/utils/python.js'
import { createPythonProcessEnv } from '../src/utils/pythonProcessEnv.js'
import type { Message } from '../src/types.js'
import {
  classifyChatType,
  formatMessages,
  formatSearchHits,
  formatSessions,
  parseChatType,
  parseFormat,
  parseSinceToTimestamp,
  parseUntilToTimestamp,
  type SearchPayload,
  type WxFormat,
} from '../src/wx/format.js'
import { runDoctor, runReady, type DoctorReport, type ReadyReport } from '../src/wx/ready.js'
import { resolveTalkerQuiet } from './cliShared.js'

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

function parseIntArg(raw: unknown, field: string, min: number, max: number, format: WxFormat): number {
  const n = Number(raw)
  if (Number.isInteger(n) && n >= min && n <= max) return n
  failAndExit('INVALID_ARGUMENT', `${field} 必须是 ${min}-${max} 的整数`, format)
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

function renderDoctorText(d: DoctorReport): string {
  const lines = [
    `status: ${d.ok ? 'OK' : 'NOT_READY'}`,
    `runtime: Node ${d.nodeVersion} (${d.platform}) | Python ${d.python.managedVenv ? 'managed-venv' : 'system'} | missing_deps=${d.python.missing.length ? d.python.missing.join(',') : 'none'}`,
    `config: configured=${d.config.configured} version=${d.config.dataVersion || '-'} dbPath=${d.config.hasDbPath} ntDb=${d.config.hasNtDbPath} contactDb=${d.config.hasContactDbPath} dbKeyMap=${d.config.hasDbKeyMap} contactKey=${d.config.hasContactKey}`,
    `database: readable=${d.database.readable}${d.database.error ? ` error="${d.database.error}"` : ''}`,
    `search_index: built=${d.searchIndex.built} rows=${d.searchIndex.rows ?? 0} stale=${Boolean(d.searchIndex.stale)}${d.searchIndex.builtAt ? ` builtAt=${d.searchIndex.builtAt}` : ''}`,
  ]
  return lines.join('\n')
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

const program = new Command()

program
  .name('wx')
  .description('AI-Native CLI-First 微信本地只读数据引擎（agent-wechat-flow）')
  .version('1.34.0-wx.1')

program
  .command('doctor')
  .description('只读体检：检查 Python 依赖、配置完整性、数据库可读性与索引状态（已脱敏）')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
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
  .description('一键自愈：自动补齐 Python 依赖、无感扫描内存取钥并更新本地全文索引')
  .option('--rescan', '即使当前库可读，也强制重新扫描内存密钥')
  .option('--skip-index', '跳过全文索引构建/检查')
  .option('--no-fix-venv', '不要自动安装缺失的 Python 依赖')
  .option('--time-budget <sec>', '内存扫描时间上限（秒）', '120')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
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
  .description('列出本地微信会话（紧凑格式，默认隐藏 wxid）')
  .option('-n, --limit <number>', '最大返回条数', '30')
  .option('-k, --keyword <keyword>', '按会话名/摘要过滤')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('--show-id', '显示原始 wxid / 群聊 ID')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const limit = parseIntArg(opts.limit, 'limit', 1, 1000, fmt)
    let chatType: ReturnType<typeof parseChatType>
    try {
      chatType = parseChatType(opts.type)
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
    }

    if (!configService.isConfigured()) {
      failAndExit('NOT_INITIALIZED', '尚未完成初始化，请先运行: wx ready', fmt)
    }

    const detailed = await chatService.listSessionsDetailed(opts.keyword, limit)
    if (detailed.failure) {
      failAndExit('READ_FAILED', `${detailed.failure.message}（建议运行 wx ready）`, fmt)
    }
    let sessions = detailed.sessions
    if (opts.keyword) {
      const kw = String(opts.keyword).toLowerCase()
      sessions = sessions.filter((s) =>
        (s.username || '').toLowerCase().includes(kw) ||
        (s.displayName || '').toLowerCase().includes(kw) ||
        (s.summary || '').toLowerCase().includes(kw),
      )
    }
    if (chatType !== 'all') {
      sessions = sessions.filter((s) => classifyChatType(s.username) === chatType)
    }
    sessions = sessions.slice(0, limit)
    console.log(formatSessions(sessions, fmt, { showId: Boolean(opts.showId) }))
  })

program
  .command('read <talker>')
  .description('读取指定会话消息（按时间正序输出，支持相对时间与字数预算）')
  .option('-n, --limit <number>', '最多读取条数', '50')
  .option('--since <expr>', '起始时间，如 30m / 24h / 7d / 2w / YYYY-MM-DD')
  .option('--until <expr>', '结束时间，如 YYYY-MM-DD / YYYY-MM-DD HH:MM')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '12000')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const limit = parseIntArg(opts.limit, 'limit', 1, 5000, fmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 500_000, fmt)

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
    if (!configService.isConfigured()) {
      failAndExit('NOT_INITIALIZED', '尚未完成初始化，请先运行: wx ready', fmt)
    }

    const resolved = await resolveTalkerQuiet(talkerInput)
    if (!resolved.ok || !resolved.talker) {
      failAndExit('TALKER_RESOLUTION_FAILED', resolved.error || `未能匹配到会话: ${talkerInput}`, fmt)
    }
    const talker = resolved.talker

    let messages: Message[] = []
    if (sinceSec !== undefined || untilSec !== undefined) {
      messages = await chatService.getMessagesInRange(talker, limit, sinceSec, untilSec)
    } else {
      const detailed = await chatService.getMessagesDetailed(talker, limit, 0)
      if (detailed.failure) {
        failAndExit('READ_FAILED', `${detailed.failure.message}${detailed.failure.detail ? ` (${detailed.failure.detail})` : ''}`, fmt)
      }
      messages = detailed.messages
    }

    const sessions = await chatService.listSessions(undefined, 200)
    const match = sessions.find((s) => s.username === talker)
    const label = match?.displayName || talkerInput || talker
    console.log(formatMessages(label, messages, fmt, { maxChars }))
  })

program
  .command('grep <query>')
  .description('跨全部本地聊天记录毫秒检索关键词（支持范围过滤与字数预算）')
  .option('--since <expr>', '起始时间，如 2026-01-01 或 30d / 12h / 2w')
  .option('--until <expr>', '结束时间，如 2026-12-18')
  .option('--chat <talker>', '仅限指定会话（显示名或 ID 子串，逗号分隔）')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('-n, --limit <number>', '最多命中条数', '20')
  .option('--all', '所有空格分隔词都必须同时命中（默认任一命中）')
  .option('--with-text', '返回完整正文而非 160 字片段')
  .option('--with-media', '补充标注图片/文件/语音等媒体类型')
  .option('--expand-forward', '展开合并转发记录内容')
  .option('--show-id', '显示会话原始 ID')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '12000')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .action(async (query: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const limit = parseIntArg(opts.limit, 'limit', 1, 100, fmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 500_000, fmt)
    let chatType: ReturnType<typeof parseChatType>
    try {
      chatType = parseChatType(opts.type)
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
    }

    if (!String(query || '').trim()) {
      failAndExit('MISSING_QUERY', '检索关键词不能为空', fmt)
    }
    if (!configService.isConfigured()) {
      failAndExit('NOT_INITIALIZED', '尚未完成初始化，请先运行: wx ready', fmt)
    }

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
      const parsed = JSON.parse(jsonLine) as SearchPayload & { error?: string; code?: string }
      if (!parsed.success) {
        failAndExit(parsed.code || 'SEARCH_FAILED', parsed.error || '检索失败', fmt)
      }
      console.log(formatSearchHits(parsed, fmt, { maxChars, showId: Boolean(opts.showId) }))
    } catch (e: any) {
      failAndExit('SEARCH_FAILED', String(e?.message || e).slice(0, 240), fmt)
    }
  })

program
  .command('raw [args...]')
  .description('透传调用完整底层命令行（如 export / fav / sns / media）')
  .action(() => {
    // 正常执行路径已在脚本最顶部直接同步透传并退出
  })

program.parseAsync(process.argv).catch((err) => {
  console.error(`ERROR [UNEXPECTED]: ${String(err?.message || err)}`)
  process.exit(1)
})
