import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addWebhookAlias,
  captureDbWatermark,
  checkDuplicateSend,
  computeConfirmDigest,
  computeSendDedupeKey,
  executeSend,
  inspectLedgerHealth,
  readSendLedger,
  reconcileInterruptedSends,
  reconcileSendAttempt,
  recordSendLedger,
  verifyDeliveryInLocalDb,
} from '../src/wx/send.js'
import { readJsonSafe, writeJsonAtomicSync } from '../src/wx/sendStore.js'
import { inspectOutboundFile, verifyFileIntegrity } from '../src/wx/mediaValidate.js'
import { buildDeliveryItemOps, nativeOpenOrSendChat } from '../src/wx/nativeDesktop.js'
import type { ChatDataProvider } from '../src/wx/provider.js'
import type { Message } from '../src/types.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const MINIMAL_VALID_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
  Buffer.from([0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
])

function withTempEnv(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wx-rel-'))
    const prevLocal = process.env.LOCALAPPDATA
    const prevProfile = process.env.USERPROFILE
    const prevHome = process.env.HOME
    const prevPolicy = process.env.WX_CONFIRM_POLICY_PATH
    process.env.LOCALAPPDATA = dir
    process.env.USERPROFILE = dir
    process.env.HOME = dir
    delete process.env.WX_CONFIRM_POLICY_PATH
    try {
      await fn(dir)
    } finally {
      process.env.LOCALAPPDATA = prevLocal
      process.env.USERPROFILE = prevProfile
      process.env.HOME = prevHome
      if (prevPolicy !== undefined) process.env.WX_CONFIRM_POLICY_PATH = prevPolicy
      else delete process.env.WX_CONFIRM_POLICY_PATH
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeProvider(getMsgs: () => Message[]): ChatDataProvider {
  return {
    listSessions: async () => [],
    listSessionsDetailed: async () => ({ sessions: [] }),
    listContacts: async () => [],
    getMessages: async () => getMsgs(),
    getMessagesDetailed: async () => ({ messages: getMsgs() }),
    getMessagesInRange: async () => getMsgs(),
  }
}

function makeMockBridge(dir: string, scriptBody: string): string {
  const bridgeDir = join(dir, 'MockBridge')
  mkdirSync(join(bridgeDir, 'cli'), { recursive: true })
  mkdirSync(join(bridgeDir, 'lib', 'automation', 'scenes'), { recursive: true })
  writeFileSync(join(bridgeDir, 'lib', 'automation', 'scenes', 'desktopChat.js'), '// stub\n')
  writeFileSync(join(bridgeDir, 'cli', 'agent.cjs'), scriptBody, 'utf8')
  return bridgeDir
}

test('原子落盘、损坏 JSON 备份保留与超 500 条台账永不裁剪未决条目', withTempEnv((dir) => {
  const sampleFile = join(dir, 'state.json')
  writeJsonAtomicSync(sampleFile, { version: 1, ok: true })
  const okRead = readJsonSafe(
    sampleFile,
    (raw) => (raw && typeof raw === 'object' && (raw as any).version === 1 ? (raw as { version: number; ok: boolean }) : null),
    { version: 1, ok: false },
  )
  assert.equal(okRead.status, 'ok')
  assert.equal(okRead.data.ok, true)

  // Corrupt JSON must be backed up instead of silently wiped
  const ledgerDir = join(dir, 'agent-wechat-flow')
  mkdirSync(ledgerDir, { recursive: true })
  const ledgerPath = join(ledgerDir, 'send-ledger.json')
  writeFileSync(ledgerPath, '{broken json', 'utf8')
  const health = inspectLedgerHealth()
  assert.equal(health.status, 'corrupted')
  assert.ok(health.backupPath && existsSync(health.backupPath))
  const backups = readdirSync(ledgerDir).filter((n) => n.startsWith('send-ledger.json.corrupt.'))
  assert.ok(backups.length >= 1)

  // Clean ledger and insert 1 old unresolved + 520 resolved entries
  rmSync(ledgerPath, { force: true })
  const oldTs = Math.floor(Date.now() / 1000) - 30 * 86400
  recordSendLedger({
    ts: oldTs,
    attemptId: 'att-old-unresolved',
    dedupeKey: 'deadkey000000001',
    channel: 'desktop',
    source: 'wecom',
    target: 'R:old',
    displayName: '旧群',
    itemCount: 1,
    delivery: 'unknown',
    retry: 'unsafe',
  })
  for (let i = 0; i < 520; i++) {
    recordSendLedger({
      ts: oldTs + 1 + i,
      attemptId: `att-res-${i}`,
      dedupeKey: `reskey-${i}`,
      channel: 'webhook',
      source: 'wecom',
      displayName: '日报群',
      itemCount: 1,
      delivery: 'verified',
      retry: 'not_needed',
    })
  }
  const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  assert.ok(parsed.entries.some((e: any) => e.attemptId === 'att-old-unresolved'), '未决记录绝不可被裁剪丢失')
  const postHealth = inspectLedgerHealth()
  assert.equal(postHealth.unresolvedCount, 1)
  assert.equal(postHealth.totalEntries, 501)
}))

test('崩溃自愈（死 PID sending → unknown）与活 PID 围栏阻断并发重发', withTempEnv(() => {
  const nowSec = Math.floor(Date.now() / 1000)
  // Dead PID entry (unlikely to exist)
  recordSendLedger({
    ts: nowSec - 5,
    attemptId: 'att-dead-pid',
    dedupeKey: 'key-dead-pid',
    channel: 'desktop',
    source: 'wechat',
    displayName: '联系人A',
    itemCount: 1,
    delivery: 'sending',
    retry: 'unsafe',
    ownerPid: 99999999,
  })
  // Live PID entry (current process)
  recordSendLedger({
    ts: nowSec,
    attemptId: 'att-live-pid',
    dedupeKey: 'key-live-pid',
    channel: 'desktop',
    source: 'wechat',
    displayName: '联系人B',
    itemCount: 1,
    delivery: 'sending',
    retry: 'unsafe',
    ownerPid: process.pid,
  })

  const rec = reconcileInterruptedSends(nowSec)
  assert.ok(rec.recoveredAttemptIds.includes('att-dead-pid'))
  assert.ok(!rec.recoveredAttemptIds.includes('att-live-pid'))

  const liveDup = checkDuplicateSend('key-live-pid', 600, nowSec)
  assert.equal(liveDup.duplicate, true)
  assert.equal(liveDup.reason, 'inflight')
  assert.equal(liveDup.attemptId, 'att-live-pid')

  const deadDup = checkDuplicateSend('key-dead-pid', 600, nowSec)
  assert.equal(deadDup.duplicate, true)
  assert.equal(deadDup.reason, 'unresolved')
  assert.equal(deadDup.lastDelivery, 'unknown')
}))

test('永久未决防重（30 天不过期）、库回读自动核销与人工凭据核销闭环', withTempEnv(async () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const thirtyDaysAgo = nowSec - 30 * 86400
  const text = '关键报价确认单'
  const dedupeKey = computeSendDedupeKey({
    channel: 'desktop',
    source: 'wechat',
    target: 'wxid_abc',
    items: [{ type: 'text', text }],
  })
  recordSendLedger({
    ts: thirtyDaysAgo,
    attemptId: 'att-unres-1',
    dedupeKey,
    channel: 'desktop',
    source: 'wechat',
    target: 'wxid_abc',
    displayName: '客户群',
    itemCount: 1,
    delivery: 'unknown',
    retry: 'unsafe',
    textProbes: [text],
    watermark: { capturedAtSec: thirtyDaysAgo, maxLocalId: 10, maxSelfCreateTime: thirtyDaysAgo - 10, knownSelfKeys: [] },
  })

  // Still blocked 30 days later!
  const blocked = checkDuplicateSend(dedupeKey, 600, nowSec)
  assert.equal(blocked.duplicate, true)
  assert.equal(blocked.reason, 'unresolved')

  // Manual resolution rejects empty evidence / operator
  const missingEv = await reconcileSendAttempt({
    attemptId: 'att-unres-1',
    resolution: 'confirmed_not_sent',
    evidence: '   ',
    operator: 'tester',
    nowSec,
  })
  assert.equal(missingEv.ok, false)
  assert.equal(missingEv.code, 'EVIDENCE_REQUIRED')

  // DB readback auto-reconciliation promotes to verified
  const dbProvider = makeProvider(() => [
    {
      localId: 11,
      serverId: 'srv-11',
      localType: 1,
      createTime: thirtyDaysAgo + 2,
      isSend: 1,
      senderUsername: null,
      content: text,
      rawContent: text,
      parsedContent: text,
    },
  ])
  const dbRes = await reconcileSendAttempt({
    attemptId: 'att-unres-1',
    verifyDb: true,
    provider: dbProvider,
    nowSec,
  })
  assert.equal(dbRes.ok, true)
  assert.equal(dbRes.entry?.delivery, 'verified')
  assert.equal(dbRes.entry?.resolution, 'db_verified')

  // confirmed_not_sent clears dedupe block; confirmed_sent keeps 10m window
  const k2 = 'key-manual-not-sent'
  recordSendLedger({
    ts: nowSec,
    attemptId: 'att-m-not-sent',
    dedupeKey: k2,
    channel: 'desktop',
    source: 'wecom',
    displayName: '示例群',
    itemCount: 1,
    delivery: 'unknown',
    retry: 'unsafe',
  })
  const r2 = await reconcileSendAttempt({
    attemptId: 'att-m-not-sent',
    resolution: 'confirmed_not_sent',
    evidence: '已核对手机端确实未发送',
    operator: 'tester',
    nowSec,
  })
  assert.equal(r2.ok, true)
  assert.equal(checkDuplicateSend(k2, 600, nowSec).duplicate, false)

  const k3 = 'key-manual-sent'
  recordSendLedger({
    ts: nowSec,
    attemptId: 'att-m-sent',
    dedupeKey: k3,
    channel: 'desktop',
    source: 'wecom',
    displayName: '示例群',
    itemCount: 1,
    delivery: 'unknown',
    retry: 'unsafe',
  })
  const r3 = await reconcileSendAttempt({
    attemptId: 'att-m-sent',
    resolution: 'confirmed_sent',
    evidence: '已截图确认对方收到',
    operator: 'tester',
    nowSec,
  })
  assert.equal(r3.ok, true)
  assert.equal(checkDuplicateSend(k3, 600, nowSec).duplicate, true)
  assert.equal(checkDuplicateSend(k3, 600, nowSec).reason, 'recent_sent')
}))

test('并发 Promise.all 双发竞争：严格只发出 1 条，另 1 条被锁内门禁拦截', withTempEnv(async (dir) => {
  const countFile = join(dir, 'sent-count.txt')
  writeFileSync(countFile, '0', 'utf8')
  const bridgeDir = makeMockBridge(
    dir,
    `const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
setTimeout(() => {
  const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8') || '0');
  fs.writeFileSync(${JSON.stringify(countFile)}, String(n + 1));
  console.log(JSON.stringify({ ok: true, disposition: { delivery: 'executed_unverified', retry: 'unsafe' } }));
}, 80);
`,
  )
  const provider = makeProvider(() => [])
  const [a, b] = await Promise.all([
    executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:race',
      displayName: '竞态群',
      provider,
      items: [{ type: 'text', text: '并发防重测试消息' }],
      execute: true,
      bridgeDir,
      verifyWaitMs: 0,
      lockWaitMs: 5000,
    }),
    executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:race',
      displayName: '竞态群',
      provider,
      items: [{ type: 'text', text: '并发防重测试消息' }],
      execute: true,
      bridgeDir,
      verifyWaitMs: 0,
      lockWaitMs: 5000,
    }),
  ])
  const results = [a, b]
  const succeeded = results.filter((r) => r.success)
  const blocked = results.filter((r) => !r.success)
  assert.equal(succeeded.length, 1)
  assert.equal(blocked.length, 1)
  assert.ok(['UNRESOLVED_SEND_BLOCKED', 'DUPLICATE_SEND_BLOCKED', 'INFLIGHT_SEND_ACTIVE'].includes(blocked[0].code || ''))
  assert.equal(readFileSync(countFile, 'utf8').trim(), '1')
}))

test('预发水位线防假阳性与多条 1-to-1 逐条回读核验', withTempEnv(async (dir) => {
  const nowSec = Math.floor(Date.now() / 1000)
  const imgPath = join(dir, 'pic.png')
  writeFileSync(imgPath, VALID_1X1_PNG)

  const preExisting: Message[] = [
    {
      localId: 100,
      serverId: 'old-100',
      localType: 1,
      createTime: nowSec - 1,
      isSend: 1,
      senderUsername: null,
      content: '重复文本内容',
      rawContent: '重复文本内容',
      parsedContent: '重复文本内容',
    },
    {
      localId: 101,
      serverId: 'old-101',
      localType: 3,
      createTime: nowSec - 1,
      isSend: 1,
      senderUsername: null,
      content: '',
      rawContent: '',
      parsedContent: '[图片]',
      mediaType: 'image',
    },
  ]

  let currentMsgs = [...preExisting]
  const provider = makeProvider(() => currentMsgs)
  const wm = await captureDbWatermark(provider, 'wxid_wm', 'wechat')
  assert.ok(wm)
  assert.equal(wm.maxLocalId, 101)

  // Old identical message and old image must NOT falsely verify!
  const falsePosCheck = await verifyDeliveryInLocalDb({
    source: 'wechat',
    talker: 'wxid_wm',
    provider,
    items: [{ type: 'text', text: '重复文本内容' }, { type: 'image', path: imgPath }],
    preSendSec: nowSec,
    watermark: wm,
    waitMs: 0,
  })
  assert.equal(falsePosCheck.matched, false)

  // Partial arrival (2/3 items) must remain unverified with exact per-item statuses
  currentMsgs = [
    ...preExisting,
    { localId: 102, serverId: 's-102', localType: 1, createTime: nowSec + 1, isSend: 1, senderUsername: null, content: '第一条', rawContent: '第一条', parsedContent: '第一条' },
    { localId: 103, serverId: 's-103', localType: 3, createTime: nowSec + 1, isSend: 1, senderUsername: null, content: '', rawContent: '', parsedContent: '[图片]', mediaType: 'image' },
  ]
  const partialCheck = await verifyDeliveryInLocalDb({
    source: 'wechat',
    talker: 'wxid_wm',
    provider,
    items: [{ type: 'text', text: '第一条' }, { type: 'image', path: imgPath }, { type: 'text', text: '第三条' }],
    preSendSec: nowSec,
    watermark: wm,
    waitMs: 0,
  })
  assert.equal(partialCheck.matched, false)
  assert.equal(partialCheck.matchedCount, 2)
  assert.deepEqual(partialCheck.itemStatuses, ['verified', 'verified', 'executed_unverified'])

  // Full arrival (3/3 items) -> verified!
  currentMsgs = [
    ...currentMsgs,
    { localId: 104, serverId: 's-104', localType: 1, createTime: nowSec + 2, isSend: 1, senderUsername: null, content: '第三条', rawContent: '第三条', parsedContent: '第三条' },
  ]
  const fullCheck = await verifyDeliveryInLocalDb({
    source: 'wechat',
    talker: 'wxid_wm',
    provider,
    items: [{ type: 'text', text: '第一条' }, { type: 'image', path: imgPath }, { type: 'text', text: '第三条' }],
    preSendSec: nowSec,
    watermark: wm,
    waitMs: 0,
  })
  assert.equal(fullCheck.matched, true)
  assert.equal(fullCheck.matchedCount, 3)
  assert.deepEqual(fullCheck.itemStatuses, ['verified', 'verified', 'verified'])
}))

test('附件强校验、敏感路径拦截、Webhook 全批前置校验与文件 SHA-256 防重', withTempEnv(async (dir) => {
  // Block sensitive paths
  const envFile = join(dir, '.env')
  writeFileSync(envFile, 'SECRET=1\n', 'utf8')
  assert.throws(() => inspectOutboundFile(envFile, 'file', 'desktop'), /安全门禁/)

  const pemFile = join(dir, 'client.pem')
  writeFileSync(pemFile, '-----BEGIN PRIVATE KEY-----\n', 'utf8')
  assert.throws(() => inspectOutboundFile(pemFile, 'file', 'desktop'), /安全门禁/)

  // Block truncated PNG and fake PDF executable
  const badPng = join(dir, 'bad.png')
  writeFileSync(badPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))
  assert.throws(() => inspectOutboundFile(badPng, 'image', 'desktop'), /结构校验失败/)

  const fakePdf = join(dir, 'fake.pdf')
  writeFileSync(fakePdf, Buffer.from('MZfakeexe', 'ascii'))
  assert.throws(() => inspectOutboundFile(fakePdf, 'file', 'desktop'), /可执行文件/)

  // Block WebP for WeCom webhook (only PNG/JPEG allowed)
  const webpFile = join(dir, 'anim.webp')
  writeFileSync(webpFile, MINIMAL_VALID_WEBP)
  assert.equal(inspectOutboundFile(webpFile, 'image', 'desktop').detectedFormat, 'webp')
  assert.throws(() => inspectOutboundFile(webpFile, 'image', 'webhook'), /PNG 或 JPEG/)

  // File tamper detection
  const validPng = join(dir, 'ok.png')
  writeFileSync(validPng, VALID_1X1_PNG)
  const insp = inspectOutboundFile(validPng, 'image', 'webhook')
  assert.equal(verifyFileIntegrity(insp).ok, true)
  const key1 = computeSendDedupeKey({ channel: 'webhook', source: 'wecom', target: 'bot', items: [{ type: 'image', path: validPng }] })
  writeFileSync(validPng, Buffer.concat([VALID_1X1_PNG, Buffer.from([0x00])]))
  assert.equal(verifyFileIntegrity(insp).ok, false)
  const key2 = computeSendDedupeKey({ channel: 'webhook', source: 'wecom', target: 'bot', items: [{ type: 'image', path: validPng }] })
  assert.notEqual(key1, key2, '文件内容变化后 dedupeKey 必须更新')

  // Webhook whole-batch pre-validation: invalid item #2 causes ZERO HTTP calls
  let httpCalls = 0
  const server = createServer((req, res) => {
    httpCalls += 1
    req.resume()
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.includes('mode=nonjson200')) {
        res.end('OK plain text')
      } else if (req.url?.includes('mode=strerr')) {
        res.end(JSON.stringify({ errcode: '0', errmsg: 'bad type' }))
      } else if (req.url?.includes('mode=500')) {
        res.statusCode = 500
        res.end(JSON.stringify({ errcode: 500, errmsg: 'server error' }))
      } else {
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }))
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port
  try {
    const preFail = await executeSend({
      channel: 'webhook',
      source: 'wecom',
      target: 'bot',
      displayName: '测试群',
      items: [{ type: 'text', text: '第1条正常' }, { type: 'file', path: join(dir, 'ok.png') }],
      webhookUrl: `http://127.0.0.1:${port}/send?key=k1`,
      execute: true,
    })
    assert.equal(preFail.success, false)
    assert.equal(preFail.delivery, 'not_delivered')
    assert.equal(preFail.code, 'WEBHOOK_VALIDATION_FAILED')
    assert.equal(httpCalls, 0, '前置全批校验失败时绝不得发出第 1 条 HTTP 请求')

    // Strict receipt checks: non-JSON 200, string errcode "0", HTTP 500 -> unknown / unsafe
    for (const mode of ['nonjson200', 'strerr', '500']) {
      const r = await executeSend({
        channel: 'webhook',
        source: 'wecom',
        target: `bot-${mode}`,
        displayName: `群-${mode}`,
        items: [{ type: 'text', text: `严格回执测试-${mode}` }],
        webhookUrl: `http://127.0.0.1:${port}/send?key=k2&mode=${mode}`,
        execute: true,
      })
      assert.equal(r.success, false, `mode=${mode} must fail`)
      assert.equal(r.delivery, 'unknown', `mode=${mode} must be unknown`)
      assert.equal(r.retry, 'unsafe', `mode=${mode} must be unsafe`)
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}))

test('confirmDigest 绑定防篡改与 WX_CONFIRM_POLICY_PATH 必审目标保护', withTempEnv(async (dir) => {
  const policyFile = join(dir, 'confirm-policy.json')
  writeFileSync(
    policyFile,
    JSON.stringify({
      always_confirm_targets: [
        { label: '核心客户群', names: ['核心客户'], reason: '外部核心客户每条必审' },
      ],
    }),
    'utf8',
  )
  process.env.WX_CONFIRM_POLICY_PATH = policyFile

  const bridgeDir = makeMockBridge(
    dir,
    `require('node:fs').readFileSync(0, 'utf8'); console.log(JSON.stringify({ ok: true, disposition: { delivery: 'executed_unverified', retry: 'unsafe' } }));`,
  )
  const provider = makeProvider(() => [])

  const dry = await executeSend({
    channel: 'desktop',
    source: 'wechat',
    target: 'wxid_vip',
    displayName: '核心客户沟通群',
    provider,
    items: [{ type: 'text', text: '正式报价已附后' }],
    bridgeDir,
    execute: false,
  })
  assert.equal(dry.mandatoryConfirm, true)
  assert.ok(dry.confirmDigest && dry.confirmDigest.length === 64)

  // Missing confirmDigest -> blocked
  const blocked = await executeSend({
    channel: 'desktop',
    source: 'wechat',
    target: 'wxid_vip',
    displayName: '核心客户沟通群',
    provider,
    items: [{ type: 'text', text: '正式报价已附后' }],
    bridgeDir,
    execute: true,
    verifyWaitMs: 0,
  })
  assert.equal(blocked.success, false)
  assert.equal(blocked.code, 'MANDATORY_CONFIRM_REQUIRED')

  // Mismatched confirmDigest (tampered text) -> blocked
  const tampered = await executeSend({
    channel: 'desktop',
    source: 'wechat',
    target: 'wxid_vip',
    displayName: '核心客户沟通群',
    provider,
    items: [{ type: 'text', text: '正式报价已修改为 1 元' }],
    bridgeDir,
    confirmDigest: dry.confirmDigest!.slice(0, 16),
    execute: true,
    verifyWaitMs: 0,
  })
  assert.equal(tampered.success, false)
  assert.equal(tampered.code, 'CONFIRM_DIGEST_MISMATCH')

  // Valid confirmDigest prefix -> allowed
  const ok = await executeSend({
    channel: 'desktop',
    source: 'wechat',
    target: 'wxid_vip',
    displayName: '核心客户沟通群',
    provider,
    items: [{ type: 'text', text: '正式报价已附后' }],
    bridgeDir,
    confirmDigest: dry.confirmDigest!.slice(0, 16),
    execute: true,
    verifyWaitMs: 0,
  })
  assert.equal(ok.success, true)
  assert.equal(ok.confirmDigest, dry.confirmDigest)
  assert.ok(ok.attemptId)
}))

test('原生桌面 buildDeliveryItemOps 在提交键前强制插入 GUARD 与逐条进度指令，并拦截多条 stage-only', async () => {
  const ops = buildDeliveryItemOps({
    windowId: '12345',
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
    items: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }],
    source: 'wecom',
    pacing: 'direct',
    submitKey: 'return',
  })
  assert.deepEqual(
    ops.filter((o) => o.startsWith('ITEM_')),
    ['ITEM_BEGIN\t0', 'ITEM_DISPATCHED\t0', 'ITEM_DONE\t0', 'ITEM_BEGIN\t1', 'ITEM_DISPATCHED\t1', 'ITEM_DONE\t1'],
  )
  // Immediately before every KEY_HUMAN return, there must be GUARD -> ITEM_DISPATCHED
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].startsWith('KEY_HUMAN\treturn')) {
      assert.ok(ops[i - 1].startsWith('ITEM_DISPATCHED\t'))
      assert.equal(ops[i - 2], 'GUARD\t12345')
    }
  }
  const multiStage = await nativeOpenOrSendChat({
    source: 'wechat',
    sessionName: '示例群',
    stageOnly: true,
    items: [{ type: 'text', text: '一' }, { type: 'text', text: '二' }],
  })
  assert.equal(multiStage.ok, false)
  assert.equal(multiStage.code, 'STAGE_MULTI_ITEM_UNSUPPORTED')
  assert.equal(multiStage.delivery, 'not_delivered')
})

test('CLI wecom send 自动路由 Webhook 时保留 --mention-all / --mentioned', withTempEnv(async (dir) => {
  const received: any[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += String(c) })
    req.on('end', () => {
      received.push(JSON.parse(body || '{}'))
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port
  try {
    addWebhookAlias('ops-auto', `http://127.0.0.1:${port}/cgi-bin/webhook/send?key=okauto1234`, {
      allowLocalHttp: true,
      chatName: '自动路由群',
    })
    const cliPath = join(process.cwd(), 'dist', 'bin', 'wx.js')
    const out = await execFileAsync(
      process.execPath,
      [cliPath, '--source', 'wecom', 'send', '自动路由群', '-m', '测试提醒', '--mention-all', '--mentioned', 'zhangsan', '--execute', '--format', 'json'],
      { encoding: 'utf8', env: { ...process.env } },
    )
    const report = JSON.parse(out.stdout.trim())
    assert.equal(report.channel, 'webhook')
    assert.equal(report.delivery, 'verified')
    assert.equal(received.length, 1)
    assert.deepEqual(received[0].text.mentioned_list, ['zhangsan', '@all'])

    // Verify send-log --unresolved works cleanly
    const logOut = await execFileAsync(process.execPath, [cliPath, 'send-log', '--unresolved', '--format', 'json'], {
      encoding: 'utf8',
      env: { ...process.env },
    })
    assert.equal(JSON.parse(logOut.stdout.trim()).count, 0)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}))
