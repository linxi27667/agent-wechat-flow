import type { ChatSession, Message } from '../types.js'
import { mapWithConcurrency } from './concurrency.js'
import {
  buildTruncationHint,
  classifyChatType,
  compactText,
  extractMessageContent,
  formatTimestamp,
  resolveSenderLabel,
  type WxChatType,
  type WxFormat,
} from './format.js'
import type { ChatDataProvider } from './provider.js'

export interface BriefingSourceInput {
  sourceLabel: string
  provider: ChatDataProvider
}

export interface BriefingHighlight {
  source: string
  chat: string
  type: 'group' | 'dm' | 'official'
  time: string
  timestamp: number
  sender: string
  score: number
  reasons: string[]
  content: string
}

export interface BriefingFileItem {
  source: string
  chat: string
  time: string
  timestamp: number
  sender: string
  kind: string
  name: string
}

export interface BriefingReport {
  since: string
  until?: string
  totalActiveSessions: number
  sampledSessions: number
  totalMessages: number
  topChats: Array<{ source: string; chat: string; type: string; count: number; lastTime: string }>
  highlights: BriefingHighlight[]
  files: BriefingFileItem[]
}

const SIGNAL_RULES: Array<{ pattern: RegExp; reason: string; weight: number }> = [
  { pattern: /(?:^|\s)@[\u4e00-\u9fffA-Za-z0-9_-]{1,24}/, reason: '@提及', weight: 3 },
  { pattern: /(?:拍板|决定|确认|定下来|同意|批准|通过|驳回|否决)/, reason: '决策/确认', weight: 3 },
  { pattern: /(?:卡点|阻塞|报错|故障|异常|失败|崩溃|紧急|优先|P0|P1)/i, reason: '问题/优先级', weight: 3 },
  { pattern: /(?:待办|安排|跟进|核对|核实|处理|解决|落实|交付|上线|提交|发送|报销|审批)/, reason: '行动项', weight: 2 },
  { pattern: /(?:截止|deadline|今天|今晚|明天|后天|下周[一二三四五六日天]?|月底|\d{1,2}[:点]\d{0,2})/i, reason: '时间节点', weight: 2 },
  { pattern: /[？?]\s*$/, reason: '提问待答', weight: 1 },
]

export function scoreActionSignal(text: string): { score: number; reasons: string[] } {
  const s = compactText(text)
  if (!s || s.length < 4) return { score: 0, reasons: [] }
  if (s === '[系统/交互事件]' || s === '[表情]' || s === '[图片]') return { score: 0, reasons: [] }

  let score = 0
  const reasons: string[] = []
  for (const rule of SIGNAL_RULES) {
    if (rule.pattern.test(s)) {
      score += rule.weight
      reasons.push(rule.reason)
    }
  }
  if (s.length >= 80 && score > 0) score += 1
  return { score, reasons }
}

export function buildBriefingFromMessages(
  bundles: Array<{ sourceLabel: string; session: ChatSession; messages: Message[] }>,
  opts: { sinceSec: number; untilSec?: number; totalActiveSessions: number },
): BriefingReport {
  const topChats = bundles
    .map((b) => ({
      source: b.sourceLabel,
      chat: compactText(b.session.displayName || '') || b.session.username,
      type: classifyChatType(b.session.username),
      count: b.messages.length,
      lastTime: formatTimestamp(b.session.lastTimestamp || b.session.sortTimestamp || 0),
    }))
    .sort((a, b) => b.count - a.count)

  const highlights: BriefingHighlight[] = []
  const files: BriefingFileItem[] = []
  let totalMessages = 0

  for (const b of bundles) {
    const chat = compactText(b.session.displayName || '') || b.session.username
    const type = classifyChatType(b.session.username)
    for (const m of b.messages) {
      totalMessages += 1
      const content = extractMessageContent(m)
      const sender = resolveSenderLabel(m, chat)
      const time = formatTimestamp(m.createTime)

      if (m.mediaFileName || m.mediaType === '文件' || m.appTitle) {
        files.push({
          source: b.sourceLabel,
          chat,
          time,
          timestamp: m.createTime,
          sender,
          kind: m.mediaType || (m.appTitle ? '链接/卡片' : '文件'),
          name: m.mediaFileName || m.appTitle || content.slice(0, 80),
        })
      }

      const { score, reasons } = scoreActionSignal(content)
      if (score >= 3) {
        highlights.push({
          source: b.sourceLabel,
          chat,
          type,
          time,
          timestamp: m.createTime,
          sender,
          score,
          reasons,
          content: content.length > 260 ? `${content.slice(0, 260)}…` : content,
        })
      }
    }
  }

  highlights.sort((a, b) => (b.score - a.score) || (b.timestamp - a.timestamp))
  files.sort((a, b) => b.timestamp - a.timestamp)

  return {
    since: formatTimestamp(opts.sinceSec),
    ...(opts.untilSec ? { until: formatTimestamp(opts.untilSec) } : {}),
    totalActiveSessions: opts.totalActiveSessions,
    sampledSessions: bundles.length,
    totalMessages,
    topChats,
    highlights: highlights.slice(0, 60),
    files: files.slice(0, 40),
  }
}

export async function collectBriefing(
  sources: BriefingSourceInput[],
  opts: {
    sinceSec: number
    untilSec?: number
    type?: WxChatType
    chats?: string[]
    maxSessions?: number
    maxPerChat?: number
  },
): Promise<BriefingReport> {
  const maxSessions = opts.maxSessions && opts.maxSessions > 0 ? opts.maxSessions : 15
  const maxPerChat = opts.maxPerChat && opts.maxPerChat > 0 ? opts.maxPerChat : 50
  const typeFilter = opts.type || 'all'
  const chatFilters = (opts.chats || []).map((c) => c.trim().toLowerCase()).filter(Boolean)

  const sessionPools = await Promise.all(
    sources.map(async (src) => {
      const res = await src.provider.listSessionsDetailed(undefined, 1000)
      if (res.failure) {
        throw new Error(`[${src.sourceLabel}] ${res.failure.message}`)
      }
      return res.sessions
        .filter((s) => {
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
        .map((s) => ({ src, session: s }))
    }),
  )

  const allCandidates = sessionPools
    .flat()
    .sort((a, b) => (b.session.lastTimestamp || b.session.sortTimestamp || 0) - (a.session.lastTimestamp || a.session.sortTimestamp || 0))
  const totalActiveSessions = allCandidates.length
  const picked = allCandidates.slice(0, maxSessions)

  const loaded = await mapWithConcurrency(picked, 4, async ({ src, session }) => {
    let msgs: Message[]
    if (src.provider.getMessagesWithShards && opts.untilSec === undefined) {
      const res = await src.provider.getMessagesWithShards(session.username, maxPerChat, 0, opts.sinceSec)
      msgs = res.messages.filter((m) => m.createTime >= opts.sinceSec)
    } else {
      msgs = await src.provider.getMessagesInRange(session.username, maxPerChat, opts.sinceSec, opts.untilSec)
      msgs = msgs.filter((m) => m.createTime >= opts.sinceSec)
    }
    if (opts.untilSec !== undefined) msgs = msgs.filter((m) => m.createTime <= opts.untilSec!)
    if (msgs.length === 0) return null
    return { sourceLabel: src.sourceLabel, session, messages: msgs }
  })

  const bundles = loaded.filter((x): x is NonNullable<typeof x> => x !== null)
  return buildBriefingFromMessages(bundles, {
    sinceSec: opts.sinceSec,
    untilSec: opts.untilSec,
    totalActiveSessions,
  })
}

export function formatBriefing(
  report: BriefingReport,
  format: WxFormat,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 0
  if (format === 'json' || format === 'jsonl') {
    const json = JSON.stringify({ success: true, ...report }, null, format === 'json' ? 2 : undefined)
    if (maxChars > 0 && json.length > maxChars) {
      return JSON.stringify({
        success: true,
        ...report,
        highlights: report.highlights.slice(0, 20),
        files: report.files.slice(0, 15),
        truncated: true,
      }, null, format === 'json' ? 2 : undefined)
    }
    return json
  }

  const lines: string[] = []
  const isMd = format === 'md'
  lines.push(
    isMd
      ? `# 聊天高密简报 (${report.since}${report.until ? ` ~ ${report.until}` : ''})`
      : `=== 聊天高密简报 (${report.since}${report.until ? ` ~ ${report.until}` : ''}) ===`,
  )
  lines.push(
    isMd
      ? `- 活跃会话: **${report.totalActiveSessions}** 个（采样 ${report.sampledSessions} 个 / **${report.totalMessages}** 条消息）`
      : `活跃会话: ${report.totalActiveSessions} 个 (采样 ${report.sampledSessions} 个 / ${report.totalMessages} 条消息)`,
  )

  if (report.topChats.length > 0) {
    lines.push('')
    lines.push(isMd ? '## 活跃会话 Top' : '--- 活跃会话 Top ---')
    for (const c of report.topChats.slice(0, 10)) {
      lines.push(
        isMd
          ? `- [${c.source}] **${c.chat}** (${c.type}): ${c.count} 条 · ${c.lastTime}`
          : `  [${c.source}] ${c.chat} (${c.type}): ${c.count} 条 | ${c.lastTime}`,
      )
    }
  }

  if (report.highlights.length > 0) {
    lines.push('')
    lines.push(isMd ? '## 关键决策 / 待办 / 卡点信号' : '--- 关键决策 / 待办 / 卡点信号 ---')
    for (const h of report.highlights) {
      const tag = `[${h.reasons.join('/')}]`
      lines.push(
        isMd
          ? `- **${h.time}** · [${h.source}] **${h.chat}** · ${h.sender} ${tag}: ${h.content}`
          : `  [${h.time}] [${h.source}] [${h.chat}] ${h.sender} ${tag}: ${h.content}`,
      )
    }
  }

  if (report.files.length > 0) {
    lines.push('')
    lines.push(isMd ? '## 近期流转文件与卡片' : '--- 近期流转文件与卡片 ---')
    for (const f of report.files.slice(0, 20)) {
      lines.push(
        isMd
          ? `- **${f.time}** · [${f.source}] ${f.chat} · ${f.sender} [${f.kind}]: ${f.name}`
          : `  [${f.time}] [${f.source}] [${f.chat}] ${f.sender} [${f.kind}]: ${f.name}`,
      )
    }
  }

  const full = lines.join('\n')
  if (maxChars > 0 && full.length > maxChars) {
    const budget = Math.max(120, maxChars - 120)
    const clipped = full.slice(0, budget).replace(/\n[^\n]*$/, '')
    return `${clipped}\n${buildTruncationHint(clipped.split('\n').length, lines.length, clipped.length)}`
  }
  return full
}
