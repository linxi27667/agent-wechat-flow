import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Message } from '../types.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { wecomService } from '../wecom/service.js'
import { acquireDesktopLock, DEFAULT_LOCK_STALE_MS } from './desktopLock.js'
import { compactText, type WxFormat } from './format.js'
import { inspectOutboundFile, verifyFileIntegrity, type InspectedOutboundFile } from './mediaValidate.js'
import { defaultPacingForSource, findDotNetCsc, nativeOpenOrSendChat, type DesktopPacingMode } from './nativeDesktop.js'
import type { ChatDataProvider } from './provider.js'
import { assertSafeOutputPath, maskSecrets } from './safety.js'
import {
  acquireStateLock,
  checkMandatoryConfirmPolicy,
  checkSensitiveContentPolicy,
  getProcessStartApproxMs,
  isProcessAlive,
  readJsonSafe,
  writeJsonAtomicSync,
} from './sendStore.js'

export { checkSensitiveContentPolicy, maskSecrets }

export type DesktopBackendMode = 'auto' | 'builtin' | 'external'

export type SendDeliveryState =
  | 'dry_run'
  | 'sending'
  | 'verified'
  | 'executed_unverified'
  | 'not_delivered'
  | 'unknown'

export type SendDeliverySemantics =
  | 'local_db_verified'
  | 'webhook_api_accepted'
  | 'desktop_ui_submitted'
  | 'staged_draft'
  | 'dry_run'
  | 'not_delivered'

export type SendItemStatus =
  | 'verified'
  | 'executed_unverified'
  | 'pending_verify'
  | 'not_attempted'
  | 'failed'

export interface SendItemResult {
  index: number
  type: SendItem['type']
  label: string
  fileName?: string
  sizeBytes?: number
  sha256?: string
  mentions?: string[]
  status: SendItemStatus
  messageId?: string
  detail?: string
}

export type SendResolutionType =
  | 'db_verified'
  | 'confirmed_sent'
  | 'confirmed_not_sent'
  | 'manual_closed'

export interface DbReadbackWatermark {
  capturedAtSec: number
  maxLocalId: number
  maxSelfCreateTime: number
  knownSelfKeys: string[]
}

export type SendRetrySafety = 'safe' | 'unsafe' | 'not_needed'

export interface SendItem {
  type: 'text' | 'image' | 'file' | 'sticker'
  text?: string
  path?: string
  fileName?: string
  mentions?: string[]
  approvedFile?: { sha256?: string; sizeBytes?: number }
}

export const DEFAULT_DESKTOP_RATE_LIMIT = { perMinute: 5, perHour: 25, perDay: 120 } as const
export const DESKTOP_RATE_LIMITS: Record<'wechat' | 'wecom', { perMinute: number; perHour: number; perDay: number }> = {
  wechat: { perMinute: 5, perHour: 25, perDay: 120 },
  wecom: { perMinute: 3, perHour: 18, perDay: 60 },
}
export const MIN_DESKTOP_INTERVAL_SEC: Record<'wechat' | 'wecom', number> = {
  wechat: 1,
  wecom: 4,
}
export const DEFAULT_RISK_COOLDOWN_SEC = 1800
export const DEFAULT_RISK_COOLDOWN_BY_SOURCE: Record<'wechat' | 'wecom', number> = {
  wechat: 1800,
  wecom: 3600,
}
export const FAILURE_STREAK_POLICIES: Record<'wechat' | 'wecom', { maxFailures: number; windowSec: number; cooldownSec: number }> = {
  wechat: { maxFailures: 4, windowSec: 600, cooldownSec: 300 },
  wecom: { maxFailures: 3, windowSec: 600, cooldownSec: 300 },
}

export function buildWecomDesktopHint(): string {
  return '纯内部群通知可选配群机器人 Webhook（wecom webhook add <别名> "<URL>" --chat "<群名>"）；敏感内容可加 --stage-only 填入草稿后人工回车确认'
}

export type WecomRouteDecision =
  | {
      channel: 'webhook'
      reason: 'explicit_webhook' | 'matched_webhook_alias'
      webhookAlias?: string
      webhookUrl?: string
      officialChannelHint?: string
    }
  | {
      channel: 'desktop'
      reason: 'explicit_desktop' | 'personal_identity_required' | 'no_webhook_match'
      officialChannelHint?: string
    }

export function resolveWecomSendRoute(input: {
  source: 'wechat' | 'wecom'
  via: 'auto' | 'desktop' | 'webhook'
  hasExplicitWebhook?: boolean
  matchedWebhook?: { alias: string; url: string; maskedUrl: string } | null
  items: SendItem[]
  requirePersonalIdentity?: boolean
}): WecomRouteDecision {
  if (input.hasExplicitWebhook || input.via === 'webhook') {
    return { channel: 'webhook', reason: 'explicit_webhook' }
  }
  if (input.source !== 'wecom') {
    return { channel: 'desktop', reason: 'explicit_desktop' }
  }
  const hint = buildWecomDesktopHint()
  if (input.via === 'desktop') {
    return { channel: 'desktop', reason: 'explicit_desktop', officialChannelHint: hint }
  }
  if (input.requirePersonalIdentity) {
    return { channel: 'desktop', reason: 'personal_identity_required', officialChannelHint: hint }
  }
  const hasUnsupportedForWebhook = input.items.some((it) => it.type === 'file' || it.type === 'sticker')
  if (input.matchedWebhook && !hasUnsupportedForWebhook) {
    return {
      channel: 'webhook',
      reason: 'matched_webhook_alias',
      webhookAlias: input.matchedWebhook.alias,
      webhookUrl: input.matchedWebhook.url,
    }
  }
  return { channel: 'desktop', reason: 'no_webhook_match', officialChannelHint: hint }
}

export interface DesktopRateWindowStatus {
  allowed: boolean
  minuteCount: number
  minuteMax: number
  hourCount: number
  hourMax: number
  dayCount: number
  dayMax: number
  reason?: string
  retryAfterSec?: number
}

export interface RiskCooldownRecord {
  untilSec: number
  reason: string
  recordedAt: string
}

interface FailureStreakRecord {
  count: number
  lastAtSec: number
  lastCode?: string
}

interface RiskCooldownFile {
  version: 1
  sources: Partial<Record<'wechat' | 'wecom', RiskCooldownRecord>>
  failureStreaks?: Partial<Record<'wechat' | 'wecom', FailureStreakRecord>>
}

export interface SendReport {
  success: boolean
  dryRun: boolean
  channel: 'desktop' | 'webhook'
  source: 'wechat' | 'wecom'
  target: string
  displayName: string
  delivery: SendDeliveryState
  deliverySemantics?: SendDeliverySemantics
  retry: SendRetrySafety
  dbVerified: boolean
  itemCount: number
  dedupeKey: string
  attemptId?: string
  confirmDigest?: string
  itemResults?: SendItemResult[]
  mandatoryConfirm?: boolean
  mandatoryConfirmReason?: string
  unresolvedAttemptId?: string
  staged?: boolean
  code?: string
  bridgeDir?: string
  afterShot?: string
  webhookAlias?: string
  pacing?: DesktopPacingMode
  rateWindow?: { minuteCount: number; minuteMax: number; hourCount: number; hourMax: number; dayCount?: number; dayMax?: number }
  officialChannelHint?: string
  filteredWindowCount?: number
  detail?: string
  error?: string
}

export interface WebhookConfig {
  version: 1
  webhooks: Record<string, { url: string; updatedAt: string; chatName?: string }>
}

export interface SendLedgerEntry {
  ts: number
  dedupeKey: string
  channel: 'desktop' | 'webhook'
  source: 'wechat' | 'wecom'
  displayName: string
  itemCount: number
  delivery: SendDeliveryState
  deliveryPhase?: string
  composerMayContainContent?: boolean
  retry: SendRetrySafety
  attemptId?: string
  target?: string
  confirmDigest?: string
  ownerPid?: number
  ownerStartedAtMs?: number
  deliverySemantics?: SendDeliverySemantics
  itemResults?: SendItemResult[]
  watermark?: DbReadbackWatermark
  textProbes?: string[]
  detail?: string
  resolution?: SendResolutionType
  resolvedAt?: number
  resolvedBy?: string
  resolutionEvidence?: string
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

function sendLedgerLockPath(): string {
  return `${sendLedgerPath()}.lock`
}

function riskCooldownPath(): string {
  const base = process.env.LOCALAPPDATA || homedir()
  return join(base, 'agent-wechat-flow', 'risk-cooldown.json')
}

function validateRiskCooldownFile(raw: unknown): RiskCooldownFile | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<RiskCooldownFile>
  if (r.version !== 1 || !r.sources || typeof r.sources !== 'object' || Array.isArray(r.sources)) return null
  return {
    version: 1,
    sources: r.sources,
    failureStreaks: r.failureStreaks && typeof r.failureStreaks === 'object' && !Array.isArray(r.failureStreaks)
      ? r.failureStreaks
      : {},
  }
}

function loadRiskCooldownFile(): RiskCooldownFile {
  return readJsonSafe(riskCooldownPath(), validateRiskCooldownFile, { version: 1, sources: {}, failureStreaks: {} }).data
}

function saveRiskCooldownFile(data: RiskCooldownFile): void {
  writeJsonAtomicSync(riskCooldownPath(), data)
}

export function recordRiskCooldown(
  source: 'wechat' | 'wecom',
  reason: string,
  cooldownSec?: number,
  nowSec = Math.floor(Date.now() / 1000),
): RiskCooldownRecord {
  const data = loadRiskCooldownFile()
  const dur = cooldownSec ?? DEFAULT_RISK_COOLDOWN_BY_SOURCE[source]
  const rec: RiskCooldownRecord = {
    untilSec: nowSec + Math.max(1, Math.floor(dur)),
    reason: String(reason || 'risk control detected').slice(0, 200),
    recordedAt: new Date(nowSec * 1000).toISOString(),
  }
  data.sources[source] = rec
  try {
    saveRiskCooldownFile(data)
  } catch {
    // non-fatal persistence failure
  }
  return rec
}

export function recordDesktopFailureStreak(
  source: 'wechat' | 'wecom',
  code: string,
  nowSec = Math.floor(Date.now() / 1000),
): { count: number; triggeredCooldown: boolean; cooldownSec?: number } {
  const policy = FAILURE_STREAK_POLICIES[source]
  const data = loadRiskCooldownFile()
  if (!data.failureStreaks) data.failureStreaks = {}
  const prev = data.failureStreaks[source]
  const withinWindow = prev && nowSec - prev.lastAtSec <= policy.windowSec
  const nextCount = withinWindow ? prev.count + 1 : 1
  data.failureStreaks[source] = { count: nextCount, lastAtSec: nowSec, lastCode: code }

  let triggeredCooldown = false
  if (nextCount >= policy.maxFailures) {
    triggeredCooldown = true
    data.sources[source] = {
      untilSec: nowSec + policy.cooldownSec,
      reason: `连续 ${nextCount} 次桌面导航/抢焦失败 (${code})，自动保护冷却 ${policy.cooldownSec}s`,
      recordedAt: new Date(nowSec * 1000).toISOString(),
    }
    data.failureStreaks[source] = { count: 0, lastAtSec: nowSec, lastCode: code }
  }
  try {
    saveRiskCooldownFile(data)
  } catch {
    // non-fatal
  }
  return { count: nextCount, triggeredCooldown, ...(triggeredCooldown ? { cooldownSec: policy.cooldownSec } : {}) }
}

export function resetDesktopFailureStreak(source: 'wechat' | 'wecom'): void {
  const data = loadRiskCooldownFile()
  if (!data.failureStreaks || !data.failureStreaks[source]) return
  delete data.failureStreaks[source]
  try {
    saveRiskCooldownFile(data)
  } catch {
    // non-fatal
  }
}

export function checkRiskCooldown(
  source: 'wechat' | 'wecom',
  nowSec = Math.floor(Date.now() / 1000),
): { active: boolean; remainingSec: number; reason?: string; untilSec?: number } {
  const data = loadRiskCooldownFile()
  const rec = data.sources[source]
  if (!rec || typeof rec.untilSec !== 'number') {
    return { active: false, remainingSec: 0 }
  }
  const rem = rec.untilSec - nowSec
  if (rem <= 0) {
    return { active: false, remainingSec: 0 }
  }
  return {
    active: true,
    remainingSec: rem,
    reason: rec.reason,
    untilSec: rec.untilSec,
  }
}

export function clearRiskCooldown(source?: 'wechat' | 'wecom'): void {
  const data = loadRiskCooldownFile()
  if (!source) {
    data.sources = {}
    data.failureStreaks = {}
  } else {
    delete data.sources[source]
    if (data.failureStreaks) delete data.failureStreaks[source]
  }
  try {
    saveRiskCooldownFile(data)
  } catch {
    // non-fatal
  }
}

export function checkDesktopRateLimit(
  source: 'wechat' | 'wecom',
  opts: { perMinute?: number; perHour?: number; perDay?: number; nowSec?: number; addItems?: number } = {},
): DesktopRateWindowStatus {
  // Count actual per-item weight plus incoming batch size; if a single batch itself exceeds the cap,
  // allow it only when the current window is empty.
  const adding = Math.max(1, Math.floor(opts.addItems ?? 1))
  const full = (count: number, max: number) => count >= max || (count > 0 && count + adding > max)
  const defaults = DESKTOP_RATE_LIMITS[source]
  const minuteMax = Math.max(1, Math.floor(opts.perMinute ?? defaults.perMinute))
  const hourMax = Math.max(minuteMax, Math.floor(opts.perHour ?? defaults.perHour))
  const dayMax = Math.max(hourMax, Math.floor(opts.perDay ?? defaults.perDay))
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const minCutoff = nowSec - 60
  const hourCutoff = nowSec - 3600
  const dayCutoff = nowSec - 86400

  const ledger = loadSendLedger()
  const dayEntries = ledger.entries.filter(
    (e) =>
      e.channel === 'desktop' &&
      e.source === source &&
      e.delivery !== 'dry_run' &&
      e.delivery !== 'not_delivered' &&
      e.ts >= dayCutoff &&
      e.ts <= nowSec + 60,
  )
  const hourEntries = dayEntries.filter((e) => e.ts >= hourCutoff)
  const minEntries = hourEntries.filter((e) => e.ts >= minCutoff)
  const weighEntry = (e: SendLedgerEntry): number => {
    const tried = e.itemResults?.filter((it) => it.status !== 'not_attempted').length
    return Math.max(1, tried ?? e.itemCount ?? 1)
  }
  const weigh = (list: SendLedgerEntry[]) => list.reduce((sum, e) => sum + weighEntry(e), 0)
  const waitFor = (list: SendLedgerEntry[], max: number, windowSec: number): number => {
    const sorted = [...list].sort((a, b) => a.ts - b.ts)
    let remaining = weigh(sorted)
    for (const e of sorted) {
      remaining -= weighEntry(e)
      if (!full(remaining, max)) {
        return Math.max(1, e.ts + windowSec - nowSec)
      }
    }
    const oldest = sorted[0]?.ts ?? nowSec
    return Math.max(1, oldest + windowSec - nowSec)
  }
  const minuteCount = weigh(minEntries)
  const hourCount = weigh(hourEntries)
  const dayCount = weigh(dayEntries)

  if (full(minuteCount, minuteMax)) {
    const retryAfterSec = waitFor(minEntries, minuteMax, 60)
    return {
      allowed: false,
      minuteCount,
      minuteMax,
      hourCount,
      hourMax,
      dayCount,
      dayMax,
      reason: `触发 ${source} 桌面分钟频控上限（已有 ${minuteCount} + 本次 ${adding} > ${minuteMax} 条/分钟），请约 ${retryAfterSec} 秒后再试`,
      retryAfterSec,
    }
  }
  if (full(hourCount, hourMax)) {
    const retryAfterSec = waitFor(hourEntries, hourMax, 3600)
    return {
      allowed: false,
      minuteCount,
      minuteMax,
      hourCount,
      hourMax,
      dayCount,
      dayMax,
      reason: `触发 ${source} 桌面小时频控上限（已有 ${hourCount} + 本次 ${adding} > ${hourMax} 条/小时），请约 ${retryAfterSec} 秒后再试`,
      retryAfterSec,
    }
  }
  if (full(dayCount, dayMax)) {
    const retryAfterSec = waitFor(dayEntries, dayMax, 86400)
    return {
      allowed: false,
      minuteCount,
      minuteMax,
      hourCount,
      hourMax,
      dayCount,
      dayMax,
      reason: `触发 ${source} 桌面单日频控上限（已有 ${dayCount} + 本次 ${adding} > ${dayMax} 条/24h），请改用群机器人 Webhook 或等待配额恢复`,
      retryAfterSec,
    }
  }
  return {
    allowed: true,
    minuteCount,
    minuteMax,
    hourCount,
    hourMax,
    dayCount,
    dayMax,
  }
}

export function computeDesktopSpacingWaitMs(
  source: 'wechat' | 'wecom',
  opts: { minIntervalSec?: number; nowMs?: number; jitterMs?: number } = {},
): number {
  const minIntervalSec = Math.max(0, opts.minIntervalSec ?? MIN_DESKTOP_INTERVAL_SEC[source])
  if (minIntervalSec <= 0) return 0
  const nowMs = opts.nowMs ?? Date.now()
  const ledger = loadSendLedger()
  const last = [...ledger.entries]
    .reverse()
    .find(
      (e) =>
        e.channel === 'desktop' &&
        e.source === source &&
        e.delivery !== 'dry_run' &&
        e.delivery !== 'not_delivered',
    )
  if (!last || typeof last.ts !== 'number') return 0
  const elapsedMs = nowMs - last.ts * 1000
  const requiredMs = minIntervalSec * 1000
  if (elapsedMs < 0 || elapsedMs >= requiredMs) return 0
  const extraJitter = opts.jitterMs !== undefined ? Math.max(0, Math.round(opts.jitterMs)) : Math.round(200 + Math.random() * 300)
  return Math.max(0, Math.ceil(requiredMs - elapsedMs) + extraJitter)
}

export function maskWebhookUrl(rawUrl: string): string {
  return String(rawUrl || '').replace(/(key=)([^&\s]+)/gi, (_, p1: string, keyVal: string) => {
    const tail = keyVal.length > 4 ? keyVal.slice(-4) : '****'
    return `${p1}***${tail}`
  })
}

function validateWebhookConfig(raw: unknown): WebhookConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<WebhookConfig>
  if (r.version !== 1 || !r.webhooks || typeof r.webhooks !== 'object' || Array.isArray(r.webhooks)) return null
  return { version: 1, webhooks: r.webhooks }
}

export function loadWebhookAliases(): WebhookConfig {
  return readJsonSafe(webhookStorePath(), validateWebhookConfig, { version: 1, webhooks: {} }).data
}

function saveWebhookAliases(cfg: WebhookConfig): void {
  writeJsonAtomicSync(webhookStorePath(), cfg)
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
  opts: { allowLocalHttp?: boolean; chatName?: string } = {},
): { alias: string; maskedUrl: string; chatName?: string } {
  const name = alias.trim()
  if (!name || /[\s/\\:*?"<>|]/.test(name)) {
    throw new Error('Webhook 别名不能为空且不能包含空格或路径符号')
  }
  const cleanUrl = url.trim()
  if (!isValidWebhookUrl(cleanUrl, opts.allowLocalHttp)) {
    throw new Error('Webhook URL 必须是包含 key 的企微地址: https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...')
  }
  const chatName = opts.chatName?.trim() || undefined
  const cfg = loadWebhookAliases()
  cfg.webhooks[name] = {
    url: cleanUrl,
    updatedAt: new Date().toISOString(),
    ...(chatName ? { chatName } : {}),
  }
  saveWebhookAliases(cfg)
  return { alias: name, maskedUrl: maskWebhookUrl(cleanUrl), ...(chatName ? { chatName } : {}) }
}

export function findWebhookForChat(
  target: string,
  displayName?: string,
): { alias: string; url: string; maskedUrl: string; chatName?: string } | null {
  const cfg = loadWebhookAliases()
  const probes = [target, displayName].map((s) => String(s || '').trim()).filter(Boolean)
  if (probes.length === 0) return null
  for (const [alias, rec] of Object.entries(cfg.webhooks)) {
    if (!rec?.url) continue
    if (probes.includes(alias)) {
      return { alias, url: rec.url, maskedUrl: maskWebhookUrl(rec.url), ...(rec.chatName ? { chatName: rec.chatName } : {}) }
    }
    if (rec.chatName && probes.includes(rec.chatName.trim())) {
      return { alias, url: rec.url, maskedUrl: maskWebhookUrl(rec.url), chatName: rec.chatName }
    }
  }
  return null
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

function makeAttemptId(): string {
  return `att-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

function itemLabel(item: SendItem): string {
  if (item.type === 'text') {
    return maskSecrets(item.text || '').replace(/\s+/g, ' ').trim().slice(0, 32)
  }
  return basename(item.path || item.fileName || item.type)
}

function isUnresolvedEntry(entry: SendLedgerEntry): boolean {
  if (entry.delivery === 'sending') return true
  if (entry.resolution) return false
  if (entry.delivery === 'unknown' || entry.delivery === 'executed_unverified') {
    return true
  }
  if (entry.deliveryPhase === 'filled_not_submitted' || entry.composerMayContainContent === true) {
    return true
  }
  return false
}

const LEDGER_DELIVERIES = new Set<string>([
  'dry_run',
  'sending',
  'verified',
  'executed_unverified',
  'not_delivered',
  'unknown',
])

function isLedgerEntry(raw: unknown): raw is SendLedgerEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const e = raw as Record<string, unknown>
  const optional = (key: string, type: string) => e[key] === undefined || typeof e[key] === type
  return (
    typeof e.ts === 'number' &&
    Number.isFinite(e.ts) &&
    typeof e.dedupeKey === 'string' &&
    e.dedupeKey !== '' &&
    (e.channel === undefined || e.channel === 'desktop' || e.channel === 'webhook') &&
    (e.source === 'wechat' || e.source === 'wecom') &&
    LEDGER_DELIVERIES.has(String(e.delivery)) &&
    optional('resolution', 'string') &&
    optional('target', 'string') &&
    optional('attemptId', 'string') &&
    (e.itemResults === undefined ||
      (Array.isArray(e.itemResults) &&
        e.itemResults.every(
          (it: any) => it && typeof it === 'object' && typeof it.index === 'number' && typeof it.status === 'string',
        )))
  )
}

function pruneLedgerEntries(entries: SendLedgerEntry[], nowSec = Math.floor(Date.now() / 1000)): SendLedgerEntry[] {
  const dayCutoff = nowSec - 86400
  const unresolved: SendLedgerEntry[] = []
  const resolved: SendLedgerEntry[] = []
  for (const e of entries) {
    if (isUnresolvedEntry(e)) unresolved.push(e)
    else resolved.push(e)
  }
  const keepMinResolved = 500
  const tailStart = Math.max(0, resolved.length - keepMinResolved)
  const keptResolved = resolved.filter((e, idx) => idx >= tailStart || e.ts >= dayCutoff)
  const combined = [...unresolved, ...keptResolved]
  combined.sort((a, b) => a.ts - b.ts)
  return combined
}

function validateSendLedgerFile(raw: unknown): SendLedgerFile | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<SendLedgerFile>
  if (r.version !== 1 || !Array.isArray(r.entries)) return null
  if (!r.entries.every((e) => isLedgerEntry(e))) return null
  return { version: 1, entries: r.entries }
}

function loadSendLedgerWithStatus(): { ledger: SendLedgerFile; status: 'ok' | 'missing' | 'corrupted'; backupPath?: string } {
  const res = readJsonSafe(sendLedgerPath(), validateSendLedgerFile, { version: 1, entries: [] })
  return { ledger: res.data, status: res.status, ...(res.backupPath ? { backupPath: res.backupPath } : {}) }
}

function loadSendLedgerStrict(): SendLedgerFile {
  const { ledger, status } = loadSendLedgerWithStatus()
  if (status === 'corrupted') {
    throw new Error(`发送台账无法读取，已停止判断以免误发或错判。请先核对最近发送记录并移开损坏文件: ${sendLedgerPath()}`)
  }
  return ledger
}

export function readSendLedgerEntriesStrict(): SendLedgerEntry[] {
  return loadSendLedgerStrict().entries
}

function loadSendLedger(): SendLedgerFile {
  return loadSendLedgerWithStatus().ledger
}

function saveSendLedger(ledger: SendLedgerFile, nowSec = Math.floor(Date.now() / 1000)): void {
  const next: SendLedgerFile = {
    version: 1,
    entries: pruneLedgerEntries(ledger.entries, nowSec),
  }
  writeJsonAtomicSync(sendLedgerPath(), next)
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
  const normItems = input.items
    .map((it) => {
      if (it.type === 'text') {
        const mentionPart = it.mentions?.length ? `@${it.mentions.join(',')}:` : ''
        return `text:${it.text || ''}:${mentionPart}`
      }
      const abs = it.path ? resolve(it.path) : ''
      if (abs && existsSync(abs)) {
        try {
          const sha = createHash('sha256').update(readFileSync(abs)).digest('hex')
          return `${it.type}:sha256=${sha}:`
        } catch {
          // fallback to path below
        }
      }
      return `${it.type}::${abs}`
    })
    .join('|')
  return createHash('sha256')
    .update(`${input.channel}|${input.source}|${input.target}|${normItems}`)
    .digest('hex')
    .slice(0, 16)
}

export function computeConfirmDigest(input: {
  channel: 'desktop' | 'webhook'
  source: 'wechat' | 'wecom'
  target: string
  displayName: string
  items: SendItem[]
  inspectedFiles?: Map<number, InspectedOutboundFile>
  markdown?: boolean
  autoChunk?: boolean
  mentionedList?: string[]
  stageOnly?: boolean
}): string {
  const canonical = {
    version: 1,
    channel: input.channel,
    source: input.source,
    target: input.target,
    displayName: input.displayName,
    markdown: Boolean(input.markdown),
    autoChunk: Boolean(input.autoChunk),
    mentionedList: [...(input.mentionedList || [])].sort(),
    stageOnly: Boolean(input.stageOnly),
    items: input.items.map((it, idx) => {
      if (it.type === 'text') {
        const textSha256 = createHash('sha256').update(String(it.text || ''), 'utf8').digest('hex')
        return {
          index: idx,
          type: 'text',
          textSha256,
          ...(it.mentions?.length ? { mentions: [...it.mentions] } : {}),
        }
      }
      const insp = input.inspectedFiles?.get(idx)
      if (insp) {
        return { index: idx, type: it.type, fileSha256: insp.sha256, sizeBytes: insp.sizeBytes }
      }
      const abs = it.path ? resolve(it.path) : ''
      const fileSha256 = abs && existsSync(abs)
        ? createHash('sha256').update(readFileSync(abs)).digest('hex')
        : ''
      return { index: idx, type: it.type, fileSha256, sizeBytes: 0 }
    }),
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

export const INTERRUPTED_SEND_STALE_SEC = 300

/**
 * Reconcile orphan `sending` entries whose owner PID has died or exceeded the stale threshold.
 * Fails closed (`unreadable: true`) if the send ledger is corrupted — never guesses conclusions.
 */
export function reconcileInterruptedSends(nowSec = Math.floor(Date.now() / 1000)): {
  recoveredCount: number
  recoveredAttemptIds: string[]
  unreadable?: boolean
  backupPath?: string
} {
  const { ledger, status, backupPath } = loadSendLedgerWithStatus()
  if (status === 'corrupted') {
    return {
      recoveredCount: 0,
      recoveredAttemptIds: [],
      unreadable: true,
      ...(backupPath ? { backupPath } : {}),
    }
  }
  let changed = false
  const recoveredAttemptIds: string[] = []
  for (const e of ledger.entries) {
    if (e.delivery !== 'sending') continue
    const pid = e.ownerPid
    const isSelf = typeof pid === 'number' && pid === process.pid
    if (isSelf) continue
    const pidDead = typeof pid === 'number' && pid > 0 && !isProcessAlive(pid)
    const timedOut = nowSec - e.ts > INTERRUPTED_SEND_STALE_SEC
    if (pidDead || timedOut) {
      e.delivery = 'unknown'
      e.retry = 'unsafe'
      e.detail = 'process_interrupted_pending_verify'
      if (Array.isArray(e.itemResults)) {
        e.itemResults = e.itemResults.map((it) =>
          it.status === 'executed_unverified' || it.status === 'verified' ? it : { ...it, status: 'pending_verify' },
        )
      }
      changed = true
      if (e.attemptId) recoveredAttemptIds.push(e.attemptId)
    }
  }
  if (changed) {
    try {
      saveSendLedger(ledger, nowSec)
    } catch {
      // non-fatal during read recovery
    }
  }
  return { recoveredCount: recoveredAttemptIds.length, recoveredAttemptIds }
}

export function checkDuplicateSend(
  dedupeKey: string,
  cooldownSec = 600,
  nowSec = Math.floor(Date.now() / 1000),
): {
  duplicate: boolean
  reason?: 'inflight' | 'unresolved' | 'recent_sent'
  attemptId?: string
  lastTs?: number
  lastDelivery?: SendDeliveryState
} {
  reconcileInterruptedSends(nowSec)
  const ledger = loadSendLedger()
  const rev = [...ledger.entries].reverse()

  const inflight = rev.find((e) => e.dedupeKey === dedupeKey && e.delivery === 'sending')
  if (inflight) {
    return {
      duplicate: true,
      reason: 'inflight',
      attemptId: inflight.attemptId,
      lastTs: inflight.ts,
      lastDelivery: inflight.delivery,
    }
  }

  const unresolved = rev.find(
    (e) =>
      e.dedupeKey === dedupeKey &&
      (e.delivery === 'unknown' || e.delivery === 'executed_unverified') &&
      !e.resolution,
  )
  if (unresolved) {
    return {
      duplicate: true,
      reason: 'unresolved',
      attemptId: unresolved.attemptId,
      lastTs: unresolved.ts,
      lastDelivery: unresolved.delivery,
    }
  }

  const cutoff = nowSec - Math.max(0, cooldownSec)
  const recent = rev.find((e) => {
    if (e.dedupeKey !== dedupeKey || e.ts < cutoff) return false
    if (e.resolution === 'confirmed_not_sent' || e.resolution === 'manual_closed') return false
    return e.delivery === 'verified' || e.resolution === 'confirmed_sent'
  })
  if (recent) {
    return {
      duplicate: true,
      reason: 'recent_sent',
      attemptId: recent.attemptId,
      lastTs: recent.ts,
      lastDelivery: recent.delivery,
    }
  }
  return { duplicate: false }
}

export function recordSendLedger(entry: SendLedgerEntry): void {
  try {
    const ledger = loadSendLedger()
    ledger.entries.push(entry)
    saveSendLedger(ledger)
  } catch {
    // non-fatal ledger write
  }
}

function upsertSendLedgerEntry(entry: SendLedgerEntry): void {
  const ledger = loadSendLedger()
  if (entry.attemptId) {
    const idx = ledger.entries.findIndex((e) => e.attemptId === entry.attemptId)
    if (idx >= 0) {
      ledger.entries[idx] = { ...ledger.entries[idx], ...entry }
      saveSendLedger(ledger)
      return
    }
  }
  ledger.entries.push(entry)
  saveSendLedger(ledger)
}

export function inspectLedgerHealth(): {
  status: 'ok' | 'missing' | 'corrupted'
  totalEntries: number
  unresolvedCount: number
  inflightCount: number
  backupPath?: string
} {
  const { ledger, status, backupPath } = loadSendLedgerWithStatus()
  let unresolvedCount = 0
  let inflightCount = 0
  for (const e of ledger.entries) {
    if (e.delivery === 'sending') inflightCount += 1
    if (isUnresolvedEntry(e)) unresolvedCount += 1
  }
  return {
    status,
    totalEntries: ledger.entries.length,
    unresolvedCount,
    inflightCount,
    ...(backupPath ? { backupPath } : {}),
  }
}

export async function reconcileSendAttempt(opts: {
  attemptId: string
  verifyDb?: boolean
  provider?: ChatDataProvider
  resolution?: Exclude<SendResolutionType, 'db_verified'>
  evidence?: string
  operator?: string
  nowSec?: number
}): Promise<{ ok: boolean; entry?: SendLedgerEntry; code?: string; message: string }> {
  const attemptId = String(opts.attemptId || '').trim()
  if (!attemptId) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: '缺少 attemptId' }
  }
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const lock = await acquireStateLock(sendLedgerLockPath(), { waitMs: 8000, staleMs: 30_000 })
  try {
    const rec = reconcileInterruptedSends(nowSec)
    if (rec.unreadable) {
      return {
        ok: false,
        code: 'LEDGER_UNREADABLE',
        message: '发送台账无法读取，已停止核销以免误判，请先核对台账备份文件',
      }
    }
    const ledger = loadSendLedgerStrict()
    const idx = ledger.entries.findIndex((e) => e.attemptId === attemptId)
    if (idx < 0) {
      return { ok: false, code: 'ATTEMPT_NOT_FOUND', message: `未找到发送记录: ${attemptId}` }
    }
    const entry = ledger.entries[idx]

    if (opts.verifyDb) {
      if (!opts.provider) {
        return { ok: false, code: 'PROVIDER_REQUIRED', message: '使用 --verify-db 必须提供本地数据源 Provider' }
      }
      if (!entry.target) {
        return { ok: false, code: 'MISSING_TARGET', message: `记录 ${attemptId} 缺少 target，无法回读核验` }
      }
      if (entry.delivery !== 'unknown' && entry.delivery !== 'executed_unverified') {
        return { ok: false, code: 'NOT_UNRESOLVED', message: `记录 ${attemptId} 当前状态为 ${entry.delivery}，无需回读核销` }
      }
      const probeItems: SendItem[] = buildReconcileProbeItems(entry)
      const check = await verifyDeliveryInLocalDb({
        source: entry.source,
        talker: entry.target,
        provider: opts.provider,
        items: probeItems,
        preSendSec: entry.watermark?.capturedAtSec ?? entry.ts,
        watermark: entry.watermark,
        waitMs: 0,
        ignoreImages: entry.delivery === 'unknown',
        excludeMessageIds: messagesClaimedByOthers(ledger.entries, entry.source, entry.target, attemptId),
      })
      if (!check.matched) {
        return { ok: false, entry, code: 'DB_VERIFY_NO_MATCH', message: `回读核验仍未完全匹配: ${check.detail}` }
      }
      entry.delivery = 'verified'
      entry.retry = 'not_needed'
      entry.deliverySemantics = 'local_db_verified'
      entry.resolution = 'db_verified'
      entry.resolvedAt = nowSec
      entry.resolvedBy = opts.operator?.trim() || 'db-readback'
      entry.resolutionEvidence = check.detail
      if (Array.isArray(entry.itemResults)) {
        entry.itemResults = entry.itemResults.map((it, i) => ({
          ...it,
          status: check.itemStatuses[i] === 'verified' ? 'verified' : it.status,
          ...(check.matchedMessageIds[i] ? { messageId: check.matchedMessageIds[i] } : {}),
        }))
      }
      ledger.entries[idx] = entry
      saveSendLedger(ledger, nowSec)
      return { ok: true, entry, message: `已通过本地库回读核销 ${attemptId} → verified` }
    }

    const allowedRes = new Set(['confirmed_sent', 'confirmed_not_sent', 'manual_closed'])
    if (!opts.resolution || !allowedRes.has(opts.resolution)) {
      return { ok: false, code: 'INVALID_RESOLUTION', message: 'resolution 必须是 confirmed_sent / confirmed_not_sent / manual_closed' }
    }
    const evidence = String(opts.evidence || '').trim()
    const operator = String(opts.operator || '').trim()
    if (!evidence) {
      return { ok: false, code: 'EVIDENCE_REQUIRED', message: '人工核销必须提供非空 --evidence 说明核实依据' }
    }
    if (!operator) {
      return { ok: false, code: 'OPERATOR_REQUIRED', message: '人工核销必须提供非空 --operator 核销人' }
    }
    if (entry.delivery === 'sending') {
      return { ok: false, code: 'ATTEMPT_STILL_SENDING', message: `记录 ${attemptId} 仍在发送中，禁止人工核销` }
    }
    if (entry.delivery !== 'unknown' && entry.delivery !== 'executed_unverified') {
      return { ok: false, code: 'NOT_UNRESOLVED', message: `记录 ${attemptId} 当前状态为 ${entry.delivery}，不是未决状态` }
    }
    entry.resolution = opts.resolution
    entry.resolvedAt = nowSec
    entry.resolvedBy = operator
    entry.resolutionEvidence = evidence
    if (opts.resolution === 'confirmed_sent') {
      entry.retry = 'not_needed'
    } else if (opts.resolution === 'confirmed_not_sent') {
      entry.retry = 'safe'
    }
    ledger.entries[idx] = entry
    saveSendLedger(ledger, nowSec)
    return { ok: true, entry, message: `已人工核销 ${attemptId} → resolution=${opts.resolution}` }
  } finally {
    lock.release()
  }
}

export function readSendLedger(
  opts: { limit?: number; source?: 'wechat' | 'wecom' | 'all'; unresolvedOnly?: boolean } | number = {},
): SendLedgerEntry[] {
  const norm = typeof opts === 'number' ? { limit: opts } : opts
  const limit = Math.max(1, Math.min(200, norm.limit ?? 20))
  const sourceFilter = norm.source && norm.source !== 'all' ? norm.source : undefined
  const ledger = loadSendLedger()
  let filtered = sourceFilter
    ? ledger.entries.filter((e) => e.source === sourceFilter)
    : ledger.entries
  if (norm.unresolvedOnly) {
    filtered = filtered.filter((e) => isUnresolvedEntry(e))
  }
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
      '| 时间 (UTC) | 来源 | 通道 | 目标 | 状态 | 重试建议 | 幂等键 | 核销/ID |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...entries.map((e) => {
        const meta = e.resolution ? `${e.resolution} (${e.attemptId || '-'})` : (isUnresolvedEntry(e) ? `未决 (${e.attemptId || '-'})` : (e.attemptId || '-'))
        return `| ${fmtTs(e.ts)} | ${e.source} | ${e.channel} | ${e.displayName} (${e.itemCount}) | ${e.delivery} | ${e.retry} | \`${e.dedupeKey}\` | ${meta} |`
      }),
    ]
    return rows.join('\n')
  }
  const lines = [`=== 发送台账 (${entries.length} 条，最新在前) ===`]
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const attTag = e.attemptId ? ` | id=${e.attemptId}` : ''
    const resTag = e.resolution
      ? ` | res=${e.resolution}`
      : (isUnresolvedEntry(e) ? ' | [未决，请 send-reconcile]' : '')
    lines.push(
      `${String(i + 1).padStart(2)}. [${fmtTs(e.ts)}] ${e.source}/${e.channel} -> ${e.displayName} (${e.itemCount}项) | delivery=${e.delivery} | retry=${e.retry} | key=${e.dedupeKey}${attTag}${resTag}`,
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
        detail: '内置零依赖 Win32+WinRT 拟人化桌面发送引擎就绪 (Per-Monitor V2 DPI)',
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

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

/**
 * Safely collect outbound items from CLI flags, preferring `--text-file` and `--stdin`
 * to avoid Windows `cmd.exe %*` newline truncation.
 */
export function collectSendItems(input: {
  text?: string[]
  textFile?: string[]
  stdin?: boolean
  stdinContent?: string
  image?: string[]
  file?: string[]
  sticker?: string[]
}): SendItem[] {
  const items: SendItem[] = []
  for (const t of input.text || []) {
    items.push({ type: 'text', text: String(t) })
  }
  for (const fp of input.textFile || []) {
    const absPath = resolve(String(fp))
    if (!existsSync(absPath)) {
      throw new Error(`文本文件不存在: ${absPath}`)
    }
    const content = stripUtf8Bom(readFileSync(absPath, 'utf8')).replace(/\r\n/g, '\n')
    if (!content.trim()) {
      throw new Error(`文本文件为空: ${absPath}`)
    }
    if (content.includes('\0')) {
      throw new Error(`文本文件包含 NUL 字节: ${absPath}`)
    }
    items.push({ type: 'text', text: content.trimEnd() })
  }
  if (input.stdin) {
    const rawStdin = input.stdinContent !== undefined ? input.stdinContent : readFileSync(0, 'utf8')
    const stdinTxt = stripUtf8Bom(String(rawStdin)).replace(/\r\n/g, '\n').trimEnd()
    if (stdinTxt.trim()) {
      items.push({ type: 'text', text: stdinTxt })
    }
  }
  for (const p of input.image || []) items.push({ type: 'image', path: String(p) })
  for (const p of input.file || []) items.push({ type: 'file', path: String(p) })
  for (const p of input.sticker || []) items.push({ type: 'sticker', path: String(p) })
  if (items.length === 0) {
    throw new Error('请至少通过 -m/--text、--text-file、--stdin、--image、--file 或 --sticker 提供一条发送内容')
  }
  return items
}

function validateAndInspectSendItems(
  items: SendItem[],
  channel: 'desktop' | 'webhook' = 'desktop',
): { items: SendItem[]; inspectedFiles: Map<number, InspectedOutboundFile> } {
  if (!Array.isArray(items) || items.length < 1 || items.length > 24) {
    throw new Error('发送条目数量必须在 1-24 条之间')
  }
  const inspectedFiles = new Map<number, InspectedOutboundFile>()
  const validated: SendItem[] = items.map((it, idx) => {
    if (it.type === 'text') {
      const txt = String(it.text || '')
      if (!txt.trim() || txt.includes('\0')) {
        throw new Error(`第 ${idx + 1} 条文本消息不能为空或包含 NUL 字节`)
      }
      if (Buffer.byteLength(txt, 'utf8') > 64 * 1024) {
        throw new Error(`第 ${idx + 1} 条文本消息超过 64 KiB 上限`)
      }
      let cleanMentions: string[] | undefined
      if (it.mentions && it.mentions.length > 0) {
        cleanMentions = it.mentions.map((m) => String(m || '').trim())
        if (cleanMentions.some((m) => !m || /[\r\n\0]/.test(m) || m.length > 64)) {
          throw new Error(`第 ${idx + 1} 条文本消息包含无效 @成员 名称`)
        }
      }
      return { type: 'text', text: txt, ...(cleanMentions ? { mentions: cleanMentions } : {}) }
    }
    if (it.mentions && it.mentions.length > 0) {
      throw new Error(`第 ${idx + 1} 条非文本附件消息不支持 @成员`)
    }
    try {
      const insp = inspectOutboundFile(String(it.path || ''), it.type, channel)
      inspectedFiles.set(idx, insp)
      return {
        type: it.type,
        path: insp.absPath,
        fileName: basename(insp.absPath),
        approvedFile: { sha256: insp.sha256, sizeBytes: insp.sizeBytes },
      }
    } catch (err: any) {
      throw new Error(`第 ${idx + 1} 条 ${err?.message || err}`)
    }
  })
  return { items: validated, inspectedFiles }
}

export function validateSendItems(items: SendItem[], channel: 'desktop' | 'webhook' = 'desktop'): SendItem[] {
  return validateAndInspectSendItems(items, channel).items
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
  attemptId?: string
  confirmDigest?: string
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
      let json: unknown
      try {
        json = JSON.parse(txt)
      } catch {
        const ambiguous = (res.status >= 200 && res.status < 300) || res.status >= 500
        return { ok: false, ambiguous, errcode: res.status, errmsg: `HTTP ${res.status}: ${txt.slice(0, 120)}` }
      }
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        return { ok: false, ambiguous: res.status >= 200 && res.status < 300, errmsg: `Webhook 返回非对象 JSON (HTTP ${res.status})` }
      }
      const obj = json as Record<string, unknown>
      if (res.ok === true && typeof obj.errcode === 'number' && obj.errcode === 0) {
        return { ok: true, errcode: 0 }
      }
      const errcode = typeof obj.errcode === 'number' ? obj.errcode : res.status
      const isAmbiguous = res.status >= 500 || (res.ok === true && typeof obj.errcode !== 'number')
      return {
        ok: false,
        ambiguous: isAmbiguous,
        errcode,
        errmsg: String(obj.errmsg || `HTTP ${res.status}`),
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

  // Pre-validate & prepare the ENTIRE batch before dispatching item 0 (zero partial-send from invalid later items).
  const prepared: Array<{ item: SendItem; body: Record<string, unknown>; sha256?: string }> = []
  for (let i = 0; i < expandedItems.length; i++) {
    const item = expandedItems[i]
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
            delivery: 'not_delivered',
            deliverySemantics: 'not_delivered',
            retry: 'safe',
            dbVerified: false,
            itemCount: expandedItems.length,
            dedupeKey: opts.dedupeKey,
            ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
            ...(opts.confirmDigest ? { confirmDigest: opts.confirmDigest } : {}),
            code: 'WEBHOOK_VALIDATION_FAILED',
            webhookAlias: opts.webhookAlias,
            error: '企微 Webhook Markdown 单条超过 4096 UTF-8 字节上限（可加 --auto-chunk 自动分片）',
          }
        }
        prepared.push({ item, body: { msgtype: 'markdown', markdown: { content: txt } } })
      } else {
        prepared.push({
          item,
          body: {
            msgtype: 'text',
            text: {
              content: txt,
              ...(opts.mentionedList?.length ? { mentioned_list: opts.mentionedList } : {}),
            },
          },
        })
      }
    } else if (item.type === 'image' && item.path) {
      let insp: InspectedOutboundFile
      try {
        insp = inspectOutboundFile(item.path, 'image', 'webhook')
      } catch (err: any) {
        return {
          success: false,
          dryRun: false,
          channel: 'webhook',
          source: 'wecom',
          target: opts.targetLabel,
          displayName: opts.targetLabel,
          delivery: 'not_delivered',
          deliverySemantics: 'not_delivered',
          retry: 'safe',
          dbVerified: false,
          itemCount: expandedItems.length,
          dedupeKey: opts.dedupeKey,
          ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
          ...(opts.confirmDigest ? { confirmDigest: opts.confirmDigest } : {}),
          code: 'WEBHOOK_VALIDATION_FAILED',
          webhookAlias: opts.webhookAlias,
          error: String(err?.message || err),
        }
      }
      const bytes = readFileSync(insp.absPath)
      prepared.push({
        item: { type: 'image', path: insp.absPath },
        sha256: insp.sha256,
        body: {
          msgtype: 'image',
          image: {
            base64: bytes.toString('base64'),
            md5: createHash('md5').update(bytes).digest('hex'),
          },
        },
      })
    } else {
      return {
        success: false,
        dryRun: false,
        channel: 'webhook',
        source: 'wecom',
        target: opts.targetLabel,
        displayName: opts.targetLabel,
        delivery: 'not_delivered',
        deliverySemantics: 'not_delivered',
        retry: 'safe',
        dbVerified: false,
        itemCount: expandedItems.length,
        dedupeKey: opts.dedupeKey,
        ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
        ...(opts.confirmDigest ? { confirmDigest: opts.confirmDigest } : {}),
        code: 'WEBHOOK_VALIDATION_FAILED',
        webhookAlias: opts.webhookAlias,
        error: '企微群机器人 Webhook 仅支持 text / markdown / image（PNG/JPEG ≤2MB），传普通文件请用 desktop 通道',
      }
    }
  }

  const itemResults: SendItemResult[] = prepared.map((p, idx) => ({
    index: idx,
    type: p.item.type,
    label: itemLabel(p.item),
    ...(p.sha256 ? { sha256: p.sha256 } : {}),
    status: 'not_attempted',
  }))

  let sentCount = 0
  for (let idx = 0; idx < prepared.length; idx++) {
    const r = await postPayload(prepared[idx].body)
    if (!r.ok) {
      const uncertain = Boolean(r.ambiguous || sentCount > 0)
      itemResults[idx] = {
        ...itemResults[idx],
        status: r.ambiguous ? 'pending_verify' : 'failed',
        detail: r.errmsg || 'unknown',
      }
      return {
        success: false,
        dryRun: false,
        channel: 'webhook',
        source: 'wecom',
        target: opts.targetLabel,
        displayName: opts.targetLabel,
        delivery: uncertain ? 'unknown' : 'not_delivered',
        deliverySemantics: uncertain ? 'webhook_api_accepted' : 'not_delivered',
        retry: uncertain ? 'unsafe' : 'safe',
        dbVerified: false,
        itemCount: prepared.length,
        dedupeKey: opts.dedupeKey,
        ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
        ...(opts.confirmDigest ? { confirmDigest: opts.confirmDigest } : {}),
        itemResults,
        code: r.ambiguous ? 'WEBHOOK_AMBIGUOUS_RESPONSE' : 'WEBHOOK_API_ERROR',
        webhookAlias: opts.webhookAlias,
        error: `Webhook 推送失败 (${r.errcode ?? 'ERR'}): ${r.errmsg || 'unknown'}`,
      }
    }
    itemResults[idx] = { ...itemResults[idx], status: 'verified' }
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
    deliverySemantics: 'webhook_api_accepted',
    retry: 'not_needed',
    dbVerified: false,
    itemCount: prepared.length,
    dedupeKey: opts.dedupeKey,
    ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
    ...(opts.confirmDigest ? { confirmDigest: opts.confirmDigest } : {}),
    itemResults,
    webhookAlias: opts.webhookAlias,
    detail: `已通过企微 Webhook 推送 ${sentCount} 条 (${maskWebhookUrl(opts.webhookUrl)})`,
  }
}

function dbMsgKey(m: { localId: number; serverId?: string; createTime: number }): string {
  return `${m.localId}|${m.serverId || ''}|${m.createTime}`
}

export async function captureDbWatermark(
  provider: ChatDataProvider,
  talker: string,
  source: 'wechat' | 'wecom',
): Promise<DbReadbackWatermark | undefined> {
  const capturedAtSec = Math.floor(Date.now() / 1000)
  try {
    if (source === 'wecom') wecomService.clearCache()
    const recent = await provider.getMessagesInRange(talker, 30, Math.max(0, capturedAtSec - 60), undefined)
    let maxLocalId = 0
    let maxSelfCreateTime = 0
    const knownSelfKeys: string[] = []
    for (const m of recent) {
      if (m.localId > maxLocalId) maxLocalId = m.localId
      if (m.isSend === 1) {
        if (m.createTime > maxSelfCreateTime) maxSelfCreateTime = m.createTime
        knownSelfKeys.push(dbMsgKey(m))
      }
    }
    return { capturedAtSec, maxLocalId, maxSelfCreateTime, knownSelfKeys: knownSelfKeys.slice(-50) }
  } catch {
    return undefined
  }
}

function matchesTextProbe(text: string, msgText: string): boolean {
  const needle = compactText(text)
  const hay = compactText(msgText)
  if (!needle || !hay) return false
  if (needle.length <= 32) {
    return hay === needle || hay.includes(needle)
  }
  const head = needle.slice(0, 24)
  if (!hay.includes(head)) return false
  if (hay.length >= needle.length - 4) {
    const tail = needle.slice(-12)
    return hay.includes(tail)
  }
  return true
}

/** Expected text in local chat DB after sending a text item with optional `@` mentions. */
export function expectedTextForItem(it: SendItem): string {
  return `${(it.mentions || []).map((m) => `@${m} `).join('')}${it.text || ''}`
}

export function matchesTextItem(it: SendItem, msgText: string, source: 'wechat' | 'wecom'): boolean {
  const plain = (v: string) => v.replace(/[\u2005\u00a0]/g, ' ')
  const count = it.mentions?.length ?? 0
  if (count === 0) {
    const want = it.text || ''
    return want.startsWith('@') ? matchesTextProbe(plain(want), plain(msgText)) : matchesTextProbe(want, msgText)
  }
  const got = plain(msgText)
  const body = plain(it.text || '')
  if (matchesTextProbe(plain(expectedTextForItem(it)), got)) return true
  // WeCom records exact member names; WeChat writes nickname instead of remark, so verify mention count + exact body.
  if (source !== 'wechat') return false
  const head = new RegExp(`^(?:@[^@\\n]{1,64}? ){${count}}`)
  const at = got.lastIndexOf(body.trimEnd())
  return at > 0 && head.test(got) && new RegExp(`${head.source}$`).test(got.slice(0, at)) && matchesTextProbe(body, got.slice(at))
}

export function isRecalledDbMessage(m: Message, source: 'wechat' | 'wecom'): boolean {
  if (source === 'wecom' && m.localType === 2063) return true
  const text = String(m.parsedContent || m.content || '').trim()
  if (source === 'wecom' && text === '消息已撤回') return true
  if (source === 'wechat' && m.localType === 10000 && /撤回了一条消息/.test(text)) return true
  return false
}

export function isImageDbMessage(m: Message, source: 'wechat' | 'wecom'): boolean {
  if (source === 'wecom') {
    return (
      m.mediaType === '图片' ||
      m.localType === 14 ||
      m.localType === 29 ||
      m.localType === 4 ||
      m.mediaType === 'image' ||
      m.mediaType === 'sticker' ||
      Boolean(m.imageFileName)
    )
  }
  return (
    m.localType === 3 ||
    m.localType === 47 ||
    m.mediaType === 'image' ||
    m.mediaType === 'sticker' ||
    m.mediaType === '图片' ||
    Boolean(m.imageFileName)
  )
}

/** Stickers cannot prove a static image delivery; animated GIFs may be stored as stickers. */
export function matchesImageItem(it: SendItem, m: Message, source: 'wechat' | 'wecom'): boolean {
  if (!isImageDbMessage(m, source)) return false
  const sticker = m.mediaType === 'sticker' || (source === 'wechat' && m.localType === 47)
  return !sticker || it.type === 'sticker' || /\.gif$/i.test(it.path || it.fileName || '')
}

export function isFileDbMessage(m: Message, source: 'wechat' | 'wecom'): boolean {
  if (source === 'wecom') {
    return (
      m.mediaType === '文件' ||
      m.localType === 15 ||
      m.localType === 20 ||
      m.mediaType === 'file'
    )
  }
  if (m.mediaType === 'file' || m.mediaType === '文件') return true
  if (m.localType > 0xffffffff) {
    const lowType = m.localType % 0x100000000
    const subType = Math.floor(m.localType / 0x100000000)
    // WeChat NT 4.x packed AppMsg: ONLY subType=6 is a genuine file attachment (reject 57=quote, 5=link, 19=forward, 33=miniprogram).
    return lowType === 49 && subType === 6
  }
  return m.localType === 49 && Boolean(m.mediaFileName || m.appTitle)
}

export function matchesFileDbMessage(
  expectedPathOrName: string,
  m: Message,
  source: 'wechat' | 'wecom',
  approvedSize?: number,
): boolean {
  const expectedName = basename(String(expectedPathOrName || '').trim()).toLowerCase()
  if (!expectedName) return false
  if (!isFileDbMessage(m, source)) return false
  const size = (m as { mediaSize?: number }).mediaSize
  if (typeof size === 'number' && size > 0) {
    // Only compare against recorded approvedSize or an explicit absolute path (never probe CWD for bare filename).
    let localSize = approvedSize
    if (localSize === undefined && isAbsolute(expectedPathOrName)) {
      try {
        const st = statSync(expectedPathOrName)
        if (st.isFile()) localSize = st.size
      } catch {
        // missing local file -> cannot verify size mismatch
      }
    }
    if (localSize !== undefined && localSize !== size) return false
  }
  const candidates: string[] = []
  if (m.mediaFileName) candidates.push(String(m.mediaFileName))
  const extraNames = (m as any).mediaFileNames
  if (Array.isArray(extraNames)) {
    for (const n of extraNames) {
      if (typeof n === 'string' && n.trim()) candidates.push(n)
    }
  }
  if (m.appTitle) candidates.push(String(m.appTitle))
  // Only trust [文件: ...] / [文件] ... syntax when message type is already confirmed as a genuine file message.
  const isConfirmedFileType =
    source === 'wecom' ||
    m.mediaType === 'file' ||
    m.mediaType === '文件' ||
    (m.localType > 0xffffffff && m.localType % 0x100000000 === 49 && Math.floor(m.localType / 0x100000000) === 6)
  if (isConfirmedFileType) {
    const parsed = String(m.parsedContent || '').trim()
    // WeCom formats "[文件: name]", WeChat formats "[文件] name"
    const shown = /^\[文件[:：]\s*(.+?)\]$/.exec(parsed)?.[1] || /^\[文件\]\s+(.+)$/.exec(parsed)?.[1]
    if (shown) candidates.push(shown.trim())
  }
  return candidates.some((c) => {
    const clean = c.trim().toLowerCase()
    if (!clean) return false
    return clean === expectedName || basename(clean) === expectedName
  })
}

export function messagesClaimedByOthers(
  entries: SendLedgerEntry[],
  source: 'wechat' | 'wecom',
  target: string,
  excludeAttemptId?: string,
): string[] {
  const claimed = new Set<string>()
  for (const e of entries) {
    if (e.source !== source || e.target !== target) continue
    if (excludeAttemptId && e.attemptId === excludeAttemptId) continue
    if (!Array.isArray(e.itemResults)) continue
    for (const it of e.itemResults) {
      if (it.messageId && it.status === 'verified') claimed.add(it.messageId)
    }
  }
  return [...claimed]
}

function buildReconcileProbeItems(entry: SendLedgerEntry): SendItem[] {
  if (Array.isArray(entry.itemResults) && entry.itemResults.length > 0) {
    let textIdx = 0
    const texts = entry.textProbes || []
    return entry.itemResults.map((r) => {
      if (r.type === 'text') {
        const t = texts[textIdx++] ?? r.label
        return {
          type: 'text' as const,
          text: t,
          ...(r.mentions?.length ? { mentions: r.mentions } : {}),
        }
      }
      return {
        type: r.type,
        ...(r.fileName ? { path: r.fileName, fileName: r.fileName } : {}),
        ...(typeof r.sizeBytes === 'number' || r.sha256
          ? { approvedFile: { ...(r.sha256 ? { sha256: r.sha256 } : {}), ...(typeof r.sizeBytes === 'number' ? { sizeBytes: r.sizeBytes } : {}) } }
          : {}),
      }
    })
  }
  const probeItems: SendItem[] = (entry.textProbes || []).map((t) => ({ type: 'text' as const, text: t }))
  return probeItems.length > 0 ? probeItems : Array.from({ length: entry.itemCount }, () => ({ type: 'file' as const }))
}

/**
 * Pure draft preservation helper: when an attempt was withdrawn or recalled, never overwrite the original draft.
 */
export function resolveDraftUpdateAfterAttempt<T extends Record<string, any>>(
  originalDraft: T,
  outcome: { withdrawn?: boolean; recalled?: boolean; patch: Partial<T> },
): { draft: T; preservedOriginal: boolean } {
  if (outcome.withdrawn || outcome.recalled) {
    return { draft: originalDraft, preservedOriginal: true }
  }
  return { draft: { ...originalDraft, ...outcome.patch }, preservedOriginal: false }
}

/**
 * Match a requested `@` mention against a group member list (remark / nickname / group nickname).
 * Fails closed (`not_found` or `ambiguous`) instead of guessing when multiple members share a name.
 */
export function resolveGroupMentionLabels(
  members: Array<{ names: string[] }>,
  mention: string,
): { ok: true; labels: string[] } | { ok: false; code: 'MENTION_NOT_FOUND' | 'MENTION_AMBIGUOUS' } {
  const norm = (s: string) => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  const want = norm(mention)
  if (!want) return { ok: false, code: 'MENTION_NOT_FOUND' }
  const hits = members.filter((m) => Array.isArray(m.names) && m.names.some((n) => norm(n) === want))
  if (hits.length === 0) return { ok: false, code: 'MENTION_NOT_FOUND' }
  if (hits.length > 1) return { ok: false, code: 'MENTION_AMBIGUOUS' }
  const labels = [...new Set(hits[0].names.map((n) => String(n || '').trim()).filter(Boolean))]
  return labels.length > 0 ? { ok: true, labels } : { ok: false, code: 'MENTION_NOT_FOUND' }
}

export async function verifyDeliveryInLocalDb(opts: {
  source: 'wechat' | 'wecom'
  talker: string
  provider: ChatDataProvider
  items: SendItem[]
  preSendSec: number
  watermark?: DbReadbackWatermark
  waitMs?: number
  excludeMessageIds?: string[]
  ignoreImages?: boolean
}): Promise<{
  matched: boolean
  matchedCount: number
  expectedCount: number
  itemStatuses: SendItemStatus[]
  matchedMessageIds: string[]
  detail: string
}> {
  const initialWait = Math.max(0, Math.min(10_000, opts.waitMs ?? 1200))
  const delays = initialWait > 0 ? [initialWait, 1000, 1500] : [0]
  const expectedCount = opts.items.length
  const wm = opts.watermark
  const knownKeys = new Set(wm?.knownSelfKeys || [])
  const excludedIds = new Set(opts.excludeMessageIds || [])
  const rangeStart = Math.max(0, (wm?.capturedAtSec ?? opts.preSendSec) - 5)

  let lastMatchedCount = 0
  let lastStatuses: SendItemStatus[] = opts.items.map(() => 'executed_unverified')
  let lastMsgIds: string[] = opts.items.map(() => '')
  let lastDetail = '本地库暂未同步到己方新消息（可能客户端落盘延迟）'

  for (const delay of delays) {
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay))
    }
    if (opts.source === 'wecom') {
      wecomService.clearCache()
    }
    try {
      const msgs = await opts.provider.getMessagesInRange(opts.talker, 40, rangeStart, undefined)
      const selfMsgs = msgs.filter((m) => {
        if (m.isSend !== 1) return false
        if (isRecalledDbMessage(m, opts.source)) return false
        const msgId = m.serverId || String(m.localId)
        if (excludedIds.has(msgId)) return false
        if (wm) {
          if (knownKeys.has(dbMsgKey(m))) return false
          if (wm.maxLocalId > 0) {
            return m.localId > wm.maxLocalId || m.createTime > wm.maxSelfCreateTime
          }
          return m.createTime >= wm.capturedAtSec - 2
        }
        return m.createTime >= opts.preSendSec - 5
      })
      if (selfMsgs.length === 0) {
        lastDetail = '本地库暂未同步到己方新消息（可能客户端落盘延迟）'
        continue
      }

      const consumed = new Set<number>()
      const statuses: SendItemStatus[] = opts.items.map(() => 'executed_unverified')
      const msgIds: string[] = opts.items.map(() => '')
      let matchedCount = 0

      // Pass 1: strict text/mention & file-name+size matches (1-to-1 consumption prevents double counting)
      for (let i = 0; i < opts.items.length; i++) {
        const it = opts.items[i]
        if (it.type === 'text' && it.text) {
          const hitIdx = selfMsgs.findIndex(
            (m, mi) => !consumed.has(mi) && matchesTextItem(it, m.parsedContent || m.content || '', opts.source),
          )
          if (hitIdx >= 0) {
            consumed.add(hitIdx)
            statuses[i] = 'verified'
            msgIds[i] = selfMsgs[hitIdx].serverId || String(selfMsgs[hitIdx].localId)
            matchedCount += 1
          }
        } else if (it.type === 'file' && (it.path || it.fileName)) {
          const hitIdx = selfMsgs.findIndex(
            (m, mi) =>
              !consumed.has(mi) &&
              matchesFileDbMessage(it.path || it.fileName || '', m, opts.source, it.approvedFile?.sizeBytes),
          )
          if (hitIdx >= 0) {
            consumed.add(hitIdx)
            statuses[i] = 'verified'
            msgIds[i] = selfMsgs[hitIdx].serverId || String(selfMsgs[hitIdx].localId)
            matchedCount += 1
          }
        }
      }

      // Pass 2: strict image/sticker type match only (1-to-1). No arbitrary-message fallback.
      // If more new self images arrived than expected (concurrent send) or ignoreImages is set, never auto-verify images.
      const wantImages = opts.items.filter((it) => it.type === 'image' || it.type === 'sticker').length
      const newImages = selfMsgs.filter((m, mi) => !consumed.has(mi) && isImageDbMessage(m, opts.source)).length
      for (let i = 0; i < opts.items.length; i++) {
        if (statuses[i] === 'verified' || newImages > wantImages || opts.ignoreImages) continue
        const it = opts.items[i]
        if (it.type === 'image' || it.type === 'sticker') {
          const hitIdx = selfMsgs.findIndex((m, mi) => !consumed.has(mi) && matchesImageItem(it, m, opts.source))
          if (hitIdx >= 0) {
            consumed.add(hitIdx)
            statuses[i] = 'verified'
            msgIds[i] = selfMsgs[hitIdx].serverId || String(selfMsgs[hitIdx].localId)
            matchedCount += 1
          }
        }
      }

      lastMatchedCount = matchedCount
      lastStatuses = statuses
      lastMsgIds = msgIds
      if (matchedCount === expectedCount) {
        return {
          matched: true,
          matchedCount,
          expectedCount,
          itemStatuses: statuses,
          matchedMessageIds: msgIds,
          detail: expectedCount === 1
            ? '已从本地聊天数据库回读确认己方消息落库'
            : `已从本地聊天数据库逐条回读确认全部 ${matchedCount}/${expectedCount} 条己方消息落库`,
        }
      }
      lastDetail = matchedCount > 0
        ? `本地库仅回读命中 ${matchedCount}/${expectedCount} 条己方新消息（未全部确认，禁止自动重发）`
        : '已提交发送，但本地库暂未匹配到本次新增消息'
    } catch (e: any) {
      lastDetail = `回读检查异常: ${maskSecrets(String(e?.message || e)).slice(0, 120)}`
    }
  }
  return {
    matched: false,
    matchedCount: lastMatchedCount,
    expectedCount,
    itemStatuses: lastStatuses,
    matchedMessageIds: lastMsgIds,
    detail: lastDetail,
  }
}

export async function sendViaDesktopBridge(opts: {
  source: 'wechat' | 'wecom'
  talker: string
  displayName: string
  provider: ChatDataProvider
  items: SendItem[]
  dedupeKey: string
  attemptId?: string
  confirmDigest?: string
  watermark?: DbReadbackWatermark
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

  const bridgeOk = execResult.code === 0 && parsed?.ok === true
  if (!bridgeOk) {
    const extracted = extractBridgeError(parsed, execResult.stderr, execResult.code)
    const bridgeCode = typeof parsed?.code === 'string' && parsed.code
      ? parsed.code
      : (typeof parsed?.error?.code === 'string' && parsed.error.code ? parsed.error.code : undefined)
    return {
      success: false,
      dryRun: false,
      channel: 'desktop',
      source: opts.source,
      target: opts.talker,
      displayName: opts.displayName,
      delivery: extracted.delivery,
      deliverySemantics: extracted.delivery === 'not_delivered' ? 'not_delivered' : 'desktop_ui_submitted',
      retry: extracted.retry,
      dbVerified: false,
      itemCount: opts.items.length,
      dedupeKey: opts.dedupeKey,
      ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
      ...(opts.confirmDigest ? { confirmDigest: opts.confirmDigest } : {}),
      ...(bridgeCode ? { code: bridgeCode } : {}),
      bridgeDir: opts.bridge.dir,
      error: extracted.message,
    }
  }

  let dbVerified = false
  let delivery: SendDeliveryState = 'executed_unverified'
  let deliverySemantics: SendDeliverySemantics = 'desktop_ui_submitted'
  let retry: SendRetrySafety = 'unsafe'
  let detail = '桌面桥接已提交发送'
  let itemResults: SendItemResult[] = opts.items.map((it, i) => ({
    index: i,
    type: it.type,
    label: itemLabel(it),
    status: 'executed_unverified',
  }))

  if (opts.verifyDb !== false) {
    const check = await verifyDeliveryInLocalDb({
      source: opts.source,
      talker: opts.talker,
      provider: opts.provider,
      items: opts.items,
      preSendSec,
      watermark: opts.watermark,
      waitMs: opts.verifyWaitMs,
    })
    dbVerified = check.matched
    detail = check.detail
    itemResults = itemResults.map((r, i) => ({
      ...r,
      status: check.itemStatuses[i] || r.status,
      ...(check.matchedMessageIds[i] ? { messageId: check.matchedMessageIds[i] } : {}),
    }))
    if (check.matched) {
      delivery = 'verified'
      deliverySemantics = 'local_db_verified'
      retry = 'not_needed'
    }
  } else {
    delivery = parsed?.disposition?.delivery === 'verified' ? 'verified' : 'executed_unverified'
    deliverySemantics = delivery === 'verified' ? 'local_db_verified' : 'desktop_ui_submitted'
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
    deliverySemantics,
    retry,
    dbVerified,
    itemCount: opts.items.length,
    dedupeKey: opts.dedupeKey,
    ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
    ...(opts.confirmDigest ? { confirmDigest: opts.confirmDigest } : {}),
    itemResults,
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
  pacing?: DesktopPacingMode
  saveAfterShot?: string
  allowGitRepo?: boolean
  humanGuardMs?: number
  restoreCursor?: boolean
  restoreFocus?: boolean
  fallbackSearchQuery?: string
  timeoutMs?: number
  lockWaitMs?: number
  bypassRateLimit?: boolean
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

  if (!opts.bypassRateLimit) {
    const risk = checkRiskCooldown(opts.source)
    if (risk.active) {
      return {
        success: false,
        dryRun: false,
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        error: `[RISK_COOLDOWN_ACTIVE] 当前处于风控冷却熔断期（剩余 ${risk.remainingSec}s，原因: ${risk.reason}）`,
      }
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

  const lock = await acquireDesktopLock({
    source: opts.source,
    action: 'open',
    waitMs: opts.lockWaitMs,
  })
  if (!lock.acquired) {
    return {
      success: false,
      dryRun: false,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      error: `[${lock.code}] ${lock.message}`,
    }
  }

  try {
    if (engine.mode === 'builtin-win32') {
      const res = await nativeOpenOrSendChat({
        source: opts.source,
        sessionName: opts.displayName,
        navigateOnly: true,
        navigationMode: opts.navigationMode,
        pacing: opts.pacing,
        humanGuardMs: opts.humanGuardMs,
        restoreCursor: opts.restoreCursor,
        restoreFocus: opts.restoreFocus,
        fallbackSearchQuery: opts.fallbackSearchQuery,
        saveAfterShot: safeShot,
      })
      if (!res.ok) {
        if (res.code === 'RISK_CONTROL_DETECTED') {
          recordRiskCooldown(opts.source, res.message || 'risk control detected during navigation')
        } else if (
          res.code === 'CHAT_TARGET_UNVERIFIED' ||
          res.code === 'DESKTOP_FOCUS_FAILED' ||
          res.code === 'WINDOW_NOT_FOUND'
        ) {
          recordDesktopFailureStreak(opts.source, res.code)
        }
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
      resetDesktopFailureStreak(opts.source)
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
  } finally {
    lock.release()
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
  stageOnly?: boolean
  bridgeDir?: string
  desktopBackend?: DesktopBackendMode
  navigationMode?: 'auto' | 'keyboard_first'
  pacing?: DesktopPacingMode
  bypassRateLimit?: boolean
  rateLimit?: { perMinute?: number; perHour?: number; perDay?: number }
  minIntervalSec?: number
  humanGuardMs?: number
  restoreCursor?: boolean
  restoreFocus?: boolean
  fallbackSearchQuery?: string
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
  lockWaitMs?: number
  confirmDigest?: string
  policyPath?: string
  officialChannelHint?: string
}): Promise<SendReport> {
  const { items: validItems, inspectedFiles } = validateAndInspectSendItems(opts.items, opts.channel)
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
  const confirmDigest = computeConfirmDigest({
    channel: opts.channel,
    source: opts.source,
    target: opts.target,
    displayName: opts.displayName,
    items: validItems,
    inspectedFiles,
    markdown: opts.markdown,
    autoChunk: opts.autoChunk,
    mentionedList: opts.mentionedList,
    stageOnly: opts.stageOnly,
  })
  const mandatoryTargetPolicy = checkMandatoryConfirmPolicy({
    target: opts.target,
    displayName: opts.displayName,
    policyPath: opts.policyPath,
  })
  const sensitivePolicy = checkSensitiveContentPolicy({
    target: opts.target,
    displayName: opts.displayName,
    texts: validItems.filter((it) => it.type === 'text' && it.text).map((it) => it.text!),
    fileNames: validItems.filter((it) => it.type !== 'text').map((it) => it.fileName || basename(it.path || '')),
    mentions: validItems.flatMap((it) => it.mentions || []),
    policyPath: opts.policyPath,
  })
  const mandatoryPolicy = mandatoryTargetPolicy.required ? mandatoryTargetPolicy : sensitivePolicy
  const engine = opts.channel === 'desktop'
    ? resolveDesktopEngine(opts.bridgeDir, opts.desktopBackend || 'auto')
    : null
  const pacing: DesktopPacingMode =
    opts.pacing === 'fast' || opts.pacing === 'human' || opts.pacing === 'direct'
      ? opts.pacing
      : defaultPacingForSource(opts.source)
  const officialHint = opts.channel === 'desktop' && opts.source === 'wecom'
    ? (opts.officialChannelHint ?? buildWecomDesktopHint())
    : opts.officialChannelHint

  if (!opts.execute) {
    const dup = opts.allowDuplicate || opts.stageOnly
      ? { duplicate: false as const }
      : checkDuplicateSend(dedupeKey, opts.cooldownSec ?? 600)
    const rateStatus = opts.channel === 'desktop'
      ? checkDesktopRateLimit(opts.source, { ...opts.rateLimit, addItems: validItems.length })
      : undefined
    const riskStatus = opts.channel === 'desktop'
      ? checkRiskCooldown(opts.source)
      : undefined
    const rateWindow = rateStatus
      ? {
          minuteCount: rateStatus.minuteCount,
          minuteMax: rateStatus.minuteMax,
          hourCount: rateStatus.hourCount,
          hourMax: rateStatus.hourMax,
          dayCount: rateStatus.dayCount,
          dayMax: rateStatus.dayMax,
        }
      : undefined
    const readyNote = opts.channel === 'webhook'
      ? `Webhook 就绪 (${maskWebhookUrl(opts.webhookUrl || '')})`
      : engine!.detail
    const extraNotes: string[] = []
    if (dup.duplicate) {
      extraNotes.push(
        dup.reason === 'unresolved'
          ? `警告: 存在未决发送 (${dup.attemptId || dup.lastDelivery})，需先对账`
          : (dup.reason === 'inflight' ? '警告: 存在进行中的同内容发送' : '注意: 10分钟内已发过相同内容'),
      )
    }
    if (mandatoryPolicy.required) {
      extraNotes.push(`必审目标: ${mandatoryPolicy.reason} (执行时需加 --confirm-digest ${confirmDigest.slice(0, 12)})`)
    }
    if (rateWindow) extraNotes.push(`速率 ${rateWindow.minuteCount}/${rateWindow.minuteMax}(分) ${rateWindow.hourCount}/${rateWindow.hourMax}(时) ${rateWindow.dayCount}/${rateWindow.dayMax}(日)`)
    if (riskStatus?.active) extraNotes.push(`警告: 当前处于风控冷却中（余 ${riskStatus.remainingSec}s: ${riskStatus.reason}）`)
    if (opts.channel === 'desktop') extraNotes.push(`pacing=${pacing}`)
    if (opts.stageOnly) extraNotes.push('stage-only=true（仅填入草稿不发送）')
    if (officialHint) extraNotes.push(officialHint)
    const suffix = extraNotes.length > 0 ? ` | ${extraNotes.join(' | ')}` : ''
    return {
      success: true,
      dryRun: true,
      channel: opts.channel,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      delivery: 'dry_run',
      deliverySemantics: 'dry_run',
      retry: 'not_needed',
      dbVerified: false,
      itemCount: validItems.length,
      dedupeKey,
      confirmDigest,
      ...(mandatoryPolicy.required ? { mandatoryConfirm: true, mandatoryConfirmReason: mandatoryPolicy.reason } : {}),
      ...(opts.stageOnly ? { staged: true } : {}),
      ...(engine?.bridge?.dir ? { bridgeDir: engine.bridge.dir } : (engine?.mode === 'builtin-win32' ? { bridgeDir: 'builtin-win32' } : {})),
      ...(safeShot ? { afterShot: safeShot } : {}),
      ...(opts.webhookAlias ? { webhookAlias: opts.webhookAlias } : {}),
      ...(opts.channel === 'desktop' ? { pacing, rateWindow } : {}),
      ...(officialHint ? { officialChannelHint: officialHint } : {}),
      detail: `预检通过（未执行真实发送，加 --execute 才送达）| ${readyNote}${suffix}`,
    }
  }

  // Confirm-digest & mandatory-confirm policy enforcement
  const suppliedDigest = opts.confirmDigest?.trim().toLowerCase()
  if (mandatoryPolicy.required && !opts.stageOnly && !suppliedDigest) {
    return {
      success: false,
      dryRun: false,
      channel: opts.channel,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      delivery: 'not_delivered',
      deliverySemantics: 'not_delivered',
      retry: 'safe',
      dbVerified: false,
      itemCount: validItems.length,
      dedupeKey,
      confirmDigest,
      mandatoryConfirm: true,
      mandatoryConfirmReason: mandatoryPolicy.reason,
      code: 'MANDATORY_CONFIRM_REQUIRED',
      error: `命中本机必审策略（${mandatoryPolicy.reason}），请先 dry-run 复核再携带 --confirm-digest ${confirmDigest.slice(0, 12)} 执行`,
    }
  }
  if (suppliedDigest) {
    const validHex = /^[0-9a-f]{12,64}$/.test(suppliedDigest)
    if (!validHex || !confirmDigest.startsWith(suppliedDigest)) {
      return {
        success: false,
        dryRun: false,
        channel: opts.channel,
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        delivery: 'not_delivered',
        deliverySemantics: 'not_delivered',
        retry: 'safe',
        dbVerified: false,
        itemCount: validItems.length,
        dedupeKey,
        confirmDigest,
        code: 'CONFIRM_DIGEST_MISMATCH',
        error: `确认摘要不匹配（发送目标、正文或附件在预检后已发生变化），已拦截发送；请重新 dry-run 核对`,
      }
    }
  }

  const verifyAllAttachments = (): SendReport | null => {
    for (const [, insp] of inspectedFiles) {
      const check = verifyFileIntegrity(insp)
      if (!check.ok) {
        return {
          success: false,
          dryRun: false,
          channel: opts.channel,
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery: 'not_delivered',
          deliverySemantics: 'not_delivered',
          retry: 'safe',
          dbVerified: false,
          itemCount: validItems.length,
          dedupeKey,
          confirmDigest,
          code: 'FILE_TAMPERED_AFTER_PREVIEW',
          error: check.error || '附件文件在预检后发生变化，已中止发送',
        }
      }
    }
    return null
  }

  const buildDupBlockReport = (dup: ReturnType<typeof checkDuplicateSend>, rateWindow?: SendReport['rateWindow']): SendReport => {
    if (dup.reason === 'inflight') {
      return {
        success: false,
        dryRun: false,
        channel: opts.channel,
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        delivery: 'not_delivered',
        deliverySemantics: 'not_delivered',
        retry: 'unsafe',
        dbVerified: false,
        itemCount: validItems.length,
        dedupeKey,
        confirmDigest,
        unresolvedAttemptId: dup.attemptId,
        code: 'INFLIGHT_SEND_ACTIVE',
        ...(opts.channel === 'desktop' ? { pacing, rateWindow } : {}),
        error: `同一内容正在发送中 (attempt=${dup.attemptId || '?'}, key=${dedupeKey})，禁止并发重发`,
      }
    }
    if (dup.reason === 'unresolved') {
      return {
        success: false,
        dryRun: false,
        channel: opts.channel,
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        delivery: 'not_delivered',
        deliverySemantics: 'not_delivered',
        retry: 'unsafe',
        dbVerified: false,
        itemCount: validItems.length,
        dedupeKey,
        confirmDigest,
        unresolvedAttemptId: dup.attemptId,
        code: 'UNRESOLVED_SEND_BLOCKED',
        ...(opts.channel === 'desktop' ? { pacing, rateWindow } : {}),
        error: `命中未决发送永久防重门禁 (attempt=${dup.attemptId || '?'}, lastDelivery=${dup.lastDelivery})；请先运行 wx send-reconcile ${dup.attemptId || '<id>'} 核销（或人工确认后加 --allow-duplicate）`,
      }
    }
    return {
      success: false,
      dryRun: false,
      channel: opts.channel,
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      delivery: 'not_delivered',
      deliverySemantics: 'not_delivered',
      retry: 'not_needed',
      dbVerified: false,
      itemCount: validItems.length,
      dedupeKey,
      confirmDigest,
      code: 'DUPLICATE_SEND_BLOCKED',
      ...(opts.channel === 'desktop' ? { pacing, rateWindow } : {}),
      error: `命中 10 分钟幂等防重门禁 (key=${dedupeKey}, lastDelivery=${dup.lastDelivery})；若确需重发请加 --allow-duplicate`,
    }
  }

  const textProbes = validItems.filter((it) => it.type === 'text' && it.text).map((it) => it.text!)
  const attemptId = makeAttemptId()

  if (opts.channel === 'webhook') {
    if (!opts.webhookUrl) {
      throw new Error('缺少 Webhook URL')
    }
    // Phase A: lock ledger -> reconcile -> duplicate check -> reserve `sending`
    const preLock = await acquireStateLock(sendLedgerLockPath(), { waitMs: 8000, staleMs: 30_000 })
    try {
      const rec = reconcileInterruptedSends()
      if (rec.unreadable) {
        return {
          success: false,
          dryRun: false,
          channel: 'webhook',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery: 'not_delivered',
          deliverySemantics: 'not_delivered',
          retry: 'unsafe',
          dbVerified: false,
          itemCount: validItems.length,
          dedupeKey,
          confirmDigest,
          code: 'LEDGER_UNREADABLE',
          error: '发送台账无法读取，已拦截发送以免重复投递，请先核查损坏台账备份',
        }
      }
      const dup = opts.allowDuplicate
        ? { duplicate: false as const }
        : checkDuplicateSend(dedupeKey, opts.cooldownSec ?? 600)
      if (dup.duplicate) {
        return buildDupBlockReport(dup)
      }
      const tamperErr = verifyAllAttachments()
      if (tamperErr) return tamperErr
      upsertSendLedgerEntry({
        ts: Math.floor(Date.now() / 1000),
        attemptId,
        dedupeKey,
        confirmDigest,
        channel: 'webhook',
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        itemCount: validItems.length,
        delivery: 'sending',
        retry: 'unsafe',
        ownerPid: process.pid,
        ownerStartedAtMs: getProcessStartApproxMs(),
      })
    } finally {
      preLock.release()
    }

    let report: SendReport
    try {
      report = await sendViaWecomWebhook({
        webhookUrl: opts.webhookUrl,
        webhookAlias: opts.webhookAlias,
        items: validItems,
        markdown: opts.markdown,
        autoChunk: opts.autoChunk,
        mentionedList: opts.mentionedList,
        targetLabel: opts.displayName,
        dedupeKey,
        attemptId,
        confirmDigest,
      })
    } catch (err: any) {
      report = {
        success: false,
        dryRun: false,
        channel: 'webhook',
        source: 'wecom',
        target: opts.displayName,
        displayName: opts.displayName,
        delivery: 'unknown',
        deliverySemantics: 'webhook_api_accepted',
        retry: 'unsafe',
        dbVerified: false,
        itemCount: validItems.length,
        dedupeKey,
        attemptId,
        confirmDigest,
        code: 'WEBHOOK_AMBIGUOUS_RESPONSE',
        error: maskWebhookUrl(String(err?.message || err)),
      }
    }

    // Phase B: lock ledger -> finalize entry atomically
    const postLock = await acquireStateLock(sendLedgerLockPath(), { waitMs: 8000, staleMs: 30_000 })
    try {
      upsertSendLedgerEntry({
        ts: Math.floor(Date.now() / 1000),
        attemptId,
        dedupeKey,
        confirmDigest,
        channel: report.channel,
        source: report.source,
        target: opts.target,
        displayName: report.displayName,
        itemCount: report.itemCount,
        delivery: report.delivery,
        deliverySemantics: report.deliverySemantics,
        retry: report.retry,
        itemResults: report.itemResults,
        detail: report.detail || report.error,
      })
    } finally {
      postLock.release()
    }
    return report
  }

  // Desktop channel
  if (!engine || !engine.available || engine.mode === 'none') {
    return {
      success: false,
      dryRun: false,
      channel: 'desktop',
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      delivery: 'not_delivered',
      deliverySemantics: 'not_delivered',
      retry: 'safe',
      dbVerified: false,
      itemCount: validItems.length,
      dedupeKey,
      confirmDigest,
      error: engine?.detail || '未找到可用桌面发送引擎，请检查 --bridge-dir 或改用企微 --via webhook',
    }
  }
  if (!opts.provider && !opts.stageOnly) {
    throw new Error('desktop 发送通道需要可用的本地数据源 Provider 以便做回读校验')
  }

  const estimatedBatchTimeoutMs = Math.max(60_000, 20_000 + validItems.length * 6_000)
  const lock = await acquireDesktopLock({
    source: opts.source,
    action: 'send',
    waitMs: opts.lockWaitMs,
    staleMs: Math.max(DEFAULT_LOCK_STALE_MS, estimatedBatchTimeoutMs + 30_000),
  })
  if (!lock.acquired) {
    return {
      success: false,
      dryRun: false,
      channel: 'desktop',
      source: opts.source,
      target: opts.target,
      displayName: opts.displayName,
      delivery: 'not_delivered',
      deliverySemantics: 'not_delivered',
      retry: 'safe',
      dbVerified: false,
      itemCount: validItems.length,
      dedupeKey,
      confirmDigest,
      code: lock.code,
      pacing,
      ...(officialHint ? { officialChannelHint: officialHint } : {}),
      error: lock.message,
    }
  }

  let reserved = false
  let report: SendReport | null = null
  try {
    // All mutable state checks MUST execute inside the cross-process desktop lock (eliminates TOCTOU).
    const rec = reconcileInterruptedSends()
    if (rec.unreadable) {
      return {
        success: false,
        dryRun: false,
        channel: 'desktop',
        source: opts.source,
        target: opts.target,
        displayName: opts.displayName,
        delivery: 'not_delivered',
        deliverySemantics: 'not_delivered',
        retry: 'unsafe',
        dbVerified: false,
        itemCount: validItems.length,
        dedupeKey,
        confirmDigest,
        code: 'LEDGER_UNREADABLE',
        pacing,
        ...(officialHint ? { officialChannelHint: officialHint } : {}),
        error: '发送台账无法读取，已拦截发送以免重复投递，请先核查损坏台账备份',
      }
    }
    const rateStatus = checkDesktopRateLimit(opts.source, { ...opts.rateLimit, addItems: validItems.length })
    const riskStatus = checkRiskCooldown(opts.source)
    const rateWindow = {
      minuteCount: rateStatus.minuteCount,
      minuteMax: rateStatus.minuteMax,
      hourCount: rateStatus.hourCount,
      hourMax: rateStatus.hourMax,
      dayCount: rateStatus.dayCount,
      dayMax: rateStatus.dayMax,
    }

    if (!opts.bypassRateLimit) {
      if (riskStatus.active) {
        return {
          success: false,
          dryRun: false,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery: 'not_delivered',
          deliverySemantics: 'not_delivered',
          retry: 'unsafe',
          dbVerified: false,
          itemCount: validItems.length,
          dedupeKey,
          confirmDigest,
          code: 'RISK_COOLDOWN_ACTIVE',
          pacing,
          rateWindow,
          ...(officialHint ? { officialChannelHint: officialHint } : {}),
          error: `当前处于风控冷却熔断期（剩余 ${riskStatus.remainingSec}s，原因: ${riskStatus.reason}）；请先人工核查客户端状态后再恢复`,
        }
      }
      if (!opts.stageOnly && !rateStatus.allowed) {
        return {
          success: false,
          dryRun: false,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery: 'not_delivered',
          deliverySemantics: 'not_delivered',
          retry: 'safe',
          dbVerified: false,
          itemCount: validItems.length,
          dedupeKey,
          confirmDigest,
          code: 'DESKTOP_RATE_LIMITED',
          pacing,
          rateWindow,
          ...(officialHint ? { officialChannelHint: officialHint } : {}),
          error: rateStatus.reason || '触发桌面发送频控门禁，已暂停本次发送',
        }
      }
    }

    const dup = opts.allowDuplicate || opts.stageOnly
      ? { duplicate: false as const }
      : checkDuplicateSend(dedupeKey, opts.cooldownSec ?? 600)
    if (dup.duplicate) {
      return buildDupBlockReport(dup, rateWindow)
    }

    const tamperErr = verifyAllAttachments()
    if (tamperErr) return tamperErr

    // Smooth inter-send pacing avoids bursty desktop sequences without aborting the user's request.
    if (!opts.stageOnly && !opts.bypassRateLimit) {
      const spacingWaitMs = computeDesktopSpacingWaitMs(opts.source, { minIntervalSec: opts.minIntervalSec })
      if (spacingWaitMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(spacingWaitMs, 10_000)))
      }
    }

    const preSendSec = Math.floor(Date.now() / 1000)
    const watermark = !opts.stageOnly && opts.provider
      ? await captureDbWatermark(opts.provider, opts.target, opts.source)
      : undefined

    // Reserve `sending` entry atomically before touching the desktop UI.
    if (!opts.stageOnly) {
      try {
        upsertSendLedgerEntry({
          ts: preSendSec,
          attemptId,
          dedupeKey,
          confirmDigest,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          itemCount: validItems.length,
          delivery: 'sending',
          retry: 'unsafe',
          ownerPid: process.pid,
          ownerStartedAtMs: getProcessStartApproxMs(),
          watermark,
          textProbes,
        })
        reserved = true
      } catch {
        // non-fatal ledger reservation error
      }
    }

    if (engine.mode === 'builtin-win32') {
      const autoFallbackQuery = opts.fallbackSearchQuery ?? (
        opts.source === 'wechat' && /^[a-zA-Z][a-zA-Z0-9_-]{5,}$/.test(opts.target) && !/^wxid_/i.test(opts.target) && !opts.target.includes('@')
          ? opts.target
          : undefined
      )
      const nativeRes = await nativeOpenOrSendChat({
        source: opts.source,
        sessionName: opts.displayName,
        items: validItems,
        stageOnly: opts.stageOnly,
        navigationMode: opts.navigationMode,
        pacing,
        submitKey: opts.submitKey,
        humanGuardMs: opts.humanGuardMs,
        restoreCursor: opts.restoreCursor ?? (!opts.stageOnly),
        restoreFocus: opts.restoreFocus ?? (!opts.stageOnly),
        fallbackSearchQuery: autoFallbackQuery,
        saveAfterShot: safeShot,
      })
      if (!nativeRes.ok) {
        if (nativeRes.code === 'RISK_CONTROL_DETECTED') {
          recordRiskCooldown(opts.source, nativeRes.message || 'risk control detected during send')
        } else if (
          nativeRes.code === 'CHAT_TARGET_UNVERIFIED' ||
          nativeRes.code === 'DESKTOP_FOCUS_FAILED' ||
          nativeRes.code === 'WINDOW_NOT_FOUND'
        ) {
          recordDesktopFailureStreak(opts.source, nativeRes.code)
        }
        report = {
          success: false,
          dryRun: false,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery: nativeRes.delivery,
          deliverySemantics: nativeRes.delivery === 'not_delivered' ? 'not_delivered' : 'desktop_ui_submitted',
          retry: nativeRes.retry,
          dbVerified: false,
          itemCount: validItems.length,
          dedupeKey,
          attemptId,
          confirmDigest,
          ...(nativeRes.itemResults ? { itemResults: nativeRes.itemResults } : {}),
          code: nativeRes.code,
          bridgeDir: 'builtin-win32',
          pacing,
          rateWindow,
          ...(nativeRes.filteredWindows ? { filteredWindowCount: nativeRes.filteredWindows.length } : {}),
          ...(officialHint ? { officialChannelHint: officialHint } : {}),
          error: nativeRes.message || '内置桌面发送失败',
        }
      } else if (opts.stageOnly || nativeRes.staged) {
        resetDesktopFailureStreak(opts.source)
        report = {
          success: true,
          dryRun: false,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery: 'not_delivered',
          deliverySemantics: 'staged_draft',
          retry: 'not_needed',
          dbVerified: false,
          staged: true,
          itemCount: validItems.length,
          dedupeKey,
          attemptId,
          confirmDigest,
          bridgeDir: 'builtin-win32',
          pacing,
          rateWindow,
          ...(nativeRes.filteredWindows ? { filteredWindowCount: nativeRes.filteredWindows.length } : {}),
          ...(nativeRes.afterShotPath ? { afterShot: nativeRes.afterShotPath } : {}),
          ...(officialHint ? { officialChannelHint: officialHint } : {}),
          detail: nativeRes.message || `已填入草稿等待人工确认发送 [pacing=${pacing}, nav=${nativeRes.navigationMethod || 'unknown'}]`,
        }
      } else {
        resetDesktopFailureStreak(opts.source)
        let dbVerified = false
        let delivery: SendDeliveryState = nativeRes.delivery
        let deliverySemantics: SendDeliverySemantics = 'desktop_ui_submitted'
        let retry: SendRetrySafety = nativeRes.retry
        let detail = '内置桌面引擎已提交发送'
        let itemResults: SendItemResult[] = (nativeRes.itemResults || validItems.map((it, i) => ({
          index: i,
          type: it.type,
          label: itemLabel(it),
          status: 'executed_unverified' as const,
        }))).map((r, i) => {
          const it = validItems[i]
          const insp = inspectedFiles.get(i)
          return {
            ...r,
            ...(it?.type === 'file' && (it.fileName || it.path) ? { fileName: it.fileName || basename(it.path!) } : {}),
            ...(insp ? { sha256: insp.sha256, sizeBytes: insp.sizeBytes } : {}),
            ...(it?.mentions?.length ? { mentions: it.mentions } : {}),
          }
        })
        if (opts.verifyDb !== false && opts.provider) {
          const check = await verifyDeliveryInLocalDb({
            source: opts.source,
            talker: opts.target,
            provider: opts.provider,
            items: validItems,
            preSendSec,
            watermark,
            waitMs: opts.verifyWaitMs,
            excludeMessageIds: messagesClaimedByOthers(loadSendLedger().entries, opts.source, opts.target, attemptId),
          })
          dbVerified = check.matched
          detail = check.detail
          itemResults = itemResults.map((r, i) => ({
            ...r,
            status: check.itemStatuses[i] || r.status,
            ...(check.matchedMessageIds[i] ? { messageId: check.matchedMessageIds[i] } : {}),
          }))
          if (check.matched) {
            delivery = 'verified'
            deliverySemantics = 'local_db_verified'
            retry = 'not_needed'
          }
        }
        const tags: string[] = [`pacing=${pacing}`]
        if (nativeRes.navigationMethod) tags.push(`nav=${nativeRes.navigationMethod}`)
        if (typeof nativeRes.ocrVerifiedTextCount === 'number') tags.push(`ocrVerified=${nativeRes.ocrVerifiedTextCount}`)
        if (nativeRes.filteredWindows && nativeRes.filteredWindows.length > 0) {
          tags.push(`filteredWin=${nativeRes.filteredWindows.length}`)
        }
        report = {
          success: true,
          dryRun: false,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          delivery,
          deliverySemantics,
          retry,
          dbVerified,
          itemCount: validItems.length,
          dedupeKey,
          attemptId,
          confirmDigest,
          itemResults,
          bridgeDir: 'builtin-win32',
          pacing,
          rateWindow,
          ...(nativeRes.filteredWindows ? { filteredWindowCount: nativeRes.filteredWindows.length } : {}),
          ...(nativeRes.afterShotPath ? { afterShot: nativeRes.afterShotPath } : {}),
          ...(officialHint ? { officialChannelHint: officialHint } : {}),
          detail: tags.length ? `${detail} [${tags.join(', ')}]` : detail,
        }
      }
    } else {
      const bridge = engine.bridge!
      report = await sendViaDesktopBridge({
        source: opts.source,
        talker: opts.target,
        displayName: opts.displayName,
        provider: opts.provider!,
        items: validItems,
        dedupeKey,
        attemptId,
        confirmDigest,
        watermark,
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
      if (report.itemResults) {
        report.itemResults = report.itemResults.map((r, i) => {
          const it = validItems[i]
          const insp = inspectedFiles.get(i)
          return {
            ...r,
            ...(it?.type === 'file' && (it.fileName || it.path) ? { fileName: it.fileName || basename(it.path!) } : {}),
            ...(insp ? { sha256: insp.sha256, sizeBytes: insp.sizeBytes } : {}),
            ...(it?.mentions?.length ? { mentions: it.mentions } : {}),
          }
        })
      }
      if (report.success) {
        resetDesktopFailureStreak(opts.source)
      } else if (report.code === 'RISK_CONTROL_DETECTED') {
        recordRiskCooldown(opts.source, report.error || 'risk control detected via external bridge')
      } else if (
        report.code === 'CHAT_TARGET_UNVERIFIED' ||
        report.code === 'DESKTOP_FOCUS_FAILED' ||
        report.code === 'WINDOW_NOT_FOUND'
      ) {
        recordDesktopFailureStreak(opts.source, report.code)
      }
    }

    // Write final ledger record BEFORE releasing desktop lock!
    try {
      upsertSendLedgerEntry({
        ts: Math.floor(Date.now() / 1000),
        attemptId,
        dedupeKey,
        confirmDigest,
        channel: report.channel,
        source: report.source,
        target: opts.target,
        displayName: report.displayName,
        itemCount: report.itemCount,
        delivery: report.delivery,
        deliverySemantics: report.deliverySemantics,
        retry: report.retry,
        itemResults: report.itemResults,
        watermark,
        textProbes,
        detail: report.detail || report.error,
      })
      reserved = false
    } catch {
      // non-fatal ledger finalize
    }
    return report
  } catch (err: any) {
    if (reserved) {
      try {
        upsertSendLedgerEntry({
          ts: Math.floor(Date.now() / 1000),
          attemptId,
          dedupeKey,
          confirmDigest,
          channel: 'desktop',
          source: opts.source,
          target: opts.target,
          displayName: opts.displayName,
          itemCount: validItems.length,
          delivery: 'unknown',
          retry: 'unsafe',
          watermark: undefined,
          textProbes,
          detail: `unexpected_error_pending_verify: ${String(err?.message || err).slice(0, 120)}`,
        })
      } catch {
        // non-fatal
      }
    }
    throw err
  } finally {
    lock.release()
  }
}

export function formatSendReport(report: SendReport, format: WxFormat): string {
  if (format === 'json' || format === 'jsonl') {
    return JSON.stringify(report, null, format === 'json' ? 2 : undefined)
  }
  const tag = report.dryRun ? 'DRY-RUN' : (report.staged ? 'STAGED' : (report.success ? 'OK' : 'FAILED'))
  const parts = [
    `send [${tag}]: channel=${report.channel} source=${report.source} target=${report.displayName}`,
    `delivery=${report.delivery} retry=${report.retry} dbVerified=${report.dbVerified} items=${report.itemCount} key=${report.dedupeKey}`,
  ]
  if (report.attemptId) parts.push(`attempt=${report.attemptId}`)
  if (report.confirmDigest) parts.push(`confirmDigest=${report.confirmDigest.slice(0, 12)}`)
  if (report.deliverySemantics) parts.push(`semantics=${report.deliverySemantics}`)
  if (report.code) parts.push(`code=${report.code}`)
  if (report.pacing) parts.push(`pacing=${report.pacing}`)
  if (report.bridgeDir) parts.push(`bridge=${report.bridgeDir}`)
  if (report.afterShot) parts.push(`afterShot=${report.afterShot}`)
  if (report.detail) parts.push(`detail: ${report.detail}`)
  if (report.officialChannelHint && !report.detail?.includes(report.officialChannelHint)) {
    parts.push(`hint: ${report.officialChannelHint}`)
  }
  if (report.error) parts.push(`error: ${report.error}`)
  return parts.join('\n')
}
