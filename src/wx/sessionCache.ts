import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ChatSession } from '../types.js'

interface CachedSessionsFile {
  version: 1
  stamp: string
  savedAt: number
  sessions: ChatSession[]
}

function defaultWxCacheRoot(): string {
  const base = process.env.LOCALAPPDATA || homedir()
  return join(base, 'agent-wechat-flow', 'wx-cache')
}

function cachePathForDb(ntDbPath: string, contactDbPath: string | null): string {
  const hash = createHash('sha1')
    .update(`${ntDbPath.toLowerCase()}|${(contactDbPath || '').toLowerCase()}`)
    .digest('hex')
    .slice(0, 12)
  return join(defaultWxCacheRoot(), `sessions-${hash}.json`)
}

function fileStamp(p: string | null): string {
  if (!p) return '-'
  try {
    const st = statSync(p, { bigint: true })
    return `${st.size}:${st.mtimeNs}`
  } catch {
    return '-'
  }
}

/**
 * Computes a fast <1ms filesystem stamp over session.db(+wal) and contact.db(+wal)
 * (all relative to ntDbPath `<storage>/message/message_0.db` -> `<storage>/session/session.db`).
 */
export function computeWxSessionStamp(ntDbPath: string, contactDbPath: string | null): string {
  const storageRoot = join(ntDbPath, '..', '..')
  const sessDb = join(storageRoot, 'session', 'session.db')
  const sessWal = `${sessDb}-wal`
  const contactWal = contactDbPath ? `${contactDbPath}-wal` : null
  return [
    fileStamp(sessDb),
    fileStamp(sessWal),
    fileStamp(contactDbPath),
    fileStamp(contactWal),
  ].join('|')
}

export function loadWxSessionDiskCache(
  ntDbPath: string,
  contactDbPath: string | null,
): ChatSession[] | null {
  if (process.env.WX_NO_CACHE === '1') return null
  const p = cachePathForDb(ntDbPath, contactDbPath)
  if (!existsSync(p)) return null
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as CachedSessionsFile
    if (!raw || raw.version !== 1 || !Array.isArray(raw.sessions)) return null
    const curStamp = computeWxSessionStamp(ntDbPath, contactDbPath)
    if (curStamp === '-|-|-|-' || raw.stamp !== curStamp) return null
    return raw.sessions
  } catch {
    return null
  }
}

export function saveWxSessionDiskCache(
  ntDbPath: string,
  contactDbPath: string | null,
  sessions: ChatSession[],
): void {
  if (process.env.WX_NO_CACHE === '1') return
  try {
    const stamp = computeWxSessionStamp(ntDbPath, contactDbPath)
    if (stamp === '-|-|-|-') return
    const p = cachePathForDb(ntDbPath, contactDbPath)
    mkdirSync(defaultWxCacheRoot(), { recursive: true })
    const payload: CachedSessionsFile = {
      version: 1,
      stamp,
      savedAt: Date.now(),
      sessions,
    }
    writeFileSync(p, JSON.stringify(payload), 'utf8')
  } catch {
    // non-fatal disk cache write
  }
}
