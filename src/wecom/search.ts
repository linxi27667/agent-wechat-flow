import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { removeDirQuietly, removeFileQuietly } from '../utils/quietFs.js'
import type { SearchHitPayload, SearchPayload, WxChatType } from '../wx/format.js'
import { defaultWecomIndexRoot } from './bridge.js'
import { execSqliteBatch, openSqliteDb } from './nodeSqlite.js'
import type { WecomStore } from './store.js'

export interface WecomIndexStatus {
  built: boolean
  rows?: number
  builtAt?: string
  stale?: boolean
  error?: string
  indexPath?: string
}

export interface WecomSearchOptions {
  query: string
  scope?: WxChatType
  chat?: string
  sinceSec?: number
  untilSec?: number
  limit?: number
  matchAll?: boolean
  withText?: boolean
}

function indexPathForSource(sourceId: string): string {
  return join(defaultWecomIndexRoot(), `${sourceId}.sqlite`)
}

export function getWecomIndexStatus(sourceId: string, currentFingerprint?: string): WecomIndexStatus {
  const idxPath = indexPathForSource(sourceId)
  if (!existsSync(idxPath)) {
    return { built: false, indexPath: idxPath }
  }
  const db = openSqliteDb(idxPath, true)
  try {
    const metaRows = db.prepare('SELECT k, v FROM wecom_meta').all()
    const meta = new Map<string, string>()
    for (const r of metaRows) meta.set(String(r.k), String(r.v))
    const cnt = db.prepare('SELECT COUNT(*) AS c FROM wecom_msgs').get()
    const rows = Number(cnt?.c ?? 0)
    const fp = meta.get('fingerprint')
    return {
      built: true,
      rows,
      builtAt: meta.get('builtAt'),
      stale: Boolean(currentFingerprint && fp !== currentFingerprint),
      indexPath: idxPath,
    }
  } catch (e: any) {
    return { built: false, error: String(e?.message || e), indexPath: idxPath }
  } finally {
    db.close()
  }
}

function tryIncrementalUpdateIndex(
  idxPath: string,
  fingerprint: string,
  store: WecomStore,
): WecomIndexStatus | null {
  if (!existsSync(idxPath)) return null
  let prevMaxId = 0
  let prevTotalRows = 0
  let idxDb: ReturnType<typeof openSqliteDb> | null = null
  try {
    idxDb = openSqliteDb(idxPath, false)
    const metaRows = idxDb.prepare('SELECT k, v FROM wecom_meta').all()
    const meta = new Map<string, string>()
    for (const r of metaRows) meta.set(String(r.k), String(r.v))
    prevMaxId = Number(meta.get('maxMessageId') || 0)
    prevTotalRows = Number(meta.get('totalMessageRows') || 0)
    if (prevMaxId <= 0 || prevTotalRows <= 0) {
      idxDb.close()
      return null
    }
    if (meta.get('fingerprint') === fingerprint) {
      const cnt = idxDb.prepare('SELECT COUNT(*) AS c FROM wecom_msgs').get()
      idxDb.close()
      return {
        built: true,
        rows: Number(cnt?.c ?? 0),
        builtAt: meta.get('builtAt'),
        stale: false,
        indexPath: idxPath,
      }
    }

    const stats = store.getMessageTableStats()
    if (stats.count < prevTotalRows || stats.maxMessageId < prevMaxId) {
      idxDb.close()
      return null
    }
    if (stats.maxMessageId === prevMaxId && stats.count === prevTotalRows) {
      const builtAt = new Date().toISOString()
      idxDb.prepare("INSERT OR REPLACE INTO wecom_meta (k, v) VALUES ('fingerprint', ?)").run(fingerprint)
      idxDb.prepare("INSERT OR REPLACE INTO wecom_meta (k, v) VALUES ('builtAt', ?)").run(builtAt)
      const cnt = idxDb.prepare('SELECT COUNT(*) AS c FROM wecom_msgs').get()
      idxDb.close()
      return {
        built: true,
        rows: Number(cnt?.c ?? 0),
        builtAt,
        stale: false,
        indexPath: idxPath,
      }
    }

    const deltaRows = store.extractIndexableRowsSince(prevMaxId)
    const hasFts = Boolean(
      idxDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wecom_fts'").get(),
    )
    execSqliteBatch(idxDb, 'BEGIN')
    const insMsg = idxDb.prepare(
      `INSERT INTO wecom_msgs (local_id, talker, display_name, kind, sender, create_time, content_type, media_kind, body, body_lower)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insFts = hasFts
      ? idxDb.prepare('INSERT INTO wecom_fts (rowid, body, display_name) VALUES (?, ?, ?)')
      : null
    for (const r of deltaRows) {
      const res = insMsg.run(
        r.localId,
        r.talker,
        r.displayName,
        r.kind,
        r.sender,
        r.createTime,
        r.contentType,
        r.mediaKind,
        r.body,
        r.body.toLowerCase(),
      )
      insFts?.run(Number(res.lastInsertRowid), r.body, r.displayName)
    }
    const builtAt = new Date().toISOString()
    const upsertMeta = idxDb.prepare('INSERT OR REPLACE INTO wecom_meta (k, v) VALUES (?, ?)')
    upsertMeta.run('fingerprint', fingerprint)
    upsertMeta.run('builtAt', builtAt)
    upsertMeta.run('maxMessageId', String(stats.maxMessageId))
    upsertMeta.run('totalMessageRows', String(stats.count))
    const cnt = idxDb.prepare('SELECT COUNT(*) AS c FROM wecom_msgs').get()
    upsertMeta.run('rowCount', String(Number(cnt?.c ?? 0)))
    execSqliteBatch(idxDb, 'COMMIT')
    idxDb.close()
    return {
      built: true,
      rows: Number(cnt?.c ?? 0),
      builtAt,
      stale: false,
      indexPath: idxPath,
    }
  } catch {
    try {
      idxDb?.close()
    } catch {
      // ignore close errors
    }
    return null
  }
}

export function buildWecomSearchIndex(
  sourceId: string,
  fingerprint: string,
  store: WecomStore,
  force = false,
): WecomIndexStatus {
  const idxPath = indexPathForSource(sourceId)
  if (!force) {
    const status = getWecomIndexStatus(sourceId, fingerprint)
    if (status.built && !status.stale) return status
    const inc = tryIncrementalUpdateIndex(idxPath, fingerprint, store)
    if (inc) return inc
  }

  const root = defaultWecomIndexRoot()
  mkdirSync(root, { recursive: true })
  const tmpPath = `${idxPath}.tmp`
  removeFileQuietly(tmpPath)

  const stats = store.getMessageTableStats()
  const rows = store.extractAllIndexableRows()
  const db = openSqliteDb(tmpPath, false)
  try {
    execSqliteBatch(db, `
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      CREATE TABLE wecom_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE wecom_msgs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        local_id INTEGER NOT NULL,
        talker TEXT NOT NULL,
        display_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        sender TEXT NOT NULL,
        create_time INTEGER NOT NULL,
        content_type INTEGER NOT NULL,
        media_kind TEXT,
        body TEXT NOT NULL,
        body_lower TEXT NOT NULL
      );
    `)
    // Node 22.13 bundled sqlite omits FTS5 on some platforms; searchWecomIndex queries wecom_msgs directly.
    let ftsEnabled = false
    try {
      execSqliteBatch(db, "CREATE VIRTUAL TABLE wecom_fts USING fts5(body, display_name, tokenize='unicode61');")
      ftsEnabled = true
    } catch {
      ftsEnabled = false
    }

    execSqliteBatch(db, 'BEGIN')
    const insMsg = db.prepare(
      `INSERT INTO wecom_msgs (local_id, talker, display_name, kind, sender, create_time, content_type, media_kind, body, body_lower)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insFts = ftsEnabled
      ? db.prepare('INSERT INTO wecom_fts (rowid, body, display_name) VALUES (?, ?, ?)')
      : null
    for (const r of rows) {
      const res = insMsg.run(
        r.localId,
        r.talker,
        r.displayName,
        r.kind,
        r.sender,
        r.createTime,
        r.contentType,
        r.mediaKind,
        r.body,
        r.body.toLowerCase(),
      )
      insFts?.run(Number(res.lastInsertRowid), r.body, r.displayName)
    }

    const builtAt = new Date().toISOString()
    const insMeta = db.prepare('INSERT INTO wecom_meta (k, v) VALUES (?, ?)')
    insMeta.run('fingerprint', fingerprint)
    insMeta.run('builtAt', builtAt)
    insMeta.run('rowCount', String(rows.length))
    insMeta.run('maxMessageId', String(stats.maxMessageId))
    insMeta.run('totalMessageRows', String(stats.count))
    execSqliteBatch(db, 'COMMIT')
    execSqliteBatch(db, 'CREATE INDEX idx_wecom_msgs_time ON wecom_msgs(create_time DESC, talker)')
  } finally {
    db.close()
  }

  removeFileQuietly(idxPath)
  renameSync(tmpPath, idxPath)

  return {
    built: true,
    rows: rows.length,
    builtAt: new Date().toISOString(),
    stale: false,
    indexPath: idxPath,
  }
}

export function cleanWecomSearchIndex(): boolean {
  const root = defaultWecomIndexRoot()
  if (!existsSync(root)) return false
  removeDirQuietly(root)
  return !existsSync(root)
}

function makeSnippet(text: string, terms: string[], maxLen = 160): string {
  if (text.length <= maxLen) return text
  const lower = text.toLowerCase()
  let firstIdx = -1
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase())
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) firstIdx = idx
  }
  if (firstIdx <= 40) return `${text.slice(0, maxLen)}…`
  const start = Math.max(0, firstIdx - 40)
  return `…${text.slice(start, start + maxLen)}…`
}

export function searchWecomIndex(
  sourceId: string,
  fingerprint: string,
  store: WecomStore,
  opts: WecomSearchOptions,
): SearchPayload {
  const t0 = Date.now()
  const terms = opts.query.trim().split(/\s+/).filter(Boolean)
  const limit = opts.limit && opts.limit > 0 ? opts.limit : 20

  const status = buildWecomSearchIndex(sourceId, fingerprint, store, false)
  const idxPath = status.indexPath || indexPathForSource(sourceId)
  const db = openSqliteDb(idxPath, true)
  try {
    const where: string[] = []
    const params: unknown[] = []

    if (terms.length > 0) {
      const termExprs = terms.map(() => 'INSTR(body_lower, ?) > 0')
      const joiner = opts.matchAll ? ' AND ' : ' OR '
      where.push(`(${termExprs.join(joiner)})`)
      for (const term of terms) params.push(term.toLowerCase())
    }
    if (opts.scope && opts.scope !== 'all') {
      where.push('kind = ?')
      params.push(opts.scope)
    }
    if (opts.sinceSec !== undefined) {
      where.push('create_time >= ?')
      params.push(opts.sinceSec)
    }
    if (opts.untilSec !== undefined) {
      where.push('create_time <= ?')
      params.push(opts.untilSec)
    }
    if (opts.chat && opts.chat.trim()) {
      const chatTerms = opts.chat.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      if (chatTerms.length > 0) {
        where.push(`(${chatTerms.map(() => '(LOWER(display_name) LIKE ? OR LOWER(talker) LIKE ?)').join(' OR ')})`)
        for (const c of chatTerms) {
          params.push(`%${c}%`, `%${c}%`)
        }
      }
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const sql = `
      SELECT local_id AS localId, talker, display_name AS displayName, kind, sender,
             create_time AS createTime, media_kind AS mediaKind, body
      FROM wecom_msgs
      ${whereSql}
      ORDER BY create_time DESC, local_id DESC
      LIMIT ?
    `
    const rows = db.prepare(sql).all(...params, limit + 1)
    const truncated = rows.length > limit
    const sliced = truncated ? rows.slice(0, limit) : rows

    const hits: SearchHitPayload[] = sliced.map((r) => {
      const rawBody = String(r.body || '')
      const sender = String(r.sender || '')
      const fullText = sender && !rawBody.startsWith(`${sender}:`) ? `${sender}: ${rawBody}` : rawBody
      return {
        talker: String(r.talker),
        displayName: String(r.displayName || r.talker),
        kind: String(r.kind || 'dm'),
        time: Number(r.createTime || 0),
        localId: Number(r.localId || 0),
        snippet: makeSnippet(fullText, terms),
        ...(opts.withText ? { text: fullText } : {}),
        ...(r.mediaKind ? { media: { kind: String(r.mediaKind) } } : {}),
      }
    })

    const indexedRows = status.rows ?? hits.length
    return {
      success: true,
      query: terms,
      scope: opts.scope || 'all',
      elapsedMs: Date.now() - t0,
      coverage: { indexed: indexedRows, total: indexedRows, percent: 100 },
      hits,
      truncated,
    }
  } finally {
    db.close()
  }
}
