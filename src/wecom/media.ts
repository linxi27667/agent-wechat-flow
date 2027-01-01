import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import type { MediaRecord } from '../services/exportService.js'
import type { Message } from '../types.js'
import { openSqliteDb } from './nodeSqlite.js'
import type { WecomMessageWithSender } from './store.js'

export interface WecomMediaHit {
  localId: number
  createTime: number
  kind: string
  name: string
  path: string
  sizeBytes: number
  matchedBy: 'mapping-key' | 'mapping-thumb' | 'mapping-md5' | 'month+name' | 'name' | 'md5-hint'
}

interface CacheEntry {
  path: string
  name: string
  lowerName: string
  dirParts: string[]
  kind: string
  sizeBytes: number
}

interface MappingEntry {
  kind: string
  path: string
  name: string
  isThumb: boolean
}

interface CacheMappingIndex {
  byKey: Map<string, MappingEntry>
  byMd5: Map<string, MappingEntry>
}

const CACHE_SUBDIRS: ReadonlyArray<{ rel: string; kind: string }> = [
  { rel: join('Cache', 'File'), kind: 'file' },
  { rel: join('Cache', 'Image'), kind: 'image' },
  { rel: join('Cache', 'Video'), kind: 'video' },
  { rel: join('Cache', 'Voice'), kind: 'voice' },
]

const MAPPING_TYPE_DIR: Record<number, { rel: string; kind: string }> = {
  1: { rel: join('Cache', 'File'), kind: 'file' },
  2: { rel: join('Cache', 'Image'), kind: 'image' },
  3: { rel: join('Cache', 'Voice'), kind: 'voice' },
  4: { rel: join('Cache', 'Video'), kind: 'video' },
}

export function loadCacheMappingIndex(accountRoot: string): CacheMappingIndex {
  const byKey = new Map<string, MappingEntry>()
  const byMd5 = new Map<string, MappingEntry>()
  const mappingDir = join(accountRoot, 'CacheMapping')
  if (!existsSync(mappingDir)) return { byKey, byMd5 }

  let dbFiles: string[] = []
  try {
    dbFiles = readdirSync(mappingDir)
      .filter((n) => n.toLowerCase().endsWith('.db'))
      .map((n) => join(mappingDir, n))
  } catch {
    return { byKey, byMd5 }
  }

  for (const dbPath of dbFiles) {
    let db
    try {
      db = openSqliteDb(dbPath, true)
      const rows = db
        .prepare('SELECT type, key, file_name, file_md5 FROM mapping WHERE file_name IS NOT NULL')
        .all()
      for (const r of rows) {
        const typ = Number(r.type || 0)
        const spec = MAPPING_TYPE_DIR[typ]
        const rawKey = String(r.key || '').trim()
        const rawFile = String(r.file_name || '').trim()
        const rawMd5 = String(r.file_md5 || '').trim().toLowerCase()
        if (!spec || !rawFile) continue
        const relParts = rawFile.split(/[\\/]+/).filter(Boolean)
        const fullPath = isAbsolute(rawFile) ? rawFile : join(accountRoot, spec.rel, ...relParts)
        const isThumb = rawKey.endsWith('_thumb')
        const baseKey = isThumb ? rawKey.slice(0, -'_thumb'.length) : rawKey
        const entry: MappingEntry = {
          kind: spec.kind,
          path: fullPath,
          name: basename(fullPath),
          isThumb,
        }
        if (rawKey && !byKey.has(rawKey)) {
          byKey.set(rawKey, entry)
        }
        if (baseKey) {
          const prev = byKey.get(baseKey)
          if (!prev || (prev.isThumb && !entry.isThumb)) {
            byKey.set(baseKey, entry)
          }
        }
        if (rawMd5 && /^[0-9a-f]{32}$/.test(rawMd5)) {
          const prev = byMd5.get(rawMd5)
          if (!prev || (prev.isThumb && !entry.isThumb)) {
            byMd5.set(rawMd5, entry)
          }
        }
      }
    } catch {
      // ignore corrupted/locked auxiliary cache db
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close errors
      }
    }
  }
  return { byKey, byMd5 }
}

function walkCacheDir(dir: string, kind: string, depth: number, out: CacheEntry[]): void {
  if (depth > 4 || !existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name.toLowerCase() === 'imagetranslate') continue
      walkCacheDir(full, kind, depth + 1, out)
    } else if (e.isFile()) {
      let sizeBytes = 0
      try {
        sizeBytes = statSync(full).size
      } catch {
        // ignore stat errors
      }
      if (sizeBytes <= 0) continue
      const lowerName = e.name.toLowerCase()
      const dirParts = full.toLowerCase().split(/[\\/]/)
      out.push({ path: full, name: e.name, lowerName, dirParts, kind, sizeBytes })
    }
  }
}

export function indexWecomCacheFiles(accountRoot: string): {
  byLowerName: Map<string, CacheEntry[]>
  byStemMd5: Map<string, CacheEntry>
  allCount: number
} {
  const entries: CacheEntry[] = []
  for (const { rel, kind } of CACHE_SUBDIRS) {
    walkCacheDir(join(accountRoot, rel), kind, 0, entries)
  }

  const byLowerName = new Map<string, CacheEntry[]>()
  const byStemMd5 = new Map<string, CacheEntry>()

  for (const item of entries) {
    const list = byLowerName.get(item.lowerName) || []
    list.push(item)
    byLowerName.set(item.lowerName, list)

    const m = /^([0-9a-f]{32})/i.exec(item.lowerName)
    if (m) {
      const hash = m[1].toLowerCase()
      const existing = byStemMd5.get(hash)
      if (
        !existing ||
        item.lowerName.endsWith('.jpg') ||
        item.lowerName.endsWith('.png') ||
        !existing.lowerName.includes('.')
      ) {
        byStemMd5.set(hash, item)
      }
    }
  }
  return { byLowerName, byStemMd5, allCount: entries.length }
}

function monthDirFromSec(sec: number): string | null {
  if (!Number.isFinite(sec) || sec <= 0) return null
  const d = new Date(sec * 1000)
  if (Number.isNaN(d.getTime())) return null
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function normalizeKindFromMessage(m: Message, hintKind?: string): MediaRecord['kind'] {
  if (hintKind === 'image' || m.mediaType === '图片') return 'image'
  if (hintKind === 'voice' || m.mediaType === '语音') return 'voice'
  return 'file'
}

function displayKindFromMessage(m: Message, hintKind?: string): string {
  if (hintKind) return hintKind
  if (m.mediaType === '图片') return 'image'
  if (m.mediaType === '文件') return 'file'
  if (m.mediaType === '视频') return 'video'
  if (m.mediaType === '语音') return 'voice'
  return 'file'
}

function safeSize(p: string): number {
  try {
    return statSync(p).size
  } catch {
    return 0
  }
}

export function locateWecomMedia(
  accountRoot: string,
  messages: WecomMessageWithSender[],
): { mediaMap: Record<string, MediaRecord & { extraPaths?: string[] }>; items: WecomMediaHit[] } {
  const mapping = loadCacheMappingIndex(accountRoot)
  let fsIndex: ReturnType<typeof indexWecomCacheFiles> | null = null
  const ensureFsIndex = () => {
    if (!fsIndex) fsIndex = indexWecomCacheFiles(accountRoot)
    return fsIndex
  }

  const mediaMap: Record<string, MediaRecord & { extraPaths?: string[] }> = {}
  const items: WecomMediaHit[] = []

  for (const m of messages) {
    const ext = m as WecomMessageWithSender
    const fileIds = ext.fileIds || []
    const names = ext.mediaFileNames && ext.mediaFileNames.length > 0
      ? ext.mediaFileNames
      : (ext.mediaFileName?.trim() ? [ext.mediaFileName.trim()] : [])
    const hints = ext.mediaHints || []
    if (fileIds.length === 0 && names.length === 0 && hints.length === 0) continue

    const month = monthDirFromSec(m.createTime)
    const msgMatches: Array<{ path: string; kind: string; name: string; sizeBytes: number; matchedBy: WecomMediaHit['matchedBy'] }> = []
    const seenPath = new Set<string>()
    const addMatch = (path: string, kind: string, name: string, sizeBytes: number, matchedBy: WecomMediaHit['matchedBy']) => {
      const low = path.toLowerCase()
      if (seenPath.has(low) || !existsSync(path)) return
      const sz = sizeBytes > 0 ? sizeBytes : safeSize(path)
      if (sz <= 0) return
      seenPath.add(low)
      msgMatches.push({ path, kind, name: name || basename(path), sizeBytes: sz, matchedBy })
    }

    // 1. Exact CacheMapping lookup by fileId
    for (const fid of fileIds) {
      const exact = mapping.byKey.get(fid)
      if (exact && existsSync(exact.path)) {
        addMatch(exact.path, exact.kind, exact.name, 0, exact.isThumb ? 'mapping-thumb' : 'mapping-key')
        continue
      }
      const thumb = mapping.byKey.get(`${fid}_thumb`)
      if (thumb && existsSync(thumb.path)) {
        addMatch(thumb.path, thumb.kind, thumb.name, 0, 'mapping-thumb')
      }
    }

    // 2. CacheMapping lookup by MD5
    for (const h of hints) {
      const hit = mapping.byMd5.get(h.toLowerCase())
      if (hit && existsSync(hit.path)) {
        addMatch(hit.path, hit.kind, hit.name, 0, 'mapping-md5')
      }
    }

    // 3. Fallback to filesystem index (only scanned lazily when CacheMapping didn't cover everything)
    const needFsName = names.length > msgMatches.length
    const needFsHint = msgMatches.length === 0 && hints.length > 0
    if (needFsName || needFsHint) {
      const idx = ensureFsIndex()
      for (const fname of names) {
        const cands = idx.byLowerName.get(fname.toLowerCase()) || []
        if (cands.length === 0) continue
        let chosen: CacheEntry | undefined
        let matchedBy: WecomMediaHit['matchedBy'] = 'name'
        if (month) {
          chosen = cands.find((c) => c.dirParts.includes(month))
          if (chosen) matchedBy = 'month+name'
        }
        if (!chosen) {
          chosen = ext.mediaSize
            ? (cands.find((c) => c.sizeBytes === ext.mediaSize) || cands[0])
            : cands[0]
          matchedBy = 'name'
        }
        if (chosen) {
          addMatch(chosen.path, chosen.kind, fname, chosen.sizeBytes, matchedBy)
        }
      }
      if (msgMatches.length === 0) {
        for (const h of hints) {
          const hit = idx.byStemMd5.get(h.toLowerCase())
          if (hit) {
            addMatch(hit.path, hit.kind, hit.name, hit.sizeBytes, 'md5-hint')
            break
          }
        }
      }
    }

    if (msgMatches.length === 0) continue
    const recKey = `${m.localId}:${m.createTime}`
    const primary = msgMatches[0]
    const kind = normalizeKindFromMessage(m, primary.kind)
    mediaMap[recKey] = {
      kind,
      name: primary.name,
      path: primary.path,
      ...(msgMatches.length > 1 ? { extraPaths: msgMatches.slice(1).map((x) => x.path) } : {}),
    }
    for (const hit of msgMatches) {
      items.push({
        localId: m.localId,
        createTime: m.createTime,
        kind: displayKindFromMessage(m, hit.kind),
        name: hit.name,
        path: hit.path,
        sizeBytes: hit.sizeBytes,
        matchedBy: hit.matchedBy,
      })
    }
  }

  return { mediaMap, items }
}

export function copyMatchedWecomMedia(items: WecomMediaHit[], targetDir: string): Array<WecomMediaHit & { copiedPath: string }> {
  mkdirSync(targetDir, { recursive: true })
  const used = new Set<string>()
  return items.map((it) => {
    let destName = it.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || basename(it.path)
    if (used.has(destName.toLowerCase())) {
      const dot = destName.lastIndexOf('.')
      destName = dot > 0
        ? `${destName.slice(0, dot)}_${it.localId}${destName.slice(dot)}`
        : `${destName}_${it.localId}`
    }
    used.add(destName.toLowerCase())
    const copiedPath = join(targetDir, destName)
    copyFileSync(it.path, copiedPath)
    return { ...it, copiedPath }
  })
}
