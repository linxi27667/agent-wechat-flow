import type { MediaRecord } from '../services/exportService.js'
import { chatService } from '../services/chatService.js'
import type { Message } from '../types.js'
import { locateWecomMedia } from '../wecom/media.js'
import { wecomService } from '../wecom/service.js'
import { mapWithConcurrency } from './concurrency.js'
import {
  buildTruncationHint,
  classifyChatType,
  compactText,
  extractMessageContent,
  formatTimestamp,
  resolveSenderLabel,
  sanitizeFileName,
  type WxChatType,
  type WxFormat,
} from './format.js'
import { extractWxMedia } from './media.js'
import type { ChatDataProvider } from './provider.js'
import { defaultExternalMediaDir } from './safety.js'

export interface DigestOptions {
  sinceSec: number
  untilSec?: number
  type?: WxChatType
  chats?: string[]
  maxSessions?: number
  maxPerChat?: number
}

export interface DigestSection {
  chat: string
  type: 'group' | 'dm' | 'official'
  id: string
  lastTimestamp: number
  messages: Message[]
  source?: 'wechat' | 'wecom'
  mediaMap?: Record<string, MediaRecord & { extraPaths?: string[] }>
}

export async function collectDigestSections(
  opts: DigestOptions,
  provider: ChatDataProvider = chatService,
): Promise<DigestSection[]> {
  const maxSessions = opts.maxSessions && opts.maxSessions > 0 ? opts.maxSessions : 15
  const maxPerChat = opts.maxPerChat && opts.maxPerChat > 0 ? opts.maxPerChat : 30
  const typeFilter = opts.type || 'all'
  const chatFilters = (opts.chats || []).map((c) => c.trim().toLowerCase()).filter(Boolean)

  const detailed = await provider.listSessionsDetailed(undefined, 1000)
  if (detailed.failure) {
    throw new Error(`${detailed.failure.message}${detailed.failure.detail ? ` (${detailed.failure.detail})` : ''}`)
  }

  let candidates = detailed.sessions.filter((s) => {
    const ts = s.lastTimestamp || s.sortTimestamp || 0
    if (ts < opts.sinceSec) return false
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

  const rawSections = await mapWithConcurrency(candidates, 4, async (s): Promise<DigestSection | null> => {
    let msgs: Message[]
    if (provider.getMessagesWithShards && opts.untilSec === undefined) {
      const res = await provider.getMessagesWithShards(s.username, maxPerChat, 0, opts.sinceSec)
      msgs = res.messages.filter((m) => m.createTime >= opts.sinceSec)
    } else {
      msgs = await provider.getMessagesInRange(s.username, maxPerChat, opts.sinceSec, opts.untilSec)
      msgs = msgs.filter((m) => m.createTime >= opts.sinceSec)
    }
    if (opts.untilSec !== undefined) {
      msgs = msgs.filter((m) => m.createTime <= opts.untilSec!)
    }
    if (msgs.length === 0) return null
    msgs.sort((a, b) => (a.createTime - b.createTime) || (a.localId - b.localId))
    return {
      chat: compactText(s.displayName || '') || s.username,
      type: classifyChatType(s.username),
      id: s.username,
      lastTimestamp: s.lastTimestamp || s.sortTimestamp || 0,
      messages: msgs,
    }
  })

  return rawSections.filter((x): x is DigestSection => x !== null)
}

export async function attachDigestMedia(
  sections: DigestSection[],
  defaultSource: 'wechat' | 'wecom',
  opts: { sinceSec?: number; untilSec?: number; fullImages?: boolean } = {},
): Promise<void> {
  if (sections.length === 0) return
  let wecomAccountRoot: string | null = null
  const needsWecom = sections.some((s) => (s.source || defaultSource) === 'wecom')
  if (needsWecom) {
    try {
      wecomAccountRoot = await wecomService.getAccountRoot()
    } catch {
      wecomAccountRoot = null
    }
  }

  await mapWithConcurrency(sections, 4, async (sec) => {
    if (sec.messages.length === 0) return
    const src = sec.source || defaultSource
    if (src === 'wecom') {
      if (!wecomAccountRoot) return
      try {
        sec.mediaMap = locateWecomMedia(wecomAccountRoot, sec.messages).mediaMap
      } catch {
        // non-fatal
      }
      return
    }
    const hasMediaMsg = sec.messages.some(
      (m) => m.localType === 3 || m.localType === 34 || m.localType === 43 || (m.localType & 0xffffffff) === 49,
    )
    if (!hasMediaMsg) return
    try {
      const cleanName = sanitizeFileName(sec.chat.replace(/^\[(?:企微|微信)\]\s*/, ''))
      const res = await extractWxMedia({
        talker: sec.id,
        outDir: defaultExternalMediaDir(cleanName),
        limit: Math.max(sec.messages.length, 30),
        sinceSec: opts.sinceSec,
        untilSec: opts.untilSec,
        fullImages: Boolean(opts.fullImages),
      })
      sec.mediaMap = res.mediaMap
    } catch {
      // non-fatal per-session media extraction
    }
  })
}

export function formatDigest(
  sections: DigestSection[],
  format: WxFormat,
  opts: { maxChars?: number; showId?: boolean; sinceSec?: number; untilSec?: number } = {},
): string {
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 0
  const showId = Boolean(opts.showId)
  const totalMessages = sections.reduce((acc, s) => acc + s.messages.length, 0)

  const normalized = sections.map((sec) => ({
    chat: sec.chat,
    type: sec.type,
    ...(showId ? { id: sec.id } : {}),
    messageCount: sec.messages.length,
    messages: sec.messages.map((m) => {
      const rec = sec.mediaMap?.[`${m.localId}:${m.createTime}`] ?? sec.mediaMap?.[String(m.localId)]
      const allPaths = rec ? [rec.path, ...(rec.extraPaths || [])] : []
      const base = extractMessageContent(m)
      return {
        time: formatTimestamp(m.createTime),
        timestamp: m.createTime,
        sender: resolveSenderLabel(m, sec.chat),
        isSend: Boolean(m.isSend),
        content: allPaths.length > 0 ? `${base} → ${allPaths.join(' | ')}` : base,
        ...(allPaths.length > 0 ? { mediaPaths: allPaths } : {}),
      }
    }),
  }))

  if (format === 'json') {
    const base = {
      success: true,
      since: opts.sinceSec ? formatTimestamp(opts.sinceSec) : undefined,
      until: opts.untilSec ? formatTimestamp(opts.untilSec) : undefined,
      sessionCount: normalized.length,
      totalMessages,
      truncated: false,
      sections: normalized,
    }
    let json = JSON.stringify(base, null, 2)
    if (maxChars > 0 && json.length > maxChars && normalized.length > 0) {
      const kept: typeof normalized = []
      for (const sec of normalized) {
        const cand = JSON.stringify({ ...base, sessionCount: kept.length + 1, truncated: true, sections: [...kept, sec] }, null, 2)
        if (cand.length > maxChars && kept.length > 0) break
        kept.push(sec)
      }
      json = JSON.stringify({
        ...base,
        sessionCount: kept.length,
        totalMessages: kept.reduce((acc, s) => acc + s.messages.length, 0),
        truncated: true,
        hint: buildTruncationHint(kept.length, normalized.length, maxChars),
        sections: kept,
      }, null, 2)
    }
    return json
  }

  if (format === 'jsonl') {
    const lines = normalized.map((s) => JSON.stringify(s))
    if (maxChars > 0) {
      const kept: string[] = []
      let used = 0
      for (const line of lines) {
        const nextLen = used + line.length + (kept.length > 0 ? 1 : 0)
        if (nextLen > maxChars - 120 && kept.length > 0) {
          kept.push(JSON.stringify({ truncated: true, shownSessions: kept.length, totalSessions: normalized.length }))
          return kept.join('\n')
        }
        kept.push(line)
        used = nextLen
      }
    }
    return lines.join('\n')
  }

  if (normalized.length === 0) {
    return format === 'md' ? '## 近期会话聚合\n\n_该时间范围内无活跃消息_' : '该时间范围内无活跃消息'
  }

  const header = format === 'md'
    ? `# 近期会话聚合 (${normalized.length} 个会话 / ${totalMessages} 条消息)\n\n`
    : `=== 近期会话聚合 (${normalized.length} 个会话 / ${totalMessages} 条消息) ===\n`

  const blockTexts = normalized.map((sec) => {
    const idTag = showId && sec.id ? ` [${sec.id}]` : ''
    const title = format === 'md'
      ? `## [${sec.type}] ${sec.chat}${idTag} (${sec.messageCount} 条)`
      : `--- [${sec.type}] ${sec.chat}${idTag} (${sec.messageCount} 条) ---`
    const rows = sec.messages.map((m) =>
      format === 'md'
        ? `- **${m.time}** · **${m.sender}**: ${m.content}`
        : `[${m.time}] ${m.sender}: ${m.content}`,
    )
    return [title, ...rows].join('\n')
  })

  const sep = '\n\n'
  if (maxChars > 0) {
    const full = header + blockTexts.join(sep)
    if (full.length > maxChars) {
      const kept: string[] = []
      const budget = Math.max(80, maxChars - header.length - 130)
      let used = 0
      for (const bt of blockTexts) {
        const add = bt.length + (kept.length > 0 ? sep.length : 0)
        if (used + add > budget && kept.length > 0) break
        kept.push(bt)
        used += add
      }
      const body = header + kept.join(sep)
      return `${body}\n${buildTruncationHint(kept.length, normalized.length, body.length)}`
    }
  }

  return header + blockTexts.join(sep)
}
