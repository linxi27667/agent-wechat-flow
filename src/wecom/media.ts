import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { MediaRecord } from '../services/exportService.js'
import type { Message } from '../types.js'
import type { WecomMessageWithSender } from './store.js'

export interface WecomMediaHit {
  localId: number
  createTime: number
  kind: string
  name: string
  path: string
  sizeBytes: number
  matchedBy: 'month+name' | 'name' | 'md5-hint'
}

interface CacheEntry {
  path: string
  name: string
  lowerName: string
  dirParts: string[]
  kind: string
  sizeBytes: number
}

const CACHE_SUBDIRS: ReadonlyArray<{ rel: string; kind: string }> = [
  { rel: 'Cache\\File', kind: 'file' },
  { rel: 'Cache\\Image', kind: 'image' },
  { rel: 'Cache\\Video', kind: 'video' },
  { rel: 'Cache\\Voice', kind: 'voice' },
]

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
      if (!existing || item.lowerName.endsWith('.jpg') || item.lowerName.endsWith('.png')) {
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

function normalizeKindFromMessage(m: Message): MediaRecord['kind'] {
  if (m.mediaType === '图片') return 'image'
  if (m.mediaType === '语音') return 'voice'
  return 'file'
}

function displayKindFromMessage(m: Message): string {
  if (m.mediaType === '图片') return 'image'
  if (m.mediaType === '文件') return 'file'
  if (m.mediaType === '视频') return 'video'
  if (m.mediaType === '语音') return 'voice'
  return 'file'
}

export function locateWecomMedia(
  accountRoot: string,
  messages: WecomMessageWithSender[],
): { mediaMap: Record<string, MediaRecord>; items: WecomMediaHit[] } {
  const index = indexWecomCacheFiles(accountRoot)
  const mediaMap: Record<string, MediaRecord> = {}
  const items: WecomMediaHit[] = []
  const seenKey = new Set<string>()

  for (const m of messages) {
    const ext = m as WecomMessageWithSender
    const fname = ext.mediaFileName?.trim()
    const hints = ext.mediaHints || []
    if (!fname && hints.length === 0) continue

    const month = monthDirFromSec(m.createTime)
    let matched: CacheEntry | undefined
    let matchedBy: WecomMediaHit['matchedBy'] = 'name'

    if (fname) {
      const cands = index.byLowerName.get(fname.toLowerCase()) || []
      if (cands.length > 0) {
        if (month) {
          matched = cands.find((c) => c.dirParts.includes(month))
          if (matched) matchedBy = 'month+name'
        }
        if (!matched) {
          matched = ext.mediaSize
            ? (cands.find((c) => c.sizeBytes === ext.mediaSize) || cands[0])
            : cands[0]
          matchedBy = 'name'
        }
      }
    }

    if (!matched && hints.length > 0) {
      for (const h of hints) {
        const hit = index.byStemMd5.get(h.toLowerCase())
        if (hit) {
          matched = hit
          matchedBy = 'md5-hint'
          break
        }
      }
    }

    if (!matched || !existsSync(matched.path)) continue
    const recKey = `${m.localId}:${m.createTime}`
    if (seenKey.has(recKey)) continue
    seenKey.add(recKey)

    const kind = normalizeKindFromMessage(m)
    const displayKind = displayKindFromMessage(m)
    mediaMap[recKey] = {
      kind,
      name: fname || basename(matched.path),
      path: matched.path,
    }
    items.push({
      localId: m.localId,
      createTime: m.createTime,
      kind: displayKind,
      name: fname || basename(matched.path),
      path: matched.path,
      sizeBytes: matched.sizeBytes,
      matchedBy,
    })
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
