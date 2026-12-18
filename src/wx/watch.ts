import { compactText, extractMessageContent, formatTimestamp, resolveSenderLabel } from './format.js'
import type { ChatDataProvider } from './provider.js'
import { wecomService } from '../wecom/service.js'

export interface WatchSourceEntry {
  sourceLabel: string
  provider: ChatDataProvider
  isWecom?: boolean
}

export interface WatchOptions {
  sources: WatchSourceEntry[]
  chats?: string[]
  keyword?: string
  sinceSec?: number
  intervalSec?: number
  durationSec?: number
  once?: boolean
  format?: 'text' | 'jsonl'
}

export async function runWatch(opts: WatchOptions): Promise<number> {
  const intervalMs = Math.max(1000, (opts.intervalSec ?? 3) * 1000)
  const chatFilters = (opts.chats || []).map((c) => c.trim().toLowerCase()).filter(Boolean)
  const kwLower = opts.keyword ? opts.keyword.trim().toLowerCase() : ''
  const fmt = opts.format === 'jsonl' ? 'jsonl' : 'text'

  let frontierSec = opts.sinceSec ?? Math.floor(Date.now() / 1000)
  const seenKeys = new Set<string>()
  const deadlineMs = opts.durationSec && opts.durationSec > 0 ? Date.now() + opts.durationSec * 1000 : 0
  let totalEmitted = 0

  let stopped = false
  const onSig = () => { stopped = true }
  process.on('SIGINT', onSig)

  try {
    while (!stopped) {
      let maxSeenSec = frontierSec
      const emittedBatch: Array<{
        source: string
        time: string
        timestamp: number
        chat: string
        sender: string
        content: string
      }> = []

      for (const src of opts.sources) {
        if (src.isWecom) wecomService.clearCache()
        const detailed = await src.provider.listSessionsDetailed(undefined, 100)
        if (detailed.failure) continue

        const active = detailed.sessions.filter((s) => {
          const ts = s.lastTimestamp || s.sortTimestamp || 0
          if (ts < frontierSec - 2) return false
          if (chatFilters.length > 0) {
            const hay = `${s.displayName || ''} ${s.username}`.toLowerCase()
            if (!chatFilters.some((f) => hay.includes(f))) return false
          }
          return true
        })

        for (const s of active.slice(0, 20)) {
          const msgs = await src.provider.getMessagesInRange(s.username, 50, Math.max(0, frontierSec - 2), undefined)
          const chatName = compactText(s.displayName || '') || s.username
          for (const m of msgs) {
            if (m.createTime < frontierSec) continue
            const uid = `${src.sourceLabel}:${s.username}:${m.localId}:${m.createTime}`
            if (seenKeys.has(uid)) continue
            seenKeys.add(uid)
            const content = extractMessageContent(m)
            if (kwLower && !content.toLowerCase().includes(kwLower) && !chatName.toLowerCase().includes(kwLower)) {
              continue
            }
            if (m.createTime > maxSeenSec) maxSeenSec = m.createTime
            emittedBatch.push({
              source: src.sourceLabel,
              time: formatTimestamp(m.createTime),
              timestamp: m.createTime,
              chat: chatName,
              sender: resolveSenderLabel(m, chatName),
              content,
            })
          }
        }
      }

      emittedBatch.sort((a, b) => a.timestamp - b.timestamp)
      for (const item of emittedBatch) {
        totalEmitted += 1
        if (fmt === 'jsonl') {
          console.log(JSON.stringify(item))
        } else {
          console.log(`[${item.time}] [${item.source}] [${item.chat}] ${item.sender}: ${item.content}`)
        }
      }

      if (maxSeenSec > frontierSec) frontierSec = maxSeenSec
      if (seenKeys.size > 10_000) seenKeys.clear()
      if (opts.once) break
      if (deadlineMs > 0 && Date.now() + intervalMs > deadlineMs) break
      await new Promise((r) => setTimeout(r, intervalMs))
    }
  } finally {
    process.off('SIGINT', onSig)
  }
  return totalEmitted
}
