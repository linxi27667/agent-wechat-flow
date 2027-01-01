import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { formatCapabilitiesText, inspectCapabilities } from '../src/wx/capabilities.js'
import {
  detectRiskControlSignal,
  ensureNativeDesktopHelper,
  isStrictHeaderLineMatch,
  runNativeDesktopEnv,
} from '../src/wx/nativeDesktop.js'
import {
  checkDesktopRateLimit,
  checkRiskCooldown,
  clearRiskCooldown,
  executeSend,
  extractBridgeError,
  formatSendLedger,
  navigateToChatSession,
  readSendLedger,
  recordRiskCooldown,
  recordSendLedger,
  resolveDesktopEngine,
  splitMarkdownForWebhook,
} from '../src/wx/send.js'
import type { ChatDataProvider } from '../src/wx/provider.js'

function emptyProvider(): ChatDataProvider {
  return {
    listSessions: async () => [],
    listSessionsDetailed: async () => ({ sessions: [] }),
    listContacts: async () => [],
    getMessages: async () => [],
    getMessagesDetailed: async () => ({ messages: [] }),
    getMessagesInRange: async () => [],
  }
}

test('splitMarkdownForWebhook 精确按 UTF-8 字节边界分片且不破坏中文', () => {
  const shortText = '## 简报\n- 一切正常'
  assert.deepEqual(splitMarkdownForWebhook(shortText, 4000), [shortText])

  const lines = Array.from({ length: 120 }, (_, i) => `- 第 ${i + 1} 条状态更新：生产线今日完成复检并归档确认记录`)
  const multiLineMd = lines.join('\n')
  const chunks = splitMarkdownForWebhook(multiLineMd, 4000)
  assert.ok(chunks.length >= 2)
  assert.match(chunks[0], /^> \(1\/\d+\)\n/)
  for (const ch of chunks) {
    assert.ok(Buffer.byteLength(ch, 'utf8') <= 4000, `chunk byte len ${Buffer.byteLength(ch, 'utf8')} > 4000`)
    assert.doesNotMatch(ch, /\uFFFD/)
  }

  // 超长单行纯中文也不产生替换符  且严格不超过上限
  const hugeLine = '中文'.repeat(2500) // 15000 UTF-8 bytes
  const hugeChunks = splitMarkdownForWebhook(hugeLine, 4000)
  assert.ok(hugeChunks.length >= 4)
  for (const ch of hugeChunks) {
    assert.ok(Buffer.byteLength(ch, 'utf8') <= 4000)
    assert.doesNotMatch(ch, /\uFFFD/)
  }
})

test('executeSend Webhook Markdown autoChunk 自动分段连续推送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-v4-chunk-'))
  const prevLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir
  const payloads: any[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += String(c) })
    req.on('end', () => {
      payloads.push(JSON.parse(body || '{}'))
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as any).port

  try {
    const bigMd = Array.from({ length: 120 }, (_, i) => `- 决策 ${i + 1}: 完成产线参数确认与回单归档`).join('\n')
    const url = `http://127.0.0.1:${port}/cgi-bin/webhook/send?key=chunksecret99`
    const rep = await executeSend({
      channel: 'webhook',
      source: 'wecom',
      target: 'ops-bot',
      displayName: 'ops-bot',
      items: [{ type: 'text', text: bigMd }],
      markdown: true,
      autoChunk: true,
      webhookUrl: url,
      execute: true,
    })
    assert.equal(rep.success, true)
    assert.equal(rep.delivery, 'verified')
    assert.ok(payloads.length >= 2)
    assert.equal(rep.itemCount, payloads.length)
    for (const p of payloads) {
      assert.equal(p.msgtype, 'markdown')
      assert.ok(Buffer.byteLength(p.markdown.content, 'utf8') <= 4096)
    }
  } finally {
    process.env.LOCALAPPDATA = prevLocal
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop 桥接透传 humanGuardMs / restoreCursor / submitKey 并规范化 delivered_unverified 与 navigateToChatSession', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-v4-bridge-'))
  const prevLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir

  try {
    const bridgeDir = join(dir, 'Bridge')
    mkdirSync(join(bridgeDir, 'cli'), { recursive: true })
    mkdirSync(join(bridgeDir, 'lib', 'automation', 'scenes'), { recursive: true })
    writeFileSync(join(bridgeDir, 'lib', 'automation', 'scenes', 'desktopChat.js'), '// stub\n')
    const captured = join(dir, 'captured.json')

    writeFileSync(
      join(bridgeDir, 'cli', 'agent.cjs'),
      `const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync(${JSON.stringify(captured)}, JSON.stringify(payload));
if (payload.navigateOnly) {
  console.log(JSON.stringify({
    ok: true,
    navigateOnly: true,
    navigationMethod: 'sidebar_click',
    headerOcrMatched: true,
    afterShotPath: payload.saveAfterShot || 'nav.png',
  }));
  process.exit(0);
}
if (payload.sessionName === 'UNVERIFIED_ERR') {
  console.log(JSON.stringify({
    ok: false,
    code: 'VISUAL_STATE_UNCHANGED',
    message: 'transcript unchanged',
    disposition: { delivery: 'delivered_unverified', retry: 'unsafe' },
  }));
  process.exit(1);
}
console.log(JSON.stringify({
  ok: true,
  navigationMethod: 'search_enter',
  ocrVerifiedTextCount: 1,
  disposition: { delivery: 'executed_unverified', retry: 'unsafe' },
}));
`,
      'utf8',
    )

    // 1. navigateToChatSession dry-run
    const dryNav = await navigateToChatSession({
      source: 'wecom',
      target: 'R:1',
      displayName: '测试群',
      bridgeDir,
      execute: false,
    })
    assert.equal(dryNav.success, true)
    assert.equal(dryNav.dryRun, true)

    // 2. navigateToChatSession execute
    const liveNav = await navigateToChatSession({
      source: 'wecom',
      target: 'R:1',
      displayName: '测试群',
      bridgeDir,
      humanGuardMs: 350,
      restoreCursor: true,
      execute: true,
    })
    assert.equal(liveNav.success, true)
    assert.equal(liveNav.navigationMethod, 'sidebar_click')
    assert.equal(liveNav.headerOcrMatched, true)
    const navPayload = JSON.parse(readFileSync(captured, 'utf8'))
    assert.equal(navPayload.navigateOnly, true)
    assert.equal(navPayload.humanGuardMs, 350)
    assert.equal(navPayload.restoreCursor, true)

    // 3. submitKey + humanGuardMs + restoreCursor forwarding
    const sendOk = await executeSend({
      channel: 'desktop',
      source: 'wechat',
      target: 'wxid_1',
      displayName: '文件传输助手',
      provider: emptyProvider(),
      items: [{ type: 'text', text: 'v4透传测试' }],
      bridgeDir,
      humanGuardMs: 420,
      restoreCursor: true,
      submitKey: 'ctrl+return',
      allowCurrentSession: true,
      verifyDb: false,
      execute: true,
    })
    assert.equal(sendOk.success, true)
    assert.match(sendOk.detail || '', /nav=search_enter/)
    const sendPayload = JSON.parse(readFileSync(captured, 'utf8'))
    assert.equal(sendPayload.humanGuardMs, 420)
    assert.equal(sendPayload.restoreCursor, true)
    assert.equal(sendPayload.submitKey, 'ctrl+return')
    assert.equal(sendPayload.allowCurrentSession, true)

    // 4. delivered_unverified normalizes to executed_unverified + retry=unsafe
    const failUnverified = await executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:2',
      displayName: 'UNVERIFIED_ERR',
      provider: emptyProvider(),
      items: [{ type: 'text', text: '未验证' }],
      bridgeDir,
      verifyWaitMs: 0,
      execute: true,
    })
    assert.equal(failUnverified.success, false)
    assert.equal(failUnverified.delivery, 'executed_unverified')
    assert.equal(failUnverified.retry, 'unsafe')
  } finally {
    process.env.LOCALAPPDATA = prevLocal
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readSendLedger 台账过滤排序与 inspectCapabilities 结构化体检', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-v4-ledger-'))
  const prevLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir
  try {
    recordSendLedger({
      ts: 1700000001,
      dedupeKey: 'aaa111',
      channel: 'desktop',
      source: 'wechat',
      displayName: '联系人甲',
      itemCount: 1,
      delivery: 'verified',
      retry: 'not_needed',
    })
    recordSendLedger({
      ts: 1700000002,
      dedupeKey: 'bbb222',
      channel: 'webhook',
      source: 'wecom',
      displayName: '运维群',
      itemCount: 2,
      delivery: 'executed_unverified',
      retry: 'unsafe',
    })

    const all = readSendLedger({ limit: 10, source: 'all' })
    assert.equal(all.length, 2)
    assert.equal(all[0].dedupeKey, 'bbb222')

    const onlyWx = readSendLedger({ limit: 10, source: 'wechat' })
    assert.equal(onlyWx.length, 1)
    assert.equal(onlyWx[0].displayName, '联系人甲')

    assert.match(formatSendLedger(all, 'text'), /bbb222/)
    assert.match(formatSendLedger(all, 'md'), /\| 来源 \|/)
    const parsedJson = JSON.parse(formatSendLedger(all, 'json'))
    assert.equal(parsedJson.count, 2)

    const cap = inspectCapabilities()
    assert.equal(cap.delivery.sendLedgerEntries, 2)
    assert.equal(typeof cap.multimodal.docEngines.pymupdf, 'boolean')
    const txt = formatCapabilitiesText(cap)
    assert.match(txt, /^delivery: /m)
    assert.match(txt, /^multimodal: /m)
  } finally {
    process.env.LOCALAPPDATA = prevLocal
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extractBridgeError 正确解包嵌套 error 对象与 disposition，不输出 [object Object]', () => {
  const res = extractBridgeError(
    {
      ok: false,
      error: {
        code: 'AGENT_DESKTOP_NOT_FOUND',
        message: 'agent-desktop was not found; configure AGENT_DESKTOP_BIN',
        disposition: { delivery: 'not_delivered', retry: 'safe' },
      },
    },
    '',
    1,
  )
  assert.equal(res.delivery, 'not_delivered')
  assert.equal(res.retry, 'safe')
  assert.match(res.message, /AGENT_DESKTOP_NOT_FOUND/)
  assert.doesNotMatch(res.message, /\[object Object\]/)

  const flat = extractBridgeError(
    {
      ok: false,
      code: 'VISUAL_STATE_UNCHANGED',
      message: 'transcript unchanged',
      disposition: { delivery: 'delivered_unverified', retry: 'unsafe' },
    },
    '',
    1,
  )
  assert.equal(flat.delivery, 'executed_unverified')
  assert.equal(flat.retry, 'unsafe')
})

test('isStrictHeaderLineMatch 支持偏旁折叠/人数后缀并拦截误匹配，resolveDesktopEngine 默认选 builtin-win32', async () => {
  assert.equal(isStrictHeaderLineMatch('文件传输助手', '文件传输助手'), true)
  assert.equal(isStrictHeaderLineMatch('文 制专 输 且力 手', '文件传输助手'), true)
  assert.equal(isStrictHeaderLineMatch('文件传输且力手', '文件传输助手'), true)
  assert.equal(isStrictHeaderLineMatch('研发联调群 (12)', '研发联调群'), true)
  assert.equal(isStrictHeaderLineMatch('组·项目质量客诉跟进', '组-项目质量客诉跟进'), true)
  assert.equal(isStrictHeaderLineMatch('组·项目质0客诉跟进', '组-项目质量客诉跟进'), true)
  assert.equal(isStrictHeaderLineMatch('另一位同事', '文件传输助手'), false)
  assert.equal(isStrictHeaderLineMatch('组-日常协作沟通群', '组-项目质量客诉跟进'), false)
  // 短名称严格性不放宽（长度差 1 或编辑距离 > 1 必须拒绝）
  assert.equal(isStrictHeaderLineMatch('文件传手', '文件传输助手'), false)
  assert.equal(isStrictHeaderLineMatch('文件传输aa', '文件传输助手'), false)

  const eng = resolveDesktopEngine()
  if (process.platform === 'win32') {
    assert.equal(eng.mode, 'builtin-win32')
    assert.equal(eng.available, true)
  } else {
    assert.equal(eng.mode, 'none')
    assert.equal(eng.available, false)
  }

  if (process.platform === 'win32') {
    const exePath = ensureNativeDesktopHelper()
    assert.ok(exePath.endsWith('.exe'))
    const env = await runNativeDesktopEnv()
    assert.equal(env.ok, true)
    assert.equal(env.dpiAwareness, 'per-monitor-v2')
    assert.ok(Array.isArray(env.ocrLanguages))
  }
})

test('detectRiskControlSignal 覆盖限流/安全验证/掉线正对照并避免正常标题误报', () => {
  const rate = detectRiskControlSignal('操作过于频繁，请稍后再试')
  assert.equal(rate.triggered, true)
  assert.equal(rate.code, 'RISK_CONTROL_RATE_LIMIT')

  const verify = detectRiskControlSignal('请完成安全验证，拖动下方滑块')
  assert.equal(verify.triggered, true)
  assert.equal(verify.code, 'RISK_CONTROL_VERIFY')

  const logout = detectRiskControlSignal('账号已在其他设备登录，已退出登录')
  assert.equal(logout.triggered, true)
  assert.equal(logout.code, 'SESSION_LOGGED_OUT')

  assert.equal(detectRiskControlSignal('组-项目质量客诉跟进 (40)').triggered, false)
  assert.equal(detectRiskControlSignal('文件传输助手').triggered, false)
  assert.equal(detectRiskControlSignal('').triggered, false)
})

test('desktop 滑动窗口频控与风控冷却熔断门禁（隔离数据源、支持显式 bypass）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-v42-ratelimit-'))
  const prevLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir

  try {
    const bridgeDir = join(dir, 'MockBridge')
    mkdirSync(join(bridgeDir, 'cli'), { recursive: true })
    mkdirSync(join(bridgeDir, 'lib', 'automation', 'scenes'), { recursive: true })
    writeFileSync(join(bridgeDir, 'lib', 'automation', 'scenes', 'desktopChat.js'), '// stub\n')
    writeFileSync(
      join(bridgeDir, 'cli', 'agent.cjs'),
      `console.log(JSON.stringify({ ok: true, disposition: { delivery: 'executed_unverified', retry: 'unsafe' } }));\n`,
      'utf8',
    )

    const nowSec = Math.floor(Date.now() / 1000)
    // 写入 5 条 wecom 桌面有效记录（超过 wecom 3/分钟 保守上限）
    for (let i = 0; i < 5; i++) {
      recordSendLedger({
        ts: nowSec - 10 - i,
        dedupeKey: `wc_${i}`,
        channel: 'desktop',
        source: 'wecom',
        displayName: '测试群',
        itemCount: 1,
        delivery: 'verified',
        retry: 'not_needed',
      })
    }
    // 再写入 2 条 not_delivered（不应计入配额）
    for (let i = 0; i < 2; i++) {
      recordSendLedger({
        ts: nowSec - 5,
        dedupeKey: `nd_${i}`,
        channel: 'desktop',
        source: 'wecom',
        displayName: '测试群',
        itemCount: 1,
        delivery: 'not_delivered',
        retry: 'safe',
      })
    }

    const wecomStatus = checkDesktopRateLimit('wecom', { nowSec })
    assert.equal(wecomStatus.allowed, false)
    assert.equal(wecomStatus.minuteCount, 5)
    assert.equal(wecomStatus.hourCount, 5)

    // 微信配额与企微相互隔离
    const wechatStatus = checkDesktopRateLimit('wechat', { nowSec })
    assert.equal(wechatStatus.allowed, true)
    assert.equal(wechatStatus.minuteCount, 0)

    // 频控阻断返回 delivery='not_delivered', retry='safe'
    const blocked = await executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:100',
      displayName: '测试群',
      provider: emptyProvider(),
      items: [{ type: 'text', text: '第6条测试' }],
      bridgeDir,
      execute: true,
      verifyDb: false,
    })
    assert.equal(blocked.success, false)
    assert.equal(blocked.delivery, 'not_delivered')
    assert.equal(blocked.retry, 'safe')
    assert.match(blocked.error || '', /分钟频控/)

    // bypassRateLimit=true 可显式放行
    const bypassed = await executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:100',
      displayName: '测试群',
      provider: emptyProvider(),
      items: [{ type: 'text', text: '显式放行测试' }],
      bridgeDir,
      bypassRateLimit: true,
      execute: true,
      verifyDb: false,
    })
    assert.equal(bypassed.success, true)

    // 风控冷却写入、查询、阻断（retry='unsafe'）、过期解除与手动清理
    recordRiskCooldown('wechat', '操作过于频繁', 1800, nowSec)
    assert.equal(checkRiskCooldown('wechat', nowSec + 100).active, true)
    assert.equal(checkRiskCooldown('wechat', nowSec + 1801).active, false)

    const coolBlocked = await executeSend({
      channel: 'desktop',
      source: 'wechat',
      target: 'wxid_1',
      displayName: '文件传输助手',
      provider: emptyProvider(),
      items: [{ type: 'text', text: '冷却期内消息' }],
      bridgeDir,
      execute: true,
      verifyDb: false,
    })
    assert.equal(coolBlocked.success, false)
    assert.equal(coolBlocked.delivery, 'not_delivered')
    assert.equal(coolBlocked.retry, 'unsafe')
    assert.match(coolBlocked.error || '', /风控冷却熔断/)

    clearRiskCooldown('wechat')
    assert.equal(checkRiskCooldown('wechat', nowSec + 10).active, false)
  } finally {
    process.env.LOCALAPPDATA = prevLocal
    rmSync(dir, { recursive: true, force: true })
  }
})
