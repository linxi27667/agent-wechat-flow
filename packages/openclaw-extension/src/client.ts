export interface HubClientConfig {
  hubUrl: string
  token?: string
  defaultAccount?: string
}

export class HubClient {
  readonly hubUrl: string
  readonly defaultAccount: string
  private readonly token: string

  constructor(cfg: HubClientConfig) {
    this.hubUrl = String(cfg.hubUrl || 'http://127.0.0.1:6175').replace(/\/+$/, '')
    this.token = String(cfg.token || '').trim()
    this.defaultAccount = cfg.defaultAccount || 'local:wecom'
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...(extra || {}) }
    if (this.token) h.Authorization = `Bearer ${this.token}`
    return h
  }

  async request<T = any>(
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string>; query?: Record<string, string | number | undefined> } = {},
  ): Promise<T> {
    const sp = new URLSearchParams()
    for (const [k, v] of Object.entries(opts.query || {})) {
      if (v !== undefined && v !== '') sp.set(k, String(v))
    }
    const qs = sp.toString()
    const url = `${this.hubUrl}${path}${qs ? `?${qs}` : ''}`
    const headers = this.headers(opts.headers)
    let body: string | undefined
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(opts.body)
    }
    const res = await fetch(url, { method, headers, body })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const msg = (data && typeof data === 'object' && 'error' in data) ? String((data as any).error) : `HTTP ${res.status}`
      throw new Error(msg)
    }
    return data as T
  }

  health() { return this.request('GET', '/health') }
  status() { return this.request('GET', '/v1/status') }
  listAccounts() { return this.request('GET', '/v1/accounts') }

  listThreads(account = this.defaultAccount, limit = 30, keyword?: string) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/threads`, { query: { limit, keyword } })
  }

  getMessages(threadId: string, account = this.defaultAccount, limit = 30, since?: string) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/threads/${encodeURIComponent(threadId)}/messages`, {
      query: { limit, since },
    })
  }

  searchMessages(q: string, account = this.defaultAccount, limit = 20) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/messages`, { query: { q, limit } })
  }

  getBriefing(account = this.defaultAccount, since = '24h') {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/briefing`, { query: { since } })
  }

  getGroupMembers(groupId: string, account = this.defaultAccount) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/groups/${encodeURIComponent(groupId)}/members`)
  }

  getOrg(keyword?: string, account = 'local:wecom', limit = 50) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/org`, { query: { keyword, limit } })
  }

  getMoments(account = this.defaultAccount, limit = 20) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/moments`, { query: { limit } })
  }

  postMoment(text: string, account = 'protocol:default') {
    return this.request('POST', `/v1/accounts/${encodeURIComponent(account)}/moments`, { body: { text } })
  }

  getFavorites(account = this.defaultAccount, limit = 20) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/favorites`, { query: { limit } })
  }

  listSends(account = this.defaultAccount, limit = 20) {
    return this.request('GET', `/v1/accounts/${encodeURIComponent(account)}/sends`, { query: { limit } })
  }

  sendMessage(
    body: { threadId: string; text: string; dryRun?: boolean; channel?: 'desktop' | 'webhook' },
    idempotencyKey: string,
    account = this.defaultAccount,
  ) {
    return this.request('POST', `/v1/accounts/${encodeURIComponent(account)}/sends`, {
      body: { ...body, dryRun: body.dryRun !== false },
      headers: { 'Idempotency-Key': idempotencyKey },
    })
  }

  async subscribeEvents(account: string, signal: AbortSignal, onEvent: (evt: { event: string; data: unknown }) => void): Promise<void> {
    const url = `${this.hubUrl}/v1/accounts/${encodeURIComponent(account)}/events/stream?newest=true`
    const res = await fetch(url, { headers: this.headers({ Accept: 'text/event-stream' }), signal })
    if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const parts = buf.split(/\r?\n\r?\n/)
        buf = parts.pop() || ''
        for (const chunk of parts) {
          let event = 'message'
          const dataLines: string[] = []
          for (const line of chunk.split(/\r?\n/)) {
            if (!line || line.startsWith(':')) continue
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
          }
          if (!dataLines.length) continue
          const raw = dataLines.join('\n')
          let data: unknown = raw
          try { data = JSON.parse(raw) } catch { /* ignore */ }
          onEvent({ event, data })
        }
      }
    } finally {
      reader.releaseLock()
    }
  }
}
