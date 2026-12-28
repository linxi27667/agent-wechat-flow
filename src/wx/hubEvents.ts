import { EventEmitter } from 'node:events'
import { compactText, extractMessageContent, formatTimestamp, resolveSenderLabel } from './format.js'
import type { ChatDataProvider } from './provider.js'

export interface HubEvent {
  cursor: number
  type: string
  accountId: string
  timestamp: string
  data: Record<string, unknown>
}

export class EventCursorExpiredError extends Error {
  oldestCursor: number
  requestedCursor: number

  constructor(requestedCursor: number, oldestCursor: number) {
    super(`event_cursor_expired: requested=${requestedCursor}, oldestAvailable=${oldestCursor}`)
    this.name = 'EventCursorExpiredError'
    this.requestedCursor = requestedCursor
    this.oldestCursor = oldestCursor
  }
}

export class HubEventBus {
  private readonly maxEvents: number
  private readonly events: HubEvent[] = []
  private readonly emitter = new EventEmitter()
  private nextCursor = 1

  constructor(maxEvents = 10_000) {
    this.maxEvents = Math.max(10, Math.floor(maxEvents))
    this.emitter.setMaxListeners(200)
  }

  get currentCursor(): number {
    return this.nextCursor - 1
  }

  get oldestCursor(): number {
    return this.events.length > 0 ? this.events[0].cursor : this.nextCursor
  }

  get size(): number {
    return this.events.length
  }

  emit(type: string, accountId: string, data: Record<string, unknown>): HubEvent {
    const evt: HubEvent = {
      cursor: this.nextCursor++,
      type,
      accountId,
      timestamp: new Date().toISOString(),
      data,
    }
    this.events.push(evt)
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents)
    }
    this.emitter.emit('event', evt)
    return evt
  }

  listSince(
    cursor: number,
    opts: { accountId?: string; limit?: number } = {},
  ): { items: HubEvent[]; nextCursor: number; hasMore: boolean } {
    const safeCursor = Math.max(0, Math.floor(cursor || 0))
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    if (this.events.length > 0 && safeCursor > 0 && safeCursor < this.events[0].cursor - 1) {
      throw new EventCursorExpiredError(safeCursor, this.events[0].cursor)
    }
    const filtered = this.events.filter((e) => {
      if (e.cursor <= safeCursor) return false
      if (opts.accountId && e.accountId !== opts.accountId) return false
      return true
    })
    const items = filtered.slice(0, limit)
    const nextCursor = items.length > 0 ? items[items.length - 1].cursor : Math.max(safeCursor, this.currentCursor)
    return { items, nextCursor, hasMore: filtered.length > limit }
  }

  subscribe(listener: (event: HubEvent) => void): () => void {
    this.emitter.on('event', listener)
    return () => {
      this.emitter.off('event', listener)
    }
  }
}

export interface LocalPollerSource {
  accountId: string
  provider: ChatDataProvider
  beforePoll?: () => void
}

/**
 * Safe read-only background poller converting newly committed messages from local
 * official WeChat / Enterprise WeChat snapshots into `message.committed` Hub events.
 */
export class LocalEventPoller {
  private readonly bus: HubEventBus
  private readonly sources: LocalPollerSource[]
  private readonly intervalMs: number
  private readonly seenKeys = new Set<string>()
  private readonly frontiers = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null
  private running = false
  private polling = false

  constructor(bus: HubEventBus, sources: LocalPollerSource[], intervalSec = 5) {
    this.bus = bus
    this.sources = sources
    this.intervalMs = Math.max(1000, Math.floor(intervalSec * 1000))
    const nowSec = Math.floor(Date.now() / 1000)
    for (const s of sources) {
      this.frontiers.set(s.accountId, nowSec)
    }
  }

  start(): void {
    if (this.running || this.sources.length === 0) return
    this.running = true
    this.timer = setInterval(() => {
      void this.pollOnce()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async pollOnce(): Promise<number> {
    if (this.polling) return 0
    this.polling = true
    let emitted = 0
    try {
      for (const src of this.sources) {
        const frontierSec = this.frontiers.get(src.accountId) ?? Math.floor(Date.now() / 1000)
        let maxSeenSec = frontierSec
        try {
          src.beforePoll?.()
          const detailed = await src.provider.listSessionsDetailed(undefined, 50)
          if (detailed.failure) continue
          const active = detailed.sessions.filter((s) => (s.lastTimestamp || s.sortTimestamp || 0) >= frontierSec - 2)
          for (const s of active.slice(0, 15)) {
            const msgs = await src.provider.getMessagesInRange(s.username, 30, Math.max(0, frontierSec - 2), undefined)
            const chatName = compactText(s.displayName || '') || s.username
            for (const m of msgs) {
              if (m.createTime < frontierSec) continue
              const uid = `${src.accountId}:${s.username}:${m.localId}:${m.createTime}`
              if (this.seenKeys.has(uid)) continue
              this.seenKeys.add(uid)
              if (m.createTime > maxSeenSec) maxSeenSec = m.createTime
              this.bus.emit('message.committed', src.accountId, {
                messageId: m.serverId || String(m.localId),
                threadId: s.username,
                threadName: chatName,
                sender: resolveSenderLabel(m, chatName),
                isSend: Boolean(m.isSend),
                timestamp: m.createTime,
                time: formatTimestamp(m.createTime),
                type: m.localType,
                text: extractMessageContent(m),
              })
              emitted++
            }
          }
          if (maxSeenSec > frontierSec) {
            this.frontiers.set(src.accountId, maxSeenSec)
          }
        } catch {
          // keep polling resilient on transient SQLite/WAL lock errors
        }
      }
      if (this.seenKeys.size > 10_000) this.seenKeys.clear()
    } finally {
      this.polling = false
    }
    return emitted
  }
}
