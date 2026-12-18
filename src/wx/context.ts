import type { Message } from '../types.js'
import {
  buildTruncationHint,
  extractMessageContent,
  formatTimestamp,
  resolveSenderLabel,
  type WxFormat,
} from './format.js'

export interface HitPredicate {
  localId: number
  createTime: number
}

export interface ContextItem {
  localId: number
  time: string
  timestamp: number
  sender: string
  isSend: boolean
  content: string
  isHit: boolean
}

export interface ContextBlock {
  talkerLabel: string
  startTime: string
  endTime: string
  items: ContextItem[]
}

export function buildContextBlocks(
  talkerLabel: string,
  messages: Message[],
  hitPredicates: HitPredicate[],
  radius = 2,
): ContextBlock[] {
  if (messages.length === 0 || hitPredicates.length === 0) return []
  const r = Math.max(0, Math.floor(radius))
  const sorted = [...messages].sort((a, b) => (a.createTime - b.createTime) || (a.localId - b.localId))

  const hitIndices = new Set<number>()
  for (const h of hitPredicates) {
    let matchedIdx = sorted.findIndex((m) => m.localId === h.localId && m.createTime === h.createTime)
    if (matchedIdx < 0) {
      matchedIdx = sorted.findIndex((m) => m.createTime === h.createTime)
    }
    if (matchedIdx >= 0) hitIndices.add(matchedIdx)
  }

  if (hitIndices.size === 0) return []

  const rawIntervals = [...hitIndices]
    .sort((a, b) => a - b)
    .map((idx) => ({
      start: Math.max(0, idx - r),
      end: Math.min(sorted.length - 1, idx + r),
    }))

  const merged: Array<{ start: number; end: number }> = []
  for (const cur of rawIntervals) {
    const prev = merged[merged.length - 1]
    if (prev && cur.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, cur.end)
    } else {
      merged.push({ ...cur })
    }
  }

  return merged.map((range) => {
    const items: ContextItem[] = []
    for (let i = range.start; i <= range.end; i++) {
      const m = sorted[i]
      items.push({
        localId: m.localId,
        time: formatTimestamp(m.createTime),
        timestamp: m.createTime,
        sender: resolveSenderLabel(m, talkerLabel),
        isSend: Boolean(m.isSend),
        content: extractMessageContent(m),
        isHit: hitIndices.has(i),
      })
    }
    return {
      talkerLabel,
      startTime: items[0]?.time || '?',
      endTime: items[items.length - 1]?.time || '?',
      items,
    }
  })
}

export function formatContextBlocks(
  blocks: ContextBlock[],
  format: WxFormat,
  opts: { maxChars?: number; query?: string[] } = {},
): string {
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 0
  const totalItems = blocks.reduce((acc, b) => acc + b.items.length, 0)

  if (format === 'json') {
    const base = {
      success: true,
      query: opts.query || [],
      blockCount: blocks.length,
      totalMessages: totalItems,
      truncated: false,
      blocks,
    }
    let json = JSON.stringify(base, null, 2)
    if (maxChars > 0 && json.length > maxChars && blocks.length > 0) {
      const kept: ContextBlock[] = []
      for (const b of blocks) {
        const cand = JSON.stringify({ ...base, blockCount: kept.length + 1, truncated: true, blocks: [...kept, b] }, null, 2)
        if (cand.length > maxChars && kept.length > 0) break
        kept.push(b)
      }
      json = JSON.stringify({
        ...base,
        blockCount: kept.length,
        totalMessages: kept.reduce((acc, b) => acc + b.items.length, 0),
        truncated: true,
        hint: buildTruncationHint(kept.length, blocks.length, maxChars),
        blocks: kept,
      }, null, 2)
    }
    return json
  }

  if (format === 'jsonl') {
    const lines = blocks.map((b) => JSON.stringify(b))
    if (maxChars > 0) {
      const kept: string[] = []
      let used = 0
      for (const line of lines) {
        const nextLen = used + line.length + (kept.length > 0 ? 1 : 0)
        if (nextLen > maxChars - 120 && kept.length > 0) {
          kept.push(JSON.stringify({ truncated: true, shownBlocks: kept.length, totalBlocks: blocks.length }))
          return kept.join('\n')
        }
        kept.push(line)
        used = nextLen
      }
    }
    return lines.join('\n')
  }

  if (blocks.length === 0) {
    return format === 'md' ? '## 上下文检索\n\n_未命中_' : '未命中'
  }

  const blockTexts = blocks.map((b) => {
    const title = format === 'md'
      ? `### ${b.talkerLabel} (${b.startTime} ~ ${b.endTime})`
      : `=== ${b.talkerLabel} (${b.startTime} ~ ${b.endTime}) ===`
    const rows = b.items.map((item) => {
      const mark = item.isHit ? '>>> ' : '    '
      return format === 'md'
        ? `${item.isHit ? '- **>>>**' : '-'} **${item.time}** · **${item.sender}**: ${item.content}`
        : `${mark}[${item.time}] ${item.sender}: ${item.content}`
    })
    return [title, ...rows].join('\n')
  })

  const sep = '\n---\n'
  if (maxChars > 0) {
    const full = blockTexts.join(sep)
    if (full.length > maxChars) {
      const kept: string[] = []
      const budget = Math.max(80, maxChars - 130)
      let used = 0
      for (const bt of blockTexts) {
        const add = bt.length + (kept.length > 0 ? sep.length : 0)
        if (used + add > budget && kept.length > 0) break
        kept.push(bt)
        used += add
      }
      const body = kept.join(sep)
      return `${body}\n${buildTruncationHint(kept.length, blocks.length, body.length)}`
    }
  }

  return blockTexts.join(sep)
}
