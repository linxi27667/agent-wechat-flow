import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  addWebhookAlias,
  checkDuplicateSend,
  computeSendDedupeKey,
  discoverDesktopBridge,
  executeSend,
  loadWebhookAliases,
  maskWebhookUrl,
  removeWebhookAlias,
  resolveWebhookTarget,
} from '../src/wx/send.js'
import type { ChatDataProvider } from '../src/wx/provider.js'
import type { Message } from '../src/types.js'

function mockProvider(messagesToReturn: Message[] | (() => Message[])): ChatDataProvider {
  const get = () => (typeof messagesToReturn === 'function' ? messagesToReturn() : messagesToReturn)
  return {
    listSessions: async () => [],
    listSessionsDetailed: async () => ({ sessions: [] }),
    listContacts: async () => [],
    getMessages: async () => get(),
    getMessagesDetailed: async () => ({ messages: get() }),
    getMessagesInRange: async () => get(),
  }
}

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('webhook 别名增删改查与 key 掩码脱敏', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-webhook-test-'))
  const prevProfile = process.env.USERPROFILE
  const prevHome = process.env.HOME
  process.env.USERPROFILE = dir
  process.env.HOME = dir
  try {
    assert.equal(
      maskWebhookUrl('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=12345678-abcd-efgh-ijkl-998877665544'),
      'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=***5544',
    )
    const added = addWebhookAlias(
      'ops-bot',
      'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=12345678-abcd-efgh-ijkl-998877665544',
    )
    assert.equal(added.alias, 'ops-bot')
    assert.match(added.maskedUrl, /\*\*\*5544$/)

    const cfg = loadWebhookAliases()
    assert.ok(cfg.webhooks['ops-bot'])

    const resolved = resolveWebhookTarget('ops-bot')
    assert.ok(resolved)
    assert.equal(resolved.alias, 'ops-bot')
    assert.match(resolved.maskedUrl, /\*\*\*5544$/)

    assert.throws(() => addWebhookAlias('bad', 'https://evil.example.com/hook?key=123'), /qyapi\.weixin\.qq\.com/)
    assert.equal(removeWebhookAlias('ops-bot'), true)
    assert.equal(removeWebhookAlias('ops-bot'), false)
  } finally {
    process.env.USERPROFILE = prevProfile
    process.env.HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('wecom webhook 推送文本/Markdown/图片、错误码识别与 10 分钟幂等防重', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-webhook-send-'))
  const prevLocalAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir
  const received: any[] = []

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += String(c) })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      received.push(parsed)
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.includes('key=fail')) {
        res.end(JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook' }))
      } else {
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as any).port

  try {
    const okUrl = `http://127.0.0.1:${port}/cgi-bin/webhook/send?key=oksecret99`
    const failUrl = `http://127.0.0.1:${port}/cgi-bin/webhook/send?key=failsecret99`
    const imgPath = join(dir, 'sample.png')
    writeFileSync(imgPath, VALID_1X1_PNG)

    // 1. Default dry-run never sends HTTP
    const dry = await executeSend({
      channel: 'webhook',
      source: 'wecom',
      target: '测试机器人',
      displayName: '测试机器人',
      items: [{ type: 'text', text: '日报摘要' }],
      webhookUrl: okUrl,
      execute: false,
    })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.delivery, 'dry_run')
    assert.equal(received.length, 0)

    // 2. Real execute sends text + image
    const sent = await executeSend({
      channel: 'webhook',
      source: 'wecom',
      target: '测试机器人',
      displayName: '测试机器人',
      items: [
        { type: 'text', text: '日报摘要' },
        { type: 'image', path: imgPath },
      ],
      mentionedList: ['@all'],
      webhookUrl: okUrl,
      execute: true,
    })
    assert.equal(sent.success, true)
    assert.equal(sent.delivery, 'verified')
    assert.equal(received.length, 2)
    assert.equal(received[0].msgtype, 'text')
    assert.deepEqual(received[0].text.mentioned_list, ['@all'])
    assert.equal(received[1].msgtype, 'image')
    assert.ok(received[1].image.md5)

    // 3. Duplicate blocked within 10 minutes
    const key = computeSendDedupeKey({
      channel: 'webhook',
      source: 'wecom',
      target: '测试机器人',
      items: [
        { type: 'text', text: '日报摘要' },
        { type: 'image', path: imgPath },
      ],
    })
    assert.equal(checkDuplicateSend(key, 600).duplicate, true)

    const blocked = await executeSend({
      channel: 'webhook',
      source: 'wecom',
      target: '测试机器人',
      displayName: '测试机器人',
      items: [
        { type: 'text', text: '日报摘要' },
        { type: 'image', path: imgPath },
      ],
      webhookUrl: okUrl,
      execute: true,
    })
    assert.equal(blocked.success, false)
    assert.equal(blocked.delivery, 'not_delivered')
    assert.equal(received.length, 2)

    // 4. Fail webhook surfaces non-zero errcode without leaking key
    const errRes = await executeSend({
      channel: 'webhook',
      source: 'wecom',
      target: '异常群',
      displayName: '异常群',
      items: [{ type: 'text', text: '告警信息' }],
      webhookUrl: failUrl,
      execute: true,
      allowDuplicate: true,
    })
    assert.equal(errRes.success, false)
    assert.equal(errRes.delivery, 'not_delivered')
    assert.equal(errRes.retry, 'safe')
    assert.doesNotMatch(errRes.error || '', /failsecret99/)
  } finally {
    process.env.LOCALAPPDATA = prevLocalAppData
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop 桥接发送 + 本地数据库回读四态校验与桥接目录发现', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-desktop-send-'))
  const prevLocalAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir

  try {
    const bridgeDir = join(dir, 'MockBridge')
    const cliDir = join(bridgeDir, 'cli')
    const sceneDir = join(bridgeDir, 'lib', 'automation', 'scenes')
    mkdirSync(cliDir, { recursive: true })
    mkdirSync(sceneDir, { recursive: true })
    writeFileSync(join(sceneDir, 'desktopChat.js'), '// stub\n')

    const capturedFile = join(dir, 'captured.json')
    writeFileSync(
      join(cliDir, 'agent.cjs'),
      `const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync(${JSON.stringify(capturedFile)}, JSON.stringify({ argv: process.argv.slice(2), payload }));
if (payload.sessionName === 'CRASH_CASE') {
  console.log(JSON.stringify({ ok: false, code: 'SEND_AMBIGUOUS', message: 'timeout', disposition: { delivery: 'unknown', retry: 'unsafe' } }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, disposition: { delivery: 'executed_unverified', retry: 'unsafe' } }));
`,
      'utf8',
    )

    const disc = discoverDesktopBridge(bridgeDir)
    assert.equal(disc.available, true)
    assert.equal(disc.dir, bridgeDir)

    const nowSec = Math.floor(Date.now() / 1000)

    // 1. DB readback sees NEW sent self message (absent before send watermark) -> upgraded to delivery='verified', dbVerified=true
    const verifiedProvider = mockProvider(() =>
      existsSync(capturedFile)
        ? [
            {
              localId: 901,
              serverId: '901',
              localType: 1,
              createTime: nowSec,
              isSend: 1,
              senderUsername: null,
              content: '请核对明日试产清单',
              rawContent: '请核对明日试产清单',
              parsedContent: '请核对明日试产清单',
            },
          ]
        : [],
    )
    const resOk = await executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:12345',
      displayName: '研发联调群',
      provider: verifiedProvider,
      items: [{ type: 'text', text: '请核对明日试产清单' }],
      execute: true,
      bridgeDir,
      navigationMode: 'keyboard_first',
      verifyWaitMs: 0,
    })
    assert.equal(resOk.success, true)
    assert.equal(resOk.delivery, 'verified')
    assert.equal(resOk.dbVerified, true)
    assert.equal(resOk.retry, 'not_needed')

    const cap = JSON.parse(readFileSync(capturedFile, 'utf8'))
    assert.deepEqual(cap.argv, ['--write', '--mode', 'exclusive', 'desktop', 'chat-send', '--stdin'])
    assert.equal(cap.payload.app, 'wecom')
    assert.equal(cap.payload.sessionName, '研发联调群')
    assert.equal(cap.payload.navigationMode, 'keyboard_first')

    // 2. DB readback hasn't flushed yet -> executed_unverified + retry='unsafe'
    const resUnverified = await executeSend({
      channel: 'desktop',
      source: 'wechat',
      target: 'wxid_123',
      displayName: '联系人A',
      provider: mockProvider([]),
      items: [{ type: 'text', text: '另一条文本' }],
      execute: true,
      bridgeDir,
      verifyWaitMs: 0,
    })
    assert.equal(resUnverified.success, true)
    assert.equal(resUnverified.delivery, 'executed_unverified')
    assert.equal(resUnverified.dbVerified, false)
    assert.equal(resUnverified.retry, 'unsafe')

    // 3. Bridge failure reports unknown / retry=unsafe (never auto-retries)
    const resFail = await executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:999',
      displayName: 'CRASH_CASE',
      provider: mockProvider([]),
      items: [{ type: 'text', text: '失败测试' }],
      execute: true,
      bridgeDir,
      verifyWaitMs: 0,
    })
    assert.equal(resFail.success, false)
    assert.equal(resFail.delivery, 'unknown')
    assert.equal(resFail.retry, 'unsafe')
  } finally {
    process.env.LOCALAPPDATA = prevLocalAppData
    rmSync(dir, { recursive: true, force: true })
  }
})
