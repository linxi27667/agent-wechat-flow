import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { resolvePackageRoot } from '../utils/packageRoot.js'

const execFileAsync = promisify(execFile)

export interface WecomDatabaseInfo {
  kind: string
  path: string
  encrypted: boolean
  sizeBytes: number
  mtimeMs: number
  hasWal: boolean
}

export interface WecomProcessInfo {
  pid: number
  workingSetBytes: number
  trusted: boolean
  imagePath: string
}

export interface WecomDiscoveredAccount {
  sourceId: string
  accountId: string | null
  dataDir: string
  isBackup: boolean
  latestMtimeMs: number
  messageSizeBytes: number
  hasCachedKey: boolean
  cachedKeyValid: boolean
  keyFingerprint: string | null
  databases: WecomDatabaseInfo[]
}

export interface WecomDiscoverReport {
  ok: boolean
  keystorePath: string
  snapshotRoot: string
  accounts: WecomDiscoveredAccount[]
  processes: WecomProcessInfo[]
}

export interface WecomProbeReport {
  ok: boolean
  action: 'reused' | 'scanned' | 'plaintext'
  sourceId: string
  accountId: string | null
  dataDir: string
  keyFingerprint: string
  strategy: string | null
  keystorePath: string
}

export interface WecomSyncReport {
  ok: boolean
  action: 'reused' | 'fast-reused' | 'synced'
  keyAction: 'reused' | 'scanned' | 'plaintext'
  keyFingerprint: string
  sourceId: string
  accountId: string | null
  dataDir: string
  outDir: string
  fingerprint: string
  databases: Record<string, string>
  details?: Array<{
    kind: string
    plainPath: string
    mode?: string
    walFramesApplied: number
    pagesDecrypted: number
  }>
}

export interface WecomCleanReport {
  ok: boolean
  removed: boolean
  outDir: string
}

export function defaultWecomSnapshotRoot(): string {
  const base = process.env.LOCALAPPDATA || homedir()
  return join(base, 'agent-wechat-flow', 'wecom-snapshot')
}

export function defaultWecomIndexRoot(): string {
  const base = process.env.LOCALAPPDATA || homedir()
  return join(base, 'agent-wechat-flow', 'wecom-index')
}

export function resolveWecomBridgePath(): string | null {
  const envOverride = process.env.WECOM_BRIDGE_PATH
  if (envOverride && existsSync(envOverride)) return envOverride

  const root = resolvePackageRoot(import.meta.url)
  const exeName = process.platform === 'win32' ? 'wecom-bridge.exe' : 'wecom-bridge'
  const candidates = [
    join(root, 'native', 'bin', exeName),
    join(root, 'native', 'wecom-bridge', 'target', 'release', exeName),
  ]
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return null
}

export function defaultWecomKeystorePath(): string {
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return join(home, '.weflow-cli', 'wecom-keys.json')
}

/**
 * Check whether at least one DPAPI-protected raw key entry is cached locally
 * so routine reads and post-send DB readbacks never silently fall back to
 * `OpenProcess` / `ReadProcessMemory` scanning on WXWork.exe.
 */
export function hasCachedWecomKeyFile(keystorePath = defaultWecomKeystorePath()): boolean {
  try {
    if (!existsSync(keystorePath)) return false
    const raw = JSON.parse(readFileSync(keystorePath, 'utf8')) as {
      entries?: Record<string, { protectedKeyB64?: string }>
    }
    if (!raw?.entries || typeof raw.entries !== 'object') return false
    return Object.values(raw.entries).some(
      (entry) => typeof entry?.protectedKeyB64 === 'string' && entry.protectedKeyB64.startsWith('dpapi:'),
    )
  } catch {
    return false
  }
}

async function runBridge<T>(
  args: string[],
  timeoutMs = 120_000,
  extraEnv?: Record<string, string>,
): Promise<T> {
  const bin = resolveWecomBridgePath()
  if (!bin) {
    throw new Error('未找到 wecom-bridge 可执行文件，请在 native/wecom-bridge 下运行 cargo build --release')
  }
  let stdout = ''
  try {
    const res = await execFileAsync(bin, args, {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    })
    stdout = res.stdout
  } catch (err: any) {
    const errOut = String(err?.stdout || '').trim()
    if (errOut.startsWith('{')) {
      try {
        const parsed = JSON.parse(errOut)
        if (parsed?.error) {
          throw new Error(`${parsed.code || 'BRIDGE_ERROR'}: ${parsed.error}`)
        }
      } catch (inner) {
        if (inner instanceof Error && inner.message.includes(':')) throw inner
      }
    }
    throw new Error(String(err?.stderr || err?.message || err))
  }
  const line = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop()
  if (!line) throw new Error('wecom-bridge 未返回有效 JSON')
  const parsed = JSON.parse(line) as T & { ok?: boolean; code?: string; error?: string }
  if (parsed && parsed.ok === false) {
    throw new Error(`${parsed.code || 'BRIDGE_ERROR'}: ${parsed.error || '未知错误'}`)
  }
  return parsed
}

let cachedSync: { report: WecomSyncReport; fetchedAt: number; key: string } | null = null

export function clearWecomSyncCache(): void {
  cachedSync = null
}

export async function discoverWecom(dataDir?: string): Promise<WecomDiscoverReport> {
  const args = ['discover']
  if (dataDir) args.push('--data-dir', dataDir)
  return runBridge<WecomDiscoverReport>(args, 30_000)
}

export async function probeWecom(opts: { force?: boolean; dataDir?: string } = {}): Promise<WecomProbeReport> {
  const args = ['probe']
  if (opts.dataDir) args.push('--data-dir', opts.dataDir)
  if (opts.force) args.push('--force')
  clearWecomSyncCache()
  return runBridge<WecomProbeReport>(args, 120_000)
}

function readLenAndMtimeMs(path: string): { len: number; mtimeMs: number } | null {
  try {
    const st = statSync(path, { bigint: true })
    return { len: Number(st.size), mtimeMs: Number(st.mtimeNs / 1_000_000n) }
  } catch {
    return null
  }
}

/**
 * <1ms zero-spawn staleness check: compares the 4 target WXWork DB+WAL files
 * against `.snapshot-meta.json` v2 written by `wecom-bridge sync`.
 */
export function tryFastReuseWecomSnapshot(): WecomSyncReport | null {
  if (process.env.WECOM_NO_FAST_SYNC === '1') return null
  try {
    const root = defaultWecomSnapshotRoot()
    const activePath = join(root, 'active-source.json')
    if (!existsSync(activePath)) return null
    const active = JSON.parse(readFileSync(activePath, 'utf8')) as {
      version?: number
      sourceId?: string
      accountId?: string | null
      dataDir?: string
      outDir?: string
    }
    if (!active?.outDir || !active.dataDir) return null
    const metaPath = join(active.outDir, '.snapshot-meta.json')
    if (!existsSync(metaPath)) return null
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      version?: number
      sourceId?: string
      accountId?: string | null
      dataDir?: string
      fingerprint?: string
      dbStamps?: Record<string, { dbLen: number; dbMtimeMs: number; walLen: number; walMtimeMs: number }>
      databases?: Record<string, string>
    }
    if (meta?.version !== 2 || !meta.dbStamps || !meta.databases?.message || !meta.fingerprint) return null

    const dbFiles: Record<string, string> = {
      message: 'message.db',
      session: 'session.db',
      user: 'user.db',
      company: 'company.db',
    }
    for (const [kind, filename] of Object.entries(dbFiles)) {
      const expected = meta.dbStamps[kind]
      const srcPath = join(active.dataDir, filename)
      const actualDb = readLenAndMtimeMs(srcPath)
      if (!expected && !actualDb) continue
      if (!expected || !actualDb) return null
      if (actualDb.len !== expected.dbLen || actualDb.mtimeMs !== expected.dbMtimeMs) return null

      const actualWal = readLenAndMtimeMs(`${srcPath}-wal`) || { len: 0, mtimeMs: 0 }
      if (actualWal.len !== expected.walLen || actualWal.mtimeMs !== expected.walMtimeMs) return null

      const plainOut = meta.databases[kind]
      if (!plainOut || !existsSync(plainOut)) return null
    }

    return {
      ok: true,
      action: 'fast-reused',
      keyAction: 'reused',
      keyFingerprint: 'cached',
      sourceId: meta.sourceId || active.sourceId || '',
      accountId: meta.accountId ?? active.accountId ?? null,
      dataDir: meta.dataDir || active.dataDir,
      outDir: active.outDir,
      fingerprint: meta.fingerprint,
      databases: meta.databases,
    }
  } catch {
    return null
  }
}

export async function syncWecomSnapshot(
  opts: { probe?: boolean; allowMemoryProbe?: boolean; dataDir?: string; outDir?: string } = {},
): Promise<WecomSyncReport> {
  const allowProbe = Boolean(opts.probe || opts.allowMemoryProbe)
  const cacheKey = `${opts.dataDir || ''}|${opts.outDir || ''}`
  if (!opts.probe && cachedSync && cachedSync.key === cacheKey && Date.now() - cachedSync.fetchedAt < 3000) {
    return cachedSync.report
  }
  if (!opts.probe && !opts.dataDir && !opts.outDir) {
    const fast = tryFastReuseWecomSnapshot()
    if (fast) {
      cachedSync = { report: fast, fetchedAt: Date.now(), key: cacheKey }
      return fast
    }
  }
  if (!allowProbe && !hasCachedWecomKeyFile()) {
    throw new Error(
      'KEY_CACHE_REQUIRED: 未发现本地 DPAPI 缓存密钥，日常读库与发送回验已禁止静默触发 WXWork.exe 内存扫描（请先在无桌面发送并发时单独运行 wecom ready）',
    )
  }
  const args = ['sync']
  if (opts.dataDir) args.push('--data-dir', opts.dataDir)
  if (opts.outDir) args.push('--out-dir', opts.outDir)
  if (opts.probe) args.push('--probe')
  const extraEnv = allowProbe ? undefined : { WECOM_NO_MEMORY_PROBE: '1' }
  const report = await runBridge<WecomSyncReport>(args, 180_000, extraEnv)
  cachedSync = { report, fetchedAt: Date.now(), key: cacheKey }
  return report
}

export async function cleanWecomSnapshot(outDir?: string): Promise<WecomCleanReport> {
  clearWecomSyncCache()
  const args = ['clean']
  if (outDir) args.push('--out-dir', outDir)
  return runBridge<WecomCleanReport>(args, 30_000)
}
