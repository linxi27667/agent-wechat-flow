import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allowedHostsFor, allowedOriginsFor, LOOPBACK_HOSTS } from '../../mcp-server/httpConfig.js'
import { chatService } from '../services/chatService.js'
import { configService } from '../services/configService.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { wecomService } from '../wecom/service.js'
import { inspectProtocolPolicy, loadProtocolConfig, type ProtocolPolicyStatus } from './backend.js'
import { collectBriefing } from './briefing.js'
import { inspectCapabilities } from './capabilities.js'
import { collectDigestSections } from './digest.js'
import { classifyChatType, extractMessageContent, formatTimestamp, parseSinceToTimestamp, resolveSenderLabel } from './format.js'
import { EventCursorExpiredError, HubEventBus, LocalEventPoller } from './hubEvents.js'
import { ProtocolAdapter } from './protocolAdapter.js'
import type { ChatDataProvider } from './provider.js'
import { executeSend, readSendLedger } from './send.js'
import {
  createScopedToken,
  ensureHubOwnerToken,
  listScopedTokens,
  revokeScopedToken,
  verifyHubToken,
  type HubTokenScope,
} from './tokens.js'

export const DEFAULT_HUB_PORT = 6175

export interface HubAccountEntry {
  id: string
  label: string
  kind: 'wechat' | 'wecom' | 'protocol'
  backend: 'local' | 'protocol'
  provider: ChatDataProvider
  upstreamAccountId?: string
}

export interface HubServerOptions {
  host?: string
  port?: number
  stateDir?: string
  ownerToken?: string
  pkgRoot?: string
  enableUi?: boolean
  pollIntervalSec?: number
  disablePolling?: boolean
  sources?: Array<'wechat' | 'wecom'>
  /** Optional injection for deterministic tests (skips real DB auto-discovery). */
  accounts?: HubAccountEntry[]
  /** Optional injection for search override in tests. */
  searchOverride?: (account: HubAccountEntry, q: string, limit: number) => Promise<Array<Record<string, unknown>>>
  /** Optional injection for org directory override in tests. */
  orgOverride?: (account: HubAccountEntry, keyword?: string, limit?: number) => Promise<Array<Record<string, unknown>>>
  /** Optional injection for moments override in tests. */
  momentsOverride?: (account: HubAccountEntry, limit: number) => Promise<Record<string, unknown>>
  /** Optional injection for favorites override in tests. */
  favoritesOverride?: (account: HubAccountEntry, limit: number) => Promise<Record<string, unknown>>
  /** Optional injection for group members override in tests. */
  groupMembersOverride?: (account: HubAccountEntry, groupId: string) => Promise<Array<Record<string, unknown>>>
  protocolAdapter?: ProtocolAdapter
  eventBus?: HubEventBus
  onShutdownRequested?: () => void
}

export interface RunningHubServer {
  host: string
  port: number
  url: string
  uiUrl: string | null
  ownerTokenPath: string
  eventBus: HubEventBus
  close: () => Promise<void>
}

function readPackageVersion(pkgRoot?: string): string {
  try {
    const raw = readFileSync(join(pkgRoot || resolvePackageRoot(import.meta.url), 'package.json'), 'utf8')
    return String(JSON.parse(raw).version || '5.1.0')
  } catch {
    return '5.1.0'
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, any>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      throw new Error('REQUEST_BODY_TOO_LARGE')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as Record<string, any>
}

function checkHostAndOrigin(req: IncomingMessage, allowedHosts: string[], allowedOrigins: string[]): boolean {
  const host = String(req.headers.host || '').trim().toLowerCase()
  if (!host) return false
  if (!allowedHosts.some((h) => h.toLowerCase() === host)) {
    return false
  }
  const origin = req.headers.origin ? String(req.headers.origin).trim().toLowerCase() : ''
  if (origin && !allowedOrigins.some((o) => o.toLowerCase() === origin)) {
    return false
  }
  return true
}

function buildDefaultAccounts(opts: HubServerOptions, policy: ProtocolPolicyStatus): HubAccountEntry[] {
  if (opts.accounts) return opts.accounts
  const requested = opts.sources && opts.sources.length > 0 ? opts.sources : ['wecom', 'wechat']
  const list: HubAccountEntry[] = []
  if (requested.includes('wecom')) {
    list.push({
      id: 'local:wecom',
      label: 'Enterprise WeChat (Local Read-Only)',
      kind: 'wecom',
      backend: 'local',
      provider: wecomService,
    })
  }
  if (requested.includes('wechat') && configService.isConfigured()) {
    list.push({
      id: 'local:wechat',
      label: 'Personal WeChat (Local Read-Only)',
      kind: 'wechat',
      backend: 'local',
      provider: chatService,
    })
  }
  if (policy.allowed) {
    const pCfg = loadProtocolConfig(opts.stateDir)
    if (pCfg.enabled && pCfg.banRiskAcknowledgedAt) {
      const adapter = opts.protocolAdapter || ProtocolAdapter.fromConfig(pCfg)
      list.push({
        id: 'protocol:default',
        label: 'External Protocol Hub (Opt-In)',
        kind: 'protocol',
        backend: 'protocol',
        provider: adapter,
        upstreamAccountId: pCfg.accountId,
      })
    }
  }
  return list
}

function parseIntParam(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw || !/^-?\d+$/.test(raw.trim())) return fallback
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function renderDashboardHtml(version: string): string {
  // Zero external CDN requests, strict self-contained read-only workbench.
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>agent-wechat-flow Hub v${version}</title>
<style>
:root{--bg:#0f1318;--panel:#171d26;--line:#283241;--text:#e6edf6;--muted:#8fa1b8;--accent:#38bdf8;--ok:#22c55e;--warn:#f59e0b;--bad:#ef4444;}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}
header{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--line);background:#12171e;}
.brand{font-weight:700;letter-spacing:.2px}.tag{font-size:12px;color:var(--muted);margin-left:8px}
.auth{display:flex;gap:8px;align-items:center}input,select,button{background:#0c1015;color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font:inherit}
button{cursor:pointer;background:#1e293b}button:hover{border-color:var(--accent)}
.layout{display:grid;grid-template-columns:240px 300px 1fr;height:calc(100vh - 53px)}
.col{border-right:1px solid var(--line);overflow:auto;padding:12px}.col:last-child{border-right:none}
.tabs{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap}.tab.active{border-color:var(--accent);color:var(--accent)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px;margin-bottom:8px;cursor:pointer}
.card:hover,.card.active{border-color:var(--accent)}.muted{color:var(--muted);font-size:12px}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
.msg{border-bottom:1px solid var(--line);padding:8px 0}.meta{font-size:12px;color:var(--muted);margin-bottom:2px}
pre{white-space:pre-wrap;word-break:break-word;margin:0;font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
.row{display:flex;gap:8px;margin-bottom:10px}.row input{flex:1}
</style>
</head>
<body>
<header>
  <div><span class="brand">agent-wechat-flow Hub</span><span class="tag">v${version} · Local Loopback · Read-Only UI</span></div>
  <div class="auth">
    <input id="tok" type="password" placeholder="Bearer token (wxo_... / wxk_...)" style="width:260px" />
    <button id="btnConnect">连接</button>
    <span id="connState" class="muted">未连接</span>
  </div>
</header>
<div class="layout">
  <div class="col">
    <div class="muted" style="margin-bottom:6px">账号与状态</div>
    <div id="accounts"></div>
    <div id="healthBox" class="card" style="cursor:default;margin-top:12px"><div class="muted">Hub Health</div><pre id="healthPre">加载中…</pre></div>
  </div>
  <div class="col">
    <div class="row"><input id="threadFilter" placeholder="过滤会话..." /><button id="btnThreads">刷新</button></div>
    <div id="threads"></div>
  </div>
  <div class="col">
    <div class="tabs">
      <button class="tab active" data-tab="messages">会话消息</button>
      <button class="tab" data-tab="search">跨源检索</button>
      <button class="tab" data-tab="briefing">行动简报</button>
      <button class="tab" data-tab="moments">朋友圈</button>
      <button class="tab" data-tab="favorites">收藏</button>
      <button class="tab" data-tab="ledger">发送台账</button>
    </div>
    <div id="panel"></div>
  </div>
</div>
<script>
(() => {
  const qs = (s) => document.querySelector(s);
  const tokInput = qs('#tok');
  tokInput.value = sessionStorage.getItem('wx_hub_token') || '';
  let activeAccount = null, activeThread = null, activeTab = 'messages';
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  async function api(path) {
    const t = tokInput.value.trim();
    const res = await fetch(path, { headers: t ? { Authorization: 'Bearer ' + t } : {} });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }
  async function loadHealth() {
    try { const h = await fetch('/health').then(r => r.json()); qs('#healthPre').textContent = JSON.stringify(h, null, 2); }
    catch (e) { qs('#healthPre').textContent = e.message; }
  }
  async function connect() {
    const t = tokInput.value.trim();
    if (t) sessionStorage.setItem('wx_hub_token', t);
    try {
      const data = await api('/v1/accounts');
      qs('#connState').textContent = '已连接 (' + (data.items?.length || 0) + ' 账号)';
      qs('#connState').className = 'ok';
      const box = qs('#accounts'); box.innerHTML = '';
      (data.items || []).forEach((a, i) => {
        const el = document.createElement('div');
        el.className = 'card' + (i === 0 ? ' active' : '');
        el.innerHTML = '<div><b>' + esc(a.id) + '</b></div><div class="muted">' + esc(a.label) + ' · ' + esc(a.backend) + '</div>';
        el.onclick = () => {
          document.querySelectorAll('#accounts .card').forEach(c => c.classList.remove('active'));
          el.classList.add('active'); activeAccount = a.id; loadThreads();
        };
        box.appendChild(el);
        if (i === 0) activeAccount = a.id;
      });
      if (activeAccount) loadThreads();
    } catch (e) {
      qs('#connState').textContent = '失败: ' + e.message;
      qs('#connState').className = 'bad';
    }
  }
  async function loadThreads() {
    if (!activeAccount) return;
    const kw = qs('#threadFilter').value.trim();
    const data = await api('/v1/accounts/' + encodeURIComponent(activeAccount) + '/threads?limit=40' + (kw ? '&keyword=' + encodeURIComponent(kw) : ''));
    const box = qs('#threads'); box.innerHTML = '';
    (data.items || []).forEach(th => {
      const el = document.createElement('div');
      el.className = 'card' + (activeThread === th.id ? ' active' : '');
      el.innerHTML = '<div><b>' + esc(th.displayName || th.id) + '</b></div><div class="muted">' + esc((th.summary || '').slice(0, 60)) + '</div>';
      el.onclick = () => {
        activeThread = th.id;
        document.querySelectorAll('#threads .card').forEach(c => c.classList.remove('active'));
        el.classList.add('active');
        setTab('messages');
      };
      box.appendChild(el);
    });
  }
  async function renderTab() {
    const p = qs('#panel');
    if (!activeAccount) { p.innerHTML = '<div class="muted">请先输入 Bearer Token 并点击「连接」。</div>'; return; }
    const base = '/v1/accounts/' + encodeURIComponent(activeAccount);
    try {
      if (activeTab === 'messages') {
        if (!activeThread) { p.innerHTML = '<div class="muted">请在左侧选择会话。</div>'; return; }
        const data = await api(base + '/threads/' + encodeURIComponent(activeThread) + '/messages?limit=50');
        p.innerHTML = (data.items || []).map(m => '<div class="msg"><div class="meta">' + esc(m.time) + ' · ' + esc(m.sender) + '</div><pre>' + esc(m.text) + '</pre></div>').join('') || '<div class="muted">暂无消息</div>';
      } else if (activeTab === 'search') {
        p.innerHTML = '<div class="row"><input id="sq" placeholder="输入关键词..." /><button id="sqGo">搜索</button></div><div id="sr"></div>';
        qs('#sqGo').onclick = async () => {
          const q = qs('#sq').value.trim(); if (!q) return;
          const d = await api(base + '/messages?q=' + encodeURIComponent(q) + '&limit=25');
          qs('#sr').innerHTML = '<pre>' + esc(JSON.stringify(d, null, 2)) + '</pre>';
        };
      } else if (activeTab === 'briefing') {
        const d = await api(base + '/briefing?since=24h');
        p.innerHTML = '<pre>' + esc(JSON.stringify(d, null, 2)) + '</pre>';
      } else if (activeTab === 'moments') {
        const d = await api(base + '/moments?limit=20');
        p.innerHTML = '<pre>' + esc(JSON.stringify(d, null, 2)) + '</pre>';
      } else if (activeTab === 'favorites') {
        const d = await api(base + '/favorites?limit=20');
        p.innerHTML = '<pre>' + esc(JSON.stringify(d, null, 2)) + '</pre>';
      } else if (activeTab === 'ledger') {
        const d = await api(base + '/sends?limit=30');
        p.innerHTML = '<pre>' + esc(JSON.stringify(d, null, 2)) + '</pre>';
      }
    } catch (e) { p.innerHTML = '<div class="bad">' + esc(e.message) + '</div>'; }
  }
  function setTab(name) {
    activeTab = name;
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    renderTab();
  }
  document.querySelectorAll('.tab').forEach(b => b.onclick = () => setTab(b.dataset.tab));
  qs('#btnConnect').onclick = connect;
  qs('#btnThreads').onclick = loadThreads;
  loadHealth();
  if (tokInput.value) connect();
})();
</script>
</body>
</html>`
}

export async function startHubServer(opts: HubServerOptions = {}): Promise<RunningHubServer> {
  const host = String(opts.host || '127.0.0.1').trim()
  if (!LOOPBACK_HOSTS.includes(host)) {
    throw new Error(`Hub 仅允许绑定回环地址 (${LOOPBACK_HOSTS.join(' / ')})，收到: ${host}`)
  }
  const requestedPort = opts.port ?? DEFAULT_HUB_PORT
  const version = readPackageVersion(opts.pkgRoot)
  const startedAtMs = Date.now()
  const ownerInfo = opts.ownerToken
    ? { token: opts.ownerToken, path: '(injected)', created: false }
    : ensureHubOwnerToken(opts.stateDir)
  const ownerToken = ownerInfo.token
  const eventBus = opts.eventBus ?? new HubEventBus()
  const policy = inspectProtocolPolicy({ pkgRoot: opts.pkgRoot, stateDir: opts.stateDir })
  const accounts = buildDefaultAccounts(opts, policy)
  const accountMap = new Map<string, HubAccountEntry>(accounts.map((a) => [a.id, a]))

  const poller = (!opts.disablePolling && !opts.accounts)
    ? new LocalEventPoller(
        eventBus,
        accounts
          .filter((a) => a.backend === 'local')
          .map((a) => ({
            accountId: a.id,
            provider: a.provider,
            beforePoll: a.kind === 'wecom' ? () => wecomService.clearCache() : undefined,
          })),
        opts.pollIntervalSec ?? 5,
      )
    : null
  poller?.start()

  let allowedHosts: string[] = []
  let allowedOrigins: string[] = []
  const sseCleanups = new Set<() => void>()

  const requireAuth = (
    req: IncomingMessage,
    res: ServerResponse,
    params: { scope?: HubTokenScope; accountId?: string; requireOwner?: boolean },
  ) => {
    const check = verifyHubToken(req.headers.authorization, {
      ownerToken,
      requiredScope: params.scope,
      accountId: params.accountId,
      requireOwner: params.requireOwner,
      stateDir: opts.stateDir,
    })
    if (!check.ok) {
      const code = check.reason === 'scope_denied' || check.reason === 'account_denied' || check.reason === 'owner_required'
        ? 403
        : 401
      sendJson(res, code, { ok: false, code: check.reason || 'unauthorized', error: `授权校验失败: ${check.reason}` })
      return null
    }
    return check
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!checkHostAndOrigin(req, allowedHosts, allowedOrigins)) {
      sendJson(res, 403, { ok: false, code: 'dns_rebinding_blocked', error: 'Host 或 Origin 不在本地回环白名单内' })
      return
    }

    const method = (req.method || 'GET').toUpperCase()
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = urlObj.pathname

    try {
      // Unauthenticated health probe
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'agent-wechat-flow-hub',
          version,
          uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
          protocolPolicyAllowed: policy.allowed,
          protocolPolicySource: policy.source,
          accountsCount: accounts.length,
          eventsBuffered: eventBus.size,
          currentCursor: eventBus.currentCursor,
        })
        return
      }

      // Optional zero-CDN read-only Web Dashboard
      if (method === 'GET' && pathname === '/ui') {
        if (!opts.enableUi) {
          sendJson(res, 404, { ok: false, code: 'ui_disabled', error: 'Web UI 未开启（启动时加 --ui 启用）' })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(renderDashboardHtml(version))
        return
      }

      // Global daemon status
      if (method === 'GET' && pathname === '/v1/status') {
        if (!requireAuth(req, res, { scope: 'read' })) return
        sendJson(res, 200, {
          ok: true,
          version,
          uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
          protocolPolicy: policy,
          accounts: accounts.map((a) => ({ id: a.id, label: a.label, kind: a.kind, backend: a.backend })),
          currentCursor: eventBus.currentCursor,
          tokensCount: listScopedTokens(opts.stateDir).length,
        })
        return
      }

      // Shutdown (owner token only)
      if (method === 'POST' && pathname === '/v1/daemon/shutdown') {
        if (!requireAuth(req, res, { requireOwner: true })) return
        sendJson(res, 200, { ok: true, shuttingDown: true })
        setImmediate(() => {
          opts.onShutdownRequested?.()
        })
        return
      }

      // Scoped Tokens CRUD (owner token only)
      if (pathname === '/v1/tokens' && method === 'GET') {
        if (!requireAuth(req, res, { requireOwner: true })) return
        sendJson(res, 200, { items: listScopedTokens(opts.stateDir) })
        return
      }
      if (pathname === '/v1/tokens' && method === 'POST') {
        if (!requireAuth(req, res, { requireOwner: true })) return
        const body = await readJsonBody(req)
        const created = createScopedToken({
          name: String(body.name || ''),
          accounts: Array.isArray(body.accounts) ? body.accounts.map(String) : ['*'],
          scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : ['read'],
          expiresInDays: typeof body.expiresInDays === 'number' ? body.expiresInDays : undefined,
          expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : undefined,
          stateDir: opts.stateDir,
        })
        sendJson(res, 201, { token: created.token, ...created.record })
        return
      }
      const tokenDelMatch = pathname.match(/^\/v1\/tokens\/([^/]+)$/)
      if (tokenDelMatch && method === 'DELETE') {
        if (!requireAuth(req, res, { requireOwner: true })) return
        const id = decodeURIComponent(tokenDelMatch[1])
        const r = revokeScopedToken(id, opts.stateDir)
        if (!r.ok) {
          sendJson(res, 404, { ok: false, code: 'token_not_found', error: `未找到 token: ${id}` })
          return
        }
        sendJson(res, 200, { ok: true, token: r.record })
        return
      }

      // Accounts list
      if (method === 'GET' && pathname === '/v1/accounts') {
        const auth = requireAuth(req, res, { scope: 'read' })
        if (!auth) return
        const visible = accounts.filter((a) => auth.isOwner || auth.accounts?.includes('*') || auth.accounts?.includes(a.id))
        sendJson(res, 200, {
          items: visible.map((a) => ({
            id: a.id,
            label: a.label,
            kind: a.kind,
            backend: a.backend,
          })),
          nextCursor: null,
        })
        return
      }

      // Account-scoped routes: /v1/accounts/:account/...
      const accMatch = pathname.match(/^\/v1\/accounts\/([^/]+)(?:\/(.*))?$/)
      if (!accMatch) {
        sendJson(res, 404, { ok: false, code: 'not_found', error: `未找到路由: ${method} ${pathname}` })
        return
      }
      const accountId = decodeURIComponent(accMatch[1])
      const subPath = accMatch[2] || ''
      const account = accountMap.get(accountId)
      if (!account) {
        sendJson(res, 404, { ok: false, code: 'account_not_found', error: `未找到账号: ${accountId}` })
        return
      }

      if (method === 'GET' && subPath === 'capabilities') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        if (account.backend === 'protocol' && account.provider instanceof ProtocolAdapter) {
          const cap = await account.provider.getCapabilities(account.upstreamAccountId)
          sendJson(res, 200, { accountId, backend: 'protocol', upstream: cap })
          return
        }
        sendJson(res, 200, { accountId, backend: 'local', capabilities: inspectCapabilities() })
        return
      }

      if (method === 'GET' && subPath === 'threads') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 50, 1, 500)
        const keyword = urlObj.searchParams.get('keyword') || urlObj.searchParams.get('q') || undefined
        const typeFilter = (urlObj.searchParams.get('type') || 'all').toLowerCase()
        const sinceRaw = urlObj.searchParams.get('since')
        const sinceSec = sinceRaw ? parseSinceToTimestamp(sinceRaw) : undefined
        const detailed = await account.provider.listSessionsDetailed(keyword, Math.max(limit * 2, 50))
        if (detailed.failure) {
          sendJson(res, 503, { ok: false, code: detailed.failure.code, error: detailed.failure.message })
          return
        }
        const items = detailed.sessions
          .filter((s) => {
            if (sinceSec && (s.lastTimestamp || s.sortTimestamp || 0) < sinceSec) return false
            if (typeFilter !== 'all' && classifyChatType(s.username) !== typeFilter) return false
            return true
          })
          .slice(0, limit)
          .map((s) => ({
            id: s.username,
            kind: classifyChatType(s.username),
            displayName: s.displayName || s.username,
            unreadCount: s.unreadCount || 0,
            lastTimestamp: s.lastTimestamp || s.sortTimestamp || 0,
            summary: s.summary || '',
          }))
        sendJson(res, 200, { items, nextCursor: null })
        return
      }

      const threadMsgsMatch = subPath.match(/^threads\/([^/]+)\/messages$/)
      if (method === 'GET' && threadMsgsMatch) {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const threadId = decodeURIComponent(threadMsgsMatch[1])
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 50, 1, 500)
        const offset = parseIntParam(urlObj.searchParams.get('offset'), 0, 0, 1_000_000)
        const sinceRaw = urlObj.searchParams.get('since')
        const msgs = sinceRaw
          ? await account.provider.getMessagesInRange(threadId, limit, parseSinceToTimestamp(sinceRaw), undefined)
          : await account.provider.getMessages(threadId, limit, offset)
        sendJson(res, 200, {
          items: msgs.map((m) => ({
            id: m.serverId || String(m.localId),
            localId: m.localId,
            type: m.localType,
            direction: m.isSend ? 'outgoing' : 'incoming',
            timestamp: m.createTime,
            time: formatTimestamp(m.createTime),
            sender: resolveSenderLabel(m, threadId),
            text: extractMessageContent(m),
          })),
          nextCursor: null,
        })
        return
      }

      if (method === 'GET' && subPath === 'contacts') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 50, 1, 500)
        const keyword = urlObj.searchParams.get('keyword') || urlObj.searchParams.get('q') || undefined
        const items = await account.provider.listContacts(keyword, limit)
        sendJson(res, 200, { items, nextCursor: null })
        return
      }

      const groupMembersMatch = subPath.match(/^groups\/([^/]+)\/members$/)
      if (method === 'GET' && groupMembersMatch) {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const groupId = decodeURIComponent(groupMembersMatch[1])
        if (opts.groupMembersOverride) {
          sendJson(res, 200, { items: await opts.groupMembersOverride(account, groupId) })
          return
        }
        if (account.kind === 'wecom') {
          sendJson(res, 200, { items: await wecomService.listConversationMembers(groupId) })
          return
        }
        if (account.backend === 'protocol' && account.provider instanceof ProtocolAdapter) {
          sendJson(res, 200, await account.provider.getGroupMembers(groupId, account.upstreamAccountId))
          return
        }
        sendJson(res, 501, { ok: false, code: 'not_supported', error: '当前账号类型不支持群成员详情查询' })
        return
      }

      if (method === 'GET' && subPath === 'org') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const keyword = urlObj.searchParams.get('keyword') || urlObj.searchParams.get('q') || undefined
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 100, 1, 1000)
        if (opts.orgOverride) {
          sendJson(res, 200, { items: await opts.orgOverride(account, keyword, limit) })
          return
        }
        if (account.kind === 'wecom') {
          sendJson(res, 200, { items: await wecomService.listOrganization(keyword, limit) })
          return
        }
        sendJson(res, 501, { ok: false, code: 'not_supported', error: '组织架构仅企业微信本地账号支持' })
        return
      }

      if (method === 'GET' && subPath === 'messages') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const q = String(urlObj.searchParams.get('q') || '').trim()
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 25, 1, 200)
        if (!q) {
          sendJson(res, 400, { ok: false, code: 'missing_query', error: '缺少查询参数 q' })
          return
        }
        if (opts.searchOverride) {
          sendJson(res, 200, { items: await opts.searchOverride(account, q, limit) })
          return
        }
        if (account.kind === 'wecom') {
          const payload = await wecomService.search({ query: q, limit })
          sendJson(res, 200, payload)
          return
        }
        if (account.backend === 'protocol' && account.provider instanceof ProtocolAdapter) {
          sendJson(res, 200, await account.provider.searchMessages(q, { accountId: account.upstreamAccountId, limit }))
          return
        }
        sendJson(res, 501, { ok: false, code: 'use_cli_grep', error: '个人微信全库搜索请使用 CLI `wx grep` 或 MCP 工具' })
        return
      }

      if (subPath === 'moments' && method === 'GET') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 20, 1, 200)
        if (opts.momentsOverride) {
          sendJson(res, 200, await opts.momentsOverride(account, limit))
          return
        }
        if (account.backend === 'protocol' && account.provider instanceof ProtocolAdapter) {
          sendJson(res, 200, await account.provider.listMoments({ accountId: account.upstreamAccountId, limit }))
          return
        }
        if (account.kind === 'wechat') {
          const resSns = await chatService.getSnsTimeline({ limit })
          sendJson(res, resSns.success ? 200 : 503, resSns)
          return
        }
        sendJson(res, 501, { ok: false, code: 'not_supported', error: '该账号类型不支持朋友圈' })
        return
      }

      if (subPath === 'moments' && method === 'POST') {
        if (!requireAuth(req, res, { scope: 'send', accountId })) return
        if (account.backend !== 'protocol' || !(account.provider instanceof ProtocolAdapter)) {
          sendJson(res, 403, { ok: false, code: 'protocol_required', error: '发布朋友圈仅支持已授权的 --backend protocol 账号' })
          return
        }
        const body = await readJsonBody(req)
        sendJson(res, 201, await account.provider.postMoment(body, account.upstreamAccountId))
        return
      }

      if (subPath === 'favorites' && method === 'GET') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 20, 1, 200)
        if (opts.favoritesOverride) {
          sendJson(res, 200, await opts.favoritesOverride(account, limit))
          return
        }
        if (account.backend === 'protocol' && account.provider instanceof ProtocolAdapter) {
          sendJson(res, 200, await account.provider.listFavorites({ accountId: account.upstreamAccountId, limit }))
          return
        }
        if (account.kind === 'wechat') {
          const resFav = await chatService.getFavorites({ limit })
          sendJson(res, resFav.success ? 200 : 503, resFav)
          return
        }
        sendJson(res, 501, { ok: false, code: 'not_supported', error: '该账号类型不支持微信收藏' })
        return
      }

      if (method === 'GET' && subPath === 'briefing') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const sinceRaw = urlObj.searchParams.get('since') || '24h'
        const sinceSec = parseSinceToTimestamp(sinceRaw)
        const report = await collectBriefing(
          [{ sourceLabel: account.kind, provider: account.provider }],
          { sinceSec, maxSessions: 10, maxPerChat: 40 },
        )
        sendJson(res, 200, report)
        return
      }

      if (method === 'GET' && subPath === 'digest') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const sinceRaw = urlObj.searchParams.get('since') || '24h'
        const sinceSec = parseSinceToTimestamp(sinceRaw)
        const sections = await collectDigestSections(
          { sinceSec, maxSessions: 10, maxPerChat: 30 },
          account.provider,
        )
        sendJson(res, 200, { accountId, sections })
        return
      }

      if (method === 'GET' && subPath === 'events') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const cursor = parseIntParam(urlObj.searchParams.get('cursor'), 0, 0, Number.MAX_SAFE_INTEGER)
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 100, 1, 500)
        try {
          sendJson(res, 200, eventBus.listSince(cursor, { accountId, limit }))
        } catch (err) {
          if (err instanceof EventCursorExpiredError) {
            sendJson(res, 410, {
              ok: false,
              code: 'event_cursor_expired',
              error: err.message,
              oldestCursor: err.oldestCursor,
            })
            return
          }
          throw err
        }
        return
      }

      if (method === 'GET' && subPath === 'events/stream') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const newest = urlObj.searchParams.get('newest') === 'true'
        const cursorRaw = urlObj.searchParams.get('cursor')
        const startCursor = newest ? eventBus.currentCursor : parseIntParam(cursorRaw, 0, 0, Number.MAX_SAFE_INTEGER)

        let replay: ReturnType<HubEventBus['listSince']> | null = null
        if (!newest && startCursor > 0) {
          try {
            replay = eventBus.listSince(startCursor, { accountId, limit: 200 })
          } catch (err) {
            if (err instanceof EventCursorExpiredError) {
              sendJson(res, 410, { ok: false, code: 'event_cursor_expired', error: err.message, oldestCursor: err.oldestCursor })
              return
            }
            throw err
          }
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(`: connected cursor=${eventBus.currentCursor}\n\n`)
        if (replay) {
          for (const evt of replay.items) {
            res.write(`id: ${evt.cursor}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`)
          }
        }

        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n')
        }, 15_000)
        heartbeat.unref?.()

        const unsubscribe = eventBus.subscribe((evt) => {
          if (evt.accountId !== accountId || res.writableEnded) return
          res.write(`id: ${evt.cursor}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`)
        })

        const cleanup = () => {
          clearInterval(heartbeat)
          unsubscribe()
          sseCleanups.delete(cleanup)
          if (!res.writableEnded) res.end()
        }
        sseCleanups.add(cleanup)
        req.on('close', cleanup)
        res.on('close', cleanup)
        return
      }

      if (subPath === 'sends' && method === 'GET') {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const limit = parseIntParam(urlObj.searchParams.get('limit'), 30, 1, 200)
        const src = account.kind === 'wecom' ? 'wecom' : account.kind === 'wechat' ? 'wechat' : 'all'
        const items = readSendLedger({ limit, source: src })
        sendJson(res, 200, { items })
        return
      }

      if (subPath === 'sends' && method === 'POST') {
        if (!requireAuth(req, res, { scope: 'send', accountId })) return
        const idempotencyKey = String(req.headers['idempotency-key'] || '').trim()
        if (!idempotencyKey) {
          sendJson(res, 400, { ok: false, code: 'missing_idempotency_key', error: 'POST /sends 必须携带 Idempotency-Key 请求头' })
          return
        }
        const body = await readJsonBody(req)
        const threadId = String(body.threadId || body.target || '').trim()
        const text = String(body.text || '').trim()
        // Safe default: dryRun=true unless caller explicitly passes dryRun:false
        const execute = body.dryRun === false
        if (!threadId) {
          sendJson(res, 400, { ok: false, code: 'missing_thread_id', error: '缺少 threadId' })
          return
        }

        if (account.backend === 'protocol' && account.provider instanceof ProtocolAdapter) {
          if (!execute) {
            sendJson(res, 200, {
              ok: true,
              delivery: 'dry_run',
              backend: 'protocol',
              idempotencyKey,
              threadId,
              textPreview: text.slice(0, 120),
            })
            return
          }
          const result = await account.provider.sendMessage(
            { threadId, text, ...body },
            { accountId: account.upstreamAccountId, idempotencyKey },
          )
          sendJson(res, 202, result)
          return
        }

        const report = await executeSend({
          channel: body.channel === 'webhook' ? 'webhook' : 'desktop',
          source: account.kind === 'wecom' ? 'wecom' : 'wechat',
          target: threadId,
          displayName: String(body.displayName || threadId),
          items: [{ type: 'text', text }],
          execute,
          customKey: idempotencyKey,
          provider: account.provider,
        })
        sendJson(res, execute ? 202 : 200, report)
        return
      }

      const sendOneMatch = subPath.match(/^sends\/([^/]+)$/)
      if (method === 'GET' && sendOneMatch) {
        if (!requireAuth(req, res, { scope: 'read', accountId })) return
        const sendId = decodeURIComponent(sendOneMatch[1])
        if (account.backend === 'protocol' && account.provider instanceof ProtocolAdapter) {
          sendJson(res, 200, await account.provider.getSend(sendId, account.upstreamAccountId))
          return
        }
        const hit = readSendLedger({ limit: 200, source: 'all' }).find((e) => e.attemptId === sendId || e.dedupeKey === sendId)
        if (!hit) {
          sendJson(res, 404, { ok: false, code: 'send_not_found', error: `未找到发送记录: ${sendId}` })
          return
        }
        sendJson(res, 200, hit)
        return
      }

      sendJson(res, 404, { ok: false, code: 'not_found', error: `未找到路由: ${method} ${pathname}` })
    } catch (err: any) {
      sendJson(res, 500, { ok: false, code: 'internal_error', error: String(err?.message || err) })
    }
  }

  const server: Server = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort
  allowedHosts = allowedHostsFor(host, port)
  allowedOrigins = allowedOriginsFor(host, port)
  const shownHost = host === '::1' ? '[::1]' : host
  const url = `http://${shownHost}:${port}`

  return {
    host,
    port,
    url,
    uiUrl: opts.enableUi ? `${url}/ui` : null,
    ownerTokenPath: ownerInfo.path,
    eventBus,
    close: async () => {
      poller?.stop()
      for (const fn of [...sseCleanups]) fn()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
