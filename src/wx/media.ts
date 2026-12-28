import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { MediaRecord } from '../services/exportService.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { getPythonCommand } from '../utils/python.js'
import { createPythonProcessEnv } from '../utils/pythonProcessEnv.js'

const execFileAsync = promisify(execFile)

export interface WxMediaItem {
  localId: number
  createTime: number
  kind: 'image' | 'file' | 'video' | 'voice'
  name?: string
  path?: string
  transcript?: string
  matchedBy?: string
  fromForward?: boolean
  forwardTitle?: string
  forwardIndex?: number
  recId?: string
}

export interface WxPendingMediaItem {
  localId: number
  createTime: number
  kind: 'file'
  name: string
  size?: number
  sourceType: 'direct' | 'forward'
  forwardTitle?: string
  forwardSnippet?: string
  forwardIndex?: number
  recId?: string
  talkerHash?: string
  month?: string
  expectedDir: string
}

export interface WxMediaExtractResult {
  success: boolean
  talker: string
  outDir: string
  count: number
  items: WxMediaItem[]
  pendingCount: number
  pending: WxPendingMediaItem[]
  mediaMap: Record<string, MediaRecord>
  manifestPath?: string
  error?: string
}

export async function extractWxMedia(opts: {
  talker: string
  outDir: string
  limit?: number
  sinceSec?: number
  untilSec?: number
  fullImages?: boolean
  copyFiles?: boolean
  types?: Array<'image' | 'file' | 'video' | 'voice'>
}): Promise<WxMediaExtractResult> {
  const pkgRoot = resolvePackageRoot(import.meta.url)
  const script = join(pkgRoot, 'scripts', 'wx_media.py')
  const args = [script, '--talker', opts.talker, '--out', opts.outDir, '--json']
  if (opts.limit && opts.limit > 0) args.push('--limit', String(opts.limit))
  if (opts.sinceSec !== undefined) args.push('--since', String(Math.floor(opts.sinceSec)))
  if (opts.untilSec !== undefined) args.push('--until', String(Math.floor(opts.untilSec)))
  if (opts.fullImages) args.push('--full-images')
  if (opts.copyFiles) args.push('--copy-files')
  if (opts.types && opts.types.length > 0) args.push('--types', opts.types.join(','))

  const { stdout } = await execFileAsync(getPythonCommand(), args, {
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: createPythonProcessEnv({}),
  })

  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const jsonLine = [...lines].reverse().find((l) => l.startsWith('{')) || '{}'
  const parsed = JSON.parse(jsonLine) as {
    success?: boolean
    talker?: string
    outDir?: string
    count?: number
    items?: WxMediaItem[]
    pendingCount?: number
    pending?: WxPendingMediaItem[]
    manifestPath?: string
    error?: string
  }
  if (!parsed.success) {
    throw new Error(parsed.error || 'wx_media.py 提取失败')
  }

  const mediaMap: Record<string, MediaRecord> = {}
  const items = Array.isArray(parsed.items) ? parsed.items : []
  const pending = Array.isArray(parsed.pending) ? parsed.pending : []
  for (const it of items) {
    if (!it.path) continue
    const recKey = `${it.localId}:${it.createTime}`
    const kind: MediaRecord['kind'] =
      it.kind === 'image' ? 'image' : it.kind === 'voice' ? 'voice' : 'file'
    const existing = mediaMap[recKey]
    if (!existing) {
      mediaMap[recKey] = {
        kind,
        path: it.path,
        ...(it.name ? { name: it.name } : {}),
      }
    } else if (existing.path !== it.path) {
      const rec = existing as MediaRecord & { extraPaths?: string[] }
      rec.extraPaths = rec.extraPaths || []
      if (!rec.extraPaths.includes(it.path)) rec.extraPaths.push(it.path)
    }
  }

  return {
    success: true,
    talker: parsed.talker || opts.talker,
    outDir: parsed.outDir || opts.outDir,
    count: items.length,
    items,
    pendingCount: pending.length,
    pending,
    mediaMap,
    manifestPath: parsed.manifestPath,
  }
}
