import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventCursorExpiredError, HubEventBus } from '../src/wx/hubEvents.js'
import { startHubServer, type HubAccountEntry } from '../src/wx/hubServer.js'
import type { ChatDataProvider } from '../src/wx/provider.js'
import {
  createScopedToken,
  hubTokensStorePath,
  listScopedTokens,
  revokeScopedToken,
  verifyHubToken,
} from '../src/wx/tokens.js'

function mockProvider(label: string): ChatDataProvider {
  return {
    listSessions: async () => [{ username: 'filehelper', type: 1, unreadCount: 0, summary: `${label} hello`, sortTimestamp: 1700000000, lastTimestamp: 1700000000, displayName: 'File Transfer' }],
    listSessionsDetailed: async () => ({ sessions: [{ username: 'filehelper', type: 1, unreadCount: 0, summary: `${label} hello`, sortTimestamp: 1700000000, lastTimestamp: 1700000000, displayName: 'File Transfer' }] }),
    listContacts: async () => [{ username: 'u1', displayName: 'Alice' }],
    getMessages: async () => [{ localId: 1, serverId: 's1', localType: 1, createTime: 1700000001, isSend: 0, senderUsername: 'u1', content: 'hi from mock', rawContent: 'hi from mock', parsedContent: 'hi from mock' }],
    getMessagesDetailed: async () => ({ messages: [{ localId: 1, serverId: 's1', localType: 1, createTime: 1700000001, isSend: 0, senderUsername: 'u1', content: 'hi from mock', rawContent: 'hi from mock', parsedContent: 'hi from mock' }] }),
    getMessagesInRange: async () => [],
  }
}

test('scoped tokens store only SHA-256 hashes and enforce scopes, accounts, expiry, and revocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-v5-tok-'))
  try {
    const owner = 'wxo_owner_secret_token_0123456789abcdef'
    const created = createScopedToken({
      name: 'reader-bot',
      accounts: ['local:wecom'],
      scopes: ['read'],
      stateDir: dir,
    })
    assert.ok(created.token.startsWith('wxk_'))
    const rawFile = readFileSync(hubTokensStorePath(dir), 'utf8')
    assert.ok(!rawFile.includes(created.token), 'raw token must never be persisted')

    const ok = verifyHubToken(`Bearer ${created.token}`, { ownerToken: owner, requiredScope: 'read', accountId: 'local:wecom', stateDir: dir })
    assert.equal(ok.ok, true)

    const wrongScope = verifyHubToken(`Bearer ${created.token}`, { ownerToken: owner, requiredScope: 'send', accountId: 'local:wecom', stateDir: dir })
    assert.equal(wrongScope.ok, false)
    assert.equal(wrongScope.reason, 'scope_denied')

    const wrongAcc = verifyHubToken(`Bearer ${created.token}`, { ownerToken: owner, requiredScope: 'read', accountId: 'local:wechat', stateDir: dir })
    assert.equal(wrongAcc.ok, false)
    assert.equal(wrongAcc.reason, 'account_denied')

    const ownerDenied = verifyHubToken(`Bearer ${created.token}`, { ownerToken: owner, requireOwner: true, stateDir: dir })
    assert.equal(ownerDenied.reason, 'owner_required')

    const expired = createScopedToken({
      name: 'old',
      scopes: ['read'],
      expiresAt: '2020-01-01T00:00:00.000Z',
      stateDir: dir,
    })
    assert.equal(verifyHubToken(`Bearer ${expired.token}`, { ownerToken: owner, stateDir: dir }).reason, 'expired')

    revokeScopedToken(created.record.id, dir)
    assert.equal(verifyHubToken(`Bearer ${created.token}`, { ownerToken: owner, stateDir: dir }).reason, 'revoked')
    assert.equal(listScopedTokens(dir).length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HubEventBus emits monotonic cursors and raises EventCursorExpiredError when evicted', () => {
  const bus = new HubEventBus(10)
  for (let i = 0; i < 15; i++) {
    bus.emit('message.committed', 'local:wechat', { i })
  }
  assert.equal(bus.size, 10)
  assert.equal(bus.oldestCursor, 6)
  assert.equal(bus.currentCursor, 15)
  assert.throws(() => bus.listSince(2), EventCursorExpiredError)
  const tail = bus.listSince(12)
  assert.equal(tail.items.length, 3)
  assert.equal(tail.items[0].cursor, 13)
})

test('Hub server serves /health, /v1 REST, SSE, tokens CRUD, DNS-rebinding guard, and zero-CDN /ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-v5-hub-'))
  const owner = 'wxo_owner_hub_test_0123456789abcdef'
  const accounts: HubAccountEntry[] = [
    { id: 'local:wechat', label: 'WeChat', kind: 'wechat', backend: 'local', provider: mockProvider('wx') },
    { id: 'local:wecom', label: 'WeCom', kind: 'wecom', backend: 'local', provider: mockProvider('wecom') },
  ]
  const hub = await startHubServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    ownerToken: owner,
    enableUi: true,
    disablePolling: true,
    accounts,
    orgOverride: async () => [{ name: 'Alice', department: 'R&D' }],
  })

  try {
    // 1. /health requires no auth
    const health = await fetch(`${hub.url}/health`).then((r) => r.json())
    assert.equal(health.ok, true)
    assert.equal(health.accountsCount, 2)

    // 2. Unauthorized /v1/accounts -> 401
    const unauth = await fetch(`${hub.url}/v1/accounts`)
    assert.equal(unauth.status, 401)

    // 3. DNS rebinding bad Host header -> 403
    const evilStatus = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: hub.port, path: '/health', headers: { Host: 'evil.example:9999' } }, (res) => {
        res.resume()
        resolve(res.statusCode || 0)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(evilStatus, 403)

    // 4. Owner creates a read-only token and a send token via HTTP
    const readTokRes = await fetch(`${hub.url}/v1/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ui-read', scopes: ['read'], accounts: ['*'] }),
    }).then((r) => r.json())
    assert.ok(readTokRes.token.startsWith('wxk_'))

    const sendTokRes = await fetch(`${hub.url}/v1/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bot-send', scopes: ['read', 'send'], accounts: ['local:wechat'] }),
    }).then((r) => r.json())

    // 5. Threads & WeCom Org
    const threads = await fetch(`${hub.url}/v1/accounts/local%3Awechat/threads`, {
      headers: { Authorization: `Bearer ${readTokRes.token}` },
    }).then((r) => r.json())
    assert.equal(threads.items[0].displayName, 'File Transfer')

    const org = await fetch(`${hub.url}/v1/accounts/local%3Awecom/org`, {
      headers: { Authorization: `Bearer ${readTokRes.token}` },
    }).then((r) => r.json())
    assert.equal(org.items[0].department, 'R&D')

    // 6. POST /sends: 403 for read-only, 400 missing Idempotency-Key, 200 dry-run for send token
    const deniedSend = await fetch(`${hub.url}/v1/accounts/local%3Awechat/sends`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readTokRes.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'k1' },
      body: JSON.stringify({ threadId: 'filehelper', text: 'test' }),
    })
    assert.equal(deniedSend.status, 403)

    const missingKey = await fetch(`${hub.url}/v1/accounts/local%3Awechat/sends`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sendTokRes.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 'filehelper', text: 'test' }),
    })
    assert.equal(missingKey.status, 400)

    const dryRunRes = await fetch(`${hub.url}/v1/accounts/local%3Awechat/sends`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sendTokRes.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'k2' },
      body: JSON.stringify({ threadId: 'filehelper', text: 'safe preview' }),
    })
    assert.equal(dryRunRes.status, 200)
    const dryBody = await dryRunRes.json()
    assert.equal(dryBody.delivery, 'dry_run')

    // 7. Live SSE event delivery
    const ctrl = new AbortController()
    const ssePromise = (async () => {
      const res = await fetch(`${hub.url}/v1/accounts/local%3Awechat/events/stream?newest=true`, {
        headers: { Authorization: `Bearer ${readTokRes.token}` },
        signal: ctrl.signal,
      })
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      let acc = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        acc += dec.decode(value, { stream: true })
        if (acc.includes('message.committed')) {
          ctrl.abort()
          return acc
        }
      }
      return acc
    })()
    await new Promise((r) => setTimeout(r, 80))
    hub.eventBus.emit('message.committed', 'local:wechat', { text: 'sse-ping' })
    const sseText = await ssePromise
    assert.ok(sseText.includes('event: message.committed'))
    assert.ok(sseText.includes('sse-ping'))

    // 8. Delete token
    const delRes = await fetch(`${hub.url}/v1/tokens/${readTokRes.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${owner}` },
    })
    assert.equal(delRes.status, 200)

    // 9. /ui zero external CDN check
    const html = await fetch(`${hub.url}/ui`).then((r) => r.text())
    assert.ok(html.includes('agent-wechat-flow Hub'))
    assert.ok(!/(?:src|href)=["']https?:\/\//i.test(html), 'dashboard HTML must not load external CDN assets')
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
