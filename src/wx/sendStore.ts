import { randomBytes } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface JsonReadResult<T> {
  data: T
  status: 'ok' | 'missing' | 'corrupted'
  backupPath?: string
  error?: string
}

export interface StateLockHandle {
  release: () => void
  lockPath: string
}

interface StateLockInfo {
  pid: number
  startedAtMs?: number
  acquiredAt: string
}

function sleepSync(ms: number): void {
  const end = Date.now() + Math.max(0, ms)
  while (Date.now() < end) {
    // short spin for rare Windows EPERM/EBUSY rename contention
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    if (err?.code === 'EPERM') return true
    return false
  }
}

export function getProcessStartApproxMs(): number {
  return Date.now() - Math.round(process.uptime() * 1000)
}

function tryUnlink(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    // ignore missing or locked file
  }
}

/**
 * Windows-safe atomic JSON write: write unique temp file in same directory, fsync, then rename.
 */
export function writeJsonAtomicSync(filePath: string, data: unknown): void {
  const abs = resolve(filePath)
  const dir = dirname(abs)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${abs}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  const payload = JSON.stringify(data, null, 2)
  const fd = openSync(tmpPath, 'w', 0o600)
  try {
    writeSync(fd, payload, undefined, 'utf8')
    try {
      fsyncSync(fd)
    } catch {
      // fsync may fail on virtual/RAM filesystems; rename still executes
    }
  } finally {
    closeSync(fd)
  }

  let lastErr: unknown
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmpPath, abs)
      return
    } catch (err: any) {
      lastErr = err
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') {
        break
      }
      sleepSync(20 + attempt * 10)
    }
  }
  tryUnlink(tmpPath)
  throw lastErr
}

/**
 * Safe JSON read that preserves corrupted files as `.corrupt.<ts>` backups instead of silently wiping them.
 */
export function readJsonSafe<T>(
  filePath: string,
  validate: (raw: unknown) => T | null,
  fallback: T,
  opts: { backupCorrupt?: boolean } = {},
): JsonReadResult<T> {
  const abs = resolve(filePath)
  if (!existsSync(abs)) {
    return { data: fallback, status: 'missing' }
  }
  let rawText = ''
  try {
    rawText = readFileSync(abs, 'utf8')
    const parsed = JSON.parse(rawText)
    const validated = validate(parsed)
    if (validated !== null) {
      return { data: validated, status: 'ok' }
    }
    throw new Error('JSON schema validation failed')
  } catch (err: any) {
    let backupPath: string | undefined
    if (opts.backupCorrupt !== false) {
      const candidate = `${abs}.corrupt.${Date.now()}`
      try {
        copyFileSync(abs, candidate)
        backupPath = candidate
      } catch {
        // best-effort backup
      }
    }
    return {
      data: fallback,
      status: 'corrupted',
      ...(backupPath ? { backupPath } : {}),
      error: String(err?.message || err),
    }
  }
}

function readStateLockInfo(lockPath: string): Partial<StateLockInfo> | undefined {
  try {
    if (!existsSync(lockPath)) return undefined
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<StateLockInfo>
    if (parsed && typeof parsed === 'object') return parsed
  } catch {
    // ignore malformed lock file
  }
  return undefined
}

function isStateLockStale(info: Partial<StateLockInfo> | undefined, staleMs: number, nowMs: number): boolean {
  if (!info) return false
  if (typeof info.pid === 'number' && !isProcessAlive(info.pid)) return true
  if (typeof info.acquiredAt === 'string') {
    const acquiredMs = Date.parse(info.acquiredAt)
    if (Number.isFinite(acquiredMs) && nowMs - acquiredMs > staleMs) return true
  }
  return false
}

export async function acquireStateLock(
  lockPath: string,
  opts: { waitMs?: number; staleMs?: number; pollIntervalMs?: number } = {},
): Promise<StateLockHandle> {
  const abs = resolve(lockPath)
  const waitMs = Math.max(100, Math.floor(opts.waitMs ?? 8000))
  const staleMs = Math.max(1000, Math.floor(opts.staleMs ?? 30_000))
  const pollMs = Math.max(10, Math.min(200, Math.floor(opts.pollIntervalMs ?? 25)))
  const deadline = Date.now() + waitMs
  mkdirSync(dirname(abs), { recursive: true })

  while (true) {
    const nowMs = Date.now()
    const info: StateLockInfo = {
      pid: process.pid,
      startedAtMs: getProcessStartApproxMs(),
      acquiredAt: new Date(nowMs).toISOString(),
    }
    try {
      const fd = openSync(abs, 'wx')
      try {
        writeSync(fd, JSON.stringify(info), undefined, 'utf8')
      } finally {
        closeSync(fd)
      }
      let released = false
      const release = () => {
        if (released) return
        released = true
        const current = readStateLockInfo(abs)
        if (!current || current.pid === process.pid) {
          tryUnlink(abs)
        }
      }
      return { release, lockPath: abs }
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err
      const existing = readStateLockInfo(abs)
      if (isStateLockStale(existing, staleMs, nowMs)) {
        tryUnlink(abs)
        continue
      }
      if (Date.now() >= deadline) {
        const holder = existing?.pid ? ` (pid=${existing.pid})` : ''
        throw new Error(`等待本地发送状态锁超时${holder}: ${abs}`)
      }
      await new Promise((r) => setTimeout(r, pollMs))
    }
  }
}

export function defaultConfirmPolicyPath(): string {
  const envPath = process.env.WX_CONFIRM_POLICY_PATH?.trim()
  if (envPath) return envPath
  const localAppData = process.env.LOCALAPPDATA || homedir()
  return join(localAppData, 'agent-wechat-flow', 'confirm-policy.json')
}

const POLICY_UNREADABLE_REASON = '本机必审规则文件无法读取或格式有误，已按需复核处理'

function readConfirmPolicy(path: string): Record<string, any> | 'unreadable' {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'unreadable'
    if (raw.always_confirm_targets !== undefined && !Array.isArray(raw.always_confirm_targets)) return 'unreadable'
    return raw
  } catch {
    return 'unreadable'
  }
}

export interface SensitiveContentRule {
  label: string
  terms: string[]
  reason?: string
}

/**
 * Evaluate user-configured `sensitive_content` rules in confirm-policy.json against target,
 * texts, attachment filenames, and `@` mentions. Fails closed if the policy file or rules are malformed.
 */
export function checkSensitiveContentPolicy(input: {
  target: string
  displayName: string
  texts: string[]
  fileNames?: string[]
  mentions?: string[]
  policyPath?: string
  extraRules?: SensitiveContentRule[]
}): { required: boolean; reason?: string; unreadable?: boolean } {
  const p = input.policyPath || defaultConfirmPolicyPath()
  let rules: unknown = []
  if (existsSync(p)) {
    const raw = readConfirmPolicy(p)
    if (raw === 'unreadable') return { required: true, reason: POLICY_UNREADABLE_REASON, unreadable: true }
    if (raw.sensitive_content !== undefined) rules = raw.sensitive_content
  }
  if (!Array.isArray(rules)) {
    return { required: true, reason: '本机敏感内容规则格式有误，按需复核处理', unreadable: true }
  }
  const allRules = [...(input.extraRules || []), ...rules] as Array<Partial<SensitiveContentRule> | null>
  if (allRules.length === 0) return { required: false }
  const norm = (v: unknown) => String(v ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const hay = [
    input.target,
    input.displayName,
    ...input.texts,
    ...(input.fileNames || []),
    ...(input.mentions || []),
  ].map(norm)
  for (const rule of allRules) {
    if (!rule || typeof rule !== 'object' || !Array.isArray(rule.terms)) {
      return { required: true, reason: '本机敏感内容规则格式有误，按需复核处理', unreadable: true }
    }
    for (const term of rule.terms) {
      const t = norm(term)
      if (t && hay.some((h) => h.includes(t))) {
        return { required: true, reason: String(rule.reason || rule.label || '命中敏感内容规则') }
      }
    }
  }
  return { required: false }
}

export function checkMandatoryConfirmPolicy(input: {
  target: string
  displayName: string
  policyPath?: string
}): { required: boolean; reason?: string; unreadable?: boolean } {
  const p = input.policyPath || defaultConfirmPolicyPath()
  if (!existsSync(p)) return { required: false }
  const raw = readConfirmPolicy(p)
  if (raw === 'unreadable') return { required: true, reason: POLICY_UNREADABLE_REASON, unreadable: true }
  const entries = raw && typeof raw === 'object' && Array.isArray(raw.always_confirm_targets)
    ? raw.always_confirm_targets
    : []
  const targetLow = String(input.target || '').trim().toLowerCase()
  const nameLow = String(input.displayName || '').trim().toLowerCase()
  for (const ent of entries) {
    if (!ent || typeof ent !== 'object') continue
    const label = String(ent.label || input.displayName || input.target || '').trim()
    const reason = String(ent.reason || `目标 ${label} 已配置为每条必审，需携带 --confirm-digest 确认`).trim()
    const idLists = [
      ...(Array.isArray(ent.jids) ? ent.jids : []),
      ...(Array.isArray(ent.targets) ? ent.targets : []),
    ].map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
    if (targetLow && idLists.includes(targetLow)) {
      return { required: true, reason }
    }
    const names = (Array.isArray(ent.names) ? ent.names : [])
      .map((x: unknown) => String(x || '').trim().toLowerCase())
      .filter(Boolean)
    if (nameLow && names.some((nm: string) => nameLow.includes(nm))) {
      return { required: true, reason }
    }
  }
  return { required: false }
}
