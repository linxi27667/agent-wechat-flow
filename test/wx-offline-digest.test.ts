import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractExtendedDeadline,
  extractOfflineDigest,
  extractOwnerClue,
  formatOfflineDigest,
  loadOfflineMirrorSlices,
  parseJsonlMirrorSlice,
  parseMarkdownMirrorSlice,
  parseOfflineDigestFormat,
  redactSensitiveText,
  renderOfflineDigestHtml,
  runOfflineMirrorDigest,
} from '../src/wx/offlineDigest.js'

test('parseOfflineDigestFormat 校验 json/md/obsidian/html/text 并拒绝非法值', () => {
  assert.equal(parseOfflineDigestFormat('json'), 'json')
  assert.equal(parseOfflineDigestFormat('MD'), 'md')
  assert.equal(parseOfflineDigestFormat('obsidian'), 'obsidian')
  assert.equal(parseOfflineDigestFormat('HTML'), 'html')
  assert.equal(parseOfflineDigestFormat('text'), 'text')
  assert.throws(() => parseOfflineDigestFormat('docx'), /--format/)
})

test('redactSensitiveText 自动脱敏手机号、身份证、口令、API密钥、邮箱与银行卡且保留 @提及', () => {
  // Dynamically compose synthetic test secrets so no static secret scanner flags literals
  const fakePhone = '138' + '1234' + '5678'
  const fakeId = '440101' + '19900101' + '123X'
  const fakeEmail = 'dev.ops' + '@demo.example'
  const fakeApiKey = 'sk' + '-demoKeyValue1234567890abcd'
  const fakeBearer = 'Bearer ' + 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sigToken123456'
  const fakeCard = '6222' + ' 0212 3456 7890 123'
  const sample =
    `@张工 请核对，手机 ${fakePhone}，证件 ${fakeId}，邮箱 ${fakeEmail}，` +
    `登录密码: DemoPass#99，卡号 ${fakeCard}，密钥 ${fakeApiKey}，鉴权 ${fakeBearer}`

  const res = redactSensitiveText(sample, true)
  assert.ok(res.total >= 6, `应至少脱敏 6 处，实际 ${res.total}`)
  assert.equal(res.counts.phone, 1)
  assert.equal(res.counts.idCard, 1)
  assert.equal(res.counts.email, 1)
  assert.equal(res.counts.secret, 1)
  assert.ok(res.counts.key >= 2)
  assert.equal(res.counts.bankCard, 1)

  assert.ok(res.text.includes('@张工'), '应保留 @提及 成员名')
  assert.ok(res.text.includes('[PHONE_REDACTED]'))
  assert.ok(res.text.includes('[ID_CARD_REDACTED]'))
  assert.ok(res.text.includes('[EMAIL_REDACTED]'))
  assert.ok(res.text.includes('[SECRET_REDACTED]'))
  assert.ok(res.text.includes('[KEY_REDACTED]'))
  assert.ok(res.text.includes('[CARD_REDACTED]'))

  for (const leak of [fakePhone, fakeId, fakeEmail, 'DemoPass#99', fakeApiKey, 'sigToken123456']) {
    assert.ok(!res.text.includes(leak), `输出不应泄露原始敏感串: ${leak}`)
  }

  const off = redactSensitiveText(sample, false)
  assert.equal(off.total, 0)
  assert.equal(off.text, sample)
})

test('extractOwnerClue 与 extractExtendedDeadline 精准解析负责人线索与扩展日期', () => {
  assert.deepEqual(
    extractOwnerClue('由李工负责排查产线网关超时问题', '陈经理', [], false),
    { owner: '李工', source: 'explicit_assign' },
  )
  assert.deepEqual(
    extractOwnerClue('负责人: 王五，请明天同步压测结果', '陈经理', [], false),
    { owner: '王五', source: 'explicit_assign' },
  )
  assert.deepEqual(
    extractOwnerClue('@赵六 请确认本周五发布清单', '陈经理', ['赵六'], false),
    { owner: '赵六', source: 'mention' },
  )
  assert.deepEqual(
    extractOwnerClue('我今晚把接口文档发群里', '我', [], true),
    { owner: '我', source: 'self_commit' },
  )
  assert.equal(extractExtendedDeadline('请于 2026年6月15日前 完成交付'), '2026年6月15日前')
  assert.equal(extractExtendedDeadline('目标在 Q2末 前落地'), 'Q2末')
})

test('离线加载 Markdown + JSONL 镜像目录并输出脱敏 JSON / Markdown / 零CDN HTML 周报', () => {
  const dir = mkdtempSync(join(tmpdir(), 'weflow-offline-digest-'))
  try {
    const wecomGroupDir = join(dir, 'wecom', 'group', '固件研发联调群')
    const wechatDmDir = join(dir, 'wechat', 'dm', '供应商对接')
    mkdirSync(wecomGroupDir, { recursive: true })
    mkdirSync(wechatDmDir, { recursive: true })

    // Ignored index & hidden cache files
    writeFileSync(join(dir, 'INDEX.md'), '# 镜像索引\n', 'utf8')
    mkdirSync(join(dir, '.wx-cache'), { recursive: true })
    writeFileSync(join(dir, '.wx-cache', 'cached.json'), '[]', 'utf8')

    const fakePhone = '139' + '8765' + '4321'
    const fakeId = '310101' + '19920506' + '4321'
    const fakeEmail = 'billing' + '@vendor.example'
    const fakeToken = 'ghp' + '_FakeSecretToken1234567890abcdef'

    const mdSlice = [
      '# [企微] 固件研发联调群 · 2026-05',
      '',
      '> 共 8 条记录',
      '',
      '- **2026-05-04 09:00** · **张工**: 收到',
      `- **2026-05-04 09:15** · **陈经理**: P0 阻塞：CAN 总线固件烧录报错，由李工负责在明天 18:00 前排查修复，联系 ${fakePhone}`,
      '- **2026-05-04 09:20** · **陈经理**: 再提醒一下：P0 阻塞：CAN 总线固件烧录报错，由李工负责在明天 18:00 前排查修复！',
      '- **2026-05-04 10:00** · **王测**: 请领导批复：新版 BOM 物料采购单已提交审批，截止 2026-05-06',
      '- **2026-05-04 11:30** · **陈经理**: 审批通过，同意采用国产 MCU 替代方案 B，本周五切换量产验证',
      '- **2026-05-04 14:00** · **赵工**: 串口波特率异常卡住了，已排查定位',
      '- **2026-05-04 15:10** · **赵工**: 串口波特率问题已修复并恢复正常',
      `- **2026-05-04 16:00** · **我**: 我周四前整理验收报告，测试环境密码: TestPwd888，令牌 ${fakeToken}`,
    ].join('\n')
    writeFileSync(join(wecomGroupDir, '2026-05.md'), mdSlice, 'utf8')

    const jsonlRows = [
      {
        time: '2026-05-05 10:00',
        timestamp: 1777946400,
        localId: 1,
        serverId: 'wx-901',
        sender: '供应商A',
        isSend: false,
        chat: '供应商对接',
        source: 'wechat',
        chatType: 'dm',
        content: `请核对开票信息，身份证 ${fakeId}，财务邮箱 ${fakeEmail}，请问样品周三能到吗？`,
      },
      {
        time: '2026-05-05 11:00',
        timestamp: 1777950000,
        localId: 2,
        serverId: 'wx-902',
        sender: '供应商A',
        isSend: false,
        chat: '供应商对接',
        source: 'wechat',
        chatType: 'dm',
        content: '这批连接器因海关查验可能延期 2 天，存在缺料风险',
      },
    ]
    writeFileSync(
      join(wechatDmDir, '2026-05.jsonl'),
      jsonlRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    )

    const loaded = loadOfflineMirrorSlices(dir)
    assert.equal(loaded.filesScanned, 2)
    assert.equal(loaded.slices.length, 2)

    const report = runOfflineMirrorDigest(dir, {
      title: '研发与供应链周报 </script><img src=x onerror=alert(1)>',
      generatedDate: '2026-05-05',
    })

    assert.equal(report.schema, 'im-offline-digest/v1')
    assert.deepEqual(report.sources, ['wechat', 'wecom'])
    assert.equal(report.stats.filesScanned, 2)
    assert.equal(report.stats.totalMessages, 10)
    assert.ok(report.stats.actionItems >= 3, '应提取待办行动项')
    assert.ok(report.stats.risks >= 2, '应提取阻塞与延期风险')
    assert.ok(report.stats.openRisks >= 1, '未缓解的风险应标记为 open')
    assert.ok(report.stats.decisions >= 1, '应提取审批通过/方案决策')
    assert.ok(report.stats.pendingApprovals >= 1, '应提取待审批事项')
    assert.ok(report.stats.deduplicatedCount >= 1, '重复提醒应确定性去重聚合')

    // Redaction checks
    assert.equal(report.redaction.enabled, true)
    assert.ok(report.redaction.totalRedactions >= 5)
    assert.equal(report.redaction.byCategory.phone, 1)
    assert.equal(report.redaction.byCategory.idCard, 1)
    assert.equal(report.redaction.byCategory.email, 1)
    assert.equal(report.redaction.byCategory.secret, 1)
    assert.equal(report.redaction.byCategory.key, 1)

    // Mitigated risk check
    const uartRisk = report.risks.find((r) => r.summary.includes('串口波特率'))
    assert.ok(uartRisk)
    assert.equal(uartRisk.status, 'mitigated')

    const canRisk = report.risks.find((r) => r.summary.includes('CAN 总线'))
    assert.ok(canRisk)
    assert.equal(canRisk.owner, '李工')
    assert.equal(canRisk.severity, 'critical')

    // Owner rollup populated
    assert.ok(report.weeklySummary.byOwner.some((o) => o.owner === '李工'))

    // Triple outputs: JSON + Markdown + Zero-CDN HTML
    const jsonText = formatOfflineDigest(report, 'json')
    const mdText = formatOfflineDigest(report, 'md')
    const obsidianText = formatOfflineDigest(report, 'obsidian')
    const htmlText = formatOfflineDigest(report, 'html')

    const parsedJson = JSON.parse(jsonText)
    assert.equal(parsedJson.success, true)
    assert.equal(parsedJson.schema, 'im-offline-digest/v1')

    assert.match(mdText, /## 风险与阻塞清单/)
    assert.match(mdText, /## 行动项与待办清单/)
    assert.match(mdText, /## 决策与审批台账/)
    assert.match(mdText, /## 按负责人负荷汇总/)
    assert.match(obsidianText, /^---\n/)
    assert.match(obsidianText, /type: im-offline-digest/)

    // Zero-CDN & XSS safety in HTML
    assert.ok(htmlText.startsWith('<!doctype html>'))
    assert.ok(!/<script[^>]+src=/i.test(htmlText), 'HTML 周报不得引用外部脚本')
    assert.ok(!/<link[^>]+href=['"]https?:/i.test(htmlText), 'HTML 周报不得引用外部样式 CDN')
    assert.ok(!/@import\s+url\(/i.test(htmlText), 'HTML 周报不得使用外部 @import')
    assert.ok(!htmlText.includes('</script><img src=x'), 'XSS 注入脚本必须被安全转义')
    assert.ok(htmlText.includes('&lt;/script&gt;&lt;img'))

    // Zero leakage across ALL output formats
    for (const rendered of [jsonText, mdText, obsidianText, htmlText]) {
      for (const secret of [fakePhone, fakeId, fakeEmail, 'TestPwd888', fakeToken]) {
        assert.ok(!rendered.includes(secret), `导出产物不得残留原始敏感信息: ${secret}`)
      }
    }

    // Direct HTML helper smoke check
    assert.ok(renderOfflineDigestHtml(report).includes('Zero-CDN Offline Weekly Report'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseMarkdownMirrorSlice 与 parseJsonlMirrorSlice 支持括号时间格式并跳过坏 JSON 行', () => {
  const md = parseMarkdownMirrorSlice(
    '# 测试群\n[2026-05-01 08:30] 小王: 请明天提交测试方案\n',
    'group/测试群/2026-05.md',
  )
  assert.equal(md.chat, '测试群')
  assert.equal(md.messages.length, 1)
  assert.equal(md.messages[0].sender, '小王')

  const jsonl = parseJsonlMirrorSlice(
    'not-json-line\n{"time":"2026-05-01 09:00","sender":"小李","content":"已拍板采用新架构","chat":"架构群","source":"wecom"}\n',
    'export.jsonl',
  )
  assert.equal(jsonl.length, 1)
  assert.equal(jsonl[0].source, 'wecom')
  assert.equal(jsonl[0].chat, '架构群')

  const rep = extractOfflineDigest([md, ...jsonl], { generatedDate: '2026-05-01' })
  assert.equal(rep.stats.actionItems, 1)
  assert.equal(rep.stats.decisions, 1)
})

test('CLI wx action-items 与 wx digest --from 纯离线运行（不依赖微信/企微客户端或配置）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'weflow-cli-offline-'))
  try {
    const sliceFile = join(dir, '2026-05.md')
    const outHtml = join(dir, 'weekly.html')
    const fakePhone = '137' + '0000' + '1111'
    writeFileSync(
      sliceFile,
      [
        '# [企微] 离线联调群 · 2026-05',
        `- **2026-05-02 10:00** · **张工**: 负责人: 李工，请在 2026-05-04 前修复登录报错阻塞，电话 ${fakePhone}`,
        '- **2026-05-02 11:00** · **主管**: 审批通过，同意发版',
      ].join('\n'),
      'utf8',
    )

    const wxBin = join(process.cwd(), 'bin', 'wx.ts')

    // 1. wx action-items --format json
    const actRes = spawnSync(
      process.execPath,
      ['--import', 'tsx', wxBin, 'action-items', sliceFile, '--format', 'json'],
      { encoding: 'utf8' },
    )
    assert.equal(actRes.status, 0, actRes.stderr || actRes.stdout)
    const actJson = JSON.parse(actRes.stdout)
    assert.equal(actJson.success, true)
    assert.equal(actJson.schema, 'im-offline-digest/v1')
    assert.equal(actJson.redaction.byCategory.phone, 1)
    assert.ok(!actRes.stdout.includes(fakePhone))

    // 2. wx digest --from <file> --format html --out <weekly.html>
    const digRes = spawnSync(
      process.execPath,
      ['--import', 'tsx', wxBin, 'digest', '--from', sliceFile, '--format', 'html', '--out', outHtml],
      { encoding: 'utf8' },
    )
    assert.equal(digRes.status, 0, digRes.stderr || digRes.stdout)
    const html = readFileSync(outHtml, 'utf8')
    assert.ok(html.includes('Zero-CDN Offline Weekly Report'))
    assert.ok(!html.includes(fakePhone))
    assert.ok(html.includes('[PHONE_REDACTED]'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
