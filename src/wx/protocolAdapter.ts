import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { ChatSession, Contact, Message } from '../types.js'
import type { ReadFailure } from '../services/readFailure.js'
import type { ProtocolBackendConfig } from './backend.js'
import { DEFAULT_PROTOCOL_HUB_URL, resolveProtocolToken, validateProtocolHubUrl } from './backend.js'
import type { ChatDataProvider } from './provider.js'

export interface ProtocolAdapterOptions {
  hubUrl?: string
  token?: string
  accountId?: string
  allowRemote?: boolean
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface ProtocolEventItem {
  cursor?: number | string
  type: string
  accountId?: string
  data?: unknown
  raw?: string
}

export interface ProtocolSendReliability {
  delivery: 'verified' | 'sending' | 'unknown' | 'not_delivered'
  retrySafety: 'safe' | 'unsafe' | 'not_needed'
  state: string
  sendId?: string
  serviceCode?: unknown
  errorCode?: string
  raw: Record<string, any>
}

export class ProtocolHttpError extends Error {
  status: number
  code?: string
  body?: unknown

  constructor(status: number, message: string, code?: string, body?: unknown) {
    super(message)
    this.name = 'ProtocolHttpError'
    this.status = status
    this.code = code
    this.body = body
  }
}

export function mapProtocolSendReliability(raw: Record<string, any>): ProtocolSendReliability {
  const state = String(raw?.state || raw?.status || '').trim().toLowerCase()
  const sendId = raw?.id !== undefined ? String(raw.id) : undefined
  const errorCode = typeof raw?.errorCode === 'string' ? raw.errorCode : undefined
  const serviceCode = raw?.serviceCode
  if (state === 'sent' || state === 'committed' || state === 'delivered' || state === 'succeeded') {
    return { delivery: 'verified', retrySafety: 'not_needed', state, sendId, errorCode, serviceCode, raw }
  }
  if (state === 'queued' || state === 'pending' || state === 'running' || state === 'sending' || state === 'accepted') {
    return { delivery: 'sending', retrySafety: 'unsafe', state, sendId, errorCode, serviceCode, raw }
  }
  if (state === 'failed' || state === 'rejected' || state === 'cancelled') {
    return { delivery: 'not_delivered', retrySafety: 'safe', state, sendId, errorCode, serviceCode, raw }
  }
  // Upstream `needs_review` or unknown state MUST be treated as unsafe to auto-retry.
  return { delivery: 'unknown', retrySafety: 'unsafe', state: state || 'needs_review', sendId, errorCode, serviceCode, raw }
}

function parseTimestampSec(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value)
  }
  if (typeof value === 'string' && value.trim()) {
    if (/^\d+$/.test(value.trim())) {
      const n = Number(value.trim())
      return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n)
    }
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return Math.floor(ms / 1000)
  }
  return 0
}

function safeLocalId(rawId: unknown, fallbackIndex: number): number {
  if (typeof rawId === 'number' && Number.isSafeInteger(rawId)) return rawId
  if (typeof rawId === 'string' && /^\d+$/.test(rawId)) {
    const n = Number(rawId)
    if (Number.isSafeInteger(n)) return n
  }
  return fallbackIndex + 1
}

function mapThreadToSession(item: Record<string, any>): ChatSession {
  const last = item.lastMessage && typeof item.lastMessage === 'object' ? item.lastMessage : undefined
  const ts = parseTimestampSec(
    item.lastTimestamp
    ?? item.updatedAt
    ?? last?.createdAt
    ?? last?.timestamp
    ?? item.sortTimestamp,
  )
  const summary = String(last?.text ?? item.summary ?? last?.summary ?? '')
  return {
    username: String(item.id || item.threadId || item.username || ''),
    displayName: String(item.displayName || item.name || item.id || ''),
    type: item.kind === 'group' ? 2 : item.kind === 'official' ? 3 : 1,
    unreadCount: Number(item.unreadCount || 0) || 0,
    summary,
    sortTimestamp: ts,
    lastTimestamp: ts,
    lastMsgType: typeof last?.type === 'number' ? last.type : undefined,
  }
}

function mapContact(item: Record<string, any>): Contact {
  const id = String(item.id || item.username || '')
  const remark = typeof item.remark === 'string' && item.remark ? item.remark : undefined
  const nickname = typeof item.nickname === 'string' && item.nickname ? item.nickname : undefined
  return {
    username: id,
    displayName: String(item.displayName || remark || nickname || item.name || id),
    remark,
    nickname,
    alias: typeof item.alias === 'string' && item.alias ? item.alias : undefined,
    avatarUrl: typeof item.avatarUrl === 'string' ? item.avatarUrl : undefined,
    type: typeof item.classification === 'string' ? item.classification : (typeof item.relation === 'string' ? item.relation : undefined),
  }
}

function mapMessage(item: Record<string, any>, index: number): Message {
  const text = String(item.text ?? item.content ?? item.summary?.text ?? '')
  const dir = String(item.direction || '').toLowerCase()
  const isSend = dir === 'outgoing' ? 1 : dir === 'incoming' ? 0 : (typeof item.isSend === 'number' ? item.isSend : null)
  const serverId = String(item.id ?? item.serverId ?? '')
  return {
    localId: safeLocalId(item.localId ?? item.seq, index),
    serverId,
    localType: typeof item.type === 'number' ? item.type : (typeof item.localType === 'number' ? item.localType : 1),
    createTime: parseTimestampSec(item.createdAt ?? item.timestamp ?? item.createTime),
    isSend,
    senderUsername: item.senderId ? String(item.senderId) : (item.sender ? String(item.sender) : null),
    content: text,
    rawContent: typeof item.raw === 'string' ? item.raw : text,
    parsedContent: text,
    mediaType: typeof item.mediaType === 'string' ? item.mediaType : undefined,
    mediaFileName: typeof item.fileName === 'string' ? item.fileName : undefined,
    appTitle: typeof item.title === 'string' ? item.title : undefined,
    appDescription: typeof item.description === 'string' ? item.description : undefined,
    appUrl: typeof item.url === 'string' ? item.url : undefined,
  }
}

function encodeSeg(value: string): string {
  return encodeURIComponent(String(value || ''))
}

function buildQuery(params?: Record<string, string | number | boolean | undefined>): string {
  if (!params) return ''
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue
    sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

function toReadFailure(err: unknown): ReadFailure {
  const msg = err instanceof Error ? err.message : String(err)
  return {
    code: 'connect-failed',
    message: `外部协议 Hub 请求失败: ${msg}`,
    next: '确认外部 agent-wechat 守护进程已启动（wx serve），或切回默认安全后端 --backend local',
    detail: msg,
  }
}

/**
 * Adapter speaking `thisnick/agent-wechat`'s `/v1` OpenAPI HTTP/SSE interface.
 * Does NOT bundle or execute any reverse-engineered protocol code inside this repo.
 */
export class ProtocolAdapter implements ChatDataProvider {
  readonly hubUrl: string
  readonly defaultAccountId?: string
  private readonly token: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: ProtocolAdapterOptions = {}) {
    const rawUrl = opts.hubUrl || DEFAULT_PROTOCOL_HUB_URL
    const check = validateProtocolHubUrl(rawUrl, { allowRemote: opts.allowRemote })
    if (!check.ok || !check.normalized) {
      throw new Error(check.error || `无效的 protocol Hub URL: ${rawUrl}`)
    }
    this.hubUrl = check.normalized
    this.token = String(opts.token || '').trim()
    this.defaultAccountId = opts.accountId?.trim() || undefined
    this.timeoutMs = opts.timeoutMs ?? 20_000
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
  }

  static fromConfig(cfg: ProtocolBackendConfig, extra: Partial<ProtocolAdapterOptions> = {}): ProtocolAdapter {
    return new ProtocolAdapter({
      hubUrl: extra.hubUrl ?? cfg.hubUrl,
      token: extra.token ?? resolveProtocolToken(cfg),
      accountId: extra.accountId ?? cfg.accountId,
      allowRemote: extra.allowRemote ?? cfg.allowRemote,
      timeoutMs: extra.timeoutMs,
      fetchImpl: extra.fetchImpl,
    })
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...(extra || {}) }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`
    }
    return headers
  }

  private sanitizeErrorText(text: string): string {
    if (!this.token) return text
    return text.split(this.token).join('***')
  }

  async rawRequest<T = any>(
    method: string,
    path: string,
    opts: {
      body?: unknown
      headers?: Record<string, string>
      query?: Record<string, string | number | boolean | undefined>
      timeoutMs?: number
      rawBody?: Uint8Array | Buffer | string
      contentType?: string
    } = {},
  ): Promise<T> {
    if (!path.startsWith('/')) {
      throw new Error(`API path 必须以 / 开头，收到: ${path}`)
    }
    const url = `${this.hubUrl}${path}${buildQuery(opts.query)}`
    const headers = this.authHeaders(opts.headers)
    let bodyPayload: BodyInit | undefined
    if (opts.rawBody !== undefined) {
      bodyPayload = opts.rawBody as BodyInit
      if (opts.contentType && !headers['Content-Type']) headers['Content-Type'] = opts.contentType
    } else if (opts.body !== undefined) {
      bodyPayload = JSON.stringify(opts.body)
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? this.timeoutMs)
    try {
      const res = await this.fetchImpl(url, {
        method: method.toUpperCase(),
        headers,
        body: bodyPayload,
        signal: controller.signal,
      })
      const ct = res.headers.get('content-type') || ''
      const isJson = ct.includes('application/json')
      const text = await res.text()
      const data = isJson && text ? JSON.parse(text) : (text || null)
      if (!res.ok) {
        const errCode = data && typeof data === 'object' ? (data.code || data.errorCode || data.error?.code) : undefined
        const rawMsg = data && typeof data === 'object'
          ? (data.message || data.error?.message || (typeof data.error === 'string' ? data.error : `HTTP ${res.status}`))
          : `HTTP ${res.status}`
        throw new ProtocolHttpError(res.status, this.sanitizeErrorText(String(rawMsg)), errCode, data)
      }
      return data as T
    } finally {
      clearTimeout(timer)
    }
  }

  async resolveAccountId(explicit?: string): Promise<string> {
    if (explicit?.trim()) return explicit.trim()
    if (this.defaultAccountId) return this.defaultAccountId
    const res = await this.listAccounts()
    const items = Array.isArray(res?.items) ? res.items : []
    if (items.length === 0) {
      throw new Error('外部协议 Hub 中没有可用账号，请先执行 wx protocol login 或创建账号')
    }
    return String(items[0].id)
  }

  // ---- System / Accounts / Profiles ----
  health(): Promise<Record<string, any>> {
    return this.rawRequest('GET', '/health')
  }

  status(): Promise<Record<string, any>> {
    return this.rawRequest('GET', '/v1/status')
  }

  listAccounts(): Promise<{ items: Array<Record<string, any>>; nextCursor?: string }> {
    return this.rawRequest('GET', '/v1/accounts')
  }

  createAccount(body: Record<string, any>): Promise<Record<string, any>> {
    return this.rawRequest('POST', '/v1/accounts', { body })
  }

  attachOfficialLinuxProfile(profilePath: string, extra: Record<string, any> = {}): Promise<Record<string, any>> {
    return this.rawRequest('POST', '/v1/profiles/official', { body: { path: profilePath, ...extra } })
  }

  async getCapabilities(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/capabilities`)
  }

  async getStorage(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/storage`)
  }

  // ---- Auth (Headless Linux QR login & lifecycle) ----
  async startLogin(accountId?: string, body: Record<string, any> = {}): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/auth/login`, { body })
  }

  async getOperation(operationId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/account-operations/${encodeSeg(operationId)}`)
  }

  async getOperationQr(operationId: string, accountId?: string): Promise<Record<string, any> | string> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/account-operations/${encodeSeg(operationId)}/qr`)
  }

  async connect(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/connect`)
  }

  async disconnect(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/auth/disconnect`)
  }

  async logoutLocal(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/auth/logout-local`)
  }

  // ---- ChatDataProvider implementation ----
  async listSessions(keyword?: string, limit = 50): Promise<ChatSession[]> {
    const a = await this.resolveAccountId()
    const res = await this.rawRequest<{ items?: Array<Record<string, any>> }>(
      'GET',
      `/v1/accounts/${encodeSeg(a)}/threads`,
      { query: { limit, q: keyword } },
    )
    const sessions = (res?.items || []).map(mapThreadToSession)
    if (!keyword?.trim()) return sessions
    const kw = keyword.trim().toLowerCase()
    return sessions.filter((s) => (s.displayName || '').toLowerCase().includes(kw) || s.username.toLowerCase().includes(kw))
  }

  async listSessionsDetailed(keyword?: string, limit = 50): Promise<{ sessions: ChatSession[]; failure?: ReadFailure }> {
    try {
      return { sessions: await this.listSessions(keyword, limit) }
    } catch (err) {
      return { sessions: [], failure: toReadFailure(err) }
    }
  }

  async listContacts(keyword?: string, limit = 50): Promise<Contact[]> {
    const a = await this.resolveAccountId()
    const res = await this.rawRequest<{ items?: Array<Record<string, any>> }>(
      'GET',
      `/v1/accounts/${encodeSeg(a)}/contacts`,
      { query: { limit, q: keyword } },
    )
    const contacts = (res?.items || []).map(mapContact)
    if (!keyword?.trim()) return contacts
    const kw = keyword.trim().toLowerCase()
    return contacts.filter((c) => c.displayName.toLowerCase().includes(kw) || c.username.toLowerCase().includes(kw))
  }

  async getMessages(talker: string, limit = 50, offset = 0): Promise<Message[]> {
    const a = await this.resolveAccountId()
    const res = await this.rawRequest<{ items?: Array<Record<string, any>> }>(
      'GET',
      `/v1/accounts/${encodeSeg(a)}/threads/${encodeSeg(talker)}/messages`,
      { query: { limit, offset: offset || undefined } },
    )
    return (res?.items || []).map(mapMessage)
  }

  async getMessagesDetailed(talker: string, limit = 50, offset = 0): Promise<{ messages: Message[]; failure?: ReadFailure }> {
    try {
      return { messages: await this.getMessages(talker, limit, offset) }
    } catch (err) {
      return { messages: [], failure: toReadFailure(err) }
    }
  }

  async getMessagesInRange(talker: string, limit = 100, startSec?: number, endSec?: number): Promise<Message[]> {
    const items = await this.getMessages(talker, limit, 0)
    return items.filter((m) => {
      if (startSec !== undefined && m.createTime < startSec) return false
      if (endSec !== undefined && m.createTime > endSec) return false
      return true
    })
  }

  async searchMessages(
    query: string,
    opts: { accountId?: string; limit?: number; threadId?: string } = {},
  ): Promise<{ items: Array<Record<string, any>>; nextCursor?: string }> {
    const a = await this.resolveAccountId(opts.accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/messages`, {
      query: { q: query, limit: opts.limit ?? 30, threadId: opts.threadId },
    })
  }

  // ---- Sends, Media & Thread State ----
  async sendMessage(
    body: Record<string, any>,
    opts: { accountId?: string; idempotencyKey?: string } = {},
  ): Promise<ProtocolSendReliability> {
    const a = await this.resolveAccountId(opts.accountId)
    const key = opts.idempotencyKey?.trim() || `wxflow-${randomUUID()}`
    const raw = await this.rawRequest<Record<string, any>>(
      'POST',
      `/v1/accounts/${encodeSeg(a)}/sends`,
      { body, headers: { 'Idempotency-Key': key } },
    )
    return mapProtocolSendReliability(raw || {})
  }

  async getSend(sendId: string, accountId?: string): Promise<ProtocolSendReliability> {
    const a = await this.resolveAccountId(accountId)
    const raw = await this.rawRequest<Record<string, any>>('GET', `/v1/accounts/${encodeSeg(a)}/sends/${encodeSeg(sendId)}`)
    return mapProtocolSendReliability(raw || {})
  }

  async getSendByKey(idempotencyKey: string, accountId?: string): Promise<ProtocolSendReliability> {
    const a = await this.resolveAccountId(accountId)
    const raw = await this.rawRequest<Record<string, any>>(
      'GET',
      `/v1/accounts/${encodeSeg(a)}/sends/by-idempotency-key`,
      { query: { key: idempotencyKey } },
    )
    return mapProtocolSendReliability(raw || {})
  }

  async cancelSend(sendId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/sends/${encodeSeg(sendId)}/cancel`)
  }

  async uploadMedia(filePath: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    const buf = readFileSync(filePath)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/uploads`, {
      rawBody: buf,
      contentType: 'application/octet-stream',
      headers: { 'X-File-Name': encodeURIComponent(basename(filePath)) },
    })
  }

  async getMediaJob(jobId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/media-jobs/${encodeSeg(jobId)}`)
  }

  async setReadState(threadId: string, body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/threads/${encodeSeg(threadId)}/read-state`, { body })
  }

  async setTyping(threadId: string, body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('PUT', `/v1/accounts/${encodeSeg(a)}/threads/${encodeSeg(threadId)}/typing`, { body })
  }

  async pinThread(threadId: string, pinned: boolean, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('PUT', `/v1/accounts/${encodeSeg(a)}/threads/${encodeSeg(threadId)}/pin`, { body: { pinned } })
  }

  async muteThread(threadId: string, muted: boolean, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('PUT', `/v1/accounts/${encodeSeg(a)}/threads/${encodeSeg(threadId)}/notifications`, { body: { muted } })
  }

  async foldThread(threadId: string, folded: boolean, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('PUT', `/v1/accounts/${encodeSeg(a)}/threads/${encodeSeg(threadId)}/fold`, { body: { folded } })
  }

  // ---- Events & SSE ----
  async listEvents(opts: { accountId?: string; cursor?: string | number; limit?: number } = {}): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(opts.accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/events`, {
      query: { cursor: opts.cursor, limit: opts.limit },
    })
  }

  async streamEvents(opts: {
    accountId?: string
    cursor?: string | number
    newest?: boolean
    signal?: AbortSignal
    onEvent: (event: ProtocolEventItem) => void | Promise<void>
  }): Promise<void> {
    const a = await this.resolveAccountId(opts.accountId)
    const url = `${this.hubUrl}/v1/accounts/${encodeSeg(a)}/events/stream${buildQuery({
      cursor: opts.cursor,
      newest: opts.newest ? 'true' : undefined,
    })}`
    const res = await this.fetchImpl(url, {
      headers: this.authHeaders({ Accept: 'text/event-stream' }),
      signal: opts.signal,
    })
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => '')
      throw new ProtocolHttpError(res.status, this.sanitizeErrorText(txt || `SSE HTTP ${res.status}`))
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const chunks = buffer.split(/\r?\n\r?\n/)
        buffer = chunks.pop() || ''
        for (const chunk of chunks) {
          let eventType = 'message'
          let eventId: string | undefined
          const dataLines: string[] = []
          for (const line of chunk.split(/\r?\n/)) {
            if (!line || line.startsWith(':')) continue
            if (line.startsWith('event:')) eventType = line.slice(6).trim()
            else if (line.startsWith('id:')) eventId = line.slice(3).trim()
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
          }
          if (dataLines.length === 0) continue
          const rawData = dataLines.join('\n')
          let parsed: unknown = rawData
          try { parsed = JSON.parse(rawData) } catch { /* leave as string */ }
          await opts.onEvent({
            cursor: eventId ?? (parsed && typeof parsed === 'object' ? (parsed as any).cursor : undefined),
            type: eventType,
            accountId: a,
            data: parsed,
            raw: rawData,
          })
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  // ---- Moments ----
  async listMoments(opts: { accountId?: string; limit?: number; cursor?: string } = {}): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(opts.accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/moments`, {
      query: { limit: opts.limit, cursor: opts.cursor },
    })
  }

  async postMoment(body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/moments`, { body })
  }

  async likeMoment(momentId: string, unlike = false, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest(unlike ? 'DELETE' : 'PUT', `/v1/accounts/${encodeSeg(a)}/moments/${encodeSeg(momentId)}/like`)
  }

  async listMomentNotices(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/moment-notices`)
  }

  // ---- Favorites ----
  async listFavorites(opts: { accountId?: string; limit?: number; cursor?: string } = {}): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(opts.accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/favorites`, {
      query: { limit: opts.limit, cursor: opts.cursor },
    })
  }

  async createFavorite(body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/favorites`, { body })
  }

  async listFavoriteTags(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/favorite-tags`)
  }

  // ---- Contacts, Groups, Profile, Stickers, Official Accounts, Payments, Calls ----
  async createGroup(body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/groups`, { body })
  }

  async getGroup(groupId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/groups/${encodeSeg(groupId)}`)
  }

  async getGroupMembers(groupId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/groups/${encodeSeg(groupId)}/members`)
  }

  async manageGroupMembers(
    groupId: string,
    method: 'POST' | 'DELETE',
    body: Record<string, any>,
    accountId?: string,
  ): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest(method, `/v1/accounts/${encodeSeg(a)}/groups/${encodeSeg(groupId)}/members`, { body })
  }

  async setGroupAnnouncement(groupId: string, text: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('PUT', `/v1/accounts/${encodeSeg(a)}/groups/${encodeSeg(groupId)}/announcement`, { body: { text } })
  }

  async getGroupQrCode(groupId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/groups/${encodeSeg(groupId)}/qr-code`)
  }

  async listContactRequests(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/contact-requests`)
  }

  async createContactRequest(body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/contact-requests`, { body })
  }

  async listContactLabels(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/contact-labels`)
  }

  async getProfile(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/profile`)
  }

  async setTextStatus(body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('PUT', `/v1/accounts/${encodeSeg(a)}/profile/status`, { body })
  }

  async listStickerCollections(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/sticker-collections`)
  }

  async listStickerPacks(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/sticker-packs`)
  }

  async getOfficialAccountsFeed(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/official-accounts/feed`)
  }

  async getMessageArticle(messageId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/messages/${encodeSeg(messageId)}/article`)
  }

  async listTransfers(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/transfers`)
  }

  async getRedPacket(messageId: string, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/messages/${encodeSeg(messageId)}/red-packet`)
  }

  async getCurrentCall(accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('GET', `/v1/accounts/${encodeSeg(a)}/calls/current`)
  }

  async createCallTicket(body: Record<string, any>, accountId?: string): Promise<Record<string, any>> {
    const a = await this.resolveAccountId(accountId)
    return this.rawRequest('POST', `/v1/accounts/${encodeSeg(a)}/calls/tickets`, { body })
  }
}
