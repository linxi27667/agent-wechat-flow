import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { chatService } from '../services/chatService.js'
import { configService } from '../services/configService.js'
import { planSetup, runSetup } from '../services/setupVenv.js'
import { mergeKeyMap, ntPathsFromScan } from '../utils/keyMapMerge.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { clearPythonCommandCache, getPythonCommand, managedVenvPython } from '../utils/python.js'
import { createPythonProcessEnv } from '../utils/pythonProcessEnv.js'

const execFileAsync = promisify(execFile)

const REQUIRED_PY_MODULES = ['sqlcipher3', 'html2text', 'zstandard', 'cryptography'] as const

export interface PythonDepsCheck {
  pythonCommand: string
  managedVenv: boolean
  available: Record<string, boolean>
  missing: string[]
}

export interface SearchIndexInfo {
  built: boolean
  rows?: number
  builtAt?: string
  stale?: boolean
  error?: string
}

export interface DoctorReport {
  ok: boolean
  nodeVersion: string
  platform: string
  python: PythonDepsCheck
  config: {
    configured: boolean
    dataVersion: string
    hasDbPath: boolean
    hasNtDbPath: boolean
    hasContactDbPath: boolean
    hasDbKeyMap: boolean
    hasContactKey: boolean
  }
  database: {
    readable: boolean
    sampleSessions: number
    error?: string
  }
  searchIndex: SearchIndexInfo
}

export interface ReadyOptions {
  rescan?: boolean
  skipIndex?: boolean
  timeBudget?: number
  fixVenv?: boolean
}

export interface ReadyReport {
  ok: boolean
  steps: {
    venv: { ok: boolean; action: 'reused' | 'installed' | 'failed'; detail: string }
    keysAndDb: { ok: boolean; action: 'fast-path' | 'scanned' | 'failed'; detail: string; verifiedCount?: number; saltTotal?: number }
    searchIndex: { ok: boolean; action: 'ready' | 'built' | 'skipped' | 'failed'; detail: string; rows?: number }
  }
  doctor: DoctorReport
}

function parseLastJsonLine(raw: string): Record<string, any> | null {
  const lines = String(raw || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue
    try {
      return JSON.parse(lines[i])
    } catch {
      // continue searching upward
    }
  }
  return null
}

export async function checkPythonDeps(): Promise<PythonDepsCheck> {
  clearPythonCommandCache()
  const pythonCommand = getPythonCommand()
  const managed = managedVenvPython()
  const available: Record<string, boolean> = {}
  const missing: string[] = []
  try {
    const code = [
      'import importlib.util, json',
      `mods = ${JSON.stringify([...REQUIRED_PY_MODULES])}`,
      'print(json.dumps({m: importlib.util.find_spec(m) is not None for m in mods}))',
    ].join('; ')
    const { stdout } = await execFileAsync(pythonCommand, ['-c', code], {
      windowsHide: true,
      timeout: 15_000,
      env: createPythonProcessEnv({}),
    })
    const parsed = parseLastJsonLine(stdout) || {}
    for (const m of REQUIRED_PY_MODULES) {
      const ok = Boolean(parsed[m])
      available[m] = ok
      if (!ok) missing.push(m)
    }
  } catch {
    for (const m of REQUIRED_PY_MODULES) {
      available[m] = false
      missing.push(m)
    }
  }
  return {
    pythonCommand,
    managedVenv: Boolean(managed && pythonCommand === managed),
    available,
    missing,
  }
}

export async function querySearchIndexStatus(): Promise<SearchIndexInfo> {
  const pkgRoot = resolvePackageRoot(import.meta.url)
  const script = join(pkgRoot, 'scripts', 'search_messages.py')
  try {
    const { stdout } = await execFileAsync(getPythonCommand(), [script, '--index-status', '--json'], {
      windowsHide: true,
      timeout: 20_000,
      env: createPythonProcessEnv({}),
    })
    const parsed = parseLastJsonLine(stdout)
    const idx = parsed?.index
    if (!idx) return { built: false, error: '无法解析索引状态' }
    return {
      built: Boolean(idx.built),
      rows: typeof idx.rows === 'number' ? idx.rows : undefined,
      builtAt: typeof idx.builtAt === 'string' ? idx.builtAt : undefined,
      stale: typeof idx.stale === 'boolean' ? idx.stale : undefined,
      error: typeof idx.error === 'string' ? idx.error : undefined,
    }
  } catch (e: any) {
    return { built: false, error: String(e?.message || e).slice(0, 160) }
  }
}

export async function runDoctor(): Promise<DoctorReport> {
  const python = await checkPythonDeps()
  const ntDbPath = String(configService.get('ntDbPath') || '')
  const contactDbPath = String(configService.get('contactDbPath') || '')
  const config = {
    configured: configService.isConfigured(),
    dataVersion: String(configService.get('dataVersion') || ''),
    hasDbPath: Boolean(configService.get('dbPath')),
    hasNtDbPath: Boolean(ntDbPath && existsSync(ntDbPath)),
    hasContactDbPath: Boolean(contactDbPath && existsSync(contactDbPath)),
    hasDbKeyMap: Boolean(configService.get('dbKeyMap')),
    hasContactKey: Boolean(configService.get('contactKey') && configService.get('contactSalt')),
  }

  let database: DoctorReport['database'] = { readable: false, sampleSessions: 0 }
  if (python.missing.length > 0) {
    database = { readable: false, sampleSessions: 0, error: `缺少 Python 依赖: ${python.missing.join(', ')}` }
  } else {
    const probe = await chatService.listSessionsDetailed(undefined, 1)
    if (probe.sessions.length > 0 && !probe.failure) {
      database = { readable: true, sampleSessions: probe.sessions.length }
    } else if (probe.failure) {
      database = { readable: false, sampleSessions: 0, error: `${probe.failure.message}${probe.failure.detail ? ` (${probe.failure.detail})` : ''}` }
    } else {
      database = { readable: true, sampleSessions: 0 }
    }
  }

  const searchIndex = python.missing.length === 0
    ? await querySearchIndexStatus()
    : { built: false, error: 'Python 依赖未就绪' }

  const ok = python.missing.length === 0 && config.configured && database.readable
  return {
    ok,
    nodeVersion: process.version,
    platform: process.platform,
    python,
    config,
    database,
    searchIndex,
  }
}

function applyScanResultToConfig(r: Record<string, any>): void {
  if (!r.ok || !r.keys || typeof r.keys !== 'object') return
  configService.set('dbKeyMap', JSON.stringify(mergeKeyMap(configService.get('dbKeyMap'), r.keys)))
  if (r.primary && !configService.get('ntKey') && !configService.get('ntSalt')) {
    configService.set('ntSalt', String(r.primary.salt))
    configService.set('ntKey', String(r.primary.key))
  }
  const fill = ntPathsFromScan(
    { dbStorage: r.dbStorage, messageDb: r.messageDb, wxid: r.wxid },
    {
      wxid: configService.get('wxid'),
      ntDbPath: configService.get('ntDbPath'),
      contactDbPath: configService.get('contactDbPath'),
      dbPath: configService.get('dbPath'),
    },
    existsSync,
    join,
  )
  if (fill.dbPath) configService.set('dbPath', fill.dbPath)
  if (fill.wxid) configService.set('wxid', fill.wxid)
  if (fill.ntDbPath) configService.set('ntDbPath', fill.ntDbPath)
  if (fill.contactDbPath) configService.set('contactDbPath', fill.contactDbPath)

  const contactPath = configService.get('contactDbPath')
  if ((!configService.get('contactKey') || !configService.get('contactSalt')) && contactPath && existsSync(contactPath)) {
    try {
      const salt = readFileSync(contactPath).subarray(0, 16).toString('hex')
      const key = (r.keys as Record<string, string>)[salt]
      if (key) {
        configService.set('contactSalt', salt)
        configService.set('contactKey', key)
      }
    } catch {
      // ignore read failure here; downstream check catches it
    }
  }
}

export async function runReady(opts: ReadyOptions = {}): Promise<ReadyReport> {
  const pkgRoot = resolvePackageRoot(import.meta.url)
  const fixVenv = opts.fixVenv !== false
  const timeBudget = opts.timeBudget && opts.timeBudget >= 5 ? Math.min(900, opts.timeBudget) : 120

  // 1. Python venv & deps
  let pyCheck = await checkPythonDeps()
  let venvStep: ReadyReport['steps']['venv']
  if (pyCheck.missing.length === 0) {
    venvStep = { ok: true, action: 'reused', detail: `4 项核心依赖就绪 (${pyCheck.managedVenv ? '自管 venv' : '系统 Python'})` }
  } else if (!fixVenv) {
    venvStep = { ok: false, action: 'failed', detail: `缺少依赖: ${pyCheck.missing.join(', ')}` }
  } else {
    const plan = await planSetup()
    const res = await runSetup(plan)
    clearPythonCommandCache()
    pyCheck = await checkPythonDeps()
    if (res.success && pyCheck.missing.length === 0) {
      venvStep = { ok: true, action: 'installed', detail: '已自动完成自管 venv 与 Python 依赖安装' }
    } else {
      venvStep = { ok: false, action: 'failed', detail: res.error || `仍缺少依赖: ${pyCheck.missing.join(', ')}` }
    }
  }

  // 2. Keys & DB readability
  let keysStep: ReadyReport['steps']['keysAndDb']
  if (!venvStep.ok) {
    keysStep = { ok: false, action: 'failed', detail: '跳过：Python 依赖未就绪' }
  } else {
    const initialProbe = opts.rescan ? null : await chatService.listSessionsDetailed(undefined, 1)
    if (initialProbe && !initialProbe.failure && initialProbe.sessions.length > 0) {
      keysStep = { ok: true, action: 'fast-path', detail: '本地配置与数据库已可读（跳过重复扫描）' }
    } else if (process.platform !== 'win32') {
      keysStep = {
        ok: false,
        action: 'failed',
        detail: process.platform === 'darwin'
          ? '非 Windows 平台请先运行: wx raw dbkey --scan-macos --save'
          : 'Linux 请先运行: wx raw capture-passphrase',
      }
    } else {
      const scanScript = join(pkgRoot, 'scripts', 'dbkey_scan.py')
      try {
        const { stdout } = await execFileAsync(
          getPythonCommand(),
          [scanScript, '--json', '--time-budget', String(timeBudget)],
          { timeout: 900_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: createPythonProcessEnv({}) },
        )
        const parsed = parseLastJsonLine(stdout)
        if (!parsed || !parsed.ok) {
          keysStep = { ok: false, action: 'failed', detail: String(parsed?.error || '内存扫描未命中（请确认微信桌面端已登录）') }
        } else {
          applyScanResultToConfig(parsed)
          const recheck = await chatService.listSessionsDetailed(undefined, 1)
          if (recheck.failure) {
            keysStep = {
              ok: false,
              action: 'failed',
              detail: `已写入密钥但读库失败: ${recheck.failure.message}`,
              verifiedCount: parsed.verifiedCount,
              saltTotal: parsed.saltTotal,
            }
          } else {
            keysStep = {
              ok: true,
              action: 'scanned',
              detail: `扫描并配置 ${parsed.verifiedCount}/${parsed.saltTotal} 个库`,
              verifiedCount: parsed.verifiedCount,
              saltTotal: parsed.saltTotal,
            }
          }
        }
      } catch (e: any) {
        keysStep = { ok: false, action: 'failed', detail: String(e?.message || e).slice(0, 200) }
      }
    }
  }

  // 3. Full-text index
  let indexStep: ReadyReport['steps']['searchIndex']
  if (opts.skipIndex) {
    indexStep = { ok: true, action: 'skipped', detail: '已跳过 (--skip-index)' }
  } else if (!keysStep.ok) {
    indexStep = { ok: false, action: 'failed', detail: '跳过：数据库尚未可读' }
  } else {
    const status = await querySearchIndexStatus()
    if (status.built && !status.stale) {
      indexStep = { ok: true, action: 'ready', detail: `本地索引已是最新 (${status.rows ?? 0} 条)`, rows: status.rows }
    } else {
      const searchScript = join(pkgRoot, 'scripts', 'search_messages.py')
      try {
        const { stdout } = await execFileAsync(
          getPythonCommand(),
          [searchScript, '--build-index', '--json'],
          { timeout: 600_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: createPythonProcessEnv({}) },
        )
        const parsed = parseLastJsonLine(stdout)
        if (parsed?.success || parsed?.ok) {
          indexStep = {
            ok: true,
            action: 'built',
            detail: `已更新本地索引 (${parsed.rows ?? 0} 条)`,
            rows: typeof parsed.rows === 'number' ? parsed.rows : undefined,
          }
        } else {
          indexStep = { ok: false, action: 'failed', detail: String(parsed?.error || '索引构建失败') }
        }
      } catch (e: any) {
        indexStep = { ok: false, action: 'failed', detail: String(e?.message || e).slice(0, 200) }
      }
    }
  }

  const doctor = await runDoctor()
  return {
    ok: venvStep.ok && keysStep.ok && (indexStep.ok || Boolean(opts.skipIndex)) && doctor.ok,
    steps: { venv: venvStep, keysAndDb: keysStep, searchIndex: indexStep },
    doctor,
  }
}
