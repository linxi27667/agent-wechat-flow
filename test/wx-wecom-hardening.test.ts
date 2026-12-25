import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { acquireDesktopLock } from '../src/wx/desktopLock.js'
import {
  DEFAULT_HUMAN_GUARD_MS,
  DESKTOP_TIMING_PROFILES,
  WS_EX_LAYERED,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TRANSPARENT,
  buildSearchFocusBatchOps,
  defaultPacingForSource,
  detectRiskControlSignal,
  ensureNativeDesktopHelper,
  findExactStandaloneChatWindow,
  findOcrMatches,
  isStrictHeaderLineMatch,
  matchTextItemInMessageOcr,
  runNativeDesktopEnv,
  selectMainWindow,
  shouldRunFullWindowRiskScan,
  type WinInfo,
} from '../src/wx/nativeDesktop.js'
import {
  DESKTOP_RATE_LIMITS,
  MIN_DESKTOP_INTERVAL_SEC,
  addWebhookAlias,
  checkDesktopRateLimit,
  checkRiskCooldown,
  clearRiskCooldown,
  collectSendItems,
  computeDesktopSpacingWaitMs,
  executeSend,
  findWebhookForChat,
  recordDesktopFailureStreak,
  recordRiskCooldown,
  recordSendLedger,
  resetDesktopFailureStreak,
  resolveWecomSendRoute,
} from '../src/wx/send.js'
import { hasCachedWecomKeyFile, syncWecomSnapshot } from '../src/wecom/bridge.js'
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

test('selectMainWindow 过滤 WXWork 5.x 透明阴影窗/标题壳窗/智能助理并命中真实主窗', () => {
  const candidates: WinInfo[] = [
    {
      windowId: 'w-titlebar',
      pid: 1001,
      exeName: 'wxwork.exe',
      className: 'TitleBarWindow',
      title: '',
      exStyle: WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TOOLWINDOW,
      hasOwner: true,
      minimized: false,
      foreground: false,
      bounds: { x: 7, y: 613, width: 1059, height: 28 },
    },
    {
      windowId: 'w-shadow-main',
      pid: 1001,
      exeName: 'wxwork.exe',
      className: 'PerryShadowWnd',
      title: '',
      exStyle: WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TOOLWINDOW | 0x100,
      hasOwner: true,
      minimized: false,
      foreground: true, // Even if marked foreground, shadow must be rejected!
      bounds: { x: -11, y: 595, width: 1095, height: 813 },
    },
    {
      windowId: 'w-shadow-assistant',
      pid: 1001,
      exeName: 'wxwork.exe',
      className: 'PerryShadowWnd',
      title: '',
      exStyle: WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TOOLWINDOW,
      hasOwner: true,
      minimized: false,
      foreground: false,
      bounds: { x: 100, y: 100, width: 1066, height: 1392 },
    },
    {
      windowId: 'w-assistant',
      pid: 1001,
      exeName: 'wxwork.exe',
      className: 'WeWorkWindow',
      title: '智能助理',
      exStyle: 0x100,
      hasOwner: false,
      minimized: false,
      foreground: false,
      bounds: { x: 120, y: 120, width: 1030, height: 1356 },
    },
    {
      windowId: 'w-transparent',
      pid: 1001,
      exeName: 'wxwork.exe',
      className: 'OverlayWnd',
      title: '企业微信',
      exStyle: WS_EX_TRANSPARENT,
      hasOwner: false,
      minimized: false,
      foreground: false,
      bounds: { x: 0, y: 0, width: 1200, height: 900 },
    },
    {
      windowId: 'w-wedoc',
      pid: 1001,
      exeName: 'wxwork.exe',
      className: 'Tencent.WXWork.WedocHostWindow',
      title: '',
      exStyle: WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TOOLWINDOW,
      hasOwner: false,
      minimized: false,
      foreground: false,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    },
    {
      windowId: 'w-real-main',
      pid: 1001,
      exeName: 'wxwork.exe',
      className: 'WeWorkWindow',
      title: '企业微信',
      exStyle: 0x00000100,
      hasOwner: false,
      minimized: false,
      foreground: false,
      bounds: { x: 7, y: 613, width: 1059, height: 777 },
    },
  ]

  const res = selectMainWindow(candidates, 'wecom')
  assert.ok(res.selected)
  assert.equal(res.selected.windowId, 'w-real-main')
  assert.equal(res.selected.title, '企业微信')
  assert.equal(res.filtered.length, 6)
  const reasons = Object.fromEntries(res.filtered.map((f) => [f.windowId, f.reason]))
  assert.equal(reasons['w-shadow-main'], 'shadow_or_overlay_class')
  assert.equal(reasons['w-shadow-assistant'], 'shadow_or_overlay_class')
  assert.equal(reasons['w-titlebar'], 'shadow_or_overlay_class')
  assert.equal(reasons['w-wedoc'], 'shadow_or_overlay_class')
  assert.equal(reasons['w-assistant'], 'aux_title')
  assert.equal(reasons['w-transparent'], 'ws_ex_transparent')

  // Only shadow windows present -> returns null (never picks fake shell window)
  const onlyShadows = selectMainWindow(
    candidates.filter((c) => c.windowId.includes('shadow') || c.windowId === 'w-titlebar'),
    'wecom',
  )
  assert.equal(onlyShadows.selected, null)
  assert.equal(onlyShadows.filtered.length, 3)
})

test('detectRiskControlSignal 与 shouldRunFullWindowRiskScan 覆盖企微设备环境异常扫码弹窗并避免误报', () => {
  const modal1 = detectRiskControlSignal('当前设备环境异常，需通过手机企业微信扫码进行安全验证')
  assert.equal(modal1.triggered, true)
  assert.equal(modal1.code, 'RISK_CONTROL_VERIFY')

  // WinRT OCR often inserts spaces between CJK characters
  const modal2 = detectRiskControlSignal('当 前 设 备 环 境 异 常 ， 需 通 过 手 机 企 业 微 信 扫 码')
  assert.equal(modal2.triggered, true)
  assert.equal(modal2.code, 'RISK_CONTROL_VERIFY')

  const modal3 = detectRiskControlSignal('请扫码进行安全验证后继续使用')
  assert.equal(modal3.triggered, true)
  assert.equal(modal3.code, 'RISK_CONTROL_VERIFY')

  // Negative controls: normal business chat titles must NOT trigger
  assert.equal(detectRiskControlSignal('组-安全生产委员会').triggered, false)
  assert.equal(detectRiskControlSignal('设备维护与巡检群 (12)').triggered, false)
  assert.equal(detectRiskControlSignal('扫码支付对账小组').triggered, false)

  // Full-window fallback rules
  assert.equal(shouldRunFullWindowRiskScan({ headerText: '' }), true)
  assert.equal(shouldRunFullWindowRiskScan({ headerText: '示例群', navMatched: false }), true)
  assert.equal(shouldRunFullWindowRiskScan({ headerText: '示例群', sidebarLineCount: 1 }), true)
  assert.equal(shouldRunFullWindowRiskScan({ headerText: '示例群', visualUnchanged: true }), true)
  assert.equal(shouldRunFullWindowRiskScan({ headerText: '示例群', navMatched: true, sidebarLineCount: 12 }), false)
})

test('acquireDesktopLock 跨进程全局互斥锁：并发礼让、超时 DESKTOP_BUSY、僵尸 PID 回收', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-lock-test-'))
  const lockPath = join(dir, 'desktop.lock')
  try {
    // 1. Same-process exclusion
    const l1 = await acquireDesktopLock({ source: 'wecom', action: 'send', waitMs: 200, lockPath })
    assert.equal(l1.acquired, true)
    const l2 = await acquireDesktopLock({ source: 'wechat', action: 'send', waitMs: 120, lockPath, pollIntervalMs: 30 })
    assert.equal(l2.acquired, false)
    if (!l2.acquired) {
      assert.equal(l2.code, 'DESKTOP_BUSY')
      assert.equal(l2.holder?.source, 'wecom')
    }
    l1.release()

    // 2. Stale dead-PID lock gets reclaimed cleanly
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, source: 'wechat', action: 'send', acquiredAt: new Date().toISOString() }),
      'utf8',
    )
    const l3 = await acquireDesktopLock({ source: 'wecom', action: 'open', waitMs: 300, lockPath })
    assert.equal(l3.acquired, true)

    // 3. Cross-process contention: child sees DESKTOP_BUSY while parent holds lock
    const childCode = `
import { acquireDesktopLock } from './src/wx/desktopLock.ts';
const res = await acquireDesktopLock({ source: 'wechat', action: 'send', waitMs: 150, pollIntervalMs: 30, lockPath: ${JSON.stringify(lockPath)} });
console.log(JSON.stringify({ acquired: res.acquired, code: res.acquired ? null : res.code }));
if (res.acquired) res.release();
`
    const childOut = await new Promise<string>((resolveOut, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childCode], {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (c) => { out += String(c) })
      child.stderr.on('data', (c) => { err += String(c) })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`child exit ${code}: ${err}`))
        else resolveOut(out)
      })
    })
    const childParsed = JSON.parse(childOut.trim().split(/\r?\n/).pop() || '{}')
    assert.equal(childParsed.acquired, false)
    assert.equal(childParsed.code, 'DESKTOP_BUSY')
    l3.release()

    // 4. After release, another acquire succeeds immediately
    const l4 = await acquireDesktopLock({ source: 'wechat', action: 'send', waitMs: 200, lockPath })
    assert.equal(l4.acquired, true)
    l4.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildSearchFocusBatchOps 搜索框单次触发：点选搜索框后绝不补发 Ctrl+F', () => {
  const clicked = buildSearchFocusBatchOps({
    windowId: 'w-123',
    guardMs: 350,
    hasSearchLabelHit: true,
    searchBarPoint: { x: 110, y: 40 },
    restoreCursor: false,
    pacing: 'direct',
    sessionName: '示例群',
    searchShot: 'search.png',
    clickSettleMs: 35,
  })
  assert.ok(clicked.some((l) => l.startsWith('CLICK_HUMAN\t110\t40\t') && l.endsWith('\t2')))
  assert.equal(clicked.some((l) => l.includes('\tctrl+f\t')), false)

  const shortcutOnly = buildSearchFocusBatchOps({
    windowId: 'w-123',
    guardMs: 350,
    hasSearchLabelHit: false,
    searchBarPoint: { x: 110, y: 40 },
    restoreCursor: false,
    pacing: 'human',
    sessionName: '示例群',
    searchShot: 'search.png',
  })
  assert.equal(shortcutOnly.some((l) => l.startsWith('CLICK_HUMAN\t')), false)
  assert.ok(shortcutOnly.some((l) => l.includes('\tctrl+f\t')))
})

test('findOcrMatches 侧边栏容忍前导图标/尾部时间戳/1字OCR偏差且点击落点排除时间词', () => {
  const hits = findOcrMatches(
    [
      {
        rawText: '0 AB示例高管 11:15',
        x: 90,
        y: 105,
        width: 210,
        height: 16,
        words: [
          { text: '0', x: 90, y: 105, width: 10, height: 14 },
          { text: 'AB示例高管', x: 120, y: 105, width: 110, height: 16 },
          { text: '11:15', x: 265, y: 105, width: 35, height: 14 },
        ],
      },
      {
        rawText: '无关日常通知群 昨天',
        x: 90,
        y: 180,
        width: 190,
        height: 16,
        words: [],
      },
    ],
    'AB示例高官', // 1-char OCR confusion on a 6-char name with icon + timestamp noise
    { x: 0, y: 0, width: 1059, height: 777 },
    1059,
    777,
  )
  assert.equal(hits.length, 1)
  assert.equal(hits[0].distance, 1)
  // Click center should exclude trailing "11:15" (x=265..300)
  assert.ok(hits[0].center.x < 220, `expected click x < 220, got ${hits[0].center.x}`)

  // WXWork header badge suffixes stripped cleanly
  assert.equal(isStrictHeaderLineMatch('示例管理群 (18) 内部', '示例管理群'), true)
  assert.equal(isStrictHeaderLineMatch('示例管理群 外部', '示例管理群'), true)
  assert.equal(isStrictHeaderLineMatch('其他项目群 (18) 内部', '示例管理群'), false)

  // Message bubble OCR matcher tolerates leading punctuation & multi-line drafts
  assert.equal(matchTextItemInMessageOcr('【通知】明日上午十点召开例会\n请准时参会', '通知明日上午十点召开例会'), true)
  assert.equal(matchTextItemInMessageOcr('第一行简短\n第二行确认已完成归档', '第二行确认已完成归档'), true)
  assert.equal(matchTextItemInMessageOcr('完全无关文本', '今日天气晴朗'), false)
})

test('collectSendItems 支持 --text-file 与 --stdin 多行文本完整保留并剥离 UTF-8 BOM', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-multiline-'))
  try {
    const file = join(dir, 'draft.txt')
    writeFileSync(file, '\uFEFF第一行标题\r\n第二行内容 --execute\r\n第三行结尾\r\n', 'utf8')
    const items = collectSendItems({ textFile: [file] })
    assert.equal(items.length, 1)
    assert.equal(items[0].text, '第一行标题\n第二行内容 --execute\n第三行结尾')

    const stdinItems = collectSendItems({ stdin: true, stdinContent: '\uFEFF行A\r\n行B\n' })
    assert.equal(stdinItems.length, 1)
    assert.equal(stdinItems[0].text, '行A\n行B')

    assert.throws(() => collectSendItems({ textFile: [join(dir, 'missing.txt')] }), /不存在/)
    const emptyFile = join(dir, 'empty.txt')
    writeFileSync(emptyFile, '   \r\n  ', 'utf8')
    assert.throws(() => collectSendItems({ textFile: [emptyFile] }), /为空/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('wecom 分源保守频控、平滑间隔、连续失败冷却与默认 direct 低事件节奏', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-wecom-policy-'))
  const prevLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir
  try {
    assert.equal(defaultPacingForSource('wecom'), 'direct')
    assert.equal(defaultPacingForSource('wechat'), 'human')
    assert.equal(DESKTOP_RATE_LIMITS.wecom.perMinute, 3)
    assert.equal(DESKTOP_RATE_LIMITS.wecom.perHour, 18)
    assert.equal(DESKTOP_RATE_LIMITS.wecom.perDay, 60)
    assert.equal(MIN_DESKTOP_INTERVAL_SEC.wecom, 4)

    const nowSec = Math.floor(Date.now() / 1000)
    // 3 wecom sends hit the 3/min limit, while wechat still allows 5/min
    for (let i = 0; i < 3; i++) {
      recordSendLedger({
        ts: nowSec - 2,
        dedupeKey: `wc_rate_${i}`,
        channel: 'desktop',
        source: 'wecom',
        displayName: '示例群',
        itemCount: 1,
        delivery: 'verified',
        retry: 'not_needed',
      })
    }
    assert.equal(checkDesktopRateLimit('wecom', { nowSec }).allowed, false)
    assert.equal(checkDesktopRateLimit('wechat', { nowSec }).allowed, true)

    // Inter-send smooth spacing wait prevents bursty consecutive sends
    assert.equal(computeDesktopSpacingWaitMs('wecom', { nowMs: nowSec * 1000, jitterMs: 0 }), 2000)
    assert.equal(computeDesktopSpacingWaitMs('wecom', { nowMs: (nowSec + 5) * 1000, jitterMs: 0 }), 0)

    // Failure streak: wecom trips protective cooldown after 3 consecutive nav/focus failures
    assert.equal(recordDesktopFailureStreak('wecom', 'CHAT_TARGET_UNVERIFIED', nowSec).triggeredCooldown, false)
    assert.equal(recordDesktopFailureStreak('wecom', 'DESKTOP_FOCUS_FAILED', nowSec + 10).triggeredCooldown, false)
    assert.equal(recordDesktopFailureStreak('wecom', 'WINDOW_NOT_FOUND', nowSec + 20).triggeredCooldown, true)
    assert.equal(checkRiskCooldown('wecom', nowSec + 30).active, true)
    resetDesktopFailureStreak('wecom')
    clearRiskCooldown('wecom')

    // Risk cooldown default duration for wecom is 3600s
    const rec = recordRiskCooldown('wecom', '当前设备环境异常', undefined, nowSec)
    assert.equal(rec.untilSec - nowSec, 3600)
    clearRiskCooldown('wecom')

    // Dry-run for wecom desktop emits Webhook/--stage-only hint (no wecom-cli) and pacing=direct
    const dry = await executeSend({
      channel: 'desktop',
      source: 'wecom',
      target: 'R:1',
      displayName: '示例群',
      provider: emptyProvider(),
      items: [{ type: 'text', text: '预检消息' }],
      execute: false,
    })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.pacing, 'direct')
    assert.match(dry.officialChannelHint || '', /Webhook/)
    assert.match(dry.officialChannelHint || '', /--stage-only/)
    assert.doesNotMatch(dry.officialChannelHint || '', /wecom-cli/)
  } finally {
    process.env.LOCALAPPDATA = prevLocal
    rmSync(dir, { recursive: true, force: true })
  }
})

test('wecom-bridge 无 DPAPI 缓存时拦截静默内存扫描（P1-3）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-bridge-guard-'))
  const prevProfile = process.env.USERPROFILE
  const prevHome = process.env.HOME
  const prevLocal = process.env.LOCALAPPDATA
  process.env.USERPROFILE = dir
  process.env.HOME = dir
  process.env.LOCALAPPDATA = dir
  try {
    assert.equal(hasCachedWecomKeyFile(), false)
    await assert.rejects(
      () => syncWecomSnapshot({ allowMemoryProbe: false }),
      /KEY_CACHE_REQUIRED/,
    )
    const ksDir = join(dir, '.weflow-cli')
    mkdirSync(ksDir, { recursive: true })
    writeFileSync(
      join(ksDir, 'wecom-keys.json'),
      JSON.stringify({ version: 1, entries: { demo: { protectedKeyB64: 'dpapi:AAAA' } } }),
      'utf8',
    )
    assert.equal(hasCachedWecomKeyFile(), true)
  } finally {
    process.env.USERPROFILE = prevProfile
    process.env.HOME = prevHome
    process.env.LOCALAPPDATA = prevLocal
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveWecomSendRoute 实现 Webhook 优先 + 低噪桌面兜底路由（P2）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-webhook-route-'))
  const prevProfile = process.env.USERPROFILE
  const prevHome = process.env.HOME
  process.env.USERPROFILE = dir
  process.env.HOME = dir
  try {
    addWebhookAlias('exec-bot', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=demo1234567890', {
      chatName: '示例管理群',
    })
    const matched = findWebhookForChat('R:100', '示例管理群')
    assert.ok(matched)
    assert.equal(matched.alias, 'exec-bot')

    // 1. Bound group webhook wins for text/image
    const r1 = resolveWecomSendRoute({
      source: 'wecom',
      via: 'auto',
      matchedWebhook: matched,
      items: [{ type: 'text', text: '日报' }],
    })
    assert.equal(r1.channel, 'webhook')
    assert.equal(r1.reason, 'matched_webhook_alias')

    // 2. Unmatched group routes smoothly to desktop with concise Webhook/--stage-only hint (no wecom-cli)
    const r2 = resolveWecomSendRoute({
      source: 'wecom',
      via: 'auto',
      matchedWebhook: null,
      items: [{ type: 'text', text: '通知' }],
    })
    assert.equal(r2.channel, 'desktop')
    assert.equal(r2.reason, 'no_webhook_match')
    assert.match(r2.officialChannelHint || '', /Webhook/)
    assert.doesNotMatch(r2.officialChannelHint || '', /wecom-cli/)

    // 3. Personal identity explicitly bypasses Webhook
    const r3 = resolveWecomSendRoute({
      source: 'wecom',
      via: 'auto',
      matchedWebhook: matched,
      items: [{ type: 'text', text: '本人确认' }],
      requirePersonalIdentity: true,
    })
    assert.equal(r3.channel, 'desktop')
    assert.equal(r3.reason, 'personal_identity_required')

    // 4. File attachments fall back to desktop (Webhook does not support arbitrary files)
    const r4 = resolveWecomSendRoute({
      source: 'wecom',
      via: 'auto',
      matchedWebhook: matched,
      items: [{ type: 'file', path: 'C:\\tmp\\report.pdf' }],
    })
    assert.equal(r4.channel, 'desktop')
    assert.equal(r4.reason, 'no_webhook_match')
  } finally {
    process.env.USERPROFILE = prevProfile
    process.env.HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('native desktop helper compiles cleanly with C# 5.0 and reports per-monitor-v2', async () => {
  if (process.platform !== 'win32') return
  const exePath = ensureNativeDesktopHelper()
  assert.ok(exePath.endsWith('.exe'))
  const env = await runNativeDesktopEnv()
  assert.equal(env.ok, true)
  assert.equal(env.dpiAwareness, 'per-monitor-v2')
})

test('长备注省略号截断匹配、多人名群防串群、独立聊天窗精准匹配与紧凑连贯时序', () => {
  // 1. Long remark truncated with ellipsis in sidebar/dropdown matches full DM name
  const hits = findOcrMatches(
    [
      {
        rawText: '联系人乙、联系人甲.示例长备注截断…',
        x: 90,
        y: 120,
        width: 200,
        height: 16,
        words: [],
      },
      {
        rawText: '联系人甲.示例长备注截断… 11:42',
        x: 90,
        y: 185,
        width: 210,
        height: 16,
        words: [],
      },
    ],
    '联系人甲.示例长备注截断测试名称',
    { x: 0, y: 0, width: 1007, height: 833 },
    1007,
    833,
  )
  assert.equal(hits.length, 1, 'multi-member group prefixed with 联系人乙、 must be rejected')
  assert.match(hits[0].lineText, /^联系人甲\.示例长备注/)

  // 2. Exact standalone chat window matches DM popup but rejects multi-member group popup
  const wins: WinInfo[] = [
    {
      windowId: 'w-group-pop',
      pid: 200,
      exeName: 'weixin.exe',
      className: 'Qt51514QWindowIcon',
      title: '联系人乙、联系人甲.示例长备注截断测试名称',
      exStyle: 0x100,
      minimized: false,
      foreground: false,
      bounds: { x: 100, y: 100, width: 600, height: 640 },
    },
    {
      windowId: 'w-dm-pop',
      pid: 200,
      exeName: 'weixin.exe',
      className: 'Qt51514QWindowIcon',
      title: '联系人甲.示例长备注截断测试名称',
      exStyle: 0x100,
      minimized: false,
      foreground: false,
      bounds: { x: 200, y: 100, width: 600, height: 640 },
    },
    {
      windowId: 'w-main',
      pid: 200,
      exeName: 'weixin.exe',
      className: 'Qt51514QWindowIcon',
      title: '微信',
      exStyle: 0x100,
      minimized: false,
      foreground: false,
      bounds: { x: 0, y: 0, width: 1007, height: 833 },
    },
  ]
  assert.equal(findExactStandaloneChatWindow(wins, 'wechat', '联系人甲.示例长备注截断测试名称')?.windowId, 'w-dm-pop')
  assert.equal(findExactStandaloneChatWindow(wins.filter((w) => w.windowId !== 'w-dm-pop'), 'wechat', '联系人甲.示例长备注截断测试名称'), null)

  // 3. Cohesive burst timing profile tightened to minimize human input collisions
  assert.ok(DEFAULT_HUMAN_GUARD_MS <= 250)
  assert.ok(DESKTOP_TIMING_PROFILES.direct.textPasteToSubmitMs[1] <= 240)
  assert.ok(DESKTOP_TIMING_PROFILES.human.textPasteToSubmitMs[1] <= 240)
  assert.ok(DESKTOP_TIMING_PROFILES.human.betweenMediaItemsMs[1] <= 680)
  assert.ok(DESKTOP_TIMING_PROFILES.fast.betweenTextItemsMs[1] <= 220)
})
