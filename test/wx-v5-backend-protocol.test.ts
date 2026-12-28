import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  enableProtocolBackend,
  inspectProtocolPolicy,
  maskSecretToken,
  redactProtocolConfig,
  resolveBackendAccess,
  validateProtocolHubUrl,
} from '../src/wx/backend.js'
import { mapProtocolSendReliability, ProtocolAdapter } from '../src/wx/protocolAdapter.js'

function withTempEnv(fn: (dir: string, emptyPkg: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wx-v5-backend-'))
    const emptyPkg = mkdtempSync(join(tmpdir(), 'wx-v5-pkg-'))
    const prevState = process.env.WX_STATE_DIR
    const prevDisable = process.env.WX_DISABLE_PROTOCOL_BACKEND
    const prevAck = process.env.WX_ACK_PROTOCOL_BAN_RISK
    process.env.WX_STATE_DIR = dir
    delete process.env.WX_DISABLE_PROTOCOL_BACKEND
    delete process.env.WX_ACK_PROTOCOL_BAN_RISK
    try {
      await fn(dir, emptyPkg)
    } finally {
      if (prevState === undefined) delete process.env.WX_STATE_DIR
      else process.env.WX_STATE_DIR = prevState
      if (prevDisable === undefined) delete process.env.WX_DISABLE_PROTOCOL_BACKEND
      else process.env.WX_DISABLE_PROTOCOL_BACKEND = prevDisable
      if (prevAck === undefined) delete process.env.WX_ACK_PROTOCOL_BAN_RISK
      else process.env.WX_ACK_PROTOCOL_BAN_RISK = prevAck
      rmSync(dir, { recursive: true, force: true })
      rmSync(emptyPkg, { recursive: true, force: true })
    }
  }
}

test('backend governance defaults to local and enforces fail-closed policy & ban-risk gates', withTempEnv((dir, emptyPkg) => {
  // Default is local
  const def = resolveBackendAccess({ pkgRoot: emptyPkg, stateDir: dir })
  assert.equal(def.ok, true)
  assert.equal(def.mode, 'local')

  // Reject non-loopback unless allowRemote
  assert.equal(validateProtocolHubUrl('http://10.1.2.3:6174').ok, false)
  assert.equal(validateProtocolHubUrl('http://10.1.2.3:6174', { allowRemote: true }).ok, true)
  assert.equal(validateProtocolHubUrl('ftp://127.0.0.1:6174').ok, false)

  // Missing --ack-ban-risk fails closed
  const noAck = resolveBackendAccess({ requested: 'protocol', pkgRoot: emptyPkg, stateDir: dir })
  assert.equal(noAck.ok, false)
  assert.equal(noAck.code, 'PROTOCOL_BAN_RISK_UNACKNOWLEDGED')

  // enable without ack fails
  const enNoAck = enableProtocolBackend({ ackBanRisk: false, pkgRoot: emptyPkg, stateDir: dir })
  assert.equal(enNoAck.ok, false)
  assert.equal(enNoAck.code, 'PROTOCOL_BAN_RISK_UNACKNOWLEDGED')

  // enable with ack succeeds & masks token
  const enOk = enableProtocolBackend({
    ackBanRisk: true,
    hubUrl: 'http://127.0.0.1:6174',
    token: 'wxk_super_secret_token_value_1234',
    accountId: 'acc_demo',
    pkgRoot: emptyPkg,
    stateDir: dir,
  })
  assert.equal(enOk.ok, true)
  assert.equal(maskSecretToken('wxk_super_secret_token_value_1234'), 'wxk_***1234')
  const redacted = redactProtocolConfig(enOk.config!)
  assert.equal(redacted.hasToken, true)
  assert.ok(!JSON.stringify(redacted).includes('super_secret'))

  // Repo policy hard-lockout blocks protocol even with ackBanRisk
  mkdirSync(join(emptyPkg, 'config'), { recursive: true })
  writeFileSync(join(emptyPkg, 'config', 'protocol-policy.json'), JSON.stringify({ allowProtocolBackend: false, reason: 'corp lock' }))
  const repoLock = inspectProtocolPolicy({ pkgRoot: emptyPkg, stateDir: dir })
  assert.equal(repoLock.allowed, false)
  assert.equal(repoLock.source, 'repo_policy')
  const blocked = resolveBackendAccess({ requested: 'protocol', ackBanRisk: true, pkgRoot: emptyPkg, stateDir: dir })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'PROTOCOL_BACKEND_DISABLED_BY_POLICY')

  // Env override lockout
  process.env.WX_DISABLE_PROTOCOL_BACKEND = '1'
  assert.equal(inspectProtocolPolicy({ stateDir: dir }).source, 'env')
}))

test('mapProtocolSendReliability maps needs_review to unknown/unsafe', () => {
  const rev = mapProtocolSendReliability({ id: 's1', state: 'needs_review' })
  assert.equal(rev.delivery, 'unknown')
  assert.equal(rev.retrySafety, 'unsafe')

  const ok = mapProtocolSendReliability({ id: 's2', state: 'sent' })
  assert.equal(ok.delivery, 'verified')
  assert.equal(ok.retrySafety, 'not_needed')

  const fail = mapProtocolSendReliability({ id: 's3', state: 'failed' })
  assert.equal(fail.delivery, 'not_delivered')
  assert.equal(fail.retrySafety, 'safe')
})

test('ProtocolAdapter covers /v1 OpenAPI routes, Idempotency-Key, and SSE stream parsing', async () => {
  const seen: Array<{ method: string; url: string; auth?: string; idem?: string }> = []
  const server: Server = createServer((req, res) => {
    const url = req.url || '/'
    const method = (req.method || 'GET').toUpperCase()
    seen.push({
      method,
      url,
      auth: req.headers.authorization,
      idem: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
    })

    if (url === '/v1/accounts/acc1/events/stream?newest=true') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('id: 7\nevent: message.committed\ndata: {"messageId":"9007199254740993","threadId":"filehelper"}\n\n')
      res.end()
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    if (url === '/health') return res.end(JSON.stringify({ ok: true }))
    if (url === '/v1/accounts') return res.end(JSON.stringify({ items: [{ id: 'acc1' }] }))
    if (url.startsWith('/v1/accounts/acc1/threads?')) {
      return res.end(JSON.stringify({ items: [{ id: 'filehelper', kind: 'system', displayName: 'File Transfer', unreadCount: 0, lastMessage: { text: 'hi', createdAt: 1700000000 } }] }))
    }
    if (url.startsWith('/v1/accounts/acc1/contacts?')) {
      return res.end(JSON.stringify({ items: [{ id: 'wxid_alice', displayName: 'Alice' }] }))
    }
    if (url.startsWith('/v1/accounts/acc1/threads/filehelper/messages?')) {
      return res.end(JSON.stringify({ items: [{ id: '9007199254740999', direction: 'incoming', type: 1, text: 'hello', createdAt: 1700000010 }] }))
    }
    if (url.startsWith('/v1/accounts/acc1/messages?')) return res.end(JSON.stringify({ items: [{ id: 'm1', text: 'needle' }] }))
    if (url === '/v1/accounts/acc1/sends' && method === 'POST') return res.end(JSON.stringify({ id: 'snd_1', state: 'needs_review' }))
    if (url.startsWith('/v1/accounts/acc1/moments')) return res.end(JSON.stringify({ items: [{ id: 'mom1' }] }))
    if (url.startsWith('/v1/accounts/acc1/favorites')) return res.end(JSON.stringify({ items: [{ id: 'fav1' }] }))
    if (url === '/v1/accounts/acc1/groups/g1') return res.end(JSON.stringify({ id: 'g1', name: 'Dev' }))
    if (url === '/v1/accounts/acc1/groups/g1/members') return res.end(JSON.stringify({ items: [{ id: 'u1' }] }))
    if (url === '/v1/accounts/acc1/official-accounts/feed') return res.end(JSON.stringify({ items: [{ title: 'news' }] }))
    if (url === '/v1/accounts/acc1/transfers') return res.end(JSON.stringify({ items: [] }))
    if (url === '/v1/accounts/acc1/calls/current') return res.end(JSON.stringify({ active: false }))
    if (url === '/v1/profiles/official' && method === 'POST') return res.end(JSON.stringify({ attached: true }))
    return res.end(JSON.stringify({ ok: true, method, url }))
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  const adapter = new ProtocolAdapter({
    hubUrl: `http://127.0.0.1:${addr.port}`,
    token: 'tok_test_12345678901234567890',
    accountId: 'acc1',
  })

  try {
    assert.equal((await adapter.health()).ok, true)
    assert.equal((await adapter.listAccounts()).items[0].id, 'acc1')
    assert.equal((await adapter.listSessions())[0].displayName, 'File Transfer')
    assert.equal((await adapter.listContacts())[0].displayName, 'Alice')
    const msgs = await adapter.getMessages('filehelper')
    assert.equal(msgs[0].serverId, '9007199254740999')
    assert.equal((await adapter.searchMessages('needle')).items.length, 1)

    const sendRes = await adapter.sendMessage({ threadId: 'filehelper', text: 'yo' }, { idempotencyKey: 'idem-abc' })
    assert.equal(sendRes.delivery, 'unknown')
    assert.equal(sendRes.retrySafety, 'unsafe')
    assert.ok(seen.some((s) => s.url === '/v1/accounts/acc1/sends' && s.idem === 'idem-abc'))

    assert.equal((await adapter.listMoments()).items[0].id, 'mom1')
    assert.equal((await adapter.postMoment({ text: 'hi' })).items[0].id, 'mom1')
    assert.equal((await adapter.listFavorites()).items[0].id, 'fav1')
    assert.equal((await adapter.getGroup('g1')).name, 'Dev')
    assert.equal((await adapter.getGroupMembers('g1')).items[0].id, 'u1')
    assert.equal((await adapter.getOfficialAccountsFeed()).items[0].title, 'news')
    assert.equal((await adapter.listTransfers()).items.length, 0)
    assert.equal((await adapter.getCurrentCall()).active, false)
    assert.equal((await adapter.attachOfficialLinuxProfile('/home/u/xwechat_files')).attached, true)

    const events: Array<{ type: string; data: any }> = []
    await adapter.streamEvents({
      newest: true,
      onEvent: (e) => { events.push({ type: e.type, data: e.data }) },
    })
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'message.committed')
    assert.equal(events[0].data.messageId, '9007199254740993')

    const raw = await adapter.rawRequest('GET', '/v1/custom')
    assert.equal(raw.ok, true)
    await assert.rejects(() => adapter.rawRequest('GET', 'no-leading-slash'))
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
})
