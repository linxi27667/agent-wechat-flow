import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkDesktopRateLimit,
  checkSensitiveContentPolicy,
  computeConfirmDigest,
  computeSendDedupeKey,
  executeSend,
  expectedTextForItem,
  isFileDbMessage,
  isImageDbMessage,
  isRecalledDbMessage,
  maskSecrets,
  matchesFileDbMessage,
  matchesImageItem,
  matchesTextItem,
  messagesClaimedByOthers,
  readSendLedgerEntriesStrict,
  reconcileInterruptedSends,
  reconcileSendAttempt,
  recordSendLedger,
  resolveDraftUpdateAfterAttempt,
  resolveGroupMentionLabels,
  verifyDeliveryInLocalDb,
  type SendItem,
  type SendLedgerEntry,
} from '../src/wx/send.js'
import { checkMandatoryConfirmPolicy } from '../src/wx/sendStore.js'
import {
  canRetryFullNameAfterShortQuery,
  deriveWecomGroupShortQuery,
  ensureNativeDesktopHelper,
  isCompatibleExactPlusSingleCharGlitch,
  mergeDropdownOcrCandidates,
  shortQueryCompareKey,
  type OcrMatchHit,
} from '../src/wx/nativeDesktop.js'
import type { ChatDataProvider } from '../src/wx/provider.js'
import type { Message } from '../src/core/types.js'

function withTempLocalAppData<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const prev = process.env.LOCALAPPDATA
  const dir = mkdtempSync(join(tmpdir(), 'awf-v51-'))
  process.env.LOCALAPPDATA = dir
  const restore = () => {
    if (prev === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prev
    rmSync(dir, { recursive: true, force: true })
  }
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(restore)
}

function makeMsg(overrides: Partial<Message>): Message {
  return {
    localId: 100,
    serverId: 'srv-100',
    localType: 1,
    createTime: 1800000000,
    isSend: 1,
    senderUsername: 'me',
    content: '',
    parsedContent: '',
    ...overrides,
  }
}

function stubProvider(messages: Message[]): ChatDataProvider {
  return {
    listSessions: async () => [],
    listSessionsDetailed: async () => ({ sessions: [] }),
    listContacts: async () => [],
    getMessages: async () => messages,
    getMessagesDetailed: async () => ({ messages }),
    getMessagesInRange: async () => messages,
  }
}

test('strict file readback: supports [文件] 名称 & [文件: 名称], rejects quote/link AppMsg, verifies mediaSize without CWD probe', () => {
  // WeChat NT 4.x packed AppMsg: lowType=49, subType=6 is genuine file; subType=57 (quote) & subType=5 (link) must fail
  const wechatFileType = 6 * 0x100000000 + 49
  const wechatQuoteType = 57 * 0x100000000 + 49
  const wechatLinkType = 5 * 0x100000000 + 49

  const genuineWechat = makeMsg({
    localType: wechatFileType,
    parsedContent: '[文件] 2026Q4季度汇总.pdf',
    mediaSize: 4096,
  } as any)
  const quoteFake = makeMsg({
    localType: wechatQuoteType,
    parsedContent: '[文件] 2026Q4季度汇总.pdf',
    appTitle: '2026Q4季度汇总.pdf',
  })
  const linkFake = makeMsg({
    localType: wechatLinkType,
    parsedContent: '[文件] 2026Q4季度汇总.pdf',
    appTitle: '2026Q4季度汇总.pdf',
  })
  const wecomFile = makeMsg({
    localType: 15,
    mediaType: '文件',
    parsedContent: '[文件: 2026Q4季度汇总.pdf]',
    mediaSize: 4096,
  } as any)

  assert.equal(isFileDbMessage(genuineWechat, 'wechat'), true)
  assert.equal(isFileDbMessage(quoteFake, 'wechat'), false)
  assert.equal(isFileDbMessage(linkFake, 'wechat'), false)

  assert.equal(matchesFileDbMessage('2026Q4季度汇总.pdf', genuineWechat, 'wechat', 4096), true)
  assert.equal(matchesFileDbMessage('2026Q4季度汇总.pdf', genuineWechat, 'wechat', 9999), false)
  assert.equal(matchesFileDbMessage('2026Q4季度汇总.pdf', quoteFake, 'wechat'), false)
  assert.equal(matchesFileDbMessage('2026Q4季度汇总.pdf', linkFake, 'wechat'), false)
  assert.equal(matchesFileDbMessage('2026Q4季度汇总.pdf', wecomFile, 'wecom', 4096), true)
  assert.equal(matchesFileDbMessage('2026Q4季度汇总.pdf', wecomFile, 'wecom', 1024), false)

  // Bare filename matching package.json in CWD must NOT stat CWD's package.json and falsely reject a different remote size
  const barePackageMsg = makeMsg({
    localType: wechatFileType,
    parsedContent: '[文件] package.json',
    mediaSize: 99999999,
  } as any)
  assert.equal(matchesFileDbMessage('package.json', barePackageMsg, 'wechat'), true)
})

test('strict image/sticker/recall readback & draft preservation on recall/withdraw', async () => {
  const staticPng: SendItem = { type: 'image', path: 'C:\\tmp\\chart.png', fileName: 'chart.png' }
  const animatedGif: SendItem = { type: 'image', path: 'C:\\tmp\\demo.gif', fileName: 'demo.gif' }
  const stickerMsg = makeMsg({ localId: 201, serverId: 's-201', localType: 47, mediaType: 'sticker', createTime: 1800000100 })
  const imgMsg = makeMsg({ localId: 202, serverId: 's-202', localType: 3, mediaType: 'image', createTime: 1800000101 })
  const imgMsg2 = makeMsg({ localId: 203, serverId: 's-203', localType: 3, mediaType: 'image', createTime: 1800000102 })
  const recalledWecom = makeMsg({ localId: 204, serverId: 's-204', localType: 2063, parsedContent: '消息已撤回', createTime: 1800000103 })
  const recalledWechat = makeMsg({ localId: 205, serverId: 's-205', localType: 10000, parsedContent: '你撤回了一条消息', createTime: 1800000104 })

  assert.equal(isImageDbMessage(stickerMsg, 'wechat'), true)
  assert.equal(matchesImageItem(staticPng, stickerMsg, 'wechat'), false)
  assert.equal(matchesImageItem(animatedGif, stickerMsg, 'wechat'), true)
  assert.equal(matchesImageItem(staticPng, imgMsg, 'wechat'), true)
  assert.equal(isRecalledDbMessage(recalledWecom, 'wecom'), true)
  assert.equal(isRecalledDbMessage(recalledWechat, 'wechat'), true)

  // Ambiguous extra image (newImages > wantImages) must NOT falsely verify static image
  const ambiguous = await verifyDeliveryInLocalDb({
    source: 'wechat',
    talker: 'chat_1',
    provider: stubProvider([imgMsg, imgMsg2]),
    items: [staticPng],
    preSendSec: 1800000090,
    waitMs: 0,
  })
  assert.equal(ambiguous.matched, false)
  assert.deepEqual(ambiguous.itemStatuses, ['executed_unverified'])

  // ignoreImages=true refuses auto-verify for image even when exact 1 image exists
  const ignored = await verifyDeliveryInLocalDb({
    source: 'wechat',
    talker: 'chat_1',
    provider: stubProvider([imgMsg]),
    items: [staticPng],
    preSendSec: 1800000090,
    waitMs: 0,
    ignoreImages: true,
  })
  assert.equal(ignored.matched, false)

  // Recalled message must be ignored and never satisfy text delivery
  const recalledOnly = await verifyDeliveryInLocalDb({
    source: 'wecom',
    talker: 'R:123',
    provider: stubProvider([recalledWecom]),
    items: [{ type: 'text', text: '消息已撤回' }],
    preSendSec: 1800000090,
    waitMs: 0,
  })
  assert.equal(recalledOnly.matched, false)

  // Draft preservation helper keeps original draft intact on recall/withdraw
  const originalDraft = { text: '原始汇报草稿', files: ['a.pdf'], status: 'draft' }
  const afterRecall = resolveDraftUpdateAfterAttempt(originalDraft, {
    recalled: true,
    patch: { text: '已发送覆写', status: 'sent' },
  })
  assert.equal(afterRecall.preservedOriginal, true)
  assert.deepEqual(afterRecall.draft, originalDraft)

  const afterSuccess = resolveDraftUpdateAfterAttempt(originalDraft, {
    patch: { status: 'sent' },
  })
  assert.equal(afterSuccess.preservedOriginal, false)
  assert.equal(afterSuccess.draft.status, 'sent')
})

test('interrupted ledger fail-closed: corrupted send-ledger.json never guesses and returns LEDGER_UNREADABLE', async () => {
  await withTempLocalAppData(async (dir) => {
    const ledgerDir = join(dir, 'agent-wechat-flow')
    mkdirSync(ledgerDir, { recursive: true })
    writeFileSync(join(ledgerDir, 'send-ledger.json'), '{broken-json', 'utf8')

    assert.throws(() => readSendLedgerEntriesStrict(), /发送台账无法读取/)

    // Re-write corrupted file because readJsonSafe backs up corrupted file on first read
    writeFileSync(join(ledgerDir, 'send-ledger.json'), '{"version": 1, "entries": [{"bad": true}]}', 'utf8')
    const rec = reconcileInterruptedSends()
    assert.equal(rec.unreadable, true)
    assert.equal(rec.recoveredCount, 0)

    writeFileSync(join(ledgerDir, 'send-ledger.json'), '{not-valid', 'utf8')
    const reconAttempt = await reconcileSendAttempt({
      attemptId: 'att-corrupt-1',
      verifyDb: true,
    })
    assert.equal(reconAttempt.ok, false)
    assert.equal(reconAttempt.code, 'LEDGER_UNREADABLE')

    writeFileSync(join(ledgerDir, 'send-ledger.json'), '{not-valid-2', 'utf8')
    const sendRes = await executeSend({
      channel: 'webhook',
      source: 'wecom',
      target: 'ops-bot',
      displayName: '测试群机器人',
      webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=unit-test-dummy-key',
      items: [{ type: 'text', text: 'hello' }],
      execute: true,
      provider: stubProvider([]),
    })
    assert.equal(sendRes.success, false)
    assert.equal(sendRes.code, 'LEDGER_UNREADABLE')
    assert.equal(sendRes.retry, 'unsafe')
  })
})

test('Windows native C# helper self-test: Caps Lock hold-to-talk high-bit 0x8000 vs LED 0x0001 and 1200ms release grace', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only native Win32 helper self-test')
    return
  }
  const exe = ensureNativeDesktopHelper()
  const out = execFileSync(exe, ['self-test'], {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  })
  const parsed = JSON.parse(String(out || '').trim().split(/\r?\n/).pop() || '{}')
  assert.equal(parsed.ok, true)
  assert.equal(parsed.passed >= 7, true)
})

test('single-char dropdown OCR glitch guard & short-query collision guard', () => {
  assert.equal(shortQueryCompareKey('研发-核心协作群（2026）'), '研发核心协作群2026')

  // Long group name with complete unique catalog produces collision-free short query
  const sq = deriveWecomGroupShortQuery({
    sessionName: '供应链计划调度核心群',
    isGroup: true,
    catalogComplete: true,
    catalogUnique: true,
    rivalNames: ['财务核算审核群', '研发测试验证群'],
  })
  assert.equal(sq, '供应链计')

  // Collision with rival prefix forces longer segment or null (never returns colliding query)
  const sqCollide = deriveWecomGroupShortQuery({
    sessionName: '供应链计划调度核心群',
    isGroup: true,
    catalogComplete: true,
    catalogUnique: true,
    rivalNames: ['供应链计划调度核心群备份'],
  })
  assert.equal(sqCollide, null)

  // Incomplete or truncated catalog always fails closed (null)
  assert.equal(
    deriveWecomGroupShortQuery({
      sessionName: '供应链计划调度核心群',
      isGroup: true,
      catalogComplete: false,
      rivalNames: ['财务核算审核群'],
    }),
    null,
  )
  assert.equal(
    deriveWecomGroupShortQuery({
      sessionName: '供应链计划调度核心群',
      isGroup: true,
      catalogComplete: true,
      catalogTruncated: true,
      rivalNames: ['财务核算审核群'],
    }),
    null,
  )

  // Retry guard after short-query miss
  assert.equal(canRetryFullNameAfterShortQuery({ matched: false, clicked: false, candidateCount: 0 }), true)
  assert.equal(canRetryFullNameAfterShortQuery({ matched: false, clicked: true, candidateCount: 0 }), false)
  assert.equal(canRetryFullNameAfterShortQuery({ matched: false, clicked: false, candidateCount: 2 }), false)
  assert.equal(canRetryFullNameAfterShortQuery({ matched: false, clicked: false, riskSignal: true }), false)

  const makeHit = (overrides: Partial<OcrMatchHit>): OcrMatchHit => ({
    lineText: '研发质量评审群',
    matchedText: '研发质量评审群',
    distance: 0,
    matchKind: 'exact',
    section: 'group',
    engine: 'winrt',
    imageRect: { x: 40, y: 120, width: 180, height: 22 },
    ...overrides,
  })

  // Exact + single non-digit CJK substitution in same section with complete non-colliding catalog -> allowed (navigation only)
  const exactRow = makeHit({ engine: 'winrt', matchKind: 'exact', distance: 0, matchedText: '研发质量评审群' })
  const glitchRow = makeHit({ engine: 'rapidocr', matchKind: 'fuzzy', distance: 1, matchedText: '研发质最评审群' })
  assert.equal(
    isCompatibleExactPlusSingleCharGlitch(exactRow, glitchRow, {
      targetName: '研发质量评审群',
      chatKind: 'group',
      catalogComplete: true,
      catalogUnique: true,
      rivalNames: ['财务审核群', '测试交付群'],
    }),
    true,
  )

  const mergedOk = mergeDropdownOcrCandidates([exactRow, glitchRow], {
    targetName: '研发质量评审群',
    chatKind: 'group',
    catalogComplete: true,
    catalogUnique: true,
    rivalNames: ['财务审核群'],
  })
  assert.equal(mergedOk.reasonCode, 'OK_UNIQUE_EXACT')
  assert.equal(mergedOk.conflict, false)
  assert.equal(mergedOk.canAuthorizeSubmit, false)

  // Digit/Chinese numeral difference MUST be rejected (e.g. 1组 vs 2组 / 一组 vs 二组)
  assert.equal(
    isCompatibleExactPlusSingleCharGlitch(
      makeHit({ engine: 'winrt', matchedText: '交付协调1组', lineText: '交付协调1组', matchKind: 'exact', distance: 0 }),
      makeHit({ engine: 'rapidocr', matchedText: '交付协调2组', lineText: '交付协调2组', matchKind: 'fuzzy', distance: 1 }),
      { targetName: '交付协调1组', chatKind: 'group', catalogComplete: true, catalogUnique: true, rivalNames: [] },
    ),
    false,
  )
  assert.equal(
    isCompatibleExactPlusSingleCharGlitch(
      makeHit({ engine: 'winrt', matchedText: '交付协调一组', lineText: '交付协调一组', matchKind: 'exact', distance: 0 }),
      makeHit({ engine: 'rapidocr', matchedText: '交付协调二组', lineText: '交付协调二组', matchKind: 'fuzzy', distance: 1 }),
      { targetName: '交付协调一组', chatKind: 'group', catalogComplete: true, catalogUnique: true, rivalNames: [] },
    ),
    false,
  )

  // Positional rival collision MUST reject (target 林晓明, glitch 林晓朋, rival 林晓华 differs at same index!)
  const mergedRivalConflict = mergeDropdownOcrCandidates(
    [
      makeHit({ engine: 'winrt', section: 'dm', matchedText: '林晓明', lineText: '林晓明', matchKind: 'exact', distance: 0 }),
      makeHit({ engine: 'rapidocr', section: 'dm', matchedText: '林晓朋', lineText: '林晓朋', matchKind: 'fuzzy', distance: 1 }),
    ],
    {
      targetName: '林晓明',
      chatKind: 'dm',
      catalogComplete: true,
      catalogUnique: true,
      rivalNames: ['林晓华'],
    },
  )
  assert.equal(mergedRivalConflict.conflict, true)
  assert.equal(mergedRivalConflict.reasonCode, 'DUAL_ENGINE_ROW_CONFLICT')

  // Short name (<8 chars) without complete catalog fails closed
  assert.equal(
    isCompatibleExactPlusSingleCharGlitch(
      makeHit({ engine: 'winrt', section: 'dm', matchedText: '林晓明', lineText: '林晓明', matchKind: 'exact', distance: 0 }),
      makeHit({ engine: 'rapidocr', section: 'dm', matchedText: '林晓朋', lineText: '林晓朋', matchKind: 'fuzzy', distance: 1 }),
      { targetName: '林晓明', chatKind: 'dm', catalogComplete: false },
    ),
    false,
  )

  // Dual exact candidates on distinct rows report MULTIPLE_CANDIDATES conflict
  const multiExact = mergeDropdownOcrCandidates(
    [
      makeHit({ imageRect: { x: 40, y: 120, width: 180, height: 22 } }),
      makeHit({ imageRect: { x: 40, y: 180, width: 180, height: 22 } }),
    ],
    { targetName: '研发质量评审群', chatKind: 'group', catalogComplete: true, catalogUnique: true, rivalNames: [] },
  )
  assert.equal(multiExact.conflict, true)
  assert.equal(multiExact.reasonCode, 'MULTIPLE_CANDIDATES')
})

test('credential masking hardens PEM, passwords, AK/SK, JWT, tokens and URL query secrets', () => {
  const sample = [
    '密码: MySuperSecret99!',
    'token=ghp_1234567890abcdefghijklmnop',
    'AK: AKIAIOSFODNN7EXAMPLE',
    'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'https://example.com/hook?key=abcdef1234567890&ok=1',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
  ].join('\n')
  const masked = maskSecrets(sample)
  assert.doesNotMatch(masked, /MySuperSecret99!/)
  assert.doesNotMatch(masked, /ghp_1234567890/)
  assert.doesNotMatch(masked, /AKIAIOSFODNN7EXAMPLE/)
  assert.doesNotMatch(masked, /eyJhbGciOiJIUzI1NiIs/)
  assert.doesNotMatch(masked, /abcdef1234567890/)
  assert.doesNotMatch(masked, /MIIEvQIBADANBgkqhkiG9w0/)
  assert.match(masked, /\[凭据已隐藏\]/)
  assert.match(masked, /ok=1/)
})

test('weighted desktop rate limit, batch @ mentions, dedupe/digest binding, and fail-closed confirm/sensitive policy', async () => {
  // Batch @ mentions: expected text, matching (WeCom exact vs WeChat nickname), dedupeKey & confirmDigest differentiation
  const itemWithMention: SendItem = { type: 'text', text: '请同步今日进展', mentions: ['陈工'] }
  const itemNoMention: SendItem = { type: 'text', text: '请同步今日进展' }
  assert.equal(expectedTextForItem(itemWithMention), '@陈工 请同步今日进展')
  assert.equal(matchesTextItem(itemWithMention, '@陈工\u2005请同步今日进展', 'wecom'), true)
  assert.equal(matchesTextItem(itemWithMention, '@陌生人 请同步今日进展', 'wecom'), false)
  assert.equal(matchesTextItem(itemWithMention, '@陈工昵称\u2005请同步今日进展', 'wechat'), true)

  const k1 = computeSendDedupeKey({ channel: 'desktop', source: 'wecom', target: 'R:1', items: [itemWithMention] })
  const k2 = computeSendDedupeKey({ channel: 'desktop', source: 'wecom', target: 'R:1', items: [itemNoMention] })
  assert.notEqual(k1, k2)

  const d1 = computeConfirmDigest({ channel: 'desktop', source: 'wecom', target: 'R:1', displayName: '研发群', items: [itemWithMention] })
  const d2 = computeConfirmDigest({ channel: 'desktop', source: 'wecom', target: 'R:1', displayName: '研发群', items: [itemNoMention] })
  assert.notEqual(d1, d2)

  // Group mention resolution: exact unique hit vs ambiguous vs missing
  const members = [
    { names: ['陈工', '陈明'] },
    { names: ['林经理', '林强'] },
    { names: ['林强', '林二'] },
  ]
  assert.deepEqual(resolveGroupMentionLabels(members, '陈工'), { ok: true, labels: ['陈工', '陈明'] })
  assert.deepEqual(resolveGroupMentionLabels(members, '林强'), { ok: false, code: 'MENTION_AMBIGUOUS' })
  assert.deepEqual(resolveGroupMentionLabels(members, '不存在'), { ok: false, code: 'MENTION_NOT_FOUND' })

  // messagesClaimedByOthers prevents cross-attempt double-claiming
  const ledgerSample: SendLedgerEntry[] = [
    {
      attemptId: 'a1',
      ts: 1800000000,
      source: 'wecom',
      channel: 'desktop',
      target: 'R:1',
      displayName: '研发群',
      dedupeKey: 'dk1',
      itemCount: 1,
      delivery: 'verified',
      retry: 'not_needed',
      itemResults: [{ index: 0, type: 'text', label: 'hi', status: 'verified', messageId: 'msg-901' }],
    },
  ]
  assert.deepEqual(messagesClaimedByOthers(ledgerSample, 'wecom', 'R:1', 'a2'), ['msg-901'])
  assert.deepEqual(messagesClaimedByOthers(ledgerSample, 'wecom', 'R:1', 'a1'), [])

  // Weighted rate cap & fail-closed confirm/sensitive content policy
  await withTempLocalAppData(async (dir) => {
    const nowSec = 1800001000
    recordSendLedger({
      attemptId: 'rate-1',
      ts: nowSec - 10,
      source: 'wecom',
      channel: 'desktop',
      target: 'R:1',
      displayName: '研发群',
      dedupeKey: 'dk-rate-1',
      itemCount: 2,
      delivery: 'verified',
      retry: 'not_needed',
      itemResults: [
        { index: 0, type: 'text', label: 't1', status: 'verified' },
        { index: 1, type: 'text', label: 't2', status: 'verified' },
      ],
    })
    // Minute cap default for wecom is 3; 2 already sent + 2 incoming (4 > 3) must block, while +1 (3 <= 3) passes
    const blockedDefault = checkDesktopRateLimit('wecom', { nowSec, addItems: 2 })
    assert.equal(blockedDefault.allowed, false)
    assert.equal(blockedDefault.minuteCount, 2)
    assert.equal(checkDesktopRateLimit('wecom', { nowSec, addItems: 1 }).allowed, true)

    // With perMinute=2, 2 already sent + 1 incoming must block
    assert.equal(checkDesktopRateLimit('wecom', { nowSec, perMinute: 2, addItems: 1 }).allowed, false)

    // Confirm policy & generic sensitive_content policy fail closed when unreadable
    const badPolicy = join(dir, 'bad-policy.json')
    writeFileSync(badPolicy, '{invalid-json', 'utf8')
    const mandBad = checkMandatoryConfirmPolicy({ target: 'R:1', displayName: '研发群', policyPath: badPolicy })
    assert.equal(mandBad.required, true)
    assert.equal(mandBad.unreadable, true)

    const sensBad = checkSensitiveContentPolicy({
      target: 'R:1',
      displayName: '研发群',
      texts: ['正常消息'],
      policyPath: badPolicy,
    })
    assert.equal(sensBad.required, true)
    assert.equal(sensBad.unreadable, true)

    // Valid generic sensitive_content rule triggers on text, filename, or mention
    const goodPolicy = join(dir, 'good-policy.json')
    writeFileSync(
      goodPolicy,
      JSON.stringify({
        sensitive_content: [{ label: '对外报价', terms: ['对外报价单'], reason: '涉及对外报价需人工确认' }],
      }),
      'utf8',
    )
    const sensHit = checkSensitiveContentPolicy({
      target: 'R:1',
      displayName: '研发群',
      texts: ['请查收附件'],
      fileNames: ['2026对外报价单.xlsx'],
      policyPath: goodPolicy,
    })
    assert.equal(sensHit.required, true)
    assert.equal(sensHit.reason, '涉及对外报价需人工确认')

    const sensMiss = checkSensitiveContentPolicy({
      target: 'R:1',
      displayName: '研发群',
      texts: ['今日研发例会纪要'],
      fileNames: ['meeting.md'],
      policyPath: goodPolicy,
    })
    assert.equal(sensMiss.required, false)
  })
})

test('nt_decrypt.py load_group_members returns structured error instead of empty list when DB is missing', (t) => {
  let pyExe = 'python'
  try {
    execFileSync(pyExe, ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('python not available on PATH')
    return
  }
  const script = `
import json, sys
sys.path.insert(0, 'scripts')
import nt_decrypt
res = nt_decrypt.load_group_members('nonexistent_contact.db', '', '', '12345@chatroom')
print(json.dumps(res, ensure_ascii=True))
`
  const out = execFileSync(pyExe, ['-c', script], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
  const parsed = JSON.parse(String(out || '').trim().split(/\r?\n/).pop() || '{}')
  assert.ok(typeof parsed.error === 'string' && parsed.error.length > 0)
})
