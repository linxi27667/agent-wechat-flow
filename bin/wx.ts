import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { Command } from 'commander'
import { chatService } from '../src/services/chatService.js'
import { configService } from '../src/services/configService.js'
import type { MediaRecord } from '../src/services/exportService.js'
import type { Message } from '../src/types.js'
import { resolvePackageRoot } from '../src/utils/packageRoot.js'
import { getPythonCommand } from '../src/utils/python.js'
import { createPythonProcessEnv } from '../src/utils/pythonProcessEnv.js'
import { collectBriefing, formatBriefing, type BriefingSourceInput } from '../src/wx/briefing.js'
import { formatCapabilitiesText, inspectCapabilities } from '../src/wx/capabilities.js'
import { mapWithConcurrency } from '../src/wx/concurrency.js'
import { buildContextBlocks, formatContextBlocks, type ContextBlock } from '../src/wx/context.js'
import { attachDigestMedia, collectDigestSections, formatDigest, type DigestSection } from '../src/wx/digest.js'
import {
  extractDigestActions,
  formatDigestActions,
  parseDigestFormat,
  type DigestFormat,
} from '../src/wx/digestAction.js'
import {
  formatOfflineDigest,
  parseOfflineDigestFormat,
  runOfflineMirrorDigest,
  type OfflineDigestFormat,
} from '../src/wx/offlineDigest.js'
import { findChatDocumentByName, formatDocResult, readChatDocument } from '../src/wx/doc.js'
import {
  buildTruncationHint,
  classifyChatType,
  extractMessageContent,
  formatContacts,
  formatMessages,
  formatSearchHits,
  formatSessions,
  formatTimestamp,
  parseChatType,
  parseFormat,
  parseSinceToTimestamp,
  parseUntilToTimestamp,
  resolveSenderLabel,
  sanitizeFileName,
  type SearchHitPayload,
  type SearchPayload,
  type WxChatType,
  type WxFormat,
} from '../src/wx/format.js'
import { extractWxMedia } from '../src/wx/media.js'
import type { DesktopPacingMode } from '../src/wx/nativeDesktop.js'
import { runMirror, type MirrorFormat } from '../src/wx/mirror.js'
import { runDoctor, runReady, type DoctorReport, type ReadyReport } from '../src/wx/ready.js'
import type { ChatDataProvider } from '../src/wx/provider.js'
import { resolveWxTalker, type ResolvedTalker } from '../src/wx/resolver.js'
import { assertSafeOutputPath, defaultExternalMediaDir, writeSafeOutputFile } from '../src/wx/safety.js'
import {
  addWebhookAlias,
  collectSendItems,
  executeSend,
  findWebhookForChat,
  formatNavigateReport,
  formatSendLedger,
  formatSendReport,
  loadWebhookAliases,
  maskWebhookUrl,
  navigateToChatSession,
  readSendLedger,
  reconcileInterruptedSends,
  reconcileSendAttempt,
  removeWebhookAlias,
  resolveWecomSendRoute,
  resolveWebhookTarget,
  splitMarkdownForWebhook,
  type DesktopBackendMode,
  type SendItem,
  type SendResolutionType,
} from '../src/wx/send.js'
import { computeGlobalStats, computeTalkerStats, formatGlobalStats, formatTalkerStats } from '../src/wx/stats.js'
import { collectVoices, formatVoiceReport } from '../src/wx/voice.js'
import { runWatch, type WatchSourceEntry } from '../src/wx/watch.js'
import { cleanWecomSnapshot } from '../src/wecom/bridge.js'
import { copyMatchedWecomMedia, locateWecomMedia, type WecomMediaHit } from '../src/wecom/media.js'
import { runWecomDoctor, runWecomReady, type WecomDoctorReport, type WecomReadyReport } from '../src/wecom/ready.js'
import { cleanWecomSearchIndex } from '../src/wecom/search.js'
import { wecomService } from '../src/wecom/service.js'
import { resolveBackendAccess } from '../src/wx/backend.js'
import { registerV5Commands, resolveProtocolOrExit } from '../src/wx/cliV5.js'
import type { ProtocolAdapter } from '../src/wx/protocolAdapter.js'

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

// 预解析全局双轨后端参数（与 `send --backend auto|builtin|external` 解耦，零命名冲突）
let globalBackend: 'local' | 'protocol' = String(process.env.WX_BACKEND || 'local').trim().toLowerCase() === 'protocol'
  ? 'protocol'
  : 'local'
let globalAckBanRisk = false
{
  const cleanedArgv: string[] = [process.argv[0], process.argv[1]]
  const rest = process.argv.slice(2)
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--ack-ban-risk') {
      globalAckBanRisk = true
      continue
    }
    if (arg === '--backend' && i + 1 < rest.length && (rest[i + 1] === 'local' || rest[i + 1] === 'protocol')) {
      globalBackend = rest[i + 1] as 'local' | 'protocol'
      i++
      continue
    }
    if (arg === '--backend=local' || arg === '--backend=protocol') {
      globalBackend = arg.split('=')[1] as 'local' | 'protocol'
      continue
    }
    cleanedArgv.push(arg)
  }
  process.argv = cleanedArgv
}
let cachedProtocolAdapter: ProtocolAdapter | null = null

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

function safeParseDigestFormat(raw: unknown): DigestFormat {
  try {
    return parseDigestFormat(raw)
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

type SingleSource = 'wechat' | 'wecom'
type WxSource = SingleSource | 'all'

function resolveSource(raw: unknown, fmt: WxFormat = 'text'): WxSource {
  const val = String(raw ?? program.opts().source ?? process.env.WX_SOURCE ?? 'wechat').trim().toLowerCase()
  if (val === 'wechat' || val === 'wx') return 'wechat'
  if (val === 'wecom' || val === 'wxwork' || val === 'qywx') return 'wecom'
  if (val === 'all' || val === 'im' || val === 'both') return 'all'
  failAndExit('INVALID_ARGUMENT', `--source 必须是 wechat、wecom 或 all，收到: ${val}`, fmt)
}

const v5Helpers = {
  failAndExit,
  safeParseFormat,
  parseIntArg,
  getGlobalBackend: () => globalBackend,
  getAckBanRisk: () => globalAckBanRisk,
}

function getActiveProtocolAdapter(fmt: WxFormat = 'text'): ProtocolAdapter {
  if (!cachedProtocolAdapter) {
    cachedProtocolAdapter = resolveProtocolOrExit(v5Helpers, fmt)
  }
  return cachedProtocolAdapter
}

function getProvider(source: SingleSource): ChatDataProvider {
  if (source === 'wecom') return wecomService
  if (globalBackend === 'protocol') return getActiveProtocolAdapter('text')
  return chatService
}

function sourcePrefix(source: SingleSource): string {
  return source === 'wecom' ? '[企微] ' : '[微信] '
}

function getActiveSources(source: WxSource): SingleSource[] {
  if (source === 'all') {
    const list: SingleSource[] = ['wecom']
    if (configService.isConfigured()) list.push('wechat')
    return list
  }
  return [source]
}

async function ensureConfigured(source: WxSource, fmt: WxFormat): Promise<void> {
  if (globalBackend === 'protocol') {
    const res = resolveBackendAccess({ requested: 'protocol', ackBanRisk: globalAckBanRisk })
    if (!res.ok) {
      failAndExit(res.code || 'PROTOCOL_UNAVAILABLE', res.error || '协议后端不可用', fmt)
    }
    getActiveProtocolAdapter(fmt)
    return
  }
  if (source === 'wecom') return
  if (source !== 'wechat') return
  if (configService.hasMachineKeyMismatch()) {
    failAndExit(
      'MACHINE_KEY_MISMATCH',
      '检测到本地配置文件来自其他电脑或用户名变更，加密密钥无法在本机解开，请运行: wx ready --rescan',
      fmt,
    )
  }
  if (!configService.isConfigured()) {
    failAndExit('NOT_INITIALIZED', '尚未完成初始化，请先运行: wx ready', fmt)
  }
  const dbPath = String(configService.get('dbPath') || '')
  const ntDbPath = String(configService.get('ntDbPath') || '')
  if (dbPath && ntDbPath && !existsSync(dbPath) && !existsSync(ntDbPath)) {
    failAndExit(
      'STALE_CONFIG_PATHS',
      '配置的微信数据路径在本机不存在（可能已更换电脑或移动数据目录），请运行: wx ready --rescan',
      fmt,
    )
  }
}

async function resolveTalkerForSource(
  talkerInput: string,
  src: WxSource,
  fmt: WxFormat,
): Promise<{ source: SingleSource; provider: ChatDataProvider; resolved: ResolvedTalker }> {
  if (src !== 'all') {
    const provider = getProvider(src)
    try {
      const resolved = await resolveWxTalker(talkerInput, provider)
      return { source: src, provider, resolved }
    } catch (e: any) {
      failAndExit('TALKER_RESOLUTION_FAILED', String(e?.message || e), fmt)
    }
  }

  const active = getActiveSources('all')
  const attempts = await Promise.all(
    active.map(async (s) => {
      const provider = getProvider(s)
      try {
        const resolved = await resolveWxTalker(talkerInput, provider)
        return { source: s, provider, resolved, error: undefined as string | undefined }
      } catch (e: any) {
        return { source: s, provider, resolved: undefined, error: String(e?.message || e) }
      }
    }),
  )

  const hits = attempts.filter((a): a is { source: SingleSource; provider: ChatDataProvider; resolved: ResolvedTalker; error: undefined } => Boolean(a.resolved))
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) {
    const exact = hits.filter((h) => h.resolved.session?.displayName === talkerInput || h.resolved.talker === talkerInput)
    if (exact.length === 1) return exact[0]
    const labels = hits.map((h) => `${sourcePrefix(h.source).trim()}:${h.resolved.displayName}`).join(' | ')
    failAndExit(
      'TALKER_RESOLUTION_FAILED',
      `会话 "${talkerInput}" 在多个数据源中均有匹配 (${labels})，请加 --source wecom 或 --source wechat 指定目标`,
      fmt,
    )
  }
  const errors = attempts.map((a) => `${a.source}: ${a.error || '未找到'}`).join('；')
  failAndExit('TALKER_RESOLUTION_FAILED', `未找到会话 "${talkerInput}" (${errors})`, fmt)
}

async function runWechatPythonSearch(
  query: string,
  chatType: WxChatType,
  limit: number,
  opts: {
    since?: unknown
    until?: unknown
    chat?: unknown
    all?: unknown
    withText?: unknown
    withMedia?: unknown
    expandForward?: unknown
  },
  fmt: WxFormat,
): Promise<SearchPayload & { error?: string; code?: string }> {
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
    return parsed
  } catch (e: any) {
    failAndExit('SEARCH_FAILED', String(e?.message || e).slice(0, 240), fmt)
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
  const clientStatus = d.client.viewFiltered
    ? 'unknown(filtered)'
    : String(d.client.running)
  const lines = [
    `status: ${d.ok ? 'OK' : 'NOT_READY'}`,
    `runtime: Node ${d.nodeVersion} (${d.platform}) | Python ${d.python.managedVenv ? 'managed-venv' : 'system'} | missing_deps=${d.python.missing.length ? d.python.missing.join(',') : 'none'}`,
    `client: running=${clientStatus} version=${d.client.version || '-'} dataRoot=${Boolean(d.client.detectedDataRoot)} accounts=${d.client.detectedAccounts}`,
    `config: configured=${d.config.configured} version=${d.config.dataVersion || '-'} dbPath=${d.config.hasDbPath} ntDb=${d.config.hasNtDbPath} contactDb=${d.config.hasContactDbPath} dbKeyMap=${d.config.hasDbKeyMap} contactKey=${d.config.hasContactKey}`,
    `database: readable=${d.database.readable}${d.database.error ? ` error="${d.database.error}"` : ''}`,
    `search_index: built=${d.searchIndex.built} rows=${d.searchIndex.rows ?? 0} stale=${Boolean(d.searchIndex.stale)}${d.searchIndex.builtAt ? ` builtAt=${d.searchIndex.builtAt}` : ''}`,
  ]
  if (!d.ok && d.diagnosis) {
    lines.push(`diagnosis: [${d.diagnosis.code}] ${d.diagnosis.summary}`)
    if (d.diagnosis.nextSteps.length > 0) {
      lines.push(`next_step: ${d.diagnosis.nextSteps.join(' && ')}`)
    }
  }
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
  if (!r.ok && r.doctor.diagnosis?.nextSteps.length) {
    lines.push(`  next_step: ${r.doctor.diagnosis.nextSteps.join(' && ')}`)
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

const rawDefaultSrc = String(process.env.WX_SOURCE || 'wechat').trim().toLowerCase()
const defaultSrc: WxSource = rawDefaultSrc === 'wecom' ? 'wecom' : (rawDefaultSrc === 'all' || rawDefaultSrc === 'im' ? 'all' : 'wechat')

program
  .name(defaultSrc === 'wecom' ? 'wecom' : (defaultSrc === 'all' ? 'im' : 'wx'))
  .description('AI-Native CLI-First 微信与企业微信读写一体引擎（支持 local 安全底座 + opt-in protocol 适配器 + Hub/OpenClaw）')
  .option('--source <src>', '数据源: wechat | wecom | all', defaultSrc)
  .version('5.2.0')

program
  .command('doctor')
  .description('只读体检：检查运行时依赖、配置/密钥、多模态引擎、发送桥接与索引状态（已脱敏）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const capabilities = inspectCapabilities()
    if (src === 'all') {
      const [wecomReport, wechatReport] = await Promise.all([runWecomDoctor(), runDoctor()])
      const ok = wecomReport.ok || wechatReport.ok
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ ok, sources: { wecom: wecomReport, wechat: wechatReport }, capabilities }, null, 2))
      } else {
        console.log([
          renderWecomDoctorText(wecomReport),
          '---',
          renderDoctorText(wechatReport),
          '---',
          formatCapabilitiesText(capabilities),
        ].join('\n'))
      }
      if (!ok) process.exit(1)
      return
    }
    if (src === 'wecom') {
      const report = await runWecomDoctor()
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ ...report, capabilities }, null, 2))
      } else {
        console.log([renderWecomDoctorText(report), formatCapabilitiesText(capabilities)].join('\n'))
      }
      if (!report.ok) process.exit(1)
      return
    }
    const report = await runDoctor()
    if (fmt === 'json' || fmt === 'jsonl') {
      console.log(JSON.stringify({ ...report, capabilities }, null, 2))
    } else {
      console.log([renderDoctorText(report), formatCapabilitiesText(capabilities)].join('\n'))
    }
    if (!report.ok) process.exit(1)
  })

program
  .command('ready')
  .description('一键自愈：自动取钥（个人微信/企业微信）、同步只读快照并构建本地全文索引')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--rescan', '即使当前库可读，也强制重新扫描内存密钥')
  .option('--skip-index', '跳过全文索引构建/检查')
  .option('--no-fix-venv', '不要自动安装缺失的 Python 依赖（仅个人微信）')
  .option('--time-budget <sec>', '内存扫描时间上限（秒，仅个人微信）', '120')
  .option('--passphrase <hex>', 'Linux/跨平台 64 位十六进制共享口令（校验后写入配置）')
  .option('--profile-dir <dir>', '显式指定官方微信 xwechat_files 数据目录')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const timeBudget = parseIntArg(opts.timeBudget, 'time-budget', 5, 900, fmt)
    if (src === 'all') {
      const [wecomReport, wechatReport] = await Promise.all([
        runWecomReady({ rescan: Boolean(opts.rescan), skipIndex: Boolean(opts.skipIndex) }),
        runReady({
          rescan: Boolean(opts.rescan),
          skipIndex: Boolean(opts.skipIndex),
          timeBudget,
          fixVenv: opts.fixVenv !== false,
          passphrase: opts.passphrase ? String(opts.passphrase) : undefined,
          profileDir: opts.profileDir ? String(opts.profileDir) : undefined,
        }),
      ])
      const ok = wecomReport.ok || wechatReport.ok
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ ok, sources: { wecom: wecomReport, wechat: wechatReport } }, null, 2))
      } else {
        console.log([renderWecomReadyText(wecomReport), '---', renderReadyText(wechatReport)].join('\n'))
      }
      if (!ok) process.exit(1)
      return
    }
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
    const report = await runReady({
      rescan: Boolean(opts.rescan),
      skipIndex: Boolean(opts.skipIndex),
      timeBudget,
      fixVenv: opts.fixVenv !== false,
      passphrase: opts.passphrase ? String(opts.passphrase) : undefined,
      profileDir: opts.profileDir ? String(opts.profileDir) : undefined,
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
  .option('--source <src>', '数据源: wechat | wecom | all')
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

    const fetchLimit = sinceSec !== undefined || chatType !== 'all' ? Math.max(limit, 1000) : limit
    let sessions: Awaited<ReturnType<ChatDataProvider['listSessions']>> = []
    if (src === 'all') {
      const active = getActiveSources('all')
      const results = await Promise.all(
        active.map(async (s) => ({
          source: s,
          res: await getProvider(s).listSessionsDetailed(opts.keyword, fetchLimit),
        })),
      )
      const okCount = results.filter((r) => !r.res.failure).length
      if (okCount === 0) {
        const err = results.map((r) => `${r.source}: ${r.res.failure?.message || '读取失败'}`).join('；')
        failAndExit('READ_FAILED', err, fmt)
      }
      for (const r of results) {
        if (r.res.failure) continue
        const prefix = sourcePrefix(r.source)
        for (const item of r.res.sessions) {
          sessions.push({ ...item, displayName: `${prefix}${item.displayName || item.username}` })
        }
      }
      sessions.sort((a, b) => (b.lastTimestamp || b.sortTimestamp || 0) - (a.lastTimestamp || a.sortTimestamp || 0))
    } else {
      const detailed = await getProvider(src).listSessionsDetailed(opts.keyword, fetchLimit)
      if (detailed.failure) {
        const hint = src === 'wecom' ? 'wecom ready' : 'wx ready'
        failAndExit('READ_FAILED', `${detailed.failure.message}（建议运行 ${hint}）`, fmt)
      }
      sessions = detailed.sessions
    }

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
  .option('--source <src>', '数据源: wechat | wecom | all')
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
    const limit = parseIntArg(opts.limit, 'limit', 1, 2000, fmt)
    const chatType = safeParseChatType(opts.type, fmt)
    await ensureConfigured(src, fmt)

    let contacts: Awaited<ReturnType<ChatDataProvider['listContacts']>> = []
    if (src === 'all') {
      const active = getActiveSources('all')
      const results = await Promise.all(
        active.map(async (s) => ({
          source: s,
          list: await getProvider(s).listContacts(opts.keyword, limit * 2).catch(() => []),
        })),
      )
      for (const r of results) {
        const prefix = sourcePrefix(r.source)
        for (const c of r.list) {
          contacts.push({
            ...c,
            remark: c.remark ? `${prefix}${c.remark}` : undefined,
            nickname: c.remark ? c.nickname : `${prefix}${c.nickname || c.username}`,
          })
        }
      }
    } else {
      contacts = await getProvider(src).listContacts(opts.keyword, limit * 2)
    }

    if (chatType !== 'all') {
      contacts = contacts.filter((c) => classifyChatType(c.username) === chatType)
    }
    contacts = contacts.slice(0, limit)
    emitOutput(formatContacts(contacts, fmt, { showId: Boolean(opts.showId) }), fmt, opts)
  })

const READABLE_DOC_EXT_RE = /\.(?:pdf|docx?|xlsx?|xlsm|pptx?|txt|md|csv|html?)$/i

program
  .command('read <talker>')
  .description('读取指定或逗号分隔多个会话消息（支持跨微信+企微并发、--with-media 媒体路径与 --extract-files 附件正文）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('-n, --limit <number>', '每个会话最多读取条数', '50')
  .option('--since <expr>', '起始时间，如 30m / 24h / 7d / 2w / YYYY-MM-DD')
  .option('--until <expr>', '结束时间，如 YYYY-MM-DD / YYYY-MM-DD HH:MM')
  .option('--order <dir>', '排序方向: asc（时间正序）| desc（最新在前）', 'asc')
  .option('--with-media', '关联本地缓存图片/文档/语音/视频绝对路径')
  .option('--extract-files', '顺带读取近期文档附件摘要（PDF/Office/TXT，扫描 PDF 自动标注页数）')
  .option('--full-images', '配合 --with-media：尝试解码高清原图/WxAM（仅个人微信）')
  .option('--show-ids', '输出每条消息的 localId/serverId')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '12000')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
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

    const wantMedia = Boolean(opts.withMedia || opts.extractFiles)
    const wantExtractFiles = Boolean(opts.extractFiles)

    const fetchOneTalker = async (targetName: string) => {
      const { source: resolvedSource, provider, resolved } = await resolveTalkerForSource(targetName, src, fmt)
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
      if (wantMedia && messages.length > 0) {
        if (resolvedSource === 'wechat') {
          const mediaDir = assertSafeOutputPath(
            defaultExternalMediaDir(sanitizeFileName(resolved.displayName)),
            { allowGitRepo: Boolean(opts.allowGitRepo) },
          )
          const extracted = await extractWxMedia({
            talker,
            outDir: mediaDir,
            limit,
            sinceSec,
            untilSec,
            fullImages: Boolean(opts.fullImages),
          })
          mediaMap = extracted.mediaMap
        } else {
          try {
            const accountRoot = await wecomService.getAccountRoot()
            mediaMap = locateWecomMedia(accountRoot, messages).mediaMap
          } catch {
            mediaMap = undefined
          }
        }
      }

      const filePreviews: Array<{ name: string; path: string; summary: string; scanned?: boolean }> = []
      if (wantExtractFiles && mediaMap) {
        const docPaths: Array<{ name: string; path: string }> = []
        const seenDoc = new Set<string>()
        for (const rec of Object.values(mediaMap)) {
          const extRec = rec as MediaRecord & { extraPaths?: string[] }
          for (const p of [rec.path, ...(extRec.extraPaths || [])]) {
            if (READABLE_DOC_EXT_RE.test(p) && existsSync(p) && !seenDoc.has(p.toLowerCase())) {
              seenDoc.add(p.toLowerCase())
              docPaths.push({ name: basename(p), path: p })
            }
          }
        }
        for (const dp of docPaths.slice(0, 3)) {
          try {
            const docRes = await readChatDocument(dp.path, { maxChars: 800 })
            if (docRes.ok) {
              const snippet = docRes.scanned
                ? `[纯扫描PDF, 共${docRes.pages ?? '?'}页；可用 doc "${dp.name}" --render-scanned 渲染识图]`
                : docRes.text.replace(/\s+/g, ' ').trim().slice(0, 600)
              filePreviews.push({ name: dp.name, path: dp.path, summary: snippet, scanned: docRes.scanned })
            }
          } catch {
            // ignore individual document failure
          }
        }
      }

      return { resolvedSource, resolved, messages, mediaMap, filePreviews }
    }

    const parts = talkerInput.includes(',')
      ? talkerInput.split(',').map((s) => s.trim()).filter(Boolean)
      : [talkerInput]

    if (parts.length <= 1) {
      try {
        const one = await fetchOneTalker(talkerInput)
        let out = formatMessages(one.resolved.displayName, one.messages, fmt, {
          maxChars,
          order: order as 'asc' | 'desc',
          mediaMap: one.mediaMap,
          showIds: Boolean(opts.showIds),
        })
        if (one.filePreviews.length > 0 && (fmt === 'text' || fmt === 'md')) {
          const header = fmt === 'md' ? '\n\n### 附件正文摘录' : '\n--- 附件正文摘录 ---'
          const lines = one.filePreviews.map((fp) => `  [${fp.name}] ${fp.summary}`)
          out += `${header}\n${lines.join('\n')}`
        }
        emitOutput(out, fmt, opts)
      } catch (e: any) {
        failAndExit('MEDIA_EXTRACT_FAILED', String(e?.message || e), fmt)
      }
      return
    }

    const results = await mapWithConcurrency(parts, 4, async (target) => fetchOneTalker(target))
    if (fmt === 'json') {
      const payload = {
        success: true,
        multi: true,
        count: results.length,
        sections: results.map((r) => ({
          source: r.resolvedSource,
          talker: r.resolved.displayName,
          data: JSON.parse(formatMessages(r.resolved.displayName, r.messages, 'json', {
            maxChars: 0,
            order: order as 'asc' | 'desc',
            mediaMap: r.mediaMap,
            showIds: Boolean(opts.showIds),
          })),
          ...(r.filePreviews.length > 0 ? { filePreviews: r.filePreviews } : {}),
        })),
      }
      emitOutput(JSON.stringify(payload, null, 2), fmt, opts)
      return
    }
    if (fmt === 'jsonl') {
      const lines = results.map((r) => JSON.stringify({
        source: r.resolvedSource,
        talker: r.resolved.displayName,
        messages: JSON.parse(formatMessages(r.resolved.displayName, r.messages, 'json', {
          maxChars: 0,
          order: order as 'asc' | 'desc',
          mediaMap: r.mediaMap,
          showIds: Boolean(opts.showIds),
        })).messages,
      }))
      emitOutput(lines.join('\n'), fmt, opts)
      return
    }

    const perSectionBudget = maxChars > 0 ? Math.max(600, Math.floor(maxChars / results.length) - 80) : 0
    const blocks = results.map((r) => {
      const srcTag = r.resolvedSource === 'wecom' ? '企微' : '微信'
      const body = formatMessages(r.resolved.displayName, r.messages, fmt, {
        maxChars: perSectionBudget,
        order: order as 'asc' | 'desc',
        mediaMap: r.mediaMap,
        showIds: Boolean(opts.showIds),
      })
      const extra = r.filePreviews.length > 0
        ? `\n${r.filePreviews.map((fp) => `  [附件:${fp.name}] ${fp.summary}`).join('\n')}`
        : ''
      const title = fmt === 'md'
        ? `### [${srcTag}] ${r.resolved.displayName} (${r.messages.length} 条)`
        : `=== [${srcTag}] ${r.resolved.displayName} (${r.messages.length} 条) ===`
      return `${title}\n${body}${extra}`
    })
    let combined = blocks.join('\n\n')
    if (maxChars > 0 && combined.length > maxChars) {
      const clipped = combined.slice(0, Math.max(200, maxChars - 120)).replace(/\n[^\n]*$/, '')
      combined = `${clipped}\n${buildTruncationHint(results.length, results.length, clipped.length)}`
    }
    emitOutput(combined, fmt, opts)
  })

program
  .command('grep <query>')
  .description('跨全部本地聊天记录毫秒检索关键词（支持 -C 上下文窗口与字数预算）')
  .option('--source <src>', '数据源: wechat | wecom | all')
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
    const limit = parseIntArg(opts.limit, 'limit', 1, 100, fmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 500_000, fmt)
    const contextRadius = parseIntArg(opts.context, 'context', 0, 20, fmt)
    const chatType = safeParseChatType(opts.type, fmt)

    if (!String(query || '').trim()) {
      failAndExit('MISSING_QUERY', '检索关键词不能为空', fmt)
    }
    await ensureConfigured(src, fmt)
    if (globalBackend === 'protocol') {
      const adapter = getActiveProtocolAdapter(fmt)
      try {
        const res = await adapter.searchMessages(String(query).trim(), {
          limit,
          threadId: opts.chat ? String(opts.chat).split(',')[0]?.trim() : undefined,
        })
        emitOutput(JSON.stringify(res, null, fmt === 'json' ? 2 : undefined), fmt, opts)
      } catch (e: any) {
        failAndExit('PROTOCOL_REQUEST_FAILED', String(e?.message || e), fmt)
      }
      return
    }

    let sinceSec: number | undefined
    let untilSec: number | undefined
    if (src === 'wecom' || src === 'all') {
      try {
        if (opts.since) sinceSec = parseSinceToTimestamp(String(opts.since))
        if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
      }
    }

    type TaggedHit = SearchHitPayload & { _source: SingleSource }
    let parsed: SearchPayload & { error?: string; code?: string }
    const hitSourceByTalker = new Map<string, SingleSource>()

    if (src === 'wecom') {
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
        failAndExit('SEARCH_FAILED', String(e?.message || e).slice(0, 240), fmt)
      }
    } else if (src === 'wechat') {
      parsed = await runWechatPythonSearch(String(query), chatType, limit, opts, fmt)
    } else {
      const active = getActiveSources('all')
      const [wecomRes, wechatRes] = await Promise.all([
        wecomService.search({
          query: String(query),
          scope: chatType,
          chat: opts.chat ? String(opts.chat) : undefined,
          sinceSec,
          untilSec,
          limit,
          matchAll: Boolean(opts.all),
          withText: Boolean(opts.withText),
        }).catch(() => undefined),
        active.includes('wechat')
          ? runWechatPythonSearch(String(query), chatType, limit, opts, fmt).catch(() => undefined)
          : Promise.resolve(undefined),
      ])
      if (!wecomRes && !wechatRes) {
        failAndExit('SEARCH_FAILED', '微信与企业微信检索均失败', fmt)
      }
      const tagged: TaggedHit[] = []
      if (wecomRes?.hits) {
        for (const h of wecomRes.hits) {
          tagged.push({ ...h, displayName: `${sourcePrefix('wecom')}${h.displayName || h.talker}`, _source: 'wecom' })
        }
      }
      if (wechatRes?.hits) {
        for (const h of wechatRes.hits) {
          tagged.push({ ...h, displayName: `${sourcePrefix('wechat')}${h.displayName || h.talker}`, _source: 'wechat' })
        }
      }
      tagged.sort((a, b) => (b.time || 0) - (a.time || 0))
      const sliced = tagged.slice(0, limit)
      for (const h of sliced) {
        hitSourceByTalker.set(`${h._source}:${h.talker}`, h._source)
      }
      parsed = {
        success: true,
        query: String(query).trim().split(/\s+/).filter(Boolean),
        hits: sliced.map(({ _source, ...rest }) => rest),
      }
    }

    if (contextRadius > 0 && parsed.hits.length > 0) {
      const byGroup = new Map<string, { source: SingleSource; talker: string; label: string; hits: Array<{ localId: number; createTime: number }> }>()
      for (const h of parsed.hits) {
        const hitSrc: SingleSource = src === 'all'
          ? (h.displayName?.startsWith('[企微] ') || hitSourceByTalker.has(`wecom:${h.talker}`) ? 'wecom' : 'wechat')
          : src
        const groupKey = `${hitSrc}:${h.talker}`
        const entry = byGroup.get(groupKey) || { source: hitSrc, talker: h.talker, label: h.displayName || h.talker, hits: [] }
        entry.hits.push({ localId: h.localId, createTime: h.time })
        byGroup.set(groupKey, entry)
      }
      const perTalkerBlocks = await mapWithConcurrency([...byGroup.values()], 4, async (entry) => {
        const times = entry.hits.map((x) => x.createTime).filter((t) => Number.isFinite(t) && t > 0)
        const minTs = times.length ? Math.max(0, Math.min(...times) - 7 * 86400) : undefined
        const maxTs = times.length ? Math.max(...times) + 7 * 86400 : undefined
        const msgs = await getProvider(entry.source).getMessagesInRange(entry.talker, 500, minTs, maxTs)
        return buildContextBlocks(entry.label, msgs, entry.hits, contextRadius)
      })
      const blocks: ContextBlock[] = perTalkerBlocks.flat()
      emitOutput(formatContextBlocks(blocks, fmt, { maxChars, query: parsed.query }), fmt, opts)
      return
    }

    emitOutput(formatSearchHits(parsed, fmt, { maxChars, showId: Boolean(opts.showId) }), fmt, opts)
  })

program
  .command('digest')
  .description('聚合近期多个活跃会话的新消息，或通过 --from 读取本地镜像切片离线提取待办/风险/决策与脱敏周报（支持 json/md/obsidian/html）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--from <paths...>', '纯离线模式：读取本地导出的 Markdown/JSONL 聊天镜像切片或目录（绝不连微信/企微客户端）')
  .option('--since <expr>', '起始时间，如 24h / 7d / YYYY-MM-DD', '24h')
  .option('--until <expr>', '结束时间')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('--chats <list>', '仅聚合指定会话（显示名或 ID 子串，逗号分隔）')
  .option('--max-sessions <number>', '最多聚合会话数', '15')
  .option('--max-per-chat <number>', '每个会话最多提取条数', '30')
  .option('--tasks', '启用纯离线确定性行动项、决策、待回复 @提及、未决问题与附件提炼（零外部 API，带来源溯源引用）')
  .option('--self <names>', '配合 --tasks / --from：本人称呼/群昵称（逗号分隔，用于精准识别 @我 是否已回复）')
  .option('--no-redact', '配合 --from：关闭内置敏感信息（手机号/身份证/口令/密钥/邮箱）自动脱敏滤网（默认开启）')
  .option('--title <text>', '配合 --from：自定义脱敏周报标题')
  .option('--with-media', '为聚合中的图片/文件/语音补充本地绝对路径（企微定位 Cache，微信批解密）')
  .option('--show-id', '显示会话原始 ID')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '20000')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl | obsidian | html', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .option('--push-webhook <urlOrAlias>', '将聚合结果自动分片并通过企微群机器人 Webhook 推送')
  .option('--webhook-env <envName>', '从环境变量读取企微 Webhook URL 并推送')
  .option('--execute', '显式执行真实 Webhook 推送（省略则仅 --dry-run 预检分片与目标）')
  .option('--allow-duplicate', '允许 10 分钟内重复推送相同内容')
  .action(async (opts) => {
    const rawFrom = Array.isArray(opts.from) ? opts.from.map((p: unknown) => String(p)).filter(Boolean) : []
    if (rawFrom.length > 0) {
      let offFmt: OfflineDigestFormat
      try {
        offFmt = parseOfflineDigestFormat(opts.format === 'text' ? 'md' : opts.format)
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), 'text')
      }
      const errFmt: WxFormat = offFmt === 'json' ? 'json' : 'text'
      const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 2_000_000, errFmt)
      const src = opts.source ? resolveSource(opts.source, errFmt) : 'all'
      let sinceSec: number | undefined
      let untilSec: number | undefined
      try {
        if (opts.since && opts.since !== '24h') sinceSec = parseSinceToTimestamp(String(opts.since))
        if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), errFmt)
      }
      const chats = opts.chats ? String(opts.chats).split(',').map((s) => s.trim()).filter(Boolean) : undefined
      const selfNames = opts.self ? String(opts.self).split(',').map((s) => s.trim()).filter(Boolean) : undefined
      try {
        const report = runOfflineMirrorDigest(rawFrom, {
          sinceSec,
          untilSec,
          chats,
          source: src,
          selfNames,
          redact: opts.redact !== false,
          title: opts.title ? String(opts.title) : undefined,
        })
        const rendered = formatOfflineDigest(report, offFmt, { maxChars })
        emitOutput(rendered, errFmt, opts)
        return
      } catch (e: any) {
        failAndExit('OFFLINE_DIGEST_FAILED', String(e?.message || e), errFmt)
      }
    }

    const digestFmt = safeParseDigestFormat(opts.format)
    const fmt: WxFormat = digestFmt === 'obsidian' ? 'md' : digestFmt
    const src = resolveSource(opts.source, fmt)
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
    const selfNames = opts.self ? String(opts.self).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    try {
      let sections: DigestSection[] = []
      if (src === 'all') {
        const active = getActiveSources('all')
        const perSource = await Promise.all(
          active.map(async (s) => ({
            source: s,
            sections: await collectDigestSections(
              { sinceSec, untilSec, type: chatType, chats, maxSessions, maxPerChat },
              getProvider(s),
            ).catch(() => [] as DigestSection[]),
          })),
        )
        for (const group of perSource) {
          const prefix = sourcePrefix(group.source)
          for (const sec of group.sections) {
            sections.push({ ...sec, source: group.source, chat: `${prefix}${sec.chat}` })
          }
        }
        sections.sort((a, b) => b.lastTimestamp - a.lastTimestamp)
        sections = sections.slice(0, maxSessions)
      } else {
        sections = (await collectDigestSections({
          sinceSec,
          untilSec,
          type: chatType,
          chats,
          maxSessions,
          maxPerChat,
        }, getProvider(src))).map((sec) => ({ ...sec, source: src }))
      }
      if (opts.withMedia && sections.length > 0) {
        await attachDigestMedia(sections, src === 'wecom' ? 'wecom' : 'wechat', { sinceSec, untilSec })
      }
      const useActionDigest = Boolean(opts.tasks) || digestFmt === 'obsidian'
      if (useActionDigest) {
        const actionReport = extractDigestActions(sections, {
          sinceSec,
          untilSec,
          selfNames,
        })
        const rendered = formatDigestActions(actionReport, digestFmt, { maxChars })
        if (opts.pushWebhook || opts.webhookEnv) {
          const mdRendered = formatDigestActions(actionReport, 'md', {
            maxChars: maxChars || 20000,
          })
          await pushMarkdownReportViaWebhook({
            rendered,
            mdRendered,
            fmt,
            opts,
            fallbackLabel: 'digest-tasks-webhook',
          })
          return
        }
        emitOutput(rendered, fmt, opts)
        return
      }
      const rendered = formatDigest(sections, fmt, {
        maxChars,
        showId: Boolean(opts.showId),
        sinceSec,
        untilSec,
      })
      if (opts.pushWebhook || opts.webhookEnv) {
        const mdRendered = formatDigest(sections, 'md', {
          maxChars: maxChars || 20000,
          showId: Boolean(opts.showId),
          sinceSec,
          untilSec,
        })
        await pushMarkdownReportViaWebhook({
          rendered,
          mdRendered,
          fmt,
          opts,
          fallbackLabel: 'digest-webhook',
        })
        return
      }
      emitOutput(rendered, fmt, opts)
    } catch (e: any) {
      failAndExit('DIGEST_FAILED', String(e?.message || e), fmt)
    }
  })

program
  .command('action-items <inputs...>')
  .alias('offline-digest')
  .description('纯离线读取本地导出的 Markdown/JSONL 聊天镜像切片，按确定性规则提取待办/风险/审批/决策并生成自动脱敏周报（绝不连微信/企微客户端）')
  .option('--source <src>', '筛选来源: wechat | wecom | all', 'all')
  .option('--since <expr>', '可选起始时间，如 7d / YYYY-MM-DD')
  .option('--until <expr>', '可选截止时间')
  .option('--chats <list>', '仅聚合指定会话（逗号分隔）')
  .option('--self <names>', '本人称呼/群昵称（逗号分隔，用于识别 @我 是否已回复）')
  .option('--no-redact', '关闭内置敏感信息自动脱敏滤网（默认开启）')
  .option('--title <text>', '自定义周报标题')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '0')
  .option('--format <fmt>', '输出格式: json | md | obsidian | html | text', 'md')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (inputs: string[], opts) => {
    let offFmt: OfflineDigestFormat
    try {
      offFmt = parseOfflineDigestFormat(opts.format)
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), 'text')
    }
    const errFmt: WxFormat = offFmt === 'json' ? 'json' : 'text'
    const src = resolveSource(opts.source, errFmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 0, 2_000_000, errFmt)

    let sinceSec: number | undefined
    let untilSec: number | undefined
    try {
      if (opts.since) sinceSec = parseSinceToTimestamp(String(opts.since))
      if (opts.until) untilSec = parseUntilToTimestamp(String(opts.until))
    } catch (e: any) {
      failAndExit('INVALID_ARGUMENT', String(e?.message || e), errFmt)
    }
    if (sinceSec !== undefined && untilSec !== undefined && sinceSec > untilSec) {
      failAndExit('INVALID_ARGUMENT', '--since 不能晚于 --until', errFmt)
    }

    const chats = opts.chats ? String(opts.chats).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    const selfNames = opts.self ? String(opts.self).split(',').map((s) => s.trim()).filter(Boolean) : undefined

    try {
      const report = runOfflineMirrorDigest(inputs, {
        sinceSec,
        untilSec,
        chats,
        source: src,
        selfNames,
        redact: opts.redact !== false,
        title: opts.title ? String(opts.title) : undefined,
      })
      const rendered = formatOfflineDigest(report, offFmt, { maxChars })
      emitOutput(rendered, errFmt, opts)
    } catch (e: any) {
      failAndExit('OFFLINE_DIGEST_FAILED', String(e?.message || e), errFmt)
    }
  })

program
  .command('mirror')
  .description('增量同步聊天记录为按会话/月份组织的本地纯文本镜像目录（自动防写入 Git 仓库）')
  .option('--source <src>', '数据源: wechat | wecom | all')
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
      if (src === 'all') {
        const active = getActiveSources('all')
        const reports = await Promise.all(
          active.map(async (s) => ({
            source: s,
            report: await runMirror({
              outDir: join(String(opts.out), s),
              sinceSec,
              untilSec,
              type: chatType,
              chats,
              maxSessions,
              maxPerChat,
              format: fileFmt as MirrorFormat,
              full: Boolean(opts.full),
              allowGitRepo: Boolean(opts.allowGitRepo),
            }, getProvider(s)),
          })),
        )
        if (opts.json) {
          console.log(JSON.stringify({ success: true, sources: Object.fromEntries(reports.map((r) => [r.source, r.report])) }, null, 2))
        } else {
          for (const r of reports) {
            console.log(
              `mirror (${r.source}): OK | 会话=${r.report.sessionsProcessed} | 新增=${r.report.newMessagesWritten} | 更新文件=${r.report.filesWritten.length} | 索引=${r.report.indexPath}`,
            )
          }
        }
        return
      }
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
      }, getProvider(src))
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
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--since <expr>', '统计起点（指定 talker 时生效）')
  .option('--until <expr>', '统计终点（指定 talker 时生效）')
  .option('-n, --limit <number>', '单会话最大采样消息数', '2000')
  .option('--format <fmt>', '输出格式: text | md | json', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (talkerInput: string | undefined, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const limit = parseIntArg(opts.limit, 'limit', 1, 20000, fmt)
    await ensureConfigured(src, fmt)

    if (!talkerInput) {
      if (src === 'all') {
        const active = getActiveSources('all')
        const results = await Promise.all(
          active.map(async (s) => ({
            source: s,
            detailed: await getProvider(s).listSessionsDetailed(undefined, 1000),
          })),
        )
        const combined = results.flatMap((r) =>
          r.detailed.failure
            ? []
            : r.detailed.sessions.map((sess) => ({ ...sess, displayName: `${sourcePrefix(r.source)}${sess.displayName || sess.username}` })),
        )
        if (combined.length === 0 && results.every((r) => r.detailed.failure)) {
          failAndExit('READ_FAILED', '微信与企业微信会话列表均读取失败', fmt)
        }
        emitOutput(formatGlobalStats(computeGlobalStats(combined), fmt), fmt, opts)
        return
      }
      const detailed = await getProvider(src).listSessionsDetailed(undefined, 1000)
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

    const { provider, resolved } = await resolveTalkerForSource(talkerInput, src, fmt)
    const messages = sinceSec !== undefined || untilSec !== undefined
      ? await provider.getMessagesInRange(resolved.talker, limit, sinceSec, untilSec)
      : await provider.getMessages(resolved.talker, limit, 0)
    const stats = computeTalkerStats(resolved.displayName, messages)
    emitOutput(formatTalkerStats(stats, fmt), fmt, opts)
  })

program
  .command('media <talker>')
  .description('提取或定位指定会话的媒体（个人微信 `.dat`/文件/合并转发 `Rec/`/视频/语音；企微 `CacheMapping` + Cache 明文路径）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('-n, --limit <number>', '扫描最近多少条消息的媒体', '100')
  .option('--types <list>', '仅筛选媒体类型，如 image,file,video,voice', 'image,file,video,voice')
  .option('--full-images', '尝试解密高清原图/WxAM（仅个人微信）')
  .option('--out <dir>', '外部输出目录（企微省略时直接返回原始 Cache 绝对路径）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const limit = parseIntArg(opts.limit, 'limit', 1, 5000, fmt)
    const typesList = String(opts.types || 'image,file,video,voice')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s): s is 'image' | 'file' | 'video' | 'voice' => ['image', 'file', 'video', 'voice'].includes(s))
    await ensureConfigured(src, fmt)

    const { source: resolvedSrc, resolved } = await resolveTalkerForSource(talkerInput, src, fmt)

    if (resolvedSrc === 'wecom') {
      const messages = await wecomService.getMessages(resolved.talker, limit, 0)
      let accountRoot = ''
      try {
        accountRoot = await wecomService.getAccountRoot()
      } catch (e: any) {
        failAndExit('MEDIA_LOCATE_FAILED', String(e?.message || e), fmt)
      }
      const located = locateWecomMedia(accountRoot, messages)
      let finalItems: Array<WecomMediaHit & { copiedPath?: string }> =
        typesList.length > 0 ? located.items.filter((it) => typesList.includes(it.kind as any)) : located.items
      let outDir: string | undefined
      if (opts.out && finalItems.length > 0) {
        try {
          outDir = assertSafeOutputPath(String(opts.out), { allowGitRepo: Boolean(opts.allowGitRepo) })
          finalItems = copyMatchedWecomMedia(finalItems, outDir)
        } catch (e: any) {
          failAndExit('UNSAFE_OUTPUT_PATH', String(e?.message || e), fmt)
        }
      }
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({
          success: true,
          source: 'wecom',
          talker: resolved.displayName,
          ...(outDir ? { outDir } : {}),
          count: finalItems.length,
          items: finalItems,
        }, null, 2))
        return
      }
      if (finalItems.length === 0) {
        console.log(`[企微:${resolved.displayName}] 最近 ${limit} 条消息中未在本地 Cache 目录匹配到实体文件（可能尚未在客户端点击下载查看）`)
        return
      }
      const lines = finalItems.map((it, i) => `${String(i + 1).padStart(2)}. [${it.kind}] ${it.name ? `${it.name} -> ` : ''}${it.copiedPath || it.path} (${it.matchedBy})`)
      console.log(`[企微:${resolved.displayName}] 已定位 ${finalItems.length} 项本地媒体${outDir ? ` (已拷贝至 ${outDir})` : ''}:\n${lines.join('\n')}`)
      return
    }

    let targetDir: string
    try {
      const rawDir = opts.out ? String(opts.out) : defaultExternalMediaDir(sanitizeFileName(resolved.displayName))
      targetDir = assertSafeOutputPath(rawDir, { allowGitRepo: Boolean(opts.allowGitRepo) })
    } catch (e: any) {
      failAndExit('UNSAFE_OUTPUT_PATH', String(e?.message || e), fmt)
    }

    let res
    try {
      res = await extractWxMedia({
        talker: resolved.talker,
        outDir: targetDir,
        limit,
        fullImages: Boolean(opts.fullImages),
        copyFiles: Boolean(opts.out),
        types: typesList.length > 0 ? typesList : undefined,
      })
    } catch (e: any) {
      failAndExit('MEDIA_EXTRACT_FAILED', String(e?.message || e), fmt)
    }

    if (fmt === 'json' || fmt === 'jsonl') {
      console.log(JSON.stringify({
        success: true,
        source: 'wechat',
        talker: resolved.displayName,
        outDir: targetDir,
        count: res.items.length,
        items: res.items,
        pendingCount: res.pendingCount,
        pending: res.pending,
      }, null, 2))
      return
    }

    const sections: string[] = []
    if (res.items.length === 0) {
      sections.push(`[微信:${resolved.displayName}] 最近 ${limit} 条消息中未发现可提取本地媒体（输出目录: ${targetDir}）`)
    } else {
      const lines = res.items.map((it, i) =>
        `${String(i + 1).padStart(2)}. [${it.kind}${it.fromForward ? ':转发' : ''}] ${it.name ? `${it.name} -> ` : ''}${it.path || ''}${it.transcript ? ` [原生转文字: ${it.transcript}]` : ''}${it.matchedBy ? ` (${it.matchedBy})` : ''}`,
      )
      sections.push(`[微信:${resolved.displayName}] 已提取 ${res.items.length} 项媒体 (${targetDir}):\n${lines.join('\n')}`)
    }
    if (res.pending.length > 0) {
      const pLines = res.pending.map((p, i) =>
        `${String(i + 1).padStart(2)}. [${p.sourceType === 'forward' ? '转发' : '直发'}] ${p.name}${p.size ? ` (${p.size} B)` : ''}${p.forwardTitle ? ` · 来自「${p.forwardTitle}」` : ''}`,
      )
      sections.push(`未落盘待下载附件 (${res.pending.length} 项，需在微信客户端点击下载落盘后即可由 wx media / wx doc 直接读取):\n${pLines.join('\n')}`)
    }
    console.log(sections.join('\n\n'))
  })

program
  .command('members <group>')
  .description('查看企业微信群聊活跃成员名单、群昵称与部门职务映射')
  .option('-n, --limit <number>', '最多展示成员数', '100')
  .option('--format <fmt>', '输出格式: text | md | json', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (groupInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const limit = parseIntArg(opts.limit, 'limit', 1, 2000, fmt)
    let resolved: ResolvedTalker
    try {
      resolved = await resolveWxTalker(groupInput, wecomService)
    } catch (e: any) {
      failAndExit('TALKER_RESOLUTION_FAILED', String(e?.message || e), fmt)
    }
    const members = (await wecomService.listConversationMembers(resolved.talker)).slice(0, limit)
    if (fmt === 'json' || fmt === 'jsonl') {
      emitOutput(JSON.stringify({ talker: resolved.displayName, count: members.length, members }, null, 2), fmt, opts)
      return
    }
    if (fmt === 'md') {
      const rows = [
        `# 群成员名录: ${resolved.displayName} (${members.length})`,
        '',
        '| 序号 | 姓名 | 群昵称 | 部门 | 职务 | 发言数 |',
        '| --- | --- | --- | --- | --- | ---: |',
        ...members.map((m, i) => `| ${i + 1} | ${m.name} | ${m.groupNickname || '-'} | ${m.department || '-'} | ${m.position || '-'} | ${m.messageCount} |`),
      ]
      emitOutput(rows.join('\n'), fmt, opts)
      return
    }
    const lines = [`[群成员] ${resolved.displayName} (${members.length} 人)`]
    for (let i = 0; i < members.length; i++) {
      const m = members[i]
      const meta = [m.groupNickname ? `群昵称=${m.groupNickname}` : '', m.department || '', m.position || ''].filter(Boolean).join(' · ')
      lines.push(`${String(i + 1).padStart(2)}. ${m.name}${meta ? ` (${meta})` : ''} | 发言=${m.messageCount}`)
    }
    emitOutput(lines.join('\n'), fmt, opts)
  })

program
  .command('org [keyword]')
  .description('查询企业微信本地通讯录组织架构（部门与同事清单）')
  .option('-n, --limit <number>', '最多返回条数', '50')
  .option('--format <fmt>', '输出格式: text | md | json', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (keyword: string | undefined, opts) => {
    const fmt = safeParseFormat(opts.format)
    const limit = parseIntArg(opts.limit, 'limit', 1, 2000, fmt)
    const rows = await wecomService.listOrganization(keyword, limit)
    if (fmt === 'json' || fmt === 'jsonl') {
      emitOutput(JSON.stringify({ keyword: keyword || '', count: rows.length, members: rows }, null, 2), fmt, opts)
      return
    }
    if (fmt === 'md') {
      const lines = [
        `# 组织架构${keyword ? ` (${keyword})` : ''} (${rows.length})`,
        '',
        '| 序号 | 姓名 | 部门 | 职务 |',
        '| --- | --- | --- | --- |',
        ...rows.map((r, i) => `| ${i + 1} | ${r.name} | ${r.department || '-'} | ${r.position || '-'} |`),
      ]
      emitOutput(lines.join('\n'), fmt, opts)
      return
    }
    const lines = [`[组织架构${keyword ? ` · ${keyword}` : ''}] 共 ${rows.length} 人`]
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      lines.push(`${String(i + 1).padStart(2)}. ${r.name} | ${r.department || '未分配部门'}${r.position ? ` · ${r.position}` : ''}`)
    }
    emitOutput(lines.join('\n'), fmt, opts)
  })

program
  .command('briefing')
  .description('跨微信+企业微信自动提取近期@提及、决策拍板、阻塞异常与待办简报（支持 --push-webhook 直推企微群机器人）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--since <expr>', '起始时间，如 24h / 7d / YYYY-MM-DD', '24h')
  .option('--until <expr>', '结束时间')
  .option('--type <kind>', '会话类型: all | group | dm | official', 'all')
  .option('--chats <list>', '仅聚合指定会话（显示名或 ID 子串，逗号分隔）')
  .option('--max-sessions <number>', '最多采样活跃会话数', '15')
  .option('--max-per-chat <number>', '每会话最多采样条数', '50')
  .option('--max-chars <number>', '输出字符预算上限（0 表示不限制）', '16000')
  .option('--format <fmt>', '输出格式: text | md | json', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .option('--push-webhook <urlOrAlias>', '将高密简报自动分片并通过企微群机器人 Webhook 推送')
  .option('--webhook-env <envName>', '从环境变量读取企微 Webhook URL 并推送')
  .option('--execute', '显式执行真实 Webhook 推送（省略则仅 --dry-run 预检分片与目标）')
  .option('--allow-duplicate', '允许 10 分钟内重复推送相同内容')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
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

    const sources: BriefingSourceInput[] = getActiveSources(src).map((s) => ({
      sourceLabel: s === 'wecom' ? '企微' : '微信',
      provider: getProvider(s),
    }))
    const chats = opts.chats ? String(opts.chats).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    try {
      const report = await collectBriefing(sources, {
        sinceSec,
        untilSec,
        type: chatType,
        chats,
        maxSessions,
        maxPerChat,
      })
      const rendered = formatBriefing(report, fmt, { maxChars })
      if (opts.pushWebhook || opts.webhookEnv) {
        const mdRendered = formatBriefing(report, 'md', { maxChars: maxChars || 16000 })
        await pushMarkdownReportViaWebhook({
          rendered,
          mdRendered,
          fmt,
          opts,
          fallbackLabel: 'briefing-webhook',
        })
        return
      }
      emitOutput(rendered, fmt, opts)
    } catch (e: any) {
      failAndExit('BRIEFING_FAILED', String(e?.message || e), fmt)
    }
  })

program
  .command('watch')
  .description('实时只读流式监听新消息（支持按会话、关键词过滤与 JSONL 事件流）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--chats <list>', '仅监听指定会话（显示名或 ID 子串，逗号分隔）')
  .option('-k, --keyword <keyword>', '仅输出包含该关键词的消息')
  .option('--since <expr>', '回溯起点（如 10m），省略则从当前时刻起监听')
  .option('--interval <sec>', '轮询间隔秒数', '3')
  .option('--duration <sec>', '持续时长秒数（到达后自动退出）')
  .option('--once', '仅拉取一轮即退出（适合脚本检查）')
  .option('--format <fmt>', '输出格式: text | jsonl', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    if (fmt !== 'text' && fmt !== 'jsonl') {
      failAndExit('INVALID_ARGUMENT', 'watch --format 仅支持 text 或 jsonl', fmt)
    }
    const src = resolveSource(opts.source, fmt)
    await ensureConfigured(src, fmt)

    let sinceSec: number | undefined
    if (opts.since) {
      try {
        sinceSec = parseSinceToTimestamp(String(opts.since))
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
      }
    }
    const intervalSec = parseIntArg(opts.interval, 'interval', 1, 300, fmt)
    const durationSec = opts.duration !== undefined ? parseIntArg(opts.duration, 'duration', 1, 86400, fmt) : undefined
    const chats = opts.chats ? String(opts.chats).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    const sources: WatchSourceEntry[] = getActiveSources(src).map((s) => ({
      sourceLabel: s === 'wecom' ? '企微' : '微信',
      provider: getProvider(s),
      isWecom: s === 'wecom',
    }))
    await runWatch({
      sources,
      chats,
      keyword: opts.keyword ? String(opts.keyword) : undefined,
      sinceSec,
      intervalSec,
      durationSec,
      once: Boolean(opts.once),
      format: fmt,
    })
  })

program
  .command('clean')
  .description('清理临时缓存（如企业微信本地只读解密快照与索引缓存；不删除已保存的 DPAPI 密钥）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    if (src === 'wecom' || src === 'all') {
      wecomService.clearCache()
      const snap = await cleanWecomSnapshot()
      const idxRemoved = cleanWecomSearchIndex()
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ success: true, source: src, snapshotRemoved: snap.removed, indexRemoved: idxRemoved }, null, 2))
      } else {
        console.log(`clean (${src}): OK | snapshot=${snap.removed ? 'removed' : 'none'} | index=${idxRemoved ? 'removed' : 'none'}`)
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
  .command('doc <target>')
  .description('按文件名模糊定位或按路径直接提取聊天附件正文（PDF/Word/Excel/PPT/Markdown，扫描 PDF 支持渲染页图）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--max-chars <number>', '输出最大字符数', '12000')
  .option('--render-scanned', '若检测到纯扫描图片 PDF，自动渲染 PNG 页图到外部缓存目录供视觉读取')
  .option('--max-pages <number>', '扫描 PDF 最多渲染页数', '3')
  .option('--format <fmt>', '输出格式: text | md | json', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (target: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const maxChars = parseIntArg(opts.maxChars, 'max-chars', 100, 500_000, fmt)
    const maxPages = parseIntArg(opts.maxPages, 'max-pages', 1, 20, fmt)

    let targetPath = target
    let candidates: Array<{ source: 'wechat' | 'wecom'; name: string; path: string; mtimeMs: number }> = []
    if (!existsSync(targetPath)) {
      candidates = await findChatDocumentByName(target, src)
      if (candidates.length === 0) {
        failAndExit('DOC_NOT_FOUND', `未在本地聊天文件目录找到匹配 "${target}" 的文档`, fmt)
      }
      targetPath = candidates[0].path
    }

    const renderDir = opts.renderScanned
      ? assertSafeOutputPath(defaultExternalMediaDir('scanned-pdf'), { allowGitRepo: Boolean(opts.allowGitRepo) })
      : undefined
    const doc = await readChatDocument(targetPath, {
      maxChars,
      renderScannedDir: renderDir,
      maxPages,
    })
    if (!doc.ok) {
      failAndExit('DOC_READ_FAILED', doc.error || '文档解析失败', fmt)
    }
    emitOutput(formatDocResult(doc, fmt, candidates), fmt, opts)
  })

program
  .command('voice <talker>')
  .description('集中读取或转录指定会话的语音消息（支持企微 msg_voice2text 与微信 4.x 原生转文字 + .silk/.opus 路径）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('-n, --limit <number>', '扫描最近多少条消息', '100')
  .option('--since <expr>', '起始时间，如 24h / 7d / YYYY-MM-DD')
  .option('--until <expr>', '结束时间')
  .option('--transcribe', '对无原生文字的语音尝试本地离线 ASR（若缺 pilk/faster-whisper 则自动提示）')
  .option('--model <name>', '离线 Whisper 模型名或本地目录', 'small')
  .option('--max-chars <number>', '输出最大字符数', '12000')
  .option('--format <fmt>', '输出格式: text | md | json', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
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
    await ensureConfigured(src, fmt)

    const { source: resolvedSource, provider, resolved } = await resolveTalkerForSource(talkerInput, src, fmt)
    const report = await collectVoices({
      source: resolvedSource,
      talker: resolved.talker,
      displayName: resolved.displayName,
      provider,
      limit,
      sinceSec,
      untilSec,
      transcribe: Boolean(opts.transcribe),
      model: opts.model ? String(opts.model) : undefined,
    })
    emitOutput(formatVoiceReport(report, fmt, maxChars), fmt, opts)
  })

function collectArg(val: string, prev: string[]): string[] {
  prev.push(val)
  return prev
}

function collectSendItemsFromOpts(opts: Record<string, any>, fmt: WxFormat): SendItem[] {
  try {
    return collectSendItems({
      text: (opts.text || []) as string[],
      textFile: (opts.textFile || []) as string[],
      stdin: Boolean(opts.stdin),
      image: (opts.image || []) as string[],
      file: (opts.file || []) as string[],
      sticker: (opts.sticker || []) as string[],
    })
  } catch (e: any) {
    failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
  }
}

function parseDesktopDeliveryOpts(opts: Record<string, any>, fmt: WxFormat): {
  desktopBackend: DesktopBackendMode
  navMode: 'auto' | 'keyboard_first'
  pacing?: DesktopPacingMode
  bypassRateLimit: boolean
  submitKey?: 'return' | 'ctrl+return'
  humanGuardMs?: number
  restoreCursor?: boolean
  restoreFocus?: boolean
  verifyWaitMs: number
  lockWaitMs?: number
} {
  const rawBackend = String(opts.backend || 'auto').trim().toLowerCase()
  if (rawBackend !== 'auto' && rawBackend !== 'builtin' && rawBackend !== 'external') {
    failAndExit('INVALID_ARGUMENT', `--backend 必须是 auto / builtin / external，收到: ${rawBackend}`, fmt)
  }
  const navMode = String(opts.navigation || 'auto').trim().toLowerCase()
  if (navMode !== 'auto' && navMode !== 'keyboard_first') {
    failAndExit('INVALID_ARGUMENT', `--navigation 必须是 auto 或 keyboard_first，收到: ${navMode}`, fmt)
  }
  let pacing: DesktopPacingMode | undefined
  if (opts.pacing !== undefined) {
    const rawPacing = String(opts.pacing).trim().toLowerCase()
    if (rawPacing !== 'human' && rawPacing !== 'direct' && rawPacing !== 'fast') {
      failAndExit('INVALID_ARGUMENT', `--pacing 必须是 human / direct / fast，收到: ${rawPacing}`, fmt)
    }
    pacing = rawPacing
  }
  let submitKey: 'return' | 'ctrl+return' | undefined
  if (opts.submitKey !== undefined) {
    const rawKey = String(opts.submitKey).trim().toLowerCase()
    if (rawKey !== 'return' && rawKey !== 'ctrl+return') {
      failAndExit('INVALID_ARGUMENT', `--submit-key 必须是 return 或 ctrl+return，收到: ${rawKey}`, fmt)
    }
    submitKey = rawKey
  }
  const humanGuardMs = opts.humanGuardMs !== undefined
    ? parseIntArg(opts.humanGuardMs, 'human-guard-ms', 0, 10_000, fmt)
    : undefined
  const verifyWaitMs = opts.verifyWaitMs !== undefined
    ? parseIntArg(opts.verifyWaitMs, 'verify-wait-ms', 0, 10_000, fmt)
    : 1200
  const lockWaitMs = opts.lockWaitMs !== undefined
    ? parseIntArg(opts.lockWaitMs, 'lock-wait-ms', 0, 60_000, fmt)
    : undefined
  return {
    desktopBackend: rawBackend as DesktopBackendMode,
    navMode: navMode as 'auto' | 'keyboard_first',
    pacing,
    bypassRateLimit: Boolean(opts.bypassRateLimit),
    submitKey,
    humanGuardMs,
    restoreCursor: opts.restoreCursor === false ? false : (opts.restoreCursor ? true : undefined),
    restoreFocus: opts.restoreFocus === false ? false : (opts.restoreFocus ? true : undefined),
    verifyWaitMs,
    lockWaitMs,
  }
}

async function pushMarkdownReportViaWebhook(params: {
  rendered: string
  mdRendered: string
  fmt: WxFormat
  opts: Record<string, any>
  fallbackLabel: string
}): Promise<void> {
  const { rendered, mdRendered, fmt, opts, fallbackLabel } = params
  let wh
  try {
    wh = resolveWebhookTarget(opts.pushWebhook, opts.webhookEnv)
  } catch (e: any) {
    failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
  }
  if (!wh) {
    failAndExit('INVALID_ARGUMENT', '请提供 --push-webhook <urlOrAlias> 或 --webhook-env <VAR>', fmt)
  }

  if (opts.out) {
    try {
      writeSafeOutputFile(String(opts.out), rendered + (rendered.endsWith('\n') ? '' : '\n'), {
        allowGitRepo: Boolean(opts.allowGitRepo),
      })
    } catch (e: any) {
      failAndExit('UNSAFE_OUTPUT_PATH', String(e?.message || e), fmt)
    }
  }

  const chunks = splitMarkdownForWebhook(mdRendered, 3900)
  const targetLabel = wh.alias || fallbackLabel
  const sendReport = await executeSend({
    channel: 'webhook',
    source: 'wecom',
    target: targetLabel,
    displayName: targetLabel,
    items: [{ type: 'text', text: mdRendered }],
    markdown: true,
    autoChunk: true,
    execute: Boolean(opts.execute),
    webhookUrl: wh.url,
    webhookAlias: wh.alias,
    allowDuplicate: Boolean(opts.allowDuplicate),
  })

  if (fmt === 'json') {
    let parsedContent: unknown = rendered
    try {
      parsedContent = JSON.parse(rendered)
    } catch {
      // keep raw string if non-json
    }
    console.log(JSON.stringify({
      success: sendReport.success,
      chunks: chunks.length,
      push: sendReport,
      content: parsedContent,
    }, null, 2))
  } else if (fmt === 'jsonl') {
    console.log(JSON.stringify({
      success: sendReport.success,
      chunks: chunks.length,
      push: sendReport,
    }))
  } else {
    console.log(`${rendered}\n\n--- Webhook 推送 (${chunks.length} 片) ---\n${formatSendReport(sendReport, 'text')}`)
  }

  if (!sendReport.success) process.exit(1)
}

program
  .command('send <target>')
  .description('安全发送消息（默认 --dry-run 仅预检草稿；企微 auto 优先匹配群机器人 Webhook，其次走低噪顺滑桌面通道）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--via <channel>', '发送通道: auto | webhook | desktop', 'auto')
  .option('-m, --text <msg>', '发送文本正文（多行请优先用 --text-file 或 --stdin；可多次指定）', collectArg, [] as string[])
  .option('--text-file <path>', '从 UTF-8 文本文件读取多行正文（推荐，避免 cmd.exe 截断；可多次指定）', collectArg, [] as string[])
  .option('--stdin', '从标准输入读取多行文本正文（推荐，避免 cmd.exe 截断）')
  .option('--markdown', '仅 Webhook：按 Markdown 卡片格式发送')
  .option('--auto-chunk', '仅 Webhook Markdown：超 4096 字节时自动安全分段推送')
  .option('--image <path>', '发送图片路径（可多次指定）', collectArg, [] as string[])
  .option('--file <path>', '发送文件路径（可多次指定，仅 desktop 通道）', collectArg, [] as string[])
  .option('--sticker <path>', '发送表情包路径（可多次指定，仅 desktop 通道）', collectArg, [] as string[])
  .option('--webhook <urlOrAlias>', '企微群机器人 Webhook URL 或本地别名')
  .option('--webhook-env <envName>', '从环境变量名读取企微 Webhook URL')
  .option('--personal', '企微：显式要求以个人实名桌面身份发送（跳过 Webhook 自动路由）')
  .option('--stage-only', '半自动安全模式：仅定位会话并填入草稿，不触发发送，由人工按回车')
  .option('--mention-all', '仅企微 Webhook 文本：@所有人')
  .option('--mentioned <list>', '仅企微 Webhook 文本：@指定成员 userid（逗号分隔）')
  .option('--execute', '显式执行真实发送（省略则仅预检 --dry-run）')
  .option('--backend <mode>', '桌面发送后端: auto（默认内置零依赖）| builtin | external', 'auto')
  .option('--bridge-dir <dir>', '显式指定外部桌面发送桥接器目录（含 cli/agent.cjs）')
  .option('--navigation <mode>', '桌面导航策略: auto | keyboard_first', 'auto')
  .option('--pacing <mode>', '桌面节奏: direct（企微默认低事件）| human（微信默认拟人）| fast')
  .option('--lock-wait-ms <ms>', '跨进程全局桌面互斥锁最长等待毫秒数 (0-60000)')
  .option('--bypass-rate-limit', '显式跳过本地桌面频控、平滑间隔与风控冷却门禁（慎用）')
  .option('--submit-key <key>', '桌面通道提交快捷键: return | ctrl+return')
  .option('--human-guard-ms <ms>', '桌面通道操作前键鼠让行保护毫秒数 (0-10000)')
  .option('--restore-cursor', '桌面通道完成后归位鼠标指针（普通发送已默认开启）')
  .option('--no-restore-cursor', '发送完成后不归位鼠标指针')
  .option('--no-restore-focus', '发送完成后不切回原前台窗口（默认会自动归还）')
  .option('--save-shot <png>', '桌面发送后截图保存到外部安全路径')
  .option('--no-verify-db', '跳过发送后本地聊天数据库回读校验')
  .option('--verify-wait-ms <ms>', '发送后等待本地落盘再回读的毫秒数', '1200')
  .option('--idempotency-key <key>', '自定义幂等防重键（10 分钟冷却）')
  .option('--confirm-digest <hex>', '绑定 dry-run 输出的确认摘要（12-64 位十六进制前缀，必审目标必传）')
  .option('--allow-duplicate', '允许 10 分钟内重复发送相同内容')
  .option('--allow-git-repo', '显式允许 --save-shot 写入 Git 仓库')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (target: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    if (globalBackend === 'protocol') {
      await ensureConfigured(src, fmt)
      const adapter = getActiveProtocolAdapter(fmt)
      const items = collectSendItemsFromOpts(opts, fmt)
      const text = items.filter((it) => it.type === 'text').map((it) => it.text || '').join('\n')
      if (!opts.execute) {
        console.log(JSON.stringify({
          success: true,
          delivery: 'dry_run',
          backend: 'protocol',
          target,
          textPreview: text.slice(0, 160),
          itemsCount: items.length,
        }, null, 2))
        return
      }
      try {
        const res = await adapter.sendMessage(
          { threadId: target, text },
          { idempotencyKey: opts.idempotencyKey ? String(opts.idempotencyKey) : undefined },
        )
        console.log(JSON.stringify({ success: res.delivery !== 'not_delivered', ...res }, null, 2))
        if (res.delivery === 'not_delivered') process.exit(1)
      } catch (e: any) {
        failAndExit('PROTOCOL_REQUEST_FAILED', String(e?.message || e), fmt)
      }
      return
    }
    const via = String(opts.via || 'auto').trim().toLowerCase()
    if (!['auto', 'desktop', 'webhook'].includes(via)) {
      failAndExit('INVALID_ARGUMENT', `--via 必须是 auto / webhook / desktop，收到: ${via}`, fmt)
    }
    const items = collectSendItemsFromOpts(opts, fmt)
    const desktopOpts = parseDesktopDeliveryOpts(opts, fmt)
    const parseMentionedList = (): string[] | undefined => {
      const list: string[] = opts.mentioned
        ? String(opts.mentioned).split(',').map((s) => s.trim()).filter(Boolean)
        : []
      if (opts.mentionAll && !list.includes('@all')) {
        list.push('@all')
      }
      return list.length > 0 ? list : undefined
    }
    const mentionedList = parseMentionedList()
    const confirmDigest = opts.confirmDigest ? String(opts.confirmDigest).trim() : undefined

    const hasExplicitWebhook = Boolean(opts.webhook || opts.webhookEnv)
    const useExplicitWebhook = via === 'webhook' || (via === 'auto' && hasExplicitWebhook)
    if (useExplicitWebhook) {
      let wh
      try {
        wh = resolveWebhookTarget(opts.webhook || target, opts.webhookEnv)
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
      }
      if (!wh) {
        failAndExit('INVALID_ARGUMENT', 'Webhook 通道需要提供 --webhook <urlOrAlias> 或 --webhook-env <VAR>', fmt)
      }
      const report = await executeSend({
        channel: 'webhook',
        source: 'wecom',
        target: wh.alias || target,
        displayName: target,
        items,
        execute: Boolean(opts.execute),
        webhookUrl: wh.url,
        webhookAlias: wh.alias,
        markdown: Boolean(opts.markdown),
        autoChunk: Boolean(opts.autoChunk),
        mentionedList,
        confirmDigest,
        customKey: opts.idempotencyKey ? String(opts.idempotencyKey) : undefined,
        allowDuplicate: Boolean(opts.allowDuplicate),
      })
      console.log(formatSendReport(report, fmt))
      if (!report.success) process.exit(1)
      return
    }

    // Webhook-First routing for wecom when via=auto
    if (src === 'wecom' && via === 'auto' && !opts.personal && !opts.stageOnly) {
      const matchedWh = findWebhookForChat(target)
      const earlyDecision = resolveWecomSendRoute({
        source: 'wecom',
        via: 'auto',
        matchedWebhook: matchedWh,
        items,
        requirePersonalIdentity: false,
      })
      if (earlyDecision.channel === 'webhook' && earlyDecision.webhookUrl) {
        const report = await executeSend({
          channel: 'webhook',
          source: 'wecom',
          target: earlyDecision.webhookAlias || target,
          displayName: target,
          items,
          execute: Boolean(opts.execute),
          webhookUrl: earlyDecision.webhookUrl,
          webhookAlias: earlyDecision.webhookAlias,
          markdown: Boolean(opts.markdown),
          autoChunk: Boolean(opts.autoChunk),
          mentionedList,
          confirmDigest,
          customKey: opts.idempotencyKey ? String(opts.idempotencyKey) : undefined,
          allowDuplicate: Boolean(opts.allowDuplicate),
        })
        console.log(formatSendReport(report, fmt))
        if (!report.success) process.exit(1)
        return
      }
    }

    await ensureConfigured(src, fmt)
    const { source: resolvedSrc, provider, resolved } = await resolveTalkerForSource(target, src, fmt)

    if (resolvedSrc === 'wecom' && via === 'auto' && !opts.personal && !opts.stageOnly) {
      const matchedWh = findWebhookForChat(resolved.talker, resolved.displayName)
      const decision = resolveWecomSendRoute({
        source: 'wecom',
        via: 'auto',
        matchedWebhook: matchedWh,
        items,
        requirePersonalIdentity: false,
      })
      if (decision.channel === 'webhook' && decision.webhookUrl) {
        const report = await executeSend({
          channel: 'webhook',
          source: 'wecom',
          target: decision.webhookAlias || resolved.displayName,
          displayName: resolved.displayName,
          items,
          execute: Boolean(opts.execute),
          webhookUrl: decision.webhookUrl,
          webhookAlias: decision.webhookAlias,
          markdown: Boolean(opts.markdown),
          autoChunk: Boolean(opts.autoChunk),
          mentionedList,
          confirmDigest,
          customKey: opts.idempotencyKey ? String(opts.idempotencyKey) : undefined,
          allowDuplicate: Boolean(opts.allowDuplicate),
        })
        console.log(formatSendReport(report, fmt))
        if (!report.success) process.exit(1)
        return
      }
    }

    const report = await executeSend({
      channel: 'desktop',
      source: resolvedSrc,
      target: resolved.talker,
      displayName: resolved.displayName,
      provider,
      items,
      execute: Boolean(opts.execute),
      stageOnly: Boolean(opts.stageOnly),
      bridgeDir: opts.bridgeDir ? String(opts.bridgeDir) : undefined,
      desktopBackend: desktopOpts.desktopBackend,
      navigationMode: desktopOpts.navMode,
      pacing: desktopOpts.pacing,
      bypassRateLimit: desktopOpts.bypassRateLimit,
      humanGuardMs: desktopOpts.humanGuardMs,
      restoreCursor: desktopOpts.restoreCursor,
      restoreFocus: desktopOpts.restoreFocus,
      submitKey: desktopOpts.submitKey,
      saveAfterShot: opts.saveShot ? String(opts.saveShot) : undefined,
      allowGitRepo: Boolean(opts.allowGitRepo),
      verifyDb: opts.verifyDb !== false,
      verifyWaitMs: desktopOpts.verifyWaitMs,
      lockWaitMs: desktopOpts.lockWaitMs,
      confirmDigest,
      customKey: opts.idempotencyKey ? String(opts.idempotencyKey) : undefined,
      allowDuplicate: Boolean(opts.allowDuplicate),
    })
    console.log(formatSendReport(report, fmt))
    if (!report.success) process.exit(1)
  })

program
  .command('open <talker>')
  .description('仅在桌面端定位并核验目标微信/企微聊天窗口（navigateOnly，绝不发送消息；默认 --dry-run）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--execute', '显式在桌面切到目标聊天窗口（省略则仅预检）')
  .option('--backend <mode>', '桌面后端: auto（默认内置零依赖）| builtin | external', 'auto')
  .option('--bridge-dir <dir>', '显式指定外部桌面桥接器目录（含 cli/agent.cjs）')
  .option('--navigation <mode>', '桌面导航策略: auto | keyboard_first', 'auto')
  .option('--pacing <mode>', '桌面导航节奏: direct | human | fast')
  .option('--lock-wait-ms <ms>', '跨进程全局桌面互斥锁最长等待毫秒数 (0-60000)')
  .option('--human-guard-ms <ms>', '桌面操作前键鼠让行保护毫秒数 (0-10000)')
  .option('--restore-cursor', '点击后自动归位鼠标指针')
  .option('--save-shot <png>', '定位后截图保存到外部安全路径')
  .option('--allow-git-repo', '显式允许 --save-shot 写入 Git 仓库')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const desktopOpts = parseDesktopDeliveryOpts(opts, fmt)
    await ensureConfigured(src, fmt)
    const { source: resolvedSrc, resolved } = await resolveTalkerForSource(talkerInput, src, fmt)
    const report = await navigateToChatSession({
      source: resolvedSrc,
      target: resolved.talker,
      displayName: resolved.displayName,
      execute: Boolean(opts.execute),
      bridgeDir: opts.bridgeDir ? String(opts.bridgeDir) : undefined,
      desktopBackend: desktopOpts.desktopBackend,
      navigationMode: desktopOpts.navMode,
      pacing: desktopOpts.pacing,
      humanGuardMs: desktopOpts.humanGuardMs,
      restoreCursor: desktopOpts.restoreCursor,
      lockWaitMs: desktopOpts.lockWaitMs,
      saveAfterShot: opts.saveShot ? String(opts.saveShot) : undefined,
      allowGitRepo: Boolean(opts.allowGitRepo),
    })
    console.log(formatNavigateReport(report, fmt))
    if (!report.success) process.exit(1)
  })

program
  .command('reply <talker>')
  .description('读近期上下文 → 预检草稿 → 显式发送并回验闭环（默认 --dry-run，加 --execute 才真正发送）')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('-C, --context <number>', '展示最近上下文消息条数 (1-50)', '6')
  .option('--since <expr>', '限定上下文起点，如 24h / 7d / YYYY-MM-DD')
  .option('-m, --text <msg>', '回复文本正文（多行请优先用 --text-file 或 --stdin；可多次指定）', collectArg, [] as string[])
  .option('--text-file <path>', '从 UTF-8 文本文件读取多行回复（推荐，避免 cmd.exe 截断；可多次指定）', collectArg, [] as string[])
  .option('--stdin', '从标准输入读取多行回复文本（推荐）')
  .option('--stage-only', '半自动安全模式：仅定位会话并填入草稿，不触发发送，由人工按回车')
  .option('--image <path>', '发送图片路径（可多次指定）', collectArg, [] as string[])
  .option('--file <path>', '发送文件路径（可多次指定）', collectArg, [] as string[])
  .option('--sticker <path>', '发送表情包路径（可多次指定）', collectArg, [] as string[])
  .option('--execute', '显式执行真实发送并回读数据库（省略则仅 --dry-run 预览）')
  .option('--backend <mode>', '桌面发送后端: auto（默认内置零依赖）| builtin | external', 'auto')
  .option('--bridge-dir <dir>', '显式指定外部桌面发送桥接器目录（含 cli/agent.cjs）')
  .option('--navigation <mode>', '桌面导航策略: auto | keyboard_first', 'auto')
  .option('--pacing <mode>', '桌面节奏: direct（企微默认低事件）| human（微信默认拟人）| fast')
  .option('--lock-wait-ms <ms>', '跨进程全局桌面互斥锁最长等待毫秒数 (0-60000)')
  .option('--bypass-rate-limit', '显式跳过本地桌面频控与风控冷却门禁（慎用）')
  .option('--submit-key <key>', '桌面通道提交快捷键: return | ctrl+return')
  .option('--human-guard-ms <ms>', '桌面通道操作前键鼠让行保护毫秒数 (0-10000)')
  .option('--restore-cursor', '桌面通道完成后归位鼠标指针（普通发送已默认开启）')
  .option('--no-restore-cursor', '发送完成后不归位鼠标指针')
  .option('--no-restore-focus', '发送完成后不切回原前台窗口（默认会自动归还）')
  .option('--save-shot <png>', '桌面发送后截图保存到外部安全路径')
  .option('--no-verify-db', '跳过发送后本地聊天数据库回读校验')
  .option('--verify-wait-ms <ms>', '发送后等待本地落盘再回读的毫秒数', '1200')
  .option('--idempotency-key <key>', '自定义幂等防重键（10 分钟冷却）')
  .option('--confirm-digest <hex>', '绑定 dry-run 输出的确认摘要（12-64 位十六进制前缀，必审目标必传）')
  .option('--allow-duplicate', '允许 10 分钟内重复发送相同内容')
  .option('--allow-git-repo', '显式允许 --save-shot 写入 Git 仓库')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (talkerInput: string, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const contextCount = parseIntArg(opts.context, 'context', 1, 50, fmt)
    const items = collectSendItemsFromOpts(opts, fmt)
    const desktopOpts = parseDesktopDeliveryOpts(opts, fmt)

    let sinceSec: number | undefined
    if (opts.since) {
      try {
        sinceSec = parseSinceToTimestamp(String(opts.since))
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
      }
    }

    await ensureConfigured(src, fmt)
    const { source: resolvedSrc, provider, resolved } = await resolveTalkerForSource(talkerInput, src, fmt)

    let rawMessages: Message[] = []
    if (sinceSec !== undefined) {
      rawMessages = await provider.getMessagesInRange(resolved.talker, contextCount, sinceSec, undefined)
    } else {
      const detailed = await provider.getMessagesDetailed(resolved.talker, contextCount, 0)
      if (detailed.failure) {
        failAndExit('READ_FAILED', `${detailed.failure.message}${detailed.failure.detail ? ` (${detailed.failure.detail})` : ''}`, fmt)
      }
      rawMessages = detailed.messages
    }
    const orderedContext = [...rawMessages]
      .sort((a, b) => (a.createTime - b.createTime) || (a.localId - b.localId))
      .slice(-contextCount)

    const report = await executeSend({
      channel: 'desktop',
      source: resolvedSrc,
      target: resolved.talker,
      displayName: resolved.displayName,
      provider,
      items,
      execute: Boolean(opts.execute),
      stageOnly: Boolean(opts.stageOnly),
      bridgeDir: opts.bridgeDir ? String(opts.bridgeDir) : undefined,
      desktopBackend: desktopOpts.desktopBackend,
      navigationMode: desktopOpts.navMode,
      pacing: desktopOpts.pacing,
      bypassRateLimit: desktopOpts.bypassRateLimit,
      humanGuardMs: desktopOpts.humanGuardMs,
      restoreCursor: desktopOpts.restoreCursor,
      restoreFocus: desktopOpts.restoreFocus,
      submitKey: desktopOpts.submitKey,
      saveAfterShot: opts.saveShot ? String(opts.saveShot) : undefined,
      allowGitRepo: Boolean(opts.allowGitRepo),
      verifyDb: opts.verifyDb !== false,
      verifyWaitMs: desktopOpts.verifyWaitMs,
      lockWaitMs: desktopOpts.lockWaitMs,
      confirmDigest: opts.confirmDigest ? String(opts.confirmDigest).trim() : undefined,
      customKey: opts.idempotencyKey ? String(opts.idempotencyKey) : undefined,
      allowDuplicate: Boolean(opts.allowDuplicate),
    })

    if (fmt === 'json' || fmt === 'jsonl') {
      const preview = orderedContext.map((m) => ({
        time: formatTimestamp(m.createTime),
        sender: resolveSenderLabel(m, resolved.displayName),
        isSend: Boolean(m.isSend),
        content: extractMessageContent(m),
      }))
      console.log(JSON.stringify({
        success: report.success,
        context: {
          talker: resolved.displayName,
          source: resolvedSrc,
          messagesCount: orderedContext.length,
          preview,
        },
        send: report,
      }, null, fmt === 'json' ? 2 : undefined))
    } else {
      const ctxBody = orderedContext.length > 0
        ? formatMessages(resolved.displayName, orderedContext, 'text', { order: 'asc', maxChars: 4000 })
        : '（该范围暂无历史消息）'
      console.log([
        `=== 近期上下文 (${resolved.displayName}, 最近 ${orderedContext.length} 条) ===`,
        ctxBody,
        '--- 回复投递 ---',
        formatSendReport(report, 'text'),
      ].join('\n'))
    }
    if (!report.success) process.exit(1)
  })

program
  .command('send-log')
  .description('只读查询近期发送台账与投递状态（sending / verified / executed_unverified / unknown / not_delivered）')
  .option('--source <src>', '过滤数据源: wechat | wecom | all')
  .option('--unresolved', '仅显示未决/进行中的发送记录')
  .option('-n, --limit <number>', '最多展示记录条数 (1-200)', '20')
  .option('--format <fmt>', '输出格式: text | md | json | jsonl', 'text')
  .option('--out <file>', '写入外部文件（默认拒绝写入 Git 仓库）')
  .option('--allow-git-repo', '显式允许写入 Git 仓库')
  .action((opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    const limit = parseIntArg(opts.limit, 'limit', 1, 200, fmt)
    const entries = readSendLedger({ limit, source: src, unresolvedOnly: Boolean(opts.unresolved) })
    emitOutput(formatSendLedger(entries, fmt), fmt, opts)
  })

program
  .command('send-reconcile [attemptId]')
  .description('对未决/中断的发送记录执行库回读自动核销、人工凭据闭环或孤儿状态回收')
  .option('--source <src>', '数据源: wechat | wecom | all')
  .option('--verify-db', '重新回查本地聊天库，命中预发水位线后升级为 verified')
  .option('--resolution <type>', '人工核销结论: confirmed_sent | confirmed_not_sent | manual_closed')
  .option('--evidence <text>', '人工核销依据（必填）')
  .option('--operator <name>', '人工核销操作人（必填）')
  .option('--recover-interrupted', '回收已退出的孤儿 sending 条目并收敛为 unknown/unsafe')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action(async (attemptId: string | undefined, opts) => {
    const fmt = safeParseFormat(opts.format)
    const src = resolveSource(opts.source, fmt)
    if (opts.recoverInterrupted) {
      const rec = reconcileInterruptedSends()
      if (rec.unreadable) {
        failAndExit('LEDGER_UNREADABLE', '发送台账无法读取，无法回收中断记录，请先核查损坏台账备份', fmt)
      }
      if (fmt === 'json') {
        console.log(JSON.stringify({ success: true, ...rec }, null, 2))
      } else {
        console.log(`已回收 ${rec.recoveredCount} 条中断 sending 记录${rec.recoveredAttemptIds.length ? `: ${rec.recoveredAttemptIds.join(', ')}` : ''}`)
      }
      if (!attemptId) return
    }
    if (!attemptId) {
      failAndExit('INVALID_ARGUMENT', '请指定 attemptId（可用 wx send-log --unresolved 查看），或仅传 --recover-interrupted', fmt)
    }
    let provider: ChatDataProvider | undefined
    if (opts.verifyDb) {
      const entry = readSendLedger({ limit: 200, source: src }).find((e) => e.attemptId === attemptId)
      const targetSrc = entry?.source || (src === 'all' ? 'wechat' : src)
      await ensureConfigured(targetSrc, fmt)
      provider = targetSrc === 'wecom' ? wecomService : chatService
    }
    const res = await reconcileSendAttempt({
      attemptId,
      verifyDb: Boolean(opts.verifyDb),
      provider,
      resolution: opts.resolution ? (String(opts.resolution).trim() as Exclude<SendResolutionType, 'db_verified'>) : undefined,
      evidence: opts.evidence ? String(opts.evidence) : undefined,
      operator: opts.operator ? String(opts.operator) : undefined,
    })
    if (fmt === 'json') {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(res.ok ? `reconcile [OK]: ${res.message}` : `reconcile [FAILED] (${res.code || 'ERR'}): ${res.message}`)
    }
    if (!res.ok) process.exit(1)
  })

program
  .command('webhook <action> [alias] [url]')
  .description('管理本地企微群机器人 Webhook 别名（list | add | remove，自动脱敏 key）')
  .option('--chat <groupName>', '仅 add：绑定对应的企微群名称，使 wecom send auto 优先路由至该 Webhook')
  .option('--format <fmt>', '输出格式: text | json', 'text')
  .action((action: string, alias: string | undefined, url: string | undefined, opts) => {
    const fmt = safeParseFormat(opts.format)
    const act = String(action || '').trim().toLowerCase()
    if (act === 'list') {
      const cfg = loadWebhookAliases()
      const entries = Object.entries(cfg.webhooks).map(([name, rec]) => ({
        alias: name,
        maskedUrl: maskWebhookUrl(rec.url),
        ...(rec.chatName ? { chatName: rec.chatName } : {}),
        updatedAt: rec.updatedAt,
      }))
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ success: true, count: entries.length, webhooks: entries }, null, 2))
        return
      }
      if (entries.length === 0) {
        console.log('暂无本地 Webhook 别名（可用 wecom webhook add <别名> "<企微WebhookURL>" --chat "<群名>" 添加）')
        return
      }
      console.log(entries.map((e, i) => `${i + 1}. ${e.alias}${e.chatName ? ` [chat=${e.chatName}]` : ''} -> ${e.maskedUrl} (${e.updatedAt})`).join('\n'))
      return
    }
    if (act === 'add') {
      if (!alias || !url) {
        failAndExit('INVALID_ARGUMENT', '用法: webhook add <alias> "<https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...>" [--chat "<群名>"]', fmt)
      }
      try {
        const res = addWebhookAlias(alias, url, { chatName: opts.chat ? String(opts.chat) : undefined })
        if (fmt === 'json' || fmt === 'jsonl') {
          console.log(JSON.stringify({ success: true, ...res }, null, 2))
        } else {
          console.log(`已保存 Webhook 别名: ${res.alias}${res.chatName ? ` [chat=${res.chatName}]` : ''} -> ${res.maskedUrl}`)
        }
      } catch (e: any) {
        failAndExit('INVALID_ARGUMENT', String(e?.message || e), fmt)
      }
      return
    }
    if (act === 'remove' || act === 'rm' || act === 'del') {
      if (!alias) {
        failAndExit('INVALID_ARGUMENT', '用法: webhook remove <alias>', fmt)
      }
      const removed = removeWebhookAlias(alias)
      if (fmt === 'json' || fmt === 'jsonl') {
        console.log(JSON.stringify({ success: true, alias, removed }, null, 2))
      } else {
        console.log(removed ? `已移除 Webhook 别名: ${alias}` : `未找到 Webhook 别名: ${alias}`)
      }
      return
    }
    failAndExit('INVALID_ARGUMENT', `未知 action: ${action}（支持 list | add | remove）`, fmt)
  })

registerV5Commands(program, v5Helpers)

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
