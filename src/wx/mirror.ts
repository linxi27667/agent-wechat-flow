import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { chatService } from '../services/chatService.js'
import type { ChatSession, Message } from '../types.js'
import { mapWithConcurrency } from './concurrency.js'
import {
  classifyChatType,
  compactText,
  extractMessageContent,
  formatTimestamp,
  resolveSenderLabel,
  sanitizeFileName,
  type WxChatType,
} from './format.js'
import type { ChatDataProvider } from './provider.js'
import { assertSafeOutputPath } from './safety.js'

export type MirrorFormat = 'md' | 'text' | 'jsonl'

export interface MirrorStoredMessage {
  localId: number
  createTime: number
  sender: string
  isSend: boolean
  type: string
  content: string
}

export interface MirrorSessionState {
  displayName: string
  type: 'group' | 'dm' | 'official'
  folder: string
  lastTimestamp: number
  totalExported: number
}

export interface MirrorState {
  version: 1
  updatedAt: string
  sessions: Record<string, MirrorSessionState>
}

export interface MirrorSessionInput {
  username: string
  displayName: string
  type: 'group' | 'dm' | 'official'
  messages: Message[]
}

export interface MirrorRunOptions {
  outDir: string
  sinceSec?: number
  untilSec?: number
  type?: WxChatType
  chats?: string[]
  maxSessions?: number
  maxPerChat?: number
  format?: MirrorFormat
  full?: boolean
  allowGitRepo?: boolean
}

export interface MirrorReport {
  success: boolean
  outDir: string
  indexPath: string
  format: MirrorFormat
  sessionsProcessed: number
  newMessagesWritten: number
  filesWritten: string[]
}

function monthKeyFromSec(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return 'unknown'
  const d = new Date(sec * 1000)
  if (Number.isNaN(d.getTime())) return 'unknown'
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

function shortHash(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 6)
}

function loadMirrorState(statePath: string): MirrorState {
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        return {
          version: 1,
          updatedAt: String(parsed.updatedAt || ''),
          sessions: parsed.sessions,
        }
      }
    } catch {
      // reset corrupt state
    }
  }
  return { version: 1, updatedAt: '', sessions: {} }
}

export function mergeMirrorEntries(
  existing: MirrorStoredMessage[],
  incoming: MirrorStoredMessage[],
): { merged: MirrorStoredMessage[]; added: number } {
  const map = new Map<string, MirrorStoredMessage>()
  for (const item of existing) {
    map.set(`${item.createTime}:${item.localId}`, item)
  }
  let added = 0
  for (const item of incoming) {
    const key = `${item.createTime}:${item.localId}`
    if (!map.has(key)) added += 1
    map.set(key, item)
  }
  const merged = [...map.values()].sort((a, b) => (a.createTime - b.createTime) || (a.localId - b.localId))
  return { merged, added }
}

function renderMonthContent(
  label: string,
  month: string,
  items: MirrorStoredMessage[],
  format: MirrorFormat,
): string {
  if (format === 'jsonl') {
    return items.map((m) => JSON.stringify({
      time: formatTimestamp(m.createTime),
      timestamp: m.createTime,
      localId: m.localId,
      sender: m.sender,
      isSend: m.isSend,
      type: m.type,
      content: m.content,
    })).join('\n') + '\n'
  }
  if (format === 'text') {
    return items.map((m) => `[${formatTimestamp(m.createTime)}] ${m.sender}: ${m.content}`).join('\n') + '\n'
  }
  const lines = items.map((m) => `- **${formatTimestamp(m.createTime)}** · **${m.sender}**: ${m.content}`)
  return `# ${label} · ${month}\n\n> 共 ${items.length} 条记录（本地只读镜像，按时间正序排列）\n\n${lines.join('\n')}\n`
}

/**
 * 纯写入核（可无数据库夹具单测）：对已采集好的会话消息执行安全路径检查、按月增量合并去重、写文件与 INDEX.md。
 */
export function writeMirrorSnapshot(
  outDir: string,
  inputs: MirrorSessionInput[],
  opts: { format?: MirrorFormat; allowGitRepo?: boolean } = {},
): MirrorReport {
  const absOut = assertSafeOutputPath(outDir, { allowGitRepo: opts.allowGitRepo })
  const format: MirrorFormat = opts.format || 'md'
  const ext = format === 'text' ? 'txt' : format
  mkdirSync(absOut, { recursive: true })

  const statePath = join(absOut, '.wx-mirror-state.json')
  const state = loadMirrorState(statePath)
  const cacheRoot = join(absOut, '.wx-cache')
  mkdirSync(cacheRoot, { recursive: true })

  const usedFolders = new Set<string>(
    Object.values(state.sessions).map((s) => s.folder).filter(Boolean),
  )

  let newMessagesWritten = 0
  const filesWritten: string[] = []

  for (const sec of inputs) {
    const prev = state.sessions[sec.username]
    let relFolder = prev?.folder
    if (!relFolder) {
      const base = `${sec.type}/${sanitizeFileName(sec.displayName)}`
      if (!usedFolders.has(base)) {
        relFolder = base
      } else {
        relFolder = `${base}_${shortHash(sec.username)}`
      }
      usedFolders.add(relFolder)
    }

    const sessionDir = join(absOut, relFolder)
    mkdirSync(sessionDir, { recursive: true })
    const sessionCacheDir = join(cacheRoot, shortHash(sec.username))
    mkdirSync(sessionCacheDir, { recursive: true })

    const byMonth = new Map<string, MirrorStoredMessage[]>()
    let maxTs = prev?.lastTimestamp ?? 0
    for (const m of sec.messages) {
      if (m.createTime > maxTs) maxTs = m.createTime
      const mk = monthKeyFromSec(m.createTime)
      const list = byMonth.get(mk) || []
      list.push({
        localId: m.localId,
        createTime: m.createTime,
        sender: resolveSenderLabel(m, sec.displayName),
        isSend: Boolean(m.isSend),
        type: m.mediaType || `type:${m.localType}`,
        content: extractMessageContent(m),
      })
      byMonth.set(mk, list)
    }

    let sessionAdded = 0
    for (const [month, incoming] of byMonth.entries()) {
      const cacheFile = join(sessionCacheDir, `${month}.json`)
      let existing: MirrorStoredMessage[] = []
      if (existsSync(cacheFile)) {
        try {
          const raw = JSON.parse(readFileSync(cacheFile, 'utf8'))
          if (Array.isArray(raw)) existing = raw
        } catch {
          existing = []
        }
      }
      const { merged, added } = mergeMirrorEntries(existing, incoming)
      if (added > 0 || !existsSync(join(sessionDir, `${month}.${ext}`))) {
        writeFileSync(cacheFile, JSON.stringify(merged), 'utf8')
        const targetFile = join(sessionDir, `${month}.${ext}`)
        writeFileSync(targetFile, renderMonthContent(sec.displayName, month, merged, format), 'utf8')
        filesWritten.push(relative(absOut, targetFile).replace(/\\/g, '/'))
        sessionAdded += added
        newMessagesWritten += added
      }
    }

    // 精确统计该会话缓存目录所有月份的总消息数
    let totalExported = 0
    if (existsSync(sessionCacheDir)) {
      for (const fname of readdirSync(sessionCacheDir)) {
        if (!fname.endsWith('.json')) continue
        try {
          const arr = JSON.parse(readFileSync(join(sessionCacheDir, fname), 'utf8'))
          if (Array.isArray(arr)) totalExported += arr.length
        } catch { /* ignore */ }
      }
    }
    if (totalExported === 0 && prev) {
      totalExported = prev.totalExported + sessionAdded
    }

    state.sessions[sec.username] = {
      displayName: sec.displayName,
      type: sec.type,
      folder: relFolder,
      lastTimestamp: maxTs,
      totalExported,
    }
  }

  state.updatedAt = new Date().toISOString()
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')

  const sortedSessions = Object.values(state.sessions).sort((a, b) => b.lastTimestamp - a.lastTimestamp)
  const indexLines = [
    '# 微信本地只读镜像索引',
    '',
    `- 更新时间: ${state.updatedAt}`,
    `- 镜像格式: \`${format}\``,
    `- 会话总数: ${sortedSessions.length}`,
    '',
    '| 类型 | 会话 | 最新时间 | 已归档条数 | 目录 |',
    '| :--- | :--- | :--- | ---: | :--- |',
    ...sortedSessions.map((s) => {
      const safeName = s.displayName.replace(/\|/g, '\\|')
      return `| ${s.type} | ${safeName} | ${formatTimestamp(s.lastTimestamp)} | ${s.totalExported} | \`${s.folder}/\` |`
    }),
    '',
  ]
  const indexPath = join(absOut, 'INDEX.md')
  writeFileSync(indexPath, indexLines.join('\n'), 'utf8')

  return {
    success: true,
    outDir: absOut,
    indexPath,
    format,
    sessionsProcessed: inputs.length,
    newMessagesWritten,
    filesWritten,
  }
}

export async function runMirror(
  opts: MirrorRunOptions,
  provider: ChatDataProvider = chatService,
): Promise<MirrorReport> {
  const absOut = assertSafeOutputPath(opts.outDir, { allowGitRepo: opts.allowGitRepo })
  const statePath = join(absOut, '.wx-mirror-state.json')
  const prevState = loadMirrorState(statePath)

  const maxSessions = opts.maxSessions && opts.maxSessions > 0 ? opts.maxSessions : 30
  const maxPerChat = opts.maxPerChat && opts.maxPerChat > 0 ? opts.maxPerChat : 2000
  const typeFilter = opts.type || 'all'
  const chatFilters = (opts.chats || []).map((c) => c.trim().toLowerCase()).filter(Boolean)

  const detailed = await provider.listSessionsDetailed(undefined, 1000)
  if (detailed.failure) {
    throw new Error(`${detailed.failure.message}${detailed.failure.detail ? ` (${detailed.failure.detail})` : ''}`)
  }

  let candidates: ChatSession[] = detailed.sessions.filter((s) => {
    const ts = s.lastTimestamp || s.sortTimestamp || 0
    if (opts.sinceSec !== undefined && ts < opts.sinceSec) return false
    if (typeFilter !== 'all' && classifyChatType(s.username) !== typeFilter) return false
    if (chatFilters.length > 0) {
      const name = (s.displayName || '').toLowerCase()
      const id = (s.username || '').toLowerCase()
      if (!chatFilters.some((f) => name.includes(f) || id.includes(f))) return false
    }
    return true
  })

  candidates.sort((a, b) => (b.lastTimestamp || b.sortTimestamp || 0) - (a.lastTimestamp || a.sortTimestamp || 0))
  candidates = candidates.slice(0, maxSessions)

  const rawInputs = await mapWithConcurrency(candidates, 4, async (s): Promise<MirrorSessionInput | null> => {
    const prev = prevState.sessions[s.username]
    // 增量同步时保留 60 秒重叠窗口防止同秒漏消息，下游合并器按 createTime:localId 去重
    const incrementalSince = !opts.full && prev?.lastTimestamp ? Math.max(0, prev.lastTimestamp - 60) : undefined
    const effectiveSince = opts.sinceSec !== undefined && incrementalSince !== undefined
      ? Math.max(opts.sinceSec, incrementalSince)
      : (incrementalSince ?? opts.sinceSec)

    const messages = await provider.getMessagesInRange(s.username, maxPerChat, effectiveSince, opts.untilSec)
    if (messages.length === 0) return null
    return {
      username: s.username,
      displayName: compactText(s.displayName || '') || s.username,
      type: classifyChatType(s.username),
      messages,
    }
  })
  const inputs = rawInputs.filter((x): x is MirrorSessionInput => x !== null)

  return writeMirrorSnapshot(absOut, inputs, { format: opts.format || 'md', allowGitRepo: opts.allowGitRepo })
}
