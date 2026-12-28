import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { dbPathService } from '../core/dbPathService.js'
import { chatService } from '../services/chatService.js'
import { configService } from '../services/configService.js'
import { planSetup, runSetup } from '../services/setupVenv.js'
import { detectWechatClient } from '../services/wechatClient.js'
import { mergeKeyMap, ntPathsFromScan } from '../utils/keyMapMerge.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { clearPythonCommandCache, getPythonCommand, managedVenvPython } from '../utils/python.js'
import { createPythonProcessEnv } from '../utils/pythonProcessEnv.js'
import { detectLinuxUhVersion, inspectOfficialProfiles, verifyAndApplyLinuxPassphrase } from './linuxProfile.js'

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

export interface DoctorClientInfo {
  running: boolean
  viewFiltered: boolean
  version: string | null
  loadedDir: string | null
  detectedDataRoot: string | null
  detectedAccounts: number
  dataDirMatchesConfig: boolean | null
}

export type DoctorDiagnosisCode =
  | 'ok'
  | 'missing_python_deps'
  | 'machine_key_mismatch'
  | 'stale_config_paths'
  | 'not_initialized'
  | 'wechat_not_running'
  | 'db_unreadable'

export interface DoctorDiagnosis {
  code: DoctorDiagnosisCode
  summary: string
  nextSteps: string[]
}

export interface DoctorReport {
  ok: boolean
  nodeVersion: string
  platform: string
  python: PythonDepsCheck
  client: DoctorClientInfo
  config: {
    configured: boolean
    dataVersion: string
    hasDbPath: boolean
    dbPathExists: boolean
    hasNtDbPath: boolean
    hasContactDbPath: boolean
    hasDbKeyMap: boolean
    hasContactKey: boolean
    stalePaths: boolean
    machineKeyMismatch: boolean
  }
  database: {
    readable: boolean
    sampleSessions: number
    error?: string
  }
  searchIndex: SearchIndexInfo
  diagnosis: DoctorDiagnosis
}

export interface ReadyOptions {
  rescan?: boolean
  skipIndex?: boolean
  timeBudget?: number
  fixVenv?: boolean
  passphrase?: string
  profileDir?: string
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

function normalizeComparablePath(p: string): string {
  return String(p || '').trim().replace(/[\\/]+$/, '').toLowerCase()
}

export function classifyDoctorDiagnosis(input: {
  platform: string
  missingPythonDeps: string[]
  client: DoctorClientInfo
  config: DoctorReport['config']
  database: DoctorReport['database']
}): DoctorDiagnosis {
  if (input.missingPythonDeps.length > 0) {
    return {
      code: 'missing_python_deps',
      summary: `缺少 Python 依赖: ${input.missingPythonDeps.join(', ')}`,
      nextSteps: ['wx ready'],
    }
  }
  if (input.config.machineKeyMismatch) {
    const cmd = input.platform === 'win32'
      ? 'wx ready --rescan'
      : (input.platform === 'darwin' ? 'wx raw dbkey --scan-macos --save' : 'wx raw capture-passphrase')
    return {
      code: 'machine_key_mismatch',
      summary: '检测到配置加密密钥来自其他电脑或用户名变更，无法在本机解密',
      nextSteps: [cmd],
    }
  }
  if (input.config.stalePaths) {
    const cmd = input.platform === 'win32'
      ? 'wx ready --rescan'
      : (input.platform === 'darwin' ? 'wx raw dbkey --scan-macos --save' : 'wx raw capture-passphrase')
    return {
      code: 'stale_config_paths',
      summary: '配置的微信数据路径在本机不存在（可能已更换电脑或移动了数据目录）',
      nextSteps: [cmd],
    }
  }
  if (!input.config.configured) {
    if (input.platform === 'win32' && !input.client.running && !input.client.viewFiltered) {
      return {
        code: 'wechat_not_running',
        summary: '尚未初始化，且未检测到正在运行的微信客户端 (Weixin.exe)',
        nextSteps: ['启动并登录微信桌面端', 'wx ready'],
      }
    }
    const cmd = input.platform === 'win32'
      ? 'wx ready'
      : (input.platform === 'darwin' ? 'wx raw dbkey --scan-macos --save' : 'wx raw capture-passphrase')
    return {
      code: 'not_initialized',
      summary: '环境依赖已就绪，但本机微信数据库尚未初始化',
      nextSteps: [cmd],
    }
  }
  if (!input.database.readable) {
    const cmd = input.platform === 'win32'
      ? 'wx ready --rescan'
      : (input.platform === 'darwin' ? 'wx raw dbkey --scan-macos --save' : 'wx raw capture-passphrase')
    return {
      code: 'db_unreadable',
      summary: input.database.error || '微信数据库当前不可读',
      nextSteps: [cmd],
    }
  }
  return {
    code: 'ok',
    summary: '就绪',
    nextSteps: [],
  }
}

async function collectClientInfo(configuredDbPath: string): Promise<DoctorClientInfo> {
  let running = false
  let viewFiltered = false
  let version: string | null = null
  let loadedDir: string | null = null
  let detectedDataRoot: string | null = null
  let detectedAccounts = 0

  try {
    const facts = await detectWechatClient()
    running = Boolean(facts.running)
    viewFiltered = Boolean(facts.viewFiltered)
    version = facts.version || null
    loadedDir = facts.loadedDirs?.[0] || null
    const hinted = facts.dataDirs?.[0] || ''
    if (hinted && existsSync(hinted)) {
      detectedDataRoot = dbPathService.resolveDataRoot(hinted) || hinted
    }
  } catch {
    // non-fatal probe on restricted/headless systems
  }

  if (!detectedDataRoot) {
    try {
      const def = dbPathService.getDefaultPath()
      if (def && existsSync(def)) {
        detectedDataRoot = dbPathService.resolveDataRoot(def) || def
      }
    } catch {
      // ignore
    }
  }

  if (!detectedDataRoot) {
    const profile = inspectOfficialProfiles()
    if (profile.exists && profile.rootPath) {
      detectedDataRoot = profile.rootPath
      detectedAccounts = profile.accounts.length
    }
  }

  if (!version && process.platform === 'linux') {
    version = detectLinuxUhVersion(detectedDataRoot || configuredDbPath || undefined)
  }

  if (detectedDataRoot && detectedAccounts === 0) {
    try {
      detectedAccounts = dbPathService.scanWxids(detectedDataRoot).length
    } catch {
      detectedAccounts = 0
    }
  }

  const dataDirMatchesConfig = configuredDbPath && detectedDataRoot
    ? normalizeComparablePath(configuredDbPath) === normalizeComparablePath(detectedDataRoot)
    : null

  return {
    running,
    viewFiltered,
    version,
    loadedDir,
    detectedDataRoot,
    detectedAccounts,
    dataDirMatchesConfig,
  }
}

export async function runDoctor(): Promise<DoctorReport> {
  const python = await checkPythonDeps()
  const dbPath = String(configService.get('dbPath') || '')
  const ntDbPath = String(configService.get('ntDbPath') || '')
  const contactDbPath = String(configService.get('contactDbPath') || '')
  const dbPathExists = Boolean(dbPath && existsSync(dbPath))
  const hasNtDbPath = Boolean(ntDbPath && existsSync(ntDbPath))
  const hasContactDbPath = Boolean(contactDbPath && existsSync(contactDbPath))
  const machineKeyMismatch = configService.hasMachineKeyMismatch()
  const stalePaths = Boolean((dbPath && !dbPathExists) || (ntDbPath && !hasNtDbPath))
  const config: DoctorReport['config'] = {
    configured: configService.isConfigured(),
    dataVersion: String(configService.get('dataVersion') || ''),
    hasDbPath: Boolean(dbPath),
    dbPathExists,
    hasNtDbPath,
    hasContactDbPath,
    hasDbKeyMap: Boolean(configService.get('dbKeyMap')),
    hasContactKey: Boolean(configService.get('contactKey') && configService.get('contactSalt')),
    stalePaths,
    machineKeyMismatch,
  }

  const client = await collectClientInfo(dbPath)

  let database: DoctorReport['database'] = { readable: false, sampleSessions: 0 }
  if (python.missing.length > 0) {
    database = { readable: false, sampleSessions: 0, error: `缺少 Python 依赖: ${python.missing.join(', ')}` }
  } else if (machineKeyMismatch) {
    database = { readable: false, sampleSessions: 0, error: '配置密钥来自其他电脑或用户名变更，无法在本机解密' }
  } else if (stalePaths) {
    database = { readable: false, sampleSessions: 0, error: '配置的微信数据路径在本机不存在' }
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

  const diagnosis = classifyDoctorDiagnosis({
    platform: process.platform,
    missingPythonDeps: python.missing,
    client,
    config,
    database,
  })
  const ok = diagnosis.code === 'ok'
  return {
    ok,
    nodeVersion: process.version,
    platform: process.platform,
    python,
    client,
    config,
    database,
    searchIndex,
    diagnosis,
  }
}

function applyScanResultToConfig(r: Record<string, any>, opts?: { forceUpdate?: boolean }): void {
  if (!r.ok || !r.keys || typeof r.keys !== 'object') return
  const forceUpdate = Boolean(opts?.forceUpdate)
  const hadMismatch = configService.hasMachineKeyMismatch()
  configService.set('dataVersion', '4.x')
  configService.set('dbKeyMap', JSON.stringify(mergeKeyMap(configService.get('dbKeyMap'), r.keys)))
  if (r.primary && (forceUpdate || hadMismatch || !configService.get('ntKey') || !configService.get('ntSalt'))) {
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
    { replaceStale: true },
  )
  if (fill.dbPath) configService.set('dbPath', fill.dbPath)
  if (fill.wxid) configService.set('wxid', fill.wxid)
  if (fill.ntDbPath) configService.set('ntDbPath', fill.ntDbPath)
  if (fill.contactDbPath) configService.set('contactDbPath', fill.contactDbPath)

  const contactPath = configService.get('contactDbPath')
  if (contactPath && existsSync(contactPath)) {
    try {
      const salt = readFileSync(contactPath).subarray(0, 16).toString('hex')
      const key = (r.keys as Record<string, string>)[salt]
      const currentSalt = configService.get('contactSalt')
      const currentKey = configService.get('contactKey')
      if (key && (forceUpdate || hadMismatch || !currentKey || !currentSalt || currentSalt !== salt)) {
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
    const existingDbPath = String(configService.get('dbPath') || '')
    const existingNtDbPath = String(configService.get('ntDbPath') || '')
    const machineMismatch = configService.hasMachineKeyMismatch()
    const hasStalePaths = Boolean(
      (existingDbPath && !existsSync(existingDbPath))
      || (existingNtDbPath && !existsSync(existingNtDbPath)),
    )
    const canTryFastPath = !opts.rescan && !machineMismatch && !hasStalePaths
    const initialProbe = canTryFastPath ? await chatService.listSessionsDetailed(undefined, 1) : null
    const explicitPassphrase = String(opts.passphrase || process.env.WX_LINUX_PASSPHRASE || '').trim()
    if (explicitPassphrase) {
      const ppRes = await verifyAndApplyLinuxPassphrase(explicitPassphrase, { profileRoot: opts.profileDir })
      if (!ppRes.ok) {
        keysStep = { ok: false, action: 'failed', detail: ppRes.error || '口令校验失败' }
      } else {
        const recheck = await chatService.listSessionsDetailed(undefined, 1)
        keysStep = recheck.failure
          ? {
              ok: false,
              action: 'failed',
              detail: `口令已通过 (${ppRes.passedCount}/${ppRes.totalCount}) 但读库失败: ${recheck.failure.message}`,
              verifiedCount: ppRes.passedCount,
              saltTotal: ppRes.totalCount,
            }
          : {
              ok: true,
              action: 'scanned',
              detail: `已校验并应用共享口令 (${ppRes.passedCount}/${ppRes.totalCount} 个库)`,
              verifiedCount: ppRes.passedCount,
              saltTotal: ppRes.totalCount,
            }
      }
    } else if (initialProbe && !initialProbe.failure && initialProbe.sessions.length > 0) {
      keysStep = { ok: true, action: 'fast-path', detail: '本地配置与数据库已可读（跳过重复扫描）' }
    } else if (process.platform !== 'win32') {
      const profile = inspectOfficialProfiles(opts.profileDir)
      const linuxHint = profile.exists
        ? `已发现 ${profile.accounts.length} 个账号目录 (${profile.rootPath})；请运行 wx ready --passphrase <64位hex> 或 wx raw capture-passphrase`
        : 'Linux 请先运行: wx raw capture-passphrase（或 wx ready --passphrase <64位hex> --profile-dir <xwechat_files>）'
      keysStep = {
        ok: false,
        action: 'failed',
        detail: process.platform === 'darwin'
          ? '非 Windows 平台请先运行: wx raw dbkey --scan-macos --save（或传 --passphrase <64位hex>）'
          : linuxHint,
      }
    } else {
      let clientRunning: boolean | null = null
      try {
        const facts = await detectWechatClient()
        if (!facts.viewFiltered) clientRunning = Boolean(facts.running)
      } catch {
        clientRunning = null
      }
      if (clientRunning === false) {
        keysStep = {
          ok: false,
          action: 'failed',
          detail: '未检测到正在运行的微信客户端 (Weixin.exe)，请先启动并登录微信桌面端，再运行: wx ready',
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
            const rawErr = String(parsed?.error || '内存扫描未命中（请确认微信桌面端已登录）')
            const hint = /OpenProcess|管理员/i.test(rawErr)
              ? '（请以管理员权限打开终端后重试 wx ready）'
              : ''
            keysStep = { ok: false, action: 'failed', detail: `${rawErr}${hint}` }
          } else {
            applyScanResultToConfig(parsed, { forceUpdate: Boolean(opts.rescan || machineMismatch || hasStalePaths) })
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
          const rawErr = String(e?.message || e).slice(0, 200)
          const hint = /OpenProcess|管理员|EACCES|EPERM/i.test(rawErr)
            ? '（请以管理员权限打开终端后重试 wx ready）'
            : ''
          keysStep = { ok: false, action: 'failed', detail: `${rawErr}${hint}` }
        }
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
