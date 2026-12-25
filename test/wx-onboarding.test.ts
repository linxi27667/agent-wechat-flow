import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { buildPipInstallArgs } from '../src/services/setupVenv.js'
import { ntPathsFromScan } from '../src/utils/keyMapMerge.js'
import { formatCapabilitiesText, type PlatformCapabilities } from '../src/wx/capabilities.js'
import { classifyDoctorDiagnosis, type DoctorClientInfo, type DoctorReport } from '../src/wx/ready.js'

const baseClient: DoctorClientInfo = {
  running: true,
  viewFiltered: false,
  version: '4.2.1.57',
  loadedDir: null,
  detectedDataRoot: 'C:\\Users\\demo\\Documents\\xwechat_files',
  detectedAccounts: 1,
  dataDirMatchesConfig: true,
}

const baseConfig: DoctorReport['config'] = {
  configured: true,
  dataVersion: '4.x',
  hasDbPath: true,
  dbPathExists: true,
  hasNtDbPath: true,
  hasContactDbPath: true,
  hasDbKeyMap: true,
  hasContactKey: true,
  stalePaths: false,
  machineKeyMismatch: false,
}

const baseDb: DoctorReport['database'] = {
  readable: true,
  sampleSessions: 1,
}

test('classifyDoctorDiagnosis covers all 7 diagnosis codes accurately', () => {
  const ok = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: [],
    client: baseClient,
    config: baseConfig,
    database: baseDb,
  })
  assert.equal(ok.code, 'ok')
  assert.deepEqual(ok.nextSteps, [])

  const missingDeps = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: ['sqlcipher3', 'cryptography'],
    client: baseClient,
    config: { ...baseConfig, configured: false },
    database: { readable: false, sampleSessions: 0 },
  })
  assert.equal(missingDeps.code, 'missing_python_deps')
  assert.deepEqual(missingDeps.nextSteps, ['wx ready'])

  const mismatch = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: [],
    client: baseClient,
    config: { ...baseConfig, configured: false, machineKeyMismatch: true },
    database: { readable: false, sampleSessions: 0 },
  })
  assert.equal(mismatch.code, 'machine_key_mismatch')
  assert.deepEqual(mismatch.nextSteps, ['wx ready --rescan'])

  const stale = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: [],
    client: baseClient,
    config: { ...baseConfig, stalePaths: true, dbPathExists: false },
    database: { readable: false, sampleSessions: 0 },
  })
  assert.equal(stale.code, 'stale_config_paths')
  assert.deepEqual(stale.nextSteps, ['wx ready --rescan'])

  const stopped = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: [],
    client: { ...baseClient, running: false, viewFiltered: false },
    config: { ...baseConfig, configured: false },
    database: { readable: false, sampleSessions: 0 },
  })
  assert.equal(stopped.code, 'wechat_not_running')
  assert.ok(stopped.nextSteps.includes('wx ready'))

  const notInit = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: [],
    client: baseClient,
    config: { ...baseConfig, configured: false },
    database: { readable: false, sampleSessions: 0 },
  })
  assert.equal(notInit.code, 'not_initialized')
  assert.deepEqual(notInit.nextSteps, ['wx ready'])

  const notInitFiltered = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: [],
    client: { ...baseClient, running: false, viewFiltered: true },
    config: { ...baseConfig, configured: false },
    database: { readable: false, sampleSessions: 0 },
  })
  assert.equal(notInitFiltered.code, 'not_initialized')

  const unreadable = classifyDoctorDiagnosis({
    platform: 'win32',
    missingPythonDeps: [],
    client: baseClient,
    config: baseConfig,
    database: { readable: false, sampleSessions: 0, error: 'HMAC mismatch' },
  })
  assert.equal(unreadable.code, 'db_unreadable')
  assert.equal(unreadable.summary, 'HMAC mismatch')
  assert.deepEqual(unreadable.nextSteps, ['wx ready --rescan'])
})

test('ntPathsFromScan replaceStale replaces missing old-machine paths and keeps existing valid ones', () => {
  const newRoot = 'C:\\Users\\new\\Documents\\xwechat_files'
  const newStorage = `${newRoot}\\wxid_new\\db_storage`
  const newMsg = `${newStorage}\\message\\message_0.db`
  const newContact = `${newStorage}\\contact\\contact.db`
  const existingSet = new Set([newRoot, newStorage, newMsg, newContact])

  const replaced = ntPathsFromScan(
    { dbStorage: newStorage, messageDb: newMsg, wxid: 'wxid_new' },
    {
      dbPath: 'D:\\OldPC\\xwechat_files',
      wxid: 'wxid_old',
      ntDbPath: 'D:\\OldPC\\xwechat_files\\wxid_old\\db_storage\\message\\message_0.db',
      contactDbPath: 'D:\\OldPC\\xwechat_files\\wxid_old\\db_storage\\contact\\contact.db',
    },
    (p) => existingSet.has(p),
    (...parts) => parts.join('\\'),
    { replaceStale: true },
  )
  assert.equal(replaced.dbPath, newRoot)
  assert.equal(replaced.wxid, 'wxid_new')
  assert.equal(replaced.ntDbPath, newMsg)
  assert.equal(replaced.contactDbPath, newContact)

  const kept = ntPathsFromScan(
    { dbStorage: newStorage, messageDb: newMsg, wxid: 'wxid_new' },
    {
      dbPath: newRoot,
      wxid: 'wxid_old',
      ntDbPath: newMsg,
      contactDbPath: newContact,
    },
    (p) => existingSet.has(p),
    (...parts) => parts.join('\\'),
    { replaceStale: true },
  )
  assert.equal(kept.dbPath, undefined)
  assert.equal(kept.wxid, undefined)
  assert.equal(kept.ntDbPath, undefined)
  assert.equal(kept.contactDbPath, undefined)
})

test('buildPipInstallArgs uses Tsinghua mirror only on retry when PIP_INDEX_URL is unset', () => {
  const first = buildPipInstallArgs(['lxml', 'cryptography'], 1, {})
  assert.deepEqual(first, ['-m', 'pip', 'install', '--disable-pip-version-check', 'lxml', 'cryptography'])

  const retryDefault = buildPipInstallArgs(['lxml'], 2, {})
  assert.ok(retryDefault.includes('https://pypi.tuna.tsinghua.edu.cn/simple'))
  assert.ok(retryDefault.includes('--trusted-host'))
  assert.equal(retryDefault[retryDefault.length - 1], 'lxml')

  const retryCustom = buildPipInstallArgs(['lxml'], 2, { PIP_INDEX_URL: 'https://mirror.example/simple' })
  assert.ok(!retryCustom.includes('https://pypi.tuna.tsinghua.edu.cn/simple'))
})

test('ConfigService reports machine key mismatch and isConfigured=false for foreign lock: ciphertext', () => {
  const home = mkdtempSync(join(tmpdir(), 'wx-machine-mismatch-'))
  try {
    mkdirSync(join(home, '.weflow-cli'), { recursive: true })
    writeFileSync(
      join(home, '.weflow-cli', 'config.json'),
      JSON.stringify({
        dbPath: 'C:\\Users\\other\\Documents\\xwechat_files',
        ntDbPath: 'C:\\Users\\other\\Documents\\xwechat_files\\wxid_other\\db_storage\\message\\message_0.db',
        dbKeyMap: 'lock:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        ntKey: 'lock:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        ntSalt: '11'.repeat(16),
      }),
      'utf8',
    )
    const res = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        "import { configService } from './src/services/configService.ts'; console.log(JSON.stringify({ configured: configService.isConfigured(), mismatch: configService.hasMachineKeyMismatch() }))",
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    )
    assert.equal(res.status, 0, res.stderr || res.stdout)
    const parsed = JSON.parse(String(res.stdout).trim().split(/\r?\n/).pop() || '{}')
    assert.equal(parsed.configured, false)
    assert.equal(parsed.mismatch, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('formatCapabilitiesText omits MISSING_AGENT_DESKTOP when builtin-win32 engine is available', () => {
  const baseCap: PlatformCapabilities = {
    delivery: {
      desktopEngine: { available: true, mode: 'builtin-win32', detail: 'ok' },
      desktopBridge: { available: true, agentDesktopReady: false, dir: 'C:\\stub' },
      riskCooldown: { wechat: false, wecom: false },
      webhookAliases: 0,
      sendLedgerEntries: 2,
      unresolvedSendCount: 0,
      ledgerStatus: 'ok',
    },
    multimodal: {
      docPython: 'python',
      docEngines: { pymupdf: true, pypdf: true, openpyxl: true, docx: true, pptx: true },
      ffmpeg: true,
      wxDatKeyCached: true,
    },
  }
  const okTxt = formatCapabilitiesText(baseCap)
  assert.doesNotMatch(okTxt, /MISSING_AGENT_DESKTOP/)
  assert.match(okTxt, /desktopEngine=builtin-win32\(OK\)/)

  const missingTxt = formatCapabilitiesText({
    ...baseCap,
    delivery: {
      ...baseCap.delivery,
      desktopEngine: { available: false, mode: 'none', detail: 'missing' },
    },
  })
  assert.match(missingTxt, /externalBridge=MISSING_AGENT_DESKTOP/)
})
