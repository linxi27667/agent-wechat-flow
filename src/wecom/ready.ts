import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultWecomSnapshotRoot,
  discoverWecom,
  probeWecom,
  resolveWecomBridgePath,
  syncWecomSnapshot,
} from './bridge.js'
import { buildWecomSearchIndex, getWecomIndexStatus, type WecomIndexStatus } from './search.js'
import { WecomStore } from './store.js'
import { wecomService } from './service.js'

export interface WecomDoctorReport {
  ok: boolean
  source: 'wecom'
  nodeVersion: string
  platform: string
  bridge: { available: boolean; path?: string }
  account: {
    found: boolean
    sourceId?: string
    accountId?: string | null
    hasCachedKey: boolean
    cachedKeyValid: boolean
    keyFingerprint?: string | null
    runningProcesses: number
    trustedProcesses: number
  }
  database: { readable: boolean; sampleSessions: number; error?: string }
  searchIndex: WecomIndexStatus
}

export interface WecomReadyReport {
  ok: boolean
  source: 'wecom'
  steps: {
    bridge: { ok: boolean; detail: string }
    keyProbe: { ok: boolean; action: 'reused' | 'scanned' | 'plaintext' | 'failed'; detail: string }
    snapshotSync: { ok: boolean; action: 'reused' | 'fast-reused' | 'synced' | 'failed'; detail: string }
    searchIndex: { ok: boolean; action: 'ready' | 'built' | 'skipped' | 'failed'; detail: string; rows?: number }
  }
  doctor: WecomDoctorReport
}

export async function runWecomDoctor(opts: { probeIfMissing?: boolean } = {}): Promise<WecomDoctorReport> {
  const bridgePath = resolveWecomBridgePath()
  if (!bridgePath) {
    return {
      ok: false,
      source: 'wecom',
      nodeVersion: process.version,
      platform: process.platform,
      bridge: { available: false },
      account: {
        found: false,
        hasCachedKey: false,
        cachedKeyValid: false,
        runningProcesses: 0,
        trustedProcesses: 0,
      },
      database: { readable: false, sampleSessions: 0, error: '未找到 wecom-bridge.exe' },
      searchIndex: { built: false },
    }
  }

  let disc
  try {
    disc = await discoverWecom()
  } catch (e: any) {
    return {
      ok: false,
      source: 'wecom',
      nodeVersion: process.version,
      platform: process.platform,
      bridge: { available: true, path: bridgePath },
      account: {
        found: false,
        hasCachedKey: false,
        cachedKeyValid: false,
        runningProcesses: 0,
        trustedProcesses: 0,
      },
      database: { readable: false, sampleSessions: 0, error: String(e?.message || e) },
      searchIndex: { built: false },
    }
  }

  const primary = disc.accounts[0]
  const trustedProcs = disc.processes.filter((p) => p.trusted).length
  if (!primary) {
    return {
      ok: false,
      source: 'wecom',
      nodeVersion: process.version,
      platform: process.platform,
      bridge: { available: true, path: bridgePath },
      account: {
        found: false,
        hasCachedKey: false,
        cachedKeyValid: false,
        runningProcesses: disc.processes.length,
        trustedProcesses: trustedProcs,
      },
      database: { readable: false, sampleSessions: 0, error: '未发现本机 WXWork 数据目录' },
      searchIndex: { built: false },
    }
  }

  let database: WecomDoctorReport['database'] = { readable: false, sampleSessions: 0 }
  let indexStatus: WecomIndexStatus = getWecomIndexStatus(primary.sourceId)

  if (primary.cachedKeyValid || opts.probeIfMissing) {
    try {
      const { sync, store } = await wecomService.ensureReadyStore(false)
      const sessions = store.listSessions(undefined, 5)
      database = { readable: true, sampleSessions: sessions.length }
      indexStatus = getWecomIndexStatus(sync.sourceId, sync.fingerprint)
    } catch (e: any) {
      database = { readable: false, sampleSessions: 0, error: String(e?.message || e) }
    }
  } else {
    const existingSnap = join(defaultWecomSnapshotRoot(), primary.sourceId, 'message.db')
    if (existsSync(existingSnap)) {
      database = { readable: false, sampleSessions: 0, error: '已有旧快照但缓存密钥失效，请运行 wecom ready' }
    } else {
      database = { readable: false, sampleSessions: 0, error: '尚未获取密钥，请确保企业微信已登录并运行 wecom ready' }
    }
  }

  const ok = database.readable
  return {
    ok,
    source: 'wecom',
    nodeVersion: process.version,
    platform: process.platform,
    bridge: { available: true, path: bridgePath },
    account: {
      found: true,
      sourceId: primary.sourceId,
      accountId: primary.accountId,
      hasCachedKey: primary.hasCachedKey,
      cachedKeyValid: primary.cachedKeyValid,
      keyFingerprint: primary.keyFingerprint,
      runningProcesses: disc.processes.length,
      trustedProcesses: trustedProcs,
    },
    database,
    searchIndex: indexStatus,
  }
}

export async function runWecomReady(
  opts: { rescan?: boolean; skipIndex?: boolean } = {},
): Promise<WecomReadyReport> {
  const bridgePath = resolveWecomBridgePath()
  const bridgeStep = bridgePath
    ? { ok: true, detail: `已就绪 (${bridgePath})` }
    : { ok: false, detail: '未找到 wecom-bridge.exe' }

  if (!bridgeStep.ok) {
    const doctor = await runWecomDoctor()
    return {
      ok: false,
      source: 'wecom',
      steps: {
        bridge: bridgeStep,
        keyProbe: { ok: false, action: 'failed', detail: 'native bridge 缺失' },
        snapshotSync: { ok: false, action: 'failed', detail: '跳过' },
        searchIndex: { ok: false, action: 'skipped', detail: '跳过' },
      },
      doctor,
    }
  }

  let keyStep: WecomReadyReport['steps']['keyProbe']
  try {
    const probed = await probeWecom({ force: Boolean(opts.rescan) })
    keyStep = {
      ok: true,
      action: probed.action,
      detail: `${probed.action === 'reused' ? '复用 DPAPI 缓存密钥' : probed.action === 'scanned' ? '已从 WXWork.exe 只读扫出并 DPAPI 加密缓存' : '明文库'} (fp=${probed.keyFingerprint})`,
    }
  } catch (e: any) {
    keyStep = { ok: false, action: 'failed', detail: String(e?.message || e) }
    const doctor = await runWecomDoctor()
    return {
      ok: false,
      source: 'wecom',
      steps: {
        bridge: bridgeStep,
        keyProbe: keyStep,
        snapshotSync: { ok: false, action: 'failed', detail: '密钥不可用' },
        searchIndex: { ok: false, action: 'skipped', detail: '跳过' },
      },
      doctor,
    }
  }

  wecomService.clearCache()
  let syncStep: WecomReadyReport['steps']['snapshotSync']
  let syncReport
  try {
    syncReport = await syncWecomSnapshot({ probe: false })
    syncStep = {
      ok: true,
      action: syncReport.action,
      detail: `${syncReport.action === 'reused' || syncReport.action === 'fast-reused' ? '复用最新只读解密快照' : `已解密同步 ${Object.keys(syncReport.databases).length} 个库并回放 WAL`} (${syncReport.sourceId})`,
    }
  } catch (e: any) {
    syncStep = { ok: false, action: 'failed', detail: String(e?.message || e) }
    const doctor = await runWecomDoctor()
    return {
      ok: false,
      source: 'wecom',
      steps: {
        bridge: bridgeStep,
        keyProbe: keyStep,
        snapshotSync: syncStep,
        searchIndex: { ok: false, action: 'skipped', detail: '跳过' },
      },
      doctor,
    }
  }

  let searchStep: WecomReadyReport['steps']['searchIndex']
  if (opts.skipIndex) {
    searchStep = { ok: true, action: 'skipped', detail: '按 --skip-index 跳过' }
  } else {
    try {
      const store = WecomStore.open(
        {
          message: syncReport.databases.message,
          session: syncReport.databases.session,
          user: syncReport.databases.user,
          company: syncReport.databases.company,
        },
        syncReport.accountId,
      )
      const prev = getWecomIndexStatus(syncReport.sourceId, syncReport.fingerprint)
      const built = buildWecomSearchIndex(syncReport.sourceId, syncReport.fingerprint, store, false)
      const isReused = prev.built && !prev.stale
      searchStep = {
        ok: true,
        action: isReused ? 'ready' : 'built',
        rows: built.rows,
        detail: `${isReused ? '索引已是最新' : '已构建/更新全文索引'} (${built.rows ?? 0} 条)`,
      }
    } catch (e: any) {
      searchStep = { ok: false, action: 'failed', detail: String(e?.message || e) }
    }
  }

  const doctor = await runWecomDoctor()
  return {
    ok: doctor.ok && keyStep.ok && syncStep.ok && searchStep.ok,
    source: 'wecom',
    steps: {
      bridge: bridgeStep,
      keyProbe: keyStep,
      snapshotSync: syncStep,
      searchIndex: searchStep,
    },
    doctor,
  }
}
