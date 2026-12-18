import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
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
  action: 'reused' | 'synced'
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

async function runBridge<T>(args: string[], timeoutMs = 120_000): Promise<T> {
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

export async function syncWecomSnapshot(
  opts: { probe?: boolean; dataDir?: string; outDir?: string } = {},
): Promise<WecomSyncReport> {
  const cacheKey = `${opts.dataDir || ''}|${opts.outDir || ''}`
  if (!opts.probe && cachedSync && cachedSync.key === cacheKey && Date.now() - cachedSync.fetchedAt < 3000) {
    return cachedSync.report
  }
  const args = ['sync']
  if (opts.dataDir) args.push('--data-dir', opts.dataDir)
  if (opts.outDir) args.push('--out-dir', opts.outDir)
  if (opts.probe) args.push('--probe')
  const report = await runBridge<WecomSyncReport>(args, 180_000)
  cachedSync = { report, fetchedAt: Date.now(), key: cacheKey }
  return report
}

export async function cleanWecomSnapshot(outDir?: string): Promise<WecomCleanReport> {
  clearWecomSyncCache()
  const args = ['clean']
  if (outDir) args.push('--out-dir', outDir)
  return runBridge<WecomCleanReport>(args, 30_000)
}
