import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { wecomService } from '../wecom/service.js'
import { compactText, type WxFormat } from './format.js'
import { findDotNetCsc, nativeOpenOrSendChat } from './nativeDesktop.js'
import type { ChatDataProvider } from './provider.js'
import { assertSafeOutputPath } from './safety.js'

export type DesktopBackendMode = 'auto' | 'builtin' | 'external'

export type SendDeliveryState =
  | 'dry_run'
  | 'verified'
  | 'executed_unverified'
  | 'not_delivered'
  | 'unknown'

export type SendRetrySafety = 'safe' | 'unsafe' | 'not_needed'

export interface SendItem {
  type: 'text' | 'image' | 'file' | 'sticker'
  text?: string
  path?: string
}

export interface SendReport {
  success: boolean
  dryRun: boolean
  channel: 'desktop' | 'webhook'
  source: 'wechat' | 'wecom'
  target: string
  displayName: string
  delivery: SendDeliveryState
  retry: SendRetrySafety
  dbVerified: boolean
  itemCount: number
  dedupeKey: string
  bridgeDir?: string
  afterShot?: string
  webhookAlias?: string
  detail?: string
  error?: string
}

export interface WebhookConfig {
  version: 1
  webhooks: Record<string, { url: string; updatedAt: string }>
}

export interface SendLedgerEntry {
  ts: number
  dedupeKey: string
  channel: 'desktop' | 'webhook'
  source: 'wechat' | 'wecom'
  displayName: string
  itemCount: number
  delivery: SendDeliveryState
  retry: SendRetrySafety
}

interface SendLedgerFile {
  version: 1
  entries: SendLedgerEntry[]
}

function defaultConfigDir(): string {
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return join(home, '.weflow-cli')
}

function webhookStorePath(): string {
  return join(defaultConfigDir(), 'webhooks.json')
}

function sendLedgerPath(): string {
  const base = process.env.LOCALAPPDATA || homedir()
  return join(base, 'agent-wechat-flow', 'send-ledger.json')
}

export function maskWebhookUrl(rawUrl: string): string {
  return String(rawUrl || '').replace(/(key=)([^&\s]+)/gi, (_, p1: string, keyVal: string) => {
    const tail = keyVal.length > 4 ? keyVal.slice(-4) : '****'
    return `${p1}***${tail}`
  })
}

export function loadWebhookAliases(): WebhookConfig {
  const p = webhookStorePath()
  if (!existsSync(p)) return { version: 1, webhooks: {} }
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<WebhookConfig>
    if (raw && raw.version === 1 && raw.webhooks && typeof raw.webhooks === 'object') {
      return { version: 1, webhooks: raw.webhooks }
    }
  } catch {
    // ignore malformed json
  }
  return { version: 1, webhooks: {} }
}

function saveWebhookAliases(cfg: WebhookConfig): void {
  const dir = defaultConfigDir()
  mkdirSync(dir, { recursive: true })
  writeFileSync(webhookStorePath(), JSON.stringify(cfg, null, 2), 'utf8')
}

export function isValidWebhookUrl(rawUrl: string, allowLocalHttp = false): boolean {
  let u: URL
  try {
    u = new URL(rawUrl.trim())
  } catch {
    return false
  }
  if (u.protocol === 'https:' && u.hostname === 'qyapi.weixin.qq.com') {
    return Boolean(u.searchParams.get('key'))
  }
  if (allowLocalHttp && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
    return true
  }
  return false
}

export function addWebhookAlias(
  alias: string,
  url: string,
  opts: { allowLocalHttp?: boolean } = {},
): { alias: string; maskedUrl: string } {
  const name = alias.trim()
  if (!name || /[\s/\\:*?"<>|]/.test(name)) {
    throw new Error('Webhook 别名不能为空且不能包含空格或路径符号')
  }
  const cleanUrl = url.trim()
  if (!isValidWebhookUrl(cleanUrl, opts.allowLocalHttp)) {
    throw new Error('Webhook URL 必须是包含 key 的企微地址: https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...')
  }
  const cfg = loadWebhookAliases()
  cfg.webhooks[name] = { url: cleanUrl, updatedAt: new Date().toISOString() }
  saveWebhookAliases(cfg)
  return { alias: name, maskedUrl: maskWebhookUrl(cleanUrl) }
}

export function removeWebhookAlias(alias: string): boolean {
  const name = alias.trim()
  const cfg = loadWebhookAliases()
  if (!cfg.webhooks[name]) return false
  delete cfg.webhooks[name]
  saveWebhookAliases(cfg)
  return true
}

export function resolveWebhookTarget(
  urlOrAlias?: string,
  envName?: string,
  allowLocalHttp = false,
): { url: string; maskedUrl: string; alias?: string } | null {
  if (envName) {
    const fromEnv = process.env[envName]?.trim()
    if (!fromEnv) {
      throw new Error(`环境变量 ${envName} 为空，无法读取 Webhook 地址`)
    }
    if (!isValidWebhookUrl(fromEnv, allowLocalHttp)) {
      throw new Error(`环境变量 ${envName} 中的 Webhook 地址格式无效`)
    }
    return { url: fromEnv, maskedUrl: maskWebhookUrl(fromEnv), alias: `$${envName}` }
  }
  if (!urlOrAlias) return null
  const val = urlOrAlias.trim()
  if (/^https?:\/\//i.test(val)) {
    if (!isValidWebhookUrl(val, allowLocalHttp)) {
      throw new Error('Webhook URL 必须是合法的企微群机器人地址 (qyapi.weixin.qq.com)')
    }
    return { url: val, maskedUrl: maskWebhookUrl(val) }
  }
  const cfg = loadWebhookAliases()
  const hit = cfg.webhooks[val]
  if (!hit?.url) {
    throw new Error(`未找到 Webhook 别名 "${val}"（可用 wecom webhook add ${val} "<url>" 添加）`)
  }
  return { url: hit.url, maskedUrl: maskWebhookUrl(hit.url), alias: val }
}

export function computeSendDedupeKey(input: {
  channel: 'desktop' | 'webhook'
  source: 'wechat' | 'wecom'
  target: string
  items: SendItem[]
  customKey?: string
}): string {
  if (input.customKey?.trim()) {
    return createHash('sha256').update(input.customKey.trim()).digest('hex').slice(0, 16)
  }
  const normItems = input.items.map((it) => `${it.type}:${it.text || ''}:${it.path ? resolve(it.path) : ''}`).join('|')
  return createHash('sha256')
    .update(`${input.channel}|${input.source}|${input.target}|${normItems}`)
    .digest('hex')
    .slice(0, 16)
}

function loadSendLedger(): SendLedgerFile {
  const p = sendLedgerPath()
  if (!existsSync(p)) return { version: 1, entries: [] }
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<SendLedgerFile>
    if (raw && raw.version === 1 && Array.isArray(raw.entries)) {
      return { version: 1, entries: raw.entries }
    }
  } catch {
    // ignore corrupted ledger
  }
  return { version: 1, entries: [] }
}

export function checkDuplicateSend(
  dedupeKey: string,
  cooldownSec = 600,
  nowSec = Math.floor(Date.now() / 1000),
): { duplicate: boolean; lastTs?: number; lastDelivery?: SendDeliveryState } {
  const ledger = loadSendLedger()
  const cutoff = nowSec - Math.max(0, cooldownSec)
  const hit = [...ledger.entries]
    .reverse()
    .find(
      (e) =>
        e.dedupeKey === dedupeKey &&
        e.ts >= cutoff &&
        e.delivery !== 'not_delivered' &&
        e.delivery !== 'dry_run',
    )
  if (!hit) return { duplicate: false }
  return { duplicate: true, lastTs: hit.ts, lastDelivery: hit.delivery }
}

export function recordSendLedger(entry: SendLedgerEntry): void {
  try {
    const p = sendLedgerPath()
    mkdirSync(dirname(p), { recursive: true })
    const ledger = loadSendLedger()
    ledger.entries.push(entry)
    if (ledger.entries.length > 200) {
      ledger.entries = ledger.entries.slice(-200)
    }
    writeFileSync(p, JSON.stringify(ledger, null, 2), 'utf8')
  } catch {
    // non-fatal ledger write
  }
}

export function readSendLedger(
  opts: { limit?: number; source?: 'wechat' | 'wecom' | 'all' } | number = {},
): SendLedgerEntry[] {
  const norm = typeof opts === 'number' ? { limit: opts } : opts
  const limit = Math.max(1, Math.min(200, norm.limit ?? 20))
  const sourceFilter = norm.source && norm.source !== 'all' ? norm.source : undefined
  const ledger = loadSendLedger()
  const filtered = sourceFilter
    ? ledger.entries.filter((e) => e.source === sourceFilter)
    : ledger.entries
  return [...filtered].reverse().slice(0, limit)
}

export function formatSendLedger(entries: SendLedgerEntry[], format: WxFormat): string {
  if (format === 'json') {
    return JSON.stringify({ success: true, count: entries.length, entries }, null, 2)
  }
  if (format === 'jsonl') {
    return entries.map((e) => JSON.stringify(e)).join('\n')
  }
  if (entries.length === 0) {
    return format === 'md' ? '## 发送台账\n\n_暂无发送记录_' : '暂无发送台账记录'
  }
  const fmtTs = (ts: number) => {
    try {
      return new Date(ts * 1000).toISOString().replace('T', ' ').slice(0, 19)
    } catch {
      return String(ts)
    }
  }
  if (format === 'md') {
    const rows = [
      `## 发送台账 (${entries.length} 条，最新在前)`,
      '',
      '| 时间 (UTC) | 来源 | 通道 | 目标 | 状态 | 重试建议 | 幂等键 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...entries.map(
        (e) => `| ${fmtTs(e.ts)} | ${e.source} | ${e.channel} | ${e.displayName} (${e.itemCount}) | ${e.delivery} | ${e.retry} | \`${e.dedupeKey}\` |`,
      ),
    ]
    return rows.join('\n')
  }
  const lines = [`=== 发送台账 (${entries.length} 条，最新在前) ===`]
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    lines.push(
      `${String(i + 1).padStart(2)}. [${fmtTs(e.ts)}] ${e.source}/${e.channel} -> ${e.displayName} (${e.itemCount}项) | delivery=${e.delivery} | retry=${e.retry} | key=${e.dedupeKey}`,
    )
  }
  return lines.join('\n')
}

export function findAgentDesktopBinary(): string | null {
  const override = process.env.AGENT_DESKTOP_BIN?.trim()
  if (override && existsSync(override) && !/\.(cmd|bat)$/i.test(override)) {
    return resolve(override)
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const nativeName = process.platform === 'win32'
    ? `agent-desktop-win32-${arch}.exe`
    : `agent-desktop-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${arch}`
  const plainName = process.platform === 'win32' ? 'agent-desktop.exe' : 'agent-desktop'
  const dirs = new Set(
    [
      ...(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean),
      dirname(process.execPath),
      process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '',
      process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX || '',
    ].filter(Boolean),
  )
  for (const d of dirs) {
    for (const cand of [
      join(d, plainName),
      join(d, nativeName),
      join(d, 'node_modules', 'agent-desktop', 'bin', nativeName),
    ]) {
      try {
        if (existsSync(cand) && statSync(cand).isFile() && !/\.(cmd|bat)$/i.test(cand)) {
          return resolve(cand)
        }
      } catch {
        // ignore bad path
      }
    }
  }
  return null
}

function isValidBridgeDir(dir: string | undefined): dir is string {
  if (!dir) return false
  return (
    existsSync(join(dir, 'cli', 'agent.cjs')) &&
    existsSync(join(dir, 'lib', 'automation', 'scenes', 'desktopChat.js'))
  )
}

export function discoverDesktopBridge(explicitDir?: string): {
  available: boolean
  dir?: string
  entry?: string
  agentDesktopBin?: string
  agentDesktopReady: boolean
} {
  const candidates: string[] = []
  if (explicitDir?.trim()) candidates.push(resolve(explicitDir.trim()))
  if (process.env.IM_DESKTOP_BRIDGE_DIR?.trim()) candidates.push(resolve(process.env.IM_DESKTOP_BRIDGE_DIR.trim()))
  if (process.env.ABB_DIR?.trim()) candidates.push(resolve(process.env.ABB_DIR.trim()))

  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  candidates.push(join(home, 'Desktop', 'AgentBrowserBridge-CrossBrowser'))
  candidates.push(join(home, 'Desktop', 'agent-browser-bridge'))

  // Scan sibling directories of current repo root cleanly without hardcoding repo names
  try {
    const pkgRoot = resolvePackageRoot(import.meta.url)
    const parent = dirname(pkgRoot)
    if (existsSync(parent)) {
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const sibling = join(parent, entry.name)
          if (sibling !== pkgRoot) candidates.push(sibling)
        }
      }
    }
  } catch {
    // ignore scan errors
  }

  const agentBin = findAgentDesktopBinary()
  for (const dir of candidates) {
    if (isValidBridgeDir(dir)) {
      return {
        available: true,
        dir,
        entry: join(dir, 'cli', 'agent.cjs'),
        ...(agentBin ? { agentDesktopBin: agentBin } : {}),
        agentDesktopReady: Boolean(agentBin),
      }
    }
  }
  return { available: false, ...(agentBin ? { agentDesktopBin: agentBin } : {}), agentDesktopReady: Boolean(agentBin) }
}

export function resolveDesktopEngine(
  explicitDir?: string,
  preferredBackend: DesktopBackendMode = 'auto',
): {
  available: boolean
  mode: 'builtin-win32' | 'external' | 'none'
  detail: string
  bridge?: { dir: string; entry: string; agentDesktopReady: boolean }
} {
  const wantExternal = Boolean(explicitDir?.trim()) || preferredBackend === 'external'
  if (!wantExternal) {
    const csc = findDotNetCsc()
    if (process.platform === 'win32' && csc) {
      return {
        available: true,
        mode: 'builtin-win32',
        detail: '内置零依赖 Win32+WinRT 桌面发送引擎就绪',
      }
    }
    if (preferredBackend === 'builtin') {
      return {
        available: false,
        mode: 'none',
        detail: '未找到 Windows .NET Framework 4.0 csc.exe，无法启用内置桌面引擎',
      }
    }
  }

  const bridge = discoverDesktopBridge(explicitDir)
  if (bridge.available && bridge.dir && bridge.entry) {
    const warnSuffix = bridge.agentDesktopReady ? '' : '（警告: 缺少 agent-desktop.exe）'
    return {
      available: true,
      mode: 'external',
      detail: `外部桌面桥接就绪 (${bridge.dir})${warnSuffix}`,
      bridge: { dir: bridge.dir, entry: bridge.entry, agentDesktopReady: bridge.agentDesktopReady },
    }
  }
  return {
    available: false,
    mode: 'none',
    detail: '未检测到可用桌面发送引擎（内置需要 Windows .NET 4.0，外部需 --bridge-dir）',
  }
}

function normalizeBridgeDelivery(raw: unknown): SendDeliveryState {
  if (raw === 'not_delivered') return 'not_delivered'
  if (raw === 'executed_unverified' || raw === 'delivered_unverified') return 'executed_unverified'
  if (raw === 'verified') return 'verified'
  return 'unknown'
}

export function extractBridgeError(
  parsed: any,
  stderr: string,
  code: number | null,
): { delivery: SendDeliveryState; retry: SendRetrySafety; message: string } {
  const errObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : null
  const rawDisp =
    errObj?.disposition?.delivery ??
    parsed?.disposition?.delivery ??
    parsed?.details?.disposition?.delivery
  const rawRetry =
    errObj?.disposition?.retry ??
    parsed?.disposition?.retry ??
    parsed?.details?.disposition?.retry

  const delivery = normalizeBridgeDelivery(rawDisp)
  const retry: SendRetrySafety =
    delivery === 'executed_unverified'
      ? 'unsafe'
      : (rawRetry === 'safe' || rawRetry === 'unsafe' ? rawRetry : (delivery === 'not_delivered' ? 'safe' : 'unsafe'))

  const parts: string[] = []
  if (typeof errObj?.code === 'string' && errObj.code) parts.push(`[${errObj.code}]`)
  else if (typeof parsed?.code === 'string' && parsed.code) parts.push(`[${parsed.code}]`)

  const msgCandidate =
    (typeof parsed?.message === 'string' && parsed.message) ||
    (typeof errObj?.message === 'string' && errObj.message) ||
    (typeof parsed?.error === 'string' && parsed.error) ||
    stderr.trim() ||
    `bridge exit=${code}`
  parts.push(msgCandidate)

  return {
    delivery,
    retry,
    message: parts.join(' ').trim().slice(0, 260),
  }
}

export function validateSendItems(items: SendItem[]): SendItem[] {
  if (!Array.isArray(items) || items.length < 1 || items.length > 24) {
    throw new Error('发送条目数量必须在 1-24 条之间')
  }
  return items.map((it, idx) => {
    if (it.type === 'text') {
      const txt = String(it.text || '')
      if (!txt.trim() || txt.includes('\0')) {
        throw new Error(`第 ${idx + 1} 条文本消息不能为空或包含 NUL 字节`)
      }
      if (Buffer.byteLength(txt, 'utf8') > 64 * 1024) {
        throw new Error(`第 ${idx + 1} 条文本消息超过 64 KiB 上限`)
      }
      return { type: 'text', text: txt }
    }
    const rawPath = String(it.path || '').trim()
    if (!rawPath) {
      throw new Error(`第 ${idx + 1} 条 ${it.type} 消息缺少文件路径`)
    }
    const absPath = resolve(rawPath)
    if (!existsSync(absPath)) {
      throw new Error(`第 ${idx + 1} 条文件不存在: ${absPath}`)
    }
    const st = statSync(absPath)
    if (!st.isFile() || st.size <= 0) {
      throw new Error(`第 ${idx + 1} 条文件必须是空字节以上的普通文件: ${absPath}`)
    }
    return { type: it.type, path: absPath }
  })
}

function clipUtf8ToMaxBytes(text: string, maxBytes: number): { head: string; rest: string } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { head: text, rest: '' }
  }
  let end = 0
  let used = 0
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (used + b > maxBytes && end > 0) break
    used += b
    end += ch.length
  }
  return { head: text.slice(0, end), rest: text.slice(end) }
}

/**
 * 将企微 Markdown 文本按 UTF-8 字节上限安全切分为多片，确保不破坏多字节中文字符。
 */
export function splitMarkdownForWebhook(content: string, maxBytes = 4000): string[] {
  const limit = Math.max(256, Math.min(4096, Math.floor(maxBytes)))
  const raw = String(content || '')
  if (Buffer.byteLength(raw, 'utf8') <= limit) {
    return [raw]
  }

  const reserve = 24
  const bodyBudget = Math.max(128, limit - reserve)
  const rawChunks: string[] = []
  let current = ''

  const pushChunk = (piece: string) => {
    const trimmed = piece.replace(/\s+$/g, '')
    if (trimmed) rawChunks.push(trimmed)
  }

  for (const line of raw.split(/\r?\n/)) {
    let rem = line
    while (Buffer.byteLength(rem, 'utf8') > bodyBudget) {
      if (current) {
        pushChunk(current)
        current = ''
      }
      const { head, rest } = clipUtf8ToMaxBytes(rem, bodyBudget)
      pushChunk(head)
      rem = rest
    }
    const sep = current ? '\n' : ''
    if (Buffer.byteLength(current + sep + rem, 'utf8') > bodyBudget) {
      if (current) pushChunk(current)
      current = rem
    } else {
      current += sep + rem
    }
  }
  if (current) pushChunk(current)
  if (rawChunks.length <= 1) return [rawChunks[0] ?? raw]

  const total = rawChunks.length
  return rawChunks.map((chunk, idx) => {
    const prefix = `> (${idx + 1}/${total})\n`
    const maxBody = Math.max(64, limit - Buffer.byteLength(prefix, 'utf8'))
    const fitted = clipUtf8ToMaxBytes(chunk, maxBody).head
    return `${prefix}${fitted}`
  })
}

export async function sendViaWecomWebhook(opts: {
  webhookUrl: string
  webhookAlias?: string
  items: SendItem[]
  markdown?: boolean
  autoChunk?: boolean
  mentionedList?: string[]
  targetLabel: string
  dedupeKey: string
  timeoutMs?: number
}): Promise<SendReport> {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const postPayload = async (body: unknown): Promise<{ ok: boolean; errcode?: number; errmsg?: string; ambiguous?: boolean }> => {
    try {
      const res = await fetch(opts.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const txt = await res.text()
      let json: any = {}
      try {
        json = JSON.parse(txt)
      } catch {
        return { ok: false, errmsg: `HTTP ${res.status}: ${txt.slice(0, 120)}` }
      }
      if (res.ok && json.errcode === 0) {
        return { ok: true, errcode: 0 }
      }
      return {
        ok: false,
        errcode: typeof json.errcode === 'number' ? json.errcode : res.status,
        errmsg: String(json.errmsg || `HTTP ${res.status}`),
      }
    } catch (e: any) {
      return {
        ok: false,
        ambiguous: true,
        errmsg: maskWebhookUrl(String(e?.message || e)),
      }
    }
  }

  const expandedItems: SendItem[] = []
  for (const item of opts.items) {
    if (item.type === 'text' && opts.markdown && opts.autoChunk) {
      const txt = item.text || ''
      if (Buffer.byteLength(txt, 'utf8') > 4000) {
        for (const chunk of splitMarkdownForWebhook(txt, 4000)) {
          expandedItems.push({ type: 'text', text: chunk })
        }
        continue
      }
    }
    expandedItems.push(item)
  }

  let sentCount = 0
  for (const item of expandedItems) {
    let body: Record<string, unknown>
    if (item.type === 'text') {
      const txt = item.text || ''
      if (opts.markdown) {
        if (Buffer.byteLength(txt, 'utf8') > 4096) {
          return {
            success: false,
            dryRun: false,
            channel: 'webhook',
            source: 'wecom',
            target: opts.targetLabel,
            displayName: opts.targetLabel,
            delivery: sentCount > 0 ? 'unknown' : 'not_delivered',
            retry: sentCount > 0 ? 'unsafe' : 'safe',
            dbVerified: false,
            itemCount: expandedItems.length,
            dedupeKey: opts.dedupeKey,
            webhookAlias: opts.webhookAlias,
            error: '企微 Webhook Markdown 单条超过 4096 UTF-8 字节上限（可加 --auto-chunk 自动分片）',
          }
        }
        body = { msgtype: 'markdown', markdown: { content: txt } }
      } else {
        body = {
          msgtype: 'text',
          text: {
            content: txt,
            ...(opts.mentionedList?.length ? { mentioned_list: opts.mentionedList } : {}),
          },
        }
      }
    } else if (item.type === 'image' && item.path) {
      const bytes = readFileSync(item.path)
      if (bytes.length > 2 * 1024 * 1024) {
        return {
          success: false,
          dryRun: false,
          channel: 'webhook',
          source: 'wecom',
          target: opts.targetLabel,
          displayName: opts.targetLabel,
          delivery: sentCount > 0 ? 'unknown' : 'not_delivered',
          retry: sentCount > 0 ? 'unsafe' : 'safe',
          dbVerified: false,
          itemCount: expandedItems.length,
          dedupeKey: opts.dedupeKey,
          webhookAlias: opts.webhookAlias,
          error: `图片 ${basename(item.path)} 超过企微 Webhook 2MB 上限`,
        }
      }
      body = {
        msgtype: 'image',
        image: {
          base64: bytes.toString('base64'),
          md5: createHash('md5').update(bytes).digest('hex'),
        },
      }
    } else {
      return {
        success: false,
        dryRun: false,
        channel: 'webhook',
        source: 'wecom',
        target: opts.targetLabel,
        displayName: opts.targetLabel,
        delivery: sentCount > 0 ? 'unknown' : 'not_delivered',
        retry: sentCount > 0 ? 'unsafe' : 'safe',
        dbVerified: false,
        itemCount: expandedItems.length,
        dedupeKey: opts.dedupeKey,
        webhookAlias: opts.webhookAlias,
        error: '企微群机器人 Webhook 仅支持 text / markdown / image（≤2MB），传普通文件请用 desktop 通道',
      }
    }

    const r = await postPayload(body)
    if (!r.ok) {
      return {
        success: false,
        dryRun: false,
        channel: 'webhook',
        source: 'wecom',
        target: opts.targetLabel,
        displayName: opts.targetLabel,
        delivery: r.ambiguous || sentCount > 0 ? 'unknown' : 'not_delivered',
        retry: r.ambiguous || sentCount > 0 ? 'unsafe' : 'safe',
        dbVerified: false,
        itemCount: expandedItems.length,
        dedupeKey: opts.dedupeKey,
        webhookAlias: opts.webhookAlias,
        error: `Webhook 推送失败 (${r.errcode ?? 'ERR'}): ${r.errmsg || 'unknown'}`,
      }
    }
    sentCount += 1
  }

  return {
    success: true,
    dryRun: false,
    channel: 'webhook',
    source: 'wecom',
    target: opts.targetLabel,
    displayName: opts.targetLabel,
    delivery: 'verified',
    retry: 'not_needed',
    dbVerified: false,
    itemCount: expandedItems.length,
    dedupeKey: opts.dedupeKey,
    webhookAlias: opts.webhookAlias,
    detail: `已通过企微 Webhook 推送 ${sentCount} 条 (${maskWebhookUrl(opts.webhookUrl)})`,
  }
}

export async function verifyDeliveryInLocalDb(opts: {
  source: 'wechat' | 'wecom'
  talker: string
  provider: ChatDataProvider
  items: SendItem[]
  preSendSec: number
  waitMs?: number
}): Promise<{ matched: boolean; detail: string }> {
  const initialWait = Math.max(0, Math.min(10_000, opts.waitMs ?? 1200))
  const delays = initialWait > 0 ? [initialWait, 1000, 1500] : [0]
  const textItems = opts.items.filter((it) => it.type === 'text' && it.text)
  const probeNeedle = textItems.length > 0 ? compactText(textItems[textItems.length - 1].text || '').slice(0, 24) : ''
  let lastDetail = '本地库暂未同步到己方新消息（可能客户端落盘延迟）'

  for (const delay of delays) {
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay))
    }
    if (opts.source === 'wecom') {
      wecomService.clearCache()
    }
    try {
      const msgs = await opts.provider.getMessagesInRange(opts.talker, 20, Math.max(0, opts.preSendSec - 5), undefined)
      const selfMsgs = msgs.filter((m) => m.isSend === 1 && m.createTime >= opts.preSendSec - 5)
      if (selfMsgs.length === 0) {
        lastDetail = '本地库暂未同步到己方新消息（可能客户端落盘延迟）'
        continue
      }
      if (!probeNeedle) {
        return { matched: true, detail: `本地库已回读到 ${selfMsgs.length} 条己方新媒体消息` }
      }
      const hit = selfMsgs.some((m) => compactText(m.parsedContent || m.content || '').includes(probeNeedle))
      if (hit) {
        return { matched: true, detail: '已从本地聊天数据库回读确认己方消息落库' }
      }
      lastDetail = '已提交发送，但本地库暂未匹配到文本摘要'
    } catch (e: any) {
      lastDetail = `回读检查异常: ${String(e?.message || e).slice(0, 120)}`
    }
  }
  return { matched: false, detail: lastDetail }
}

export async function sendViaDesktopBridge(opts: {
  source: 'wechat' | 'wecom'
  talker: string
  displayName: string
  provider: ChatDataProvider
  items: SendItem[]
  dedupeKey: string
  bridge: { dir: string; entry: string }
  navigationMode?: 'auto' | 'keyboard_first'
  humanGuardMs?: number
  restoreCursor?: boolean
  submitKey?: 'return' | 'ctrl+return'
  allowCurrentSession?: boolean
  saveAfterShot?: string
  verifyDb?: boolean
  verifyWaitMs?: number
  timeoutMs?: number
}): Promise<SendReport> {
  const preSendSec = Math.floor(Date.now() / 1000)
  const payload = {
    app: opts.source,
    sessionName: opts.displayName,
    launchIfMissing: true,
    navigationMode: opts.navigationMode || 'auto',
    ...(opts.humanGuardMs !== undefined ? { humanGuardMs: opts.humanGuardMs } : {}),
    ...(opts.restoreCursor !== undefined ? { restoreCursor: opts.restoreCursor } : {}),
    ...(opts.submitKey ? { submitKey: opts.submitKey } : {}),
    ...(opts.allowCurrentSession ? { allowCurrentSession: true } : {}),
    ...(opts.saveAfterShot ? { saveAfterShot: opts.saveAfterShot } : {}),
    items: opts.items.map((it) =>
      it.type === 'text'
        ? { type: 'text', text: it.text }
        : { type: it.type, path: it.path },
    ),
  }

  const timeoutMs = opts.timeoutMs ?? 90_000
  const execResult = await new Promise<{
    timedOut: boolean
    code: number | null
    stdout: string
    stderr: string
  }>((resolveRun) => {
    const child = spawn(
      process.execPath,
      [opts.bridge.entry, '--write', '--mode', 'exclusive', 'desktop', 'chat-send', '--stdin'],
      { cwd: opts.bridge.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        // ignore kill error
      }
      resolveRun({ timedOut: true, code: null, stdout, stderr })
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({ timedOut: false, code: 1, stdout, stderr: `${stderr}\n${String(err?.message || err)}`.trim() })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({ timedOut: false, code, stdout, stderr })
    })
    child.stdin?.end(JSON.stringify(payload))
  })

  if (execResult.timedOut) {
    return {
      success: false,
      dryRun: false,
      channel: 'desktop',
      source: opts.source,
      target: opts.talker,
      displayName: opts.displayName,
      delivery: 'unknown',
      retry: 'unsafe',
      dbVerified: false,
      itemCount: opts.items.length,
      dedupeKey: opts.dedupeKey,
      bridgeDir: opts.bridge.dir,
      error: `桌面发送超时 (${timeoutMs}ms)，投递状态未知，禁止自动重发（请先读聊天记录或截图确认）`,
    }
  }

  let parsed: any = null
  const lines = execResult.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{')) {
      try {
        parsed = JSON.parse(lines[i])
        break
      } catch {
        // continue scanning backwards
      }
    }
  }

  const bridgeOk = execResult.code === 0 && parsed?.ok !== false
  if (!bridgeOk) {
    const extracted = extractBridgeError(parsed, execResult.stderr, execResult.code)
    return {
      success: false,
      dryRun: false,
      channel: 'desktop',
      source: opts.source,
      target: opts.talker,
      displayName: opts.displayName,
      delivery: extracted.delivery,
      retry: extracted.retry,
      dbVerified: false,
      itemCount: opts.items.length,
      dedupeKey: opts.dedupeKey,
      bridgeDir: opts.bridge.dir,
      error: extracted.message,
    }
  }

  let dbVerified = false
  let delivery: SendDeliveryState = 'executed_unverified'
  let retry: SendRetrySafety = 'unsafe'
  let detail = '桌面桥接已提交发送'

  if (opts.verifyDb !== false) {
    const check = await verifyDeliveryInLocalDb({
      source: opts.source,
      talker: opts.talker,
      provider: opts.provider,
      items: opts.items,
      preSendSec,
      waitMs: opts.verifyWaitMs,
    })
    dbVerified = check.matched
    detail = check.detail
    if (check.matched) {
      delivery = 'verified'
      retry = 'not_needed'
    }
  } else {
    delivery = parsed?.disposition?.delivery === 'verified' ? 'verified' : 'executed_unverified'
    retry = delivery === 'verified' ? 'not_needed' : 'unsafe'
  }

  const bridgeTags: string[] = []
  if (typeof parsed?.navigationMethod === 'string' && parsed.navigationMethod) {
    bridgeTags.push(`nav=${parsed.navigationMethod}`)
  }
  if (typeof parsed?.ocrVerifiedTextCount === 'number') {
    bridgeTags.push(`ocrVerified=${parsed.ocrVerifiedTextCount}`)
  }
  const bridgeSuffix = bridgeTags.length > 0 ? ` [${bridgeTags.join(', ')}]` : ''

  return {
    success: true,
    dryRun: false,
    channel: 'desktop',
    source: opts.source,
    target: opts.talker,
    displayName: opts.displayName,
    delivery,
    retry,
    dbVerified,
    itemCount: opts.items.length,
    dedupeKey: opts.dedupeKey,
    bridgeDir: opts.bridge.dir,
    ...(opts.saveAfterShot ? { afterShot: opts.saveAfterShot } : {}),
    detail: `${detail}${bridgeSuffix}`,
  }
}

export interface NavigateReport {
  success: boolean
  dryRun: boolean
  source: 'wechat' | 'wecom'
  target: string
  displayName: string
  bridgeDir?: string
  navigationMethod?: string
  headerOcrMatched?: boolean
  afterShot?: string
  detail?: string
  error?: string
}

/**
 * 仅在桌面端定位并核验目标微信/企微会话窗口（navigateOnly: true，绝不粘贴或发送消息）。
 */
export async function navigateToChatSession(opts: {
  source: 'wechat' | 'wecom'
  target: string
  displayName: string
  execute?: boolean
  bridgeDir?: string
  desktopBackend?: DesktopBackendMode
  navigationMode?: 'auto' | 'keyboard_first'
  saveAfterShot?: string
  allowGitRepo?: boolean
  humanGuardMs?: number
  restoreCursor?: boolean
  timeoutMs?: number
}): Promise<NavigateReport> {
  const safeShot = opts.saveAfterShot
    ? assertSafeOutputPath(opts.saveAfterShot, { allowGitRepo: Boolean(opts.allowGitRepo) })
    : undefined
  const engine = resolveDesktopEngine(opts.bridgeDir, opts.desktopBackend || 'auto')

  if (!opts.execute) {
    return {
      success: true,
      dryRun: true,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      ...(engine.bridge?.dir ? { bridgeDir: engine.bridge.dir } : {}),
      ...(safeShot ? { afterShot: safeShot } : {}),
      detail: `预检通过（仅预览会话定位计划，加 --execute 才在桌面切换窗口）| ${engine.detail}`,
    }
  }

  if (!engine.available || engine.mode === 'none') {
    return {
      success: false,
      dryRun: false,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      error: engine.detail,
    }
  }

  if (engine.mode === 'builtin-win32') {
    const res = await nativeOpenOrSendChat({
      source: opts.source,
      sessionName: opts.displayName,
      navigateOnly: true,
      navigationMode: opts.navigationMode,
      humanGuardMs: opts.humanGuardMs,
      restoreCursor: opts.restoreCursor,
      saveAfterShot: safeShot,
    })
    if (!res.ok) {
      return {
        success: false,
        dryRun: false,
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        bridgeDir: 'builtin-win32',
        error: res.message || '内置引擎定位会话失败',
      }
    }
    return {
      success: true,
      dryRun: false,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      bridgeDir: 'builtin-win32',
      navigationMethod: res.navigationMethod,
      headerOcrMatched: res.headerOcrMatched,
      ...(res.afterShotPath ? { afterShot: res.afterShotPath } : {}),
      detail: `已定位会话 "${opts.displayName}" (builtin-win32, method=${res.navigationMethod || 'unknown'}, headerMatched=${Boolean(res.headerOcrMatched)})`,
    }
  }

  const bridge = engine.bridge!
  const payload = {
    app: opts.source,
    sessionName: opts.displayName,
    launchIfMissing: true,
    navigateOnly: true,
    navigationMode: opts.navigationMode || 'auto',
    ...(opts.humanGuardMs !== undefined ? { humanGuardMs: opts.humanGuardMs } : {}),
    ...(opts.restoreCursor !== undefined ? { restoreCursor: opts.restoreCursor } : {}),
    ...(safeShot ? { saveAfterShot: safeShot } : {}),
  }

  const timeoutMs = opts.timeoutMs ?? 60_000
  const execResult = await new Promise<{ timedOut: boolean; code: number | null; stdout: string; stderr: string }>((resolveRun) => {
    const child = spawn(
      process.execPath,
      [bridge.entry, '--write', '--mode', 'exclusive', 'desktop', 'chat-send', '--stdin'],
      { cwd: bridge.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      resolveRun({ timedOut: true, code: null, stdout, stderr })
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({ timedOut: false, code: 1, stdout, stderr: `${stderr}\n${String(err?.message || err)}`.trim() })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({ timedOut: false, code, stdout, stderr })
    })
    child.stdin?.end(JSON.stringify(payload))
  })

  if (execResult.timedOut) {
    return {
      success: false,
      dryRun: false,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      bridgeDir: bridge.dir,
      error: `打开会话超时 (${timeoutMs}ms)`,
    }
  }

  let parsed: any = null
  const lines = execResult.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{')) {
      try {
        parsed = JSON.parse(lines[i])
        break
      } catch {
        // continue
      }
    }
  }

  if (execResult.code !== 0 || parsed?.ok === false) {
    const extracted = extractBridgeError(parsed, execResult.stderr, execResult.code)
    return {
      success: false,
      dryRun: false,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      bridgeDir: bridge.dir,
      error: extracted.message,
    }
  }

  const afterShotPath = typeof parsed?.afterShotPath === 'string' && parsed.afterShotPath ? parsed.afterShotPath : safeShot
  return {
    success: true,
    dryRun: false,
    source: opts.source,
    target: opts.target,
    displayName: opts.displayName,
    bridgeDir: bridge.dir,
    navigationMethod: typeof parsed?.navigationMethod === 'string' ? parsed.navigationMethod : undefined,
    headerOcrMatched: typeof parsed?.headerOcrMatched === 'boolean' ? parsed.headerOcrMatched : undefined,
    ...(afterShotPath ? { afterShot: afterShotPath } : {}),
    detail: `已定位会话 "${opts.displayName}" (method=${parsed?.navigationMethod || 'unknown'}, headerMatched=${Boolean(parsed?.headerOcrMatched)})`,
  }
}

export function formatNavigateReport(report: NavigateReport, format: WxFormat): string {
  if (format === 'json' || format === 'jsonl') {
    return JSON.stringify(report, null, format === 'json' ? 2 : undefined)
  }
  const tag = report.dryRun ? 'DRY-RUN' : (report.success ? 'OK' : 'FAILED')
  const lines = [
    `open [${tag}]: source=${report.source} target=${report.displayName}`,
  ]
  if (report.navigationMethod !== undefined) {
    lines.push(`navigation=${report.navigationMethod} headerOcrMatched=${Boolean(report.headerOcrMatched)}`)
  }
  if (report.bridgeDir) lines.push(`bridge=${report.bridgeDir}`)
  if (report.afterShot) lines.push(`afterShot=${report.afterShot}`)
  if (report.detail) lines.push(`detail: ${report.detail}`)
  if (report.error) lines.push(`error: ${report.error}`)
  return lines.join('\n')
}

export async function executeSend(opts: {
  channel: 'desktop' | 'webhook'
  source: 'wechat' | 'wecom'
  target: string
  displayName: string
  provider?: ChatDataProvider
  items: SendItem[]
  execute?: boolean
  bridgeDir?: string
  desktopBackend?: DesktopBackendMode
  navigationMode?: 'auto' | 'keyboard_first'
  humanGuardMs?: number
  restoreCursor?: boolean
  submitKey?: 'return' | 'ctrl+return'
  allowCurrentSession?: boolean
  saveAfterShot?: string
  allowGitRepo?: boolean
  verifyDb?: boolean
  verifyWaitMs?: number
  webhookUrl?: string
  webhookAlias?: string
  markdown?: boolean
  autoChunk?: boolean
  mentionedList?: string[]
  customKey?: string
  allowDuplicate?: boolean
  cooldownSec?: number
}): Promise<SendReport> {
  const validItems = validateSendItems(opts.items)
  const safeShot = opts.saveAfterShot
    ? assertSafeOutputPath(opts.saveAfterShot, { allowGitRepo: Boolean(opts.allowGitRepo) })
    : undefined

  const dedupeKey = computeSendDedupeKey({
    channel: opts.channel,
    source: opts.source,
    target: opts.target,
    items: validItems,
    customKey: opts.customKey,
  })
  const dup = opts.allowDuplicate
    ? { duplicate: false }
    : checkDuplicateSend(dedupeKey, opts.cooldownSec ?? 600)

  const engine = opts.channel === 'desktop'
    ? resolveDesktopEngine(opts.bridgeDir, opts.desktopBackend || 'auto')
    : null

  if (!opts.execute) {
    const readyNote = opts.channel === 'webhook'
      ? `Webhook 就绪 (${maskWebhookUrl(opts.webhookUrl || '')})`
      : engine!.detail
    return {
      success: true,
      dryRun: true,
      channel: opts.channel,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      delivery: 'dry_run',
      retry: 'not_needed',
      dbVerified: false,
      itemCount: validItems.length,
      dedupeKey,
      ...(engine?.bridge?.dir ? { bridgeDir: engine.bridge.dir } : (engine?.mode === 'builtin-win32' ? { bridgeDir: 'builtin-win32' } : {})),
      ...(safeShot ? { afterShot: safeShot } : {}),
      ...(opts.webhookAlias ? { webhookAlias: opts.webhookAlias } : {}),
      detail: `预检通过（未执行真实发送，加 --execute 才送达）| ${readyNote}${dup.duplicate ? ' | 注意: 10分钟内已发过相同内容' : ''}`,
    }
  }

  if (dup.duplicate) {
    return {
      success: false,
      dryRun: false,
      channel: opts.channel,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      delivery: 'not_delivered',
      retry: 'not_needed',
      dbVerified: false,
      itemCount: validItems.length,
      dedupeKey,
      error: `命中 10 分钟幂等防重门禁 (key=${dedupeKey}, lastDelivery=${dup.lastDelivery})；若确需重发请加 --allow-duplicate`,
    }
  }

  let report: SendReport
  if (opts.channel === 'webhook') {
    if (!opts.webhookUrl) {
      throw new Error('缺少 Webhook URL')
    }
    report = await sendViaWecomWebhook({
      webhookUrl: opts.webhookUrl,
      webhookAlias: opts.webhookAlias,
      items: validItems,
      markdown: opts.markdown,
      autoChunk: opts.autoChunk,
      mentionedList: opts.mentionedList,
      targetLabel: opts.displayName,
      dedupeKey,
    })
  } else {
    if (!engine || !engine.available || engine.mode === 'none') {
      return {
        success: false,
        dryRun: false,
        channel: 'desktop',
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        delivery: 'not_delivered',
        retry: 'safe',
        dbVerified: false,
        itemCount: validItems.length,
        dedupeKey,
        error: engine?.detail || '未找到可用桌面发送引擎，请检查 --bridge-dir 或改用企微 --via webhook',
      }
    }
    if (!opts.provider) {
      throw new Error('desktop 发送通道需要可用的本地数据源 Provider 以便做回读校验')
    }
    if (engine.mode === 'builtin-win32') {
      const preSendSec = Math.floor(Date.now() / 1000)
      const nativeRes = await nativeOpenOrSendChat({
        source: opts.source,
        sessionName: opts.displayName,
        items: validItems,
        navigationMode: opts.navigationMode,
        submitKey: opts.submitKey,
        humanGuardMs: opts.humanGuardMs,
        restoreCursor: opts.restoreCursor,
        saveAfterShot: safeShot,
      })
      if (!nativeRes.ok) {
        report = {
          success: false,
          dryRun: false,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery: nativeRes.delivery,
          retry: nativeRes.retry,
          dbVerified: false,
          itemCount: validItems.length,
          dedupeKey,
          bridgeDir: 'builtin-win32',
          error: nativeRes.message || '内置桌面发送失败',
        }
      } else {
        let dbVerified = false
        let delivery: SendDeliveryState = nativeRes.delivery
        let retry: SendRetrySafety = nativeRes.retry
        let detail = '内置桌面引擎已提交发送'
        if (opts.verifyDb !== false) {
          const check = await verifyDeliveryInLocalDb({
            source: opts.source,
            talker: opts.target,
            provider: opts.provider,
            items: validItems,
            preSendSec,
            waitMs: opts.verifyWaitMs,
          })
          dbVerified = check.matched
          detail = check.detail
          if (check.matched) {
            delivery = 'verified'
            retry = 'not_needed'
          }
        }
        const tags: string[] = []
        if (nativeRes.navigationMethod) tags.push(`nav=${nativeRes.navigationMethod}`)
        if (typeof nativeRes.ocrVerifiedTextCount === 'number') tags.push(`ocrVerified=${nativeRes.ocrVerifiedTextCount}`)
        report = {
          success: true,
          dryRun: false,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery,
          retry,
          dbVerified,
          itemCount: validItems.length,
          dedupeKey,
          bridgeDir: 'builtin-win32',
          ...(nativeRes.afterShotPath ? { afterShot: nativeRes.afterShotPath } : {}),
          detail: tags.length ? `${detail} [${tags.join(', ')}]` : detail,
        }
      }
    } else {
      const bridge = engine.bridge!
      report = await sendViaDesktopBridge({
        source: opts.source,
        talker: opts.target,
        displayName: opts.displayName,
        provider: opts.provider,
        items: validItems,
        dedupeKey,
        bridge: { dir: bridge.dir, entry: bridge.entry },
        navigationMode: opts.navigationMode,
        humanGuardMs: opts.humanGuardMs,
        restoreCursor: opts.restoreCursor,
        submitKey: opts.submitKey,
        allowCurrentSession: opts.allowCurrentSession,
        saveAfterShot: safeShot,
        verifyDb: opts.verifyDb,
        verifyWaitMs: opts.verifyWaitMs,
      })
    }
  }

  recordSendLedger({
    ts: Math.floor(Date.now() / 1000),
    dedupeKey,
    channel: report.channel,
    source: report.source,
    displayName: report.displayName,
    itemCount: report.itemCount,
    delivery: report.delivery,
    retry: report.retry,
  })
  return report
}

export function formatSendReport(report: SendReport, format: WxFormat): string {
  if (format === 'json' || format === 'jsonl') {
    return JSON.stringify(report, null, format === 'json' ? 2 : undefined)
  }
  const tag = report.dryRun ? 'DRY-RUN' : (report.success ? 'OK' : 'FAILED')
  const parts = [
    `send [${tag}]: channel=${report.channel} source=${report.source} target=${report.displayName}`,
    `delivery=${report.delivery} retry=${report.retry} dbVerified=${report.dbVerified} items=${report.itemCount} key=${report.dedupeKey}`,
  ]
  if (report.bridgeDir) parts.push(`bridge=${report.bridgeDir}`)
  if (report.afterShot) parts.push(`afterShot=${report.afterShot}`)
  if (report.detail) parts.push(`detail: ${report.detail}`)
  if (report.error) parts.push(`error: ${report.error}`)
  return parts.join('\n')
}
