import { join } from 'node:path'
import type { MediaRecord } from '../services/exportService.js'
import type { ChatSession, Contact, Message } from '../types.js'

export type WxFormat = 'text' | 'md' | 'json' | 'jsonl'
export type WxChatType = 'all' | 'group' | 'dm' | 'official'

const VALID_FORMATS: readonly WxFormat[] = ['text', 'md', 'json', 'jsonl']
const VALID_CHAT_TYPES: readonly WxChatType[] = ['all', 'group', 'dm', 'official']

export function parseFormat(raw: unknown): WxFormat {
  const value = String(raw ?? 'text').trim().toLowerCase()
  if (VALID_FORMATS.includes(value as WxFormat)) {
    return value as WxFormat
  }
  throw new Error(`--format 必须是 ${VALID_FORMATS.join(' / ')}，收到: ${value}`)
}

export function parseChatType(raw: unknown): WxChatType {
  const value = String(raw ?? 'all').trim().toLowerCase()
  if (VALID_CHAT_TYPES.includes(value as WxChatType)) {
    return value as WxChatType
  }
  throw new Error(`--type 必须是 ${VALID_CHAT_TYPES.join(' / ')}，收到: ${value}`)
}

export function classifyChatType(username: string): 'group' | 'dm' | 'official' {
  const id = String(username || '').trim()
  if (id.includes('@chatroom') || id.startsWith('R:')) return 'group'
  if (
    id.startsWith('gh_') ||
    id.startsWith('M:') ||
    id.startsWith('O:') ||
    id.startsWith('Y:') ||
    id.startsWith('L:') ||
    id.startsWith('N:') ||
    /^(MAIL|FILE|APP)/i.test(id)
  ) {
    return 'official'
  }
  return 'dm'
}

export function sanitizeFileName(name: string): string {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64)
  return cleaned || 'unknown'
}

export function formatTimestamp(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '?'
  const d = new Date(sec * 1000)
  if (Number.isNaN(d.getTime())) return '?'
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${day} ${hh}:${mm}`
}

function parseLocalDateParts(dateStr: string, hour = 0, minute = 0, second = 0): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (!m) throw new Error(`无效日期: ${dateStr}`)
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const d = new Date(year, month - 1, day, hour, minute, second, 0)
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day ||
    d.getHours() !== hour ||
    d.getMinutes() !== minute
  ) {
    throw new Error(`无效日期时间: ${dateStr}`)
  }
  return Math.floor(d.getTime() / 1000)
}

/**
 * 解析时间表达式为 Unix 秒级时间戳：
 * - 相对时间：`30m` / `24h` / `7d` / `2w`
 * - 绝对日期：`YYYY-MM-DD`（本地 00:00:00）
 * - 绝对日期时间：`YYYY-MM-DD HH:MM` 或 `YYYY-MM-DDTHH:MM`
 * - 纯 Unix 秒数（9-11 位数字）
 */
export function parseSinceToTimestamp(input: string, nowSec = Math.floor(Date.now() / 1000)): number {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('时间表达式不能为空')

  const rel = /^(\d+)\s*([mhdw])$/i.exec(raw)
  if (rel) {
    const amount = Number(rel[1])
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`无效相对时间: ${raw}`)
    const unit = rel[2].toLowerCase()
    const mult = unit === 'm' ? 60 : unit === 'h' ? 3600 : unit === 'd' ? 86400 : 7 * 86400
    return Math.max(0, Math.floor(nowSec - amount * mult))
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return parseLocalDateParts(raw, 0, 0, 0)
  }

  const dt = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw)
  if (dt) {
    const hh = Number(dt[2])
    const mm = Number(dt[3])
    const ss = dt[4] ? Number(dt[4]) : 0
    if (hh > 23 || mm > 59 || ss > 59) throw new Error(`无效时间: ${raw}`)
    return parseLocalDateParts(dt[1], hh, mm, ss)
  }

  if (/^\d{9,11}$/.test(raw)) {
    const sec = Number(raw)
    if (Number.isFinite(sec) && sec > 0) return sec
  }

  throw new Error(`无法解析时间 "${raw}"（支持如 30m / 24h / 7d / 2w / YYYY-MM-DD / YYYY-MM-DD HH:MM / Unix 秒）`)
}

export function parseUntilToTimestamp(input: string, nowSec = Math.floor(Date.now() / 1000)): number {
  const raw = String(input || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return parseLocalDateParts(raw, 23, 59, 59)
  }
  return parseSinceToTimestamp(raw, nowSec)
}

export function compactText(text: string): string {
  return String(text || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join(' / ')
}

export function extractMessageContent(m: Message): string {
  const parsed = compactText(m.parsedContent || '')
  if (parsed) return parsed
  const raw = compactText(m.rawContent || m.content || '')
  if (raw) return raw
  if (m.appTitle) return `[链接/卡片] ${compactText(m.appTitle)}`
  if (m.mediaType && m.mediaFileName) return `[${m.mediaType}: ${m.mediaFileName}]`
  if (m.mediaType) return `[${m.mediaType}]`
  return `[消息 type=${m.localType}]`
}

export function resolveSenderLabel(m: Message, talkerLabel: string): string {
  if (m.isSend) return '我'
  const text = String(m.parsedContent || '')
  if (
    m.localType === 10000 ||
    /^\[应用消息\]\s*"[^"]+"\s*拍了拍/.test(text) ||
    /^"[^"]+"\s*撤回了一条消息/.test(text)
  ) {
    return '[系统]'
  }
  const withDisplay = m as Message & { senderDisplay?: string }
  return withDisplay.senderDisplay || m.senderUsername || talkerLabel
}

export function scrubSessionSummary(summary: string): string {
  const out = compactText(summary)
  if (!out) return ''
  return out.replace(/^(?:wxid_[A-Za-z0-9_-]{8,}|\d{10,}@openim)\s*:\s*/i, '[成员]: ')
}

export function formatSessions(
  sessions: ChatSession[],
  format: WxFormat,
  opts: { showId?: boolean } = {},
): string {
  const showId = Boolean(opts.showId)
  const rows = sessions.map((s, idx) => {
    const type = classifyChatType(s.username)
    const name = compactText(s.displayName || '') || s.username
    const time = formatTimestamp(s.lastTimestamp || s.sortTimestamp)
    const summary = showId ? compactText(s.summary || '') : scrubSessionSummary(s.summary || '')
    return {
      index: idx + 1,
      type,
      name,
      ...(showId ? { id: s.username } : {}),
      time,
      timestamp: s.lastTimestamp || s.sortTimestamp || 0,
      unreadCount: s.unreadCount || 0,
      summary,
    }
  })

  if (format === 'json') {
    return JSON.stringify({ success: true, count: rows.length, sessions: rows }, null, 2)
  }
  if (format === 'jsonl') {
    return rows.map((r) => JSON.stringify(r)).join('\n')
  }
  if (rows.length === 0) {
    return format === 'md' ? '## 会话列表\n\n_暂无匹配会话_' : '暂无匹配会话'
  }
  if (format === 'md') {
    const header = showId
      ? '| # | 类型 | 会话 | ID | 最近时间 | 摘要 |\n| :--- | :--- | :--- | :--- | :--- | :--- |'
      : '| # | 类型 | 会话 | 最近时间 | 摘要 |\n| :--- | :--- | :--- | :--- | :--- |'
    const body = rows.map((r) => {
      const safeName = r.name.replace(/\|/g, '\\|')
      const safeSum = r.summary.slice(0, 80).replace(/\|/g, '\\|')
      return showId
        ? `| ${r.index} | ${r.type} | ${safeName} | \`${r.id}\` | ${r.time} | ${safeSum} |`
        : `| ${r.index} | ${r.type} | ${safeName} | ${r.time} | ${safeSum} |`
    })
    return ['## 会话列表', '', header, ...body].join('\n')
  }

  return rows
    .map((r) => {
      const idPart = showId && r.id ? ` [${r.id}]` : ''
      const sumPart = r.summary ? ` | ${r.summary.slice(0, 80)}` : ''
      return `${String(r.index).padStart(2)}. [${r.type}] ${r.name}${idPart} (${r.time})${sumPart}`
    })
    .join('\n')
}

export function formatContacts(
  contacts: Contact[],
  format: WxFormat,
  opts: { showId?: boolean } = {},
): string {
  const showId = Boolean(opts.showId)
  const rows = contacts.map((c, idx) => {
    const type = classifyChatType(c.username)
    const displayName = compactText(c.remark || c.displayName || c.nickname || c.alias || '') || c.username
    const nickname = compactText(c.nickname || '')
    const remark = compactText(c.remark || '')
    return {
      index: idx + 1,
      type,
      name: displayName,
      ...(remark ? { remark } : {}),
      ...(nickname && nickname !== displayName ? { nickname } : {}),
      ...(showId ? { id: c.username } : {}),
    }
  })

  if (format === 'json') {
    return JSON.stringify({ success: true, count: rows.length, contacts: rows }, null, 2)
  }
  if (format === 'jsonl') {
    return rows.map((r) => JSON.stringify(r)).join('\n')
  }
  if (rows.length === 0) {
    return format === 'md' ? '## 通讯录\n\n_暂无匹配联系人_' : '暂无匹配联系人'
  }
  if (format === 'md') {
    const header = showId
      ? '| # | 类型 | 名称 | 昵称 | ID |\n| :--- | :--- | :--- | :--- | :--- |'
      : '| # | 类型 | 名称 | 昵称 |\n| :--- | :--- | :--- | :--- |'
    const body = rows.map((r) => {
      const n = r.name.replace(/\|/g, '\\|')
      const nick = (r.nickname || '').replace(/\|/g, '\\|')
      return showId
        ? `| ${r.index} | ${r.type} | ${n} | ${nick} | \`${r.id}\` |`
        : `| ${r.index} | ${r.type} | ${n} | ${nick} |`
    })
    return ['## 通讯录', '', header, ...body].join('\n')
  }

  return rows
    .map((r) => {
      const nickPart = r.nickname ? ` (昵称: ${r.nickname})` : ''
      const idPart = showId && r.id ? ` [${r.id}]` : ''
      return `${String(r.index).padStart(2)}. [${r.type}] ${r.name}${nickPart}${idPart}`
    })
    .join('\n')
}

export function buildTruncationHint(shown: number, total: number, chars: number): string {
  return `[truncated: shown ${shown}/${total} messages (${chars} chars); refine with --since / --limit / --max-chars]`
}

function lookupMediaRecord(
  mediaMap: Record<string, MediaRecord> | undefined,
  m: Message,
): MediaRecord | undefined {
  if (!mediaMap) return undefined
  const key = `${m.localId}:${m.createTime}`
  return mediaMap[key] ?? mediaMap[String(m.localId)]
}

export interface FormatMessagesOptions {
  maxChars?: number
  order?: 'asc' | 'desc'
  mediaMap?: Record<string, MediaRecord>
  mediaBaseDir?: string
  showIds?: boolean
}

export function formatMessages(
  talkerLabel: string,
  messages: Message[],
  format: WxFormat,
  opts: FormatMessagesOptions = {},
): string {
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 0
  const order = opts.order === 'desc' ? 'desc' : 'asc'
  const ordered = [...messages].sort((a, b) => {
    const diff = (a.createTime - b.createTime) || (a.localId - b.localId)
    return order === 'desc' ? -diff : diff
  })

  const normalized = ordered.map((m) => {
    const rec = lookupMediaRecord(opts.mediaMap, m) as (MediaRecord & { extraPaths?: string[] }) | undefined
    const mediaPath = rec
      ? (opts.mediaBaseDir ? join(opts.mediaBaseDir, rec.path) : rec.path)
      : undefined
    const extraPaths = rec?.extraPaths?.length
      ? rec.extraPaths.map((p) => (opts.mediaBaseDir ? join(opts.mediaBaseDir, p) : p))
      : undefined
    const allPaths = mediaPath ? [mediaPath, ...(extraPaths || [])] : []
    const baseContent = extractMessageContent(m)
    const content = allPaths.length > 0 ? `${baseContent} → ${allPaths.join(' | ')}` : baseContent
    return {
      ...(opts.showIds ? { localId: m.localId, serverId: m.serverId } : {}),
      time: formatTimestamp(m.createTime),
      timestamp: m.createTime,
      sender: resolveSenderLabel(m, talkerLabel),
      isSend: Boolean(m.isSend),
      type: m.mediaType || `type:${m.localType}`,
      content,
      ...(mediaPath ? { mediaPath } : {}),
      ...(extraPaths && extraPaths.length > 0 ? { mediaPaths: allPaths } : {}),
    }
  })

  const total = normalized.length

  if (format === 'json') {
    let selected = normalized
    let truncated = false
    if (maxChars > 0) {
      let json = JSON.stringify(
        { success: true, talker: talkerLabel, total, shown: selected.length, truncated, messages: selected },
        null,
        2,
      )
      if (json.length > maxChars && selected.length > 0) {
        truncated = true
        const kept: typeof normalized = []
        if (order === 'asc') {
          for (let i = normalized.length - 1; i >= 0; i--) {
            const candidate = [normalized[i], ...kept]
            const candidateJson = JSON.stringify({
              success: true,
              talker: talkerLabel,
              total,
              shown: candidate.length,
              truncated: true,
              hint: buildTruncationHint(candidate.length, total, maxChars),
              messages: candidate,
            }, null, 2)
            if (candidateJson.length > maxChars && kept.length > 0) break
            kept.unshift(normalized[i])
          }
        } else {
          for (const item of normalized) {
            const candidate = [...kept, item]
            const candidateJson = JSON.stringify({
              success: true,
              talker: talkerLabel,
              total,
              shown: candidate.length,
              truncated: true,
              hint: buildTruncationHint(candidate.length, total, maxChars),
              messages: candidate,
            }, null, 2)
            if (candidateJson.length > maxChars && kept.length > 0) break
            kept.push(item)
          }
        }
        selected = kept
        json = JSON.stringify({
          success: true,
          talker: talkerLabel,
          total,
          shown: selected.length,
          truncated: true,
          hint: buildTruncationHint(selected.length, total, json.length),
          messages: selected,
        }, null, 2)
      }
      return json
    }
    return JSON.stringify({ success: true, talker: talkerLabel, total, shown: total, truncated: false, messages: selected }, null, 2)
  }

  if (format === 'jsonl') {
    const lines = normalized.map((m) => JSON.stringify(m))
    if (maxChars > 0) {
      const kept: string[] = []
      let used = 0
      const iter = order === 'asc'
        ? [...lines.entries()].reverse()
        : [...lines.entries()]
      for (const [, line] of iter) {
        const nextLen = used + line.length + (kept.length > 0 ? 1 : 0)
        if (nextLen > maxChars - 120 && kept.length > 0) {
          kept.push(JSON.stringify({ truncated: true, shown: kept.length, total, hint: buildTruncationHint(kept.length, total, used) }))
          return kept.join('\n')
        }
        if (order === 'asc') kept.unshift(line)
        else kept.push(line)
        used = nextLen
      }
    }
    return lines.join('\n')
  }

  if (total === 0) {
    return format === 'md' ? `## ${talkerLabel}\n\n_该条件下无消息_` : `[${talkerLabel}] 该条件下无消息`
  }

  const lines = normalized.map((m) => {
    const idPrefix = opts.showIds && 'localId' in m ? `#${m.localId} ` : ''
    return format === 'md'
      ? `- **${m.time}** · **${m.sender}**: ${idPrefix}${m.content}`
      : `[${m.time}] ${m.sender}: ${idPrefix}${m.content}`
  })
  const header = format === 'md' ? `## ${talkerLabel} (${total} 条)\n\n` : ''

  if (maxChars > 0) {
    const full = header + lines.join('\n')
    if (full.length > maxChars) {
      const kept: string[] = []
      const budget = Math.max(40, maxChars - header.length - 120)
      let used = 0
      if (order === 'asc') {
        for (let i = lines.length - 1; i >= 0; i--) {
          const add = lines[i].length + (kept.length > 0 ? 1 : 0)
          if (used + add > budget && kept.length > 0) break
          kept.unshift(lines[i])
          used += add
        }
      } else {
        for (const line of lines) {
          const add = line.length + (kept.length > 0 ? 1 : 0)
          if (used + add > budget && kept.length > 0) break
          kept.push(line)
          used += add
        }
      }
      const body = header + kept.join('\n')
      return `${body}\n${buildTruncationHint(kept.length, total, body.length)}`
    }
  }

  return header + lines.join('\n')
}

export interface SearchHitForwardItem {
  type?: string
  datatype?: string
  title?: string
  desc?: string
  source?: string
  time?: string
  link?: string
  fileExt?: string
  fileSize?: string
  items?: SearchHitForwardItem[]
  truncated?: string
}

export interface SearchHitForwardObject {
  items: SearchHitForwardItem[]
  count?: number
  preview?: string
  truncated?: string | null
}

export interface SearchHitPayload {
  talker: string
  displayName: string
  kind: string
  time: number
  localId: number
  snippet: string
  kindHint?: string
  text?: string
  media?: { kind?: string } | null
  forward?: string[] | SearchHitForwardObject | null
}

export interface SearchPayload {
  success: boolean
  query: string[]
  since?: string | null
  until?: string | null
  scope?: string
  elapsedMs?: number
  coverage?: { indexed?: number; total?: number; percent?: number; note?: string }
  hits: SearchHitPayload[]
  truncated?: boolean
}

function hasForwardData(fwd: SearchHitPayload['forward']): fwd is string[] | SearchHitForwardObject {
  if (!fwd) return false
  if (Array.isArray(fwd)) return fwd.length > 0
  return (Array.isArray(fwd.items) && fwd.items.length > 0) || Boolean(fwd.preview)
}

function summarizeForwardTag(fwd: SearchHitPayload['forward']): string {
  if (!fwd) return ''
  if (Array.isArray(fwd)) {
    return fwd.length ? ` {转发:${fwd.slice(0, 3).join(' ; ')}}` : ''
  }
  const items = Array.isArray(fwd.items) ? fwd.items : []
  if (items.length === 0) {
    return fwd.preview ? ` {转发: ${compactText(fwd.preview).slice(0, 120)}}` : ''
  }
  const parts = items.slice(0, 5).map((it) => {
    const dt = String(it.datatype || '')
    const body = dt === '8'
      ? (it.title ? `[文件] ${compactText(it.title)}` : '[文件]')
      : dt === '5'
        ? (it.title ? `[链接] ${compactText(it.title)}` : '[链接]')
        : compactText(it.desc || it.title || (it.type ? `[${it.type}]` : ''))
    const prefix = [it.time ? `[${compactText(it.time)}]` : '', it.source ? compactText(it.source) : ''].filter(Boolean).join(' ')
    return prefix ? `${prefix}: ${body}` : body
  }).filter(Boolean)
  const total = typeof fwd.count === 'number' ? fwd.count : items.length
  const more = total > 5 ? ` ; …共${total}条` : ''
  return parts.length ? ` {转发(${total}条): ${parts.join(' ; ')}${more}}` : ''
}

export function formatSearchHits(
  payload: SearchPayload,
  format: WxFormat,
  opts: { maxChars?: number; showId?: boolean } = {},
): string {
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 0
  const showId = Boolean(opts.showId)
  const hits = Array.isArray(payload.hits) ? payload.hits : []
  const items = hits.map((h) => ({
    time: formatTimestamp(h.time),
    timestamp: h.time,
    chat: compactText(h.displayName || h.talker),
    ...(showId ? { talker: h.talker } : {}),
    kind: h.kind,
    content: compactText(h.text || h.snippet || ''),
    ...(h.media?.kind ? { mediaKind: h.media.kind } : {}),
    ...(hasForwardData(h.forward) ? { forward: h.forward } : {}),
  }))

  if (format === 'json') {
    const base = {
      success: true,
      query: payload.query,
      elapsedMs: payload.elapsedMs,
      coverage: payload.coverage,
      totalHits: items.length,
      shown: items.length,
      truncated: Boolean(payload.truncated),
      hits: items,
    }
    let json = JSON.stringify(base, null, 2)
    if (maxChars > 0 && json.length > maxChars && items.length > 0) {
      const kept: typeof items = []
      for (const item of items) {
        const cand = JSON.stringify({ ...base, shown: kept.length + 1, truncated: true, hits: [...kept, item] }, null, 2)
        if (cand.length > maxChars && kept.length > 0) break
        kept.push(item)
      }
      json = JSON.stringify({
        ...base,
        shown: kept.length,
        truncated: true,
        hint: buildTruncationHint(kept.length, items.length, maxChars),
        hits: kept,
      }, null, 2)
    }
    return json
  }

  if (format === 'jsonl') {
    const lines = items.map((i) => JSON.stringify(i))
    if (maxChars > 0) {
      const kept: string[] = []
      let used = 0
      for (const line of lines) {
        const nextLen = used + line.length + (kept.length > 0 ? 1 : 0)
        if (nextLen > maxChars - 120 && kept.length > 0) {
          kept.push(JSON.stringify({ truncated: true, shown: kept.length, total: items.length }))
          return kept.join('\n')
        }
        kept.push(line)
        used = nextLen
      }
    }
    return lines.join('\n')
  }

  if (items.length === 0) {
    const pct = payload.coverage?.percent !== undefined ? ` (索引覆盖 ${payload.coverage.percent}%)` : ''
    return format === 'md' ? `## 搜索结果\n\n_未命中_${pct}` : `未命中${pct}`
  }

  const lines = items.map((i) => {
    const mediaTag = i.mediaKind ? ` [${i.mediaKind}]` : ''
    const idTag = showId && i.talker ? ` [${i.talker}]` : ''
    const fwdTag = summarizeForwardTag(i.forward)
    return format === 'md'
      ? `- **${i.time}** · **${i.chat}**${idTag} (${i.kind})${mediaTag}: ${i.content}${fwdTag}`
      : `[${i.time}] [${i.chat}${idTag}]${mediaTag} ${i.content}${fwdTag}`
  })

  const pctText = payload.coverage?.percent !== undefined ? ` · 覆盖 ${payload.coverage.percent}%` : ''
  const header = format === 'md'
    ? `## 命中 ${items.length} 条 (${payload.elapsedMs ?? 0}ms${pctText})\n\n`
    : `命中 ${items.length} 条 (${payload.elapsedMs ?? 0}ms${pctText}):\n`

  if (maxChars > 0) {
    const full = header + lines.join('\n')
    if (full.length > maxChars) {
      const kept: string[] = []
      const budget = Math.max(40, maxChars - header.length - 120)
      let used = 0
      for (const line of lines) {
        const add = line.length + (kept.length > 0 ? 1 : 0)
        if (used + add > budget && kept.length > 0) break
        kept.push(line)
        used += add
      }
      const body = header + kept.join('\n')
      return `${body}\n${buildTruncationHint(kept.length, items.length, body.length)}`
    }
  }

  return header + lines.join('\n')
}
