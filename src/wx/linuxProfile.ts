import { execFile } from 'node:child_process'
import { closeSync, type Dirent, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { dbPathService } from '../core/dbPathService.js'
import { configService } from '../services/configService.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { getPythonCommand } from '../utils/python.js'
import { createPythonProcessEnv } from '../utils/pythonProcessEnv.js'

const execFileAsync = promisify(execFile)

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8')

export interface ProfileDbFileInfo {
  relPath: string
  absPath: string
  sizeBytes: number
  hasWal: boolean
  headerKind: 'plaintext_sqlite' | 'encrypted_or_other' | 'empty' | 'unreadable'
}

export interface ProfileAccountInfo {
  accountDirName: string
  accountPath: string
  dbStoragePath: string
  hasKeyInfoDb: boolean
  dbCount: number
  walCount: number
  dbs: ProfileDbFileInfo[]
}

export interface OfficialProfileReport {
  platform: string
  rootPath: string
  exists: boolean
  sourceKind: 'explicit' | 'linux' | 'macos' | 'windows' | 'missing'
  linuxVersion: string | null
  accounts: ProfileAccountInfo[]
}

export function detectLinuxUhVersion(rootPath?: string): string | null {
  const candidates: string[] = [
    join(homedir(), '.xwechat', 'uh', 'uh.dat'),
  ]
  if (rootPath) {
    const abs = resolve(rootPath)
    candidates.unshift(
      join(dirname(abs), '.xwechat', 'uh', 'uh.dat'),
      join(abs, '.xwechat', 'uh', 'uh.dat'),
    )
  }
  for (const p of candidates) {
    if (!existsSync(p)) continue
    try {
      const raw = readFileSync(p, 'utf8')
      const m = raw.match(/\b(\d+\.\d+\.\d+\.\d+)\b/) || raw.match(/\b(4\.\d+\.\d+)\b/)
      if (m) return m[1]
    } catch {
      // ignore unreadable uh.dat
    }
  }
  return null
}

function classifySqliteHeader(filePath: string): ProfileDbFileInfo['headerKind'] {
  try {
    const st = statSync(filePath)
    if (st.size === 0) return 'empty'
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(16)
      const n = readSync(fd, buf, 0, 16, 0)
      if (n < 16) return 'encrypted_or_other'
      return buf.equals(SQLITE_MAGIC) ? 'plaintext_sqlite' : 'encrypted_or_other'
    } finally {
      closeSync(fd)
    }
  } catch {
    return 'unreadable'
  }
}

function walkDbFiles(dir: string, rootDir: string, out: ProfileDbFileInfo[], maxDepth = 4): void {
  if (maxDepth < 0 || !existsSync(dir)) return
  let entries: Dirent[] = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      walkDbFiles(full, rootDir, out, maxDepth - 1)
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.db')) {
      let sizeBytes = 0
      try { sizeBytes = statSync(full).size } catch { /* ignore */ }
      out.push({
        relPath: relative(rootDir, full).replace(/\\/g, '/'),
        absPath: full,
        sizeBytes,
        hasWal: existsSync(`${full}-wal`),
        headerKind: classifySqliteHeader(full),
      })
    }
  }
}

export function discoverDefaultProfileRoots(): Array<{ path: string; kind: OfficialProfileReport['sourceKind'] }> {
  const home = homedir()
  const list: Array<{ path: string; kind: OfficialProfileReport['sourceKind'] }> = []
  if (process.platform === 'linux') {
    list.push({ path: join(home, 'xwechat_files'), kind: 'linux' })
  } else if (process.platform === 'darwin') {
    list.push({
      path: join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat_files'),
      kind: 'macos',
    })
  } else if (process.platform === 'win32') {
    try {
      const def = dbPathService.getDefaultPath()
      if (def) list.push({ path: def, kind: 'windows' })
    } catch {
      // ignore
    }
    list.push({ path: join(home, 'Documents', 'xwechat_files'), kind: 'windows' })
    list.push({ path: join(home, 'xwechat_files'), kind: 'linux' })
  }
  return list
}

/**
 * Pure offline inspection of an official WeChat 4.x `xwechat_files` directory
 * (Linux, macOS, Windows, or a backed-up Linux profile copied to another OS).
 * Zero network calls, zero client writes, zero process attachment.
 */
export function inspectOfficialProfiles(customRoot?: string): OfficialProfileReport {
  let rootPath = ''
  let sourceKind: OfficialProfileReport['sourceKind'] = 'missing'

  if (customRoot?.trim()) {
    const abs = resolve(customRoot.trim())
    const normalized = existsSync(abs) ? (dbPathService.resolveDataRoot(abs) || abs) : abs
    rootPath = normalized
    sourceKind = 'explicit'
  } else {
    const candidates = discoverDefaultProfileRoots()
    for (const c of candidates) {
      if (existsSync(c.path)) {
        rootPath = c.path
        sourceKind = c.kind
        break
      }
    }
    if (!rootPath && candidates[0]) {
      rootPath = candidates[0].path
      sourceKind = 'missing'
    }
  }

  const linuxVersion = detectLinuxUhVersion(rootPath || undefined)
  if (!rootPath || !existsSync(rootPath)) {
    return {
      platform: process.platform,
      rootPath,
      exists: false,
      sourceKind: customRoot?.trim() ? 'explicit' : 'missing',
      linuxVersion,
      accounts: [],
    }
  }

  const accounts: ProfileAccountInfo[] = []
  let entries: Dirent[] = []
  try {
    entries = readdirSync(rootPath, { withFileTypes: true })
  } catch {
    entries = []
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    if (ent.name === 'all_users' || ent.name === 'Backup' || ent.name === 'WMPF') continue
    const accountPath = join(rootPath, ent.name)
    const dbStoragePath = join(accountPath, 'db_storage')
    if (!existsSync(dbStoragePath)) continue

    const dbs: ProfileDbFileInfo[] = []
    walkDbFiles(dbStoragePath, dbStoragePath, dbs)
    dbs.sort((a, b) => a.relPath.localeCompare(b.relPath))
    const keyInfoCandidate = join(rootPath, 'all_users', 'login', ent.name, 'key_info.db')
    const baseName = ent.name.replace(/_[0-9a-f]{4}$/i, '')
    const keyInfoAlt = join(rootPath, 'all_users', 'login', baseName, 'key_info.db')
    accounts.push({
      accountDirName: ent.name,
      accountPath,
      dbStoragePath,
      hasKeyInfoDb: existsSync(keyInfoCandidate) || existsSync(keyInfoAlt),
      dbCount: dbs.length,
      walCount: dbs.filter((d) => d.hasWal).length,
      dbs,
    })
  }

  return {
    platform: process.platform,
    rootPath,
    exists: true,
    sourceKind,
    linuxVersion,
    accounts,
  }
}

export function formatOfficialProfileReport(report: OfficialProfileReport): string {
  const lines = [
    `Official Profile (${report.sourceKind}): ${report.rootPath || '(not found)'}`,
    `exists=${report.exists ? 'Y' : 'N'} | platform=${report.platform}${report.linuxVersion ? ` | linuxVersion=${report.linuxVersion}` : ''} | accounts=${report.accounts.length}`,
  ]
  if (report.accounts.length === 0) {
    lines.push('（未检测到包含 db_storage/ 的官方微信 4.x 账号目录）')
    return lines.join('\n')
  }
  for (const acc of report.accounts) {
    const plain = acc.dbs.filter((d) => d.headerKind === 'plaintext_sqlite').length
    const enc = acc.dbs.filter((d) => d.headerKind === 'encrypted_or_other').length
    lines.push(`- ${acc.accountDirName}: dbs=${acc.dbCount} (encrypted=${enc}, plaintext=${plain}, wal=${acc.walCount}) | key_info.db=${acc.hasKeyInfoDb ? 'Y' : 'N'}`)
    for (const db of acc.dbs.slice(0, 12)) {
      lines.push(`    · ${db.relPath} (${Math.round(db.sizeBytes / 1024)} KB${db.hasWal ? ', +WAL' : ''}, ${db.headerKind})`)
    }
    if (acc.dbs.length > 12) {
      lines.push(`    … 其余 ${acc.dbs.length - 12} 个库（加 --format json 查看全量）`)
    }
  }
  return lines.join('\n')
}

export interface PassphraseApplyResult {
  ok: boolean
  rootPath: string
  passedCount: number
  totalCount: number
  applied: boolean
  error?: string
  raw?: Record<string, any>
}

export function isValidPassphraseHex(value: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(String(value || '').trim())
}

function parseLastJsonLine(raw: string): Record<string, any> | null {
  const lines = String(raw || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue
    try { return JSON.parse(lines[i]) } catch { /* continue */ }
  }
  return null
}

/**
 * Verifies a 64-char hex WeChat 4.1.12+ shared passphrase against all DBs under a profile root
 * (passing the secret via env `WEFLOW_NT_PASSPHRASE` rather than argv) and optionally saves
 * the verified root/paths/passphrase into `configService`.
 */
export async function verifyAndApplyLinuxPassphrase(
  passphraseHex: string,
  opts: { profileRoot?: string; dryRun?: boolean } = {},
): Promise<PassphraseApplyResult> {
  const cleanHex = String(passphraseHex || '').trim().toLowerCase()
  if (!isValidPassphraseHex(cleanHex)) {
    return {
      ok: false,
      rootPath: opts.profileRoot || '',
      passedCount: 0,
      totalCount: 0,
      applied: false,
      error: 'passphrase 必须是 64 位十六进制字符串',
    }
  }

  const report = inspectOfficialProfiles(opts.profileRoot)
  if (!report.exists || report.accounts.length === 0) {
    return {
      ok: false,
      rootPath: report.rootPath,
      passedCount: 0,
      totalCount: 0,
      applied: false,
      error: `未找到可用的官方微信账号目录: ${report.rootPath || '(空)'}`,
    }
  }

  const pkgRoot = resolvePackageRoot(import.meta.url)
  const script = join(pkgRoot, 'scripts', 'nt_decrypt.py')
  try {
    const { stdout } = await execFileAsync(
      getPythonCommand(),
      [script, 'verify-passphrase-all', '--root', report.rootPath, '--json'],
      {
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
        env: createPythonProcessEnv({ WEFLOW_NT_PASSPHRASE: cleanHex }),
      },
    )
    const parsed = parseLastJsonLine(stdout)
    const passed = Number(parsed?.matched ?? parsed?.passed ?? parsed?.verified ?? 0) || 0
    const total = Number(parsed?.total ?? parsed?.checked ?? 0) || 0
    if (!parsed || passed === 0) {
      return {
        ok: false,
        rootPath: report.rootPath,
        passedCount: passed,
        totalCount: total,
        applied: false,
        error: String(parsed?.error || `口令校验未通过 (${passed}/${total})`),
        raw: parsed || undefined,
      }
    }

    let applied = false
    if (!opts.dryRun) {
      const account = report.accounts[0]
      const msgDb = account.dbs.find((d) => /^message\/message_0\.db$/i.test(d.relPath))
        || account.dbs.find((d) => /message.*\.db$/i.test(d.relPath))
      const contactDb = account.dbs.find((d) => /^contact\/contact\.db$/i.test(d.relPath))
        || account.dbs.find((d) => /contact\.db$/i.test(d.relPath))

      configService.set('dataVersion', '4.x')
      configService.set('dbPath', report.rootPath)
      configService.set('wxid', basename(account.accountPath))
      configService.set('favPassphrase', cleanHex)
      if (msgDb) configService.set('ntDbPath', msgDb.absPath)
      if (contactDb) configService.set('contactDbPath', contactDb.absPath)
      applied = true
    }

    return {
      ok: true,
      rootPath: report.rootPath,
      passedCount: passed,
      totalCount: total,
      applied,
      raw: parsed,
    }
  } catch (err: any) {
    return {
      ok: false,
      rootPath: report.rootPath,
      passedCount: 0,
      totalCount: 0,
      applied: false,
      error: String(err?.message || err).replace(cleanHex, '***').slice(0, 220),
    }
  }
}
