import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import type { Message } from '../src/types.js'
import type { DigestSection } from '../src/wx/digest.js'
import {
  extractDeadline,
  extractDigestActions,
  extractMentions,
  formatDigestActions,
  parseDigestFormat,
} from '../src/wx/digestAction.js'

function makeMsg(overrides: Partial<Message> & { senderDisplay?: string }): Message {
  return {
    localId: 1,
    serverId: 'srv-1',
    localType: 1,
    createTime: 1777593600,
    isSend: 0,
    senderUsername: 'user_a',
    content: '',
    rawContent: '',
    parsedContent: '',
    ...overrides,
  }
}

test('parseDigestFormat 校验 text/md/json/jsonl/obsidian 并拒绝非法格式', () => {
  assert.equal(parseDigestFormat('text'), 'text')
  assert.equal(parseDigestFormat('MD'), 'md')
  assert.equal(parseDigestFormat('json'), 'json')
  assert.equal(parseDigestFormat('jsonl'), 'jsonl')
  assert.equal(parseDigestFormat('Obsidian'), 'obsidian')
  assert.throws(() => parseDigestFormat('xml'), /--format/)
})

test('extractMentions 准确提取 @成员并过滤邮箱与内部域名后缀', () => {
  assert.deepEqual(
    extractMentions('@张工 请和 @李四 核对一下，联系邮箱 test@example.com 与 ops@qq.com，群ID 123@chatroom'),
    ['张工', '李四'],
  )
  assert.deepEqual(extractMentions('@Alice, @Bob: please review'), ['Alice', 'Bob'])
  assert.deepEqual(extractMentions('发送至 admin@gmail.com'), [])
})

test('extractDeadline 识别中文相对日期、ISO 日期与明确截止时间', () => {
  assert.equal(extractDeadline('请在明天 17:00 前提交测试报告'), '明天 17:00 前')
  assert.equal(extractDeadline('截止日期: 2026-05-12 完成验收'), '2026-05-12')
  assert.equal(extractDeadline('本周五下班前发我汇总'), '本周五下班前')
  assert.equal(extractDeadline('Please deliver by EOD'), 'EOD')
  assert.equal(extractDeadline('普通沟通无时间节点'), undefined)
})

test('extractDigestActions 跨微信+企微离线提取行动项、决策、待回复@、未决问题、附件并执行去重与溯源', () => {
  const baseTs = 1777593600 // 2026-05-01 00:00:00 UTC

  const wecomSection: DigestSection = {
    chat: '[企微] 固件联调群',
    type: 'group',
    id: 'R:2001',
    source: 'wecom',
    lastTimestamp: baseTs + 7200,
    mediaMap: {
      '108:1777594800': {
        kind: 'file',
        path: 'cache/spec_v2.pdf',
        extraPaths: ['cache/spec_v2_annex.xlsx'],
      },
    },
    messages: [
      // 1. 系统噪音 + 纯收到应忽略
      makeMsg({
        localId: 100,
        serverId: 'wc-100',
        localType: 10000,
        createTime: baseTs + 60,
        parsedContent: '[系统/交互事件]',
      }),
      makeMsg({
        localId: 101,
        serverId: 'wc-101',
        createTime: baseTs + 120,
        senderUsername: 'alice',
        senderDisplay: '张工',
        parsedContent: '收到',
      }),
      // 2. 自我承诺 + 截止时间 -> actionItems
      makeMsg({
        localId: 102,
        serverId: 'wc-102',
        createTime: baseTs + 300,
        isSend: 1,
        senderUsername: null,
        parsedContent: '我明天 17:00 前把新版串口协议测试报告发群里',
      }),
      // 3. 重复提醒同一事项 -> 应确定性合并 (duplicateCount = 2, citations.length = 2)
      makeMsg({
        localId: 103,
        serverId: 'wc-103',
        createTime: baseTs + 420,
        isSend: 1,
        senderUsername: null,
        parsedContent: '再提醒一下：我明天 17:00 前把新版串口协议测试报告发群里！',
      }),
      // 4. 已拍板决策 -> decisions
      makeMsg({
        localId: 104,
        serverId: 'wc-104',
        createTime: baseTs + 540,
        senderUsername: 'lead',
        senderDisplay: '陈经理',
        parsedContent: '已拍板：最终确定采用方案 B，本周五上线灰度验证',
      }),
      // 5. 疑问句里的“同意吗？”不能被误判为决策，且后文未答 -> unresolvedQuestions
      makeMsg({
        localId: 105,
        serverId: 'wc-105',
        createTime: baseTs + 600,
        senderUsername: 'qa',
        senderDisplay: '赵测',
        parsedContent: '测试环境端口改到 8081 大家同意吗？',
      }),
      // 6. @王工 且后文王工确实回复了 -> 不应进入 mentionsAwaitingReply
      makeMsg({
        localId: 106,
        serverId: 'wc-106',
        createTime: baseTs + 660,
        senderUsername: 'lead',
        senderDisplay: '陈经理',
        parsedContent: '@王工 请问压测脚本跑完了吗？',
      }),
      makeMsg({
        localId: 107,
        serverId: 'wc-107',
        createTime: baseTs + 720,
        senderUsername: 'wang',
        senderDisplay: '王工',
        parsedContent: '已经跑完了，零报错',
      }),
      // 7. 文件附件 + 本地 mediaMap 路径 -> attachments
      makeMsg({
        localId: 108,
        serverId: 'wc-108',
        createTime: baseTs + 1200,
        senderUsername: 'alice',
        senderDisplay: '张工',
        localType: 49,
        mediaType: '文件',
        mediaFileName: '接口规格书_v2.pdf',
        parsedContent: '[文件: 接口规格书_v2.pdf]',
      }),
      // 8. @李工 无人回复 -> mentionsAwaitingReply (带高优 + 截止)
      makeMsg({
        localId: 109,
        serverId: 'wc-109',
        createTime: baseTs + 1500,
        senderUsername: 'lead',
        senderDisplay: '陈经理',
        parsedContent: '@李工 P0 产线报错阻塞，请今晚 20:00 前核实回传日志',
      }),
    ],
  }

  const wechatSection: DigestSection = {
    chat: '[微信] 供应商对接',
    type: 'dm',
    id: 'wxid_vendor_01',
    source: 'wechat',
    lastTimestamp: baseTs + 3600,
    messages: [
      // 9. 被回答的问题 -> 不应进入 unresolvedQuestions
      makeMsg({
        localId: 201,
        serverId: 'wx-201',
        createTime: baseTs + 1800,
        isSend: 1,
        senderUsername: null,
        parsedContent: '请问这批样品什么时候发货？',
      }),
      makeMsg({
        localId: 202,
        serverId: 'wx-202',
        createTime: baseTs + 1900,
        isSend: 0,
        senderUsername: 'wxid_vendor_01',
        senderDisplay: '供应商A',
        parsedContent: '明天上午发顺丰',
      }),
      // 10. 未回答的问题 -> unresolvedQuestions
      makeMsg({
        localId: 203,
        serverId: 'wx-203',
        createTime: baseTs + 2400,
        isSend: 0,
        senderUsername: 'wxid_vendor_01',
        senderDisplay: '供应商A',
        parsedContent: '开票抬头和税号需要沿用上季度的吗？',
      }),
      // 11. 链接卡片 -> attachments
      makeMsg({
        localId: 204,
        serverId: 'wx-204',
        createTime: baseTs + 2500,
        isSend: 0,
        senderUsername: 'wxid_vendor_01',
        senderDisplay: '供应商A',
        localType: 49,
        appTitle: '2026 物料报价单在线文档',
        parsedContent: '[链接/卡片] 2026 物料报价单在线文档',
      }),
    ],
  }

  const report = extractDigestActions([wecomSection, wechatSection], {
    sinceSec: baseTs,
    untilSec: baseTs + 7200,
    generatedDate: '2026-05-01',
  })

  assert.equal(report.schema, 'im-digest-actions/v1')
  assert.deepEqual(report.sources, ['wechat', 'wecom'])
  assert.equal(report.stats.sessionCount, 2)
  assert.equal(report.stats.totalMessages, 14)

  // 去重检查: wc-102 + wc-103 合并为 1 条，citations 保留两条原话引用
  const reportTask = report.actionItems.find((it) => it.summary.includes('串口协议测试报告'))
  assert.ok(reportTask, '应提取自我承诺行动项')
  assert.equal(reportTask.duplicateCount, 2)
  assert.equal(reportTask.citations.length, 2)
  assert.equal(reportTask.deadline, '明天 17:00 前')
  assert.match(reportTask.provenance.citation, /^\[wc-102 \| \d{4}-\d{2}-\d{2} \d{2}:\d{2} \| 我\]$/)
  assert.equal(report.stats.deduplicatedCount, 1)

  // 决策检查: wc-104 命中，wc-105 疑问句不误入决策
  assert.equal(report.decisions.length, 1)
  assert.match(report.decisions[0].summary, /最终确定采用方案 B/)
  assert.equal(report.decisions[0].status, 'decided')
  assert.equal(report.decisions[0].provenance.msgId, 'wc-104')

  // @提及待回复检查: @李工 未回复命中高优；@王工 已回复不进入
  assert.equal(report.mentionsAwaitingReply.length, 1)
  assert.deepEqual(report.mentionsAwaitingReply[0].mentions, ['李工'])
  assert.equal(report.mentionsAwaitingReply[0].priority, 'high')
  assert.equal(report.mentionsAwaitingReply[0].deadline, '今晚 20:00 前')
  assert.equal(report.mentionsAwaitingReply[0].status, 'awaiting_reply')

  // 未决问题检查: wx-203 与 wc-105 未回答；wx-201 已回答不进入
  const qIds = report.unresolvedQuestions.map((q) => q.provenance.msgId)
  assert.ok(qIds.includes('wx-203'), '未回答的供应商开票问题应进入 unresolvedQuestions')
  assert.ok(!qIds.includes('wx-201'), '已获回复的发货时间问题不应进入 unresolvedQuestions')

  // 附件检查: PDF (含 mediaMap + extraPaths) 与在线卡片
  assert.equal(report.attachments.length, 2)
  const pdfAtt = report.attachments.find((a) => a.name === '接口规格书_v2.pdf')
  assert.ok(pdfAtt)
  assert.deepEqual(pdfAtt.mediaPaths, ['cache/spec_v2.pdf', 'cache/spec_v2_annex.xlsx'])

  // Obsidian Markdown 导出检查
  const obsidian = formatDigestActions(report, 'obsidian')
  assert.match(obsidian, /^---\n/)
  assert.match(obsidian, /type: im-digest/)
  assert.match(obsidian, /schema: im-digest-actions\/v1/)
  assert.match(obsidian, /date: 2026-05-01/)
  assert.match(obsidian, /## 行动项与承诺/)
  assert.match(obsidian, /^- \[ \] /m)
  assert.match(obsidian, /\[wc-102 \| \d{4}-\d{2}-\d{2} \d{2}:\d{2} \| 我\]/)
  assert.match(obsidian, /合并×2/)
  assert.match(obsidian, /## @提及待回复/)
  assert.match(obsidian, /## 未决问题/)
  assert.match(obsidian, /## 决策与拍板/)
  assert.match(obsidian, /## 流转附件与卡片/)
  assert.match(obsidian, /cache\/spec_v2\.pdf/)

  // JSON / JSONL / text / md 全格式验证
  const parsedJson = JSON.parse(formatDigestActions(report, 'json'))
  assert.equal(parsedJson.success, true)
  assert.equal(parsedJson.schema, 'im-digest-actions/v1')
  assert.equal(parsedJson.stats.decisions, 1)

  const jsonlLines = formatDigestActions(report, 'jsonl').split('\n').filter(Boolean)
  assert.ok(jsonlLines.length >= 6)
  assert.equal(JSON.parse(jsonlLines[0]).recordType, 'meta')

  const plainText = formatDigestActions(report, 'text')
  assert.match(plainText, /=== IM 行动项与决策摘要/)
  assert.match(plainText, /\[wc-109 \|/)

  const truncated = formatDigestActions(report, 'obsidian', { maxChars: 420 })
  assert.match(truncated, /\[truncated:/)
})

test('extractDigestActions 使用 selfNames 识别“我”对 @我的回复，避免误报待回复', () => {
  const baseTs = 1777593600
  const sec: DigestSection = {
    chat: '研发群',
    type: 'group',
    id: 'R:3001',
    source: 'wecom',
    lastTimestamp: baseTs + 300,
    messages: [
      makeMsg({
        localId: 1,
        serverId: 's1',
        createTime: baseTs + 10,
        senderUsername: 'pm',
        senderDisplay: '产品经理',
        parsedContent: '@小刘 下午评审会能参加吗？',
      }),
      makeMsg({
        localId: 2,
        serverId: 's2',
        createTime: baseTs + 60,
        isSend: 1,
        senderUsername: null,
        parsedContent: '可以，我准时参加',
      }),
    ],
  }

  const withSelf = extractDigestActions([sec], { selfNames: ['小刘'], generatedDate: '2026-05-01' })
  assert.equal(withSelf.mentionsAwaitingReply.length, 0)

  const withoutSelf = extractDigestActions([sec], { generatedDate: '2026-05-01' })
  assert.equal(withoutSelf.mentionsAwaitingReply.length, 1)
})

test('空消息列表输出整洁的 Obsidian 与纯文本提示', () => {
  const emptyReport = extractDigestActions([], { generatedDate: '2026-05-01' })
  assert.equal(emptyReport.stats.totalMessages, 0)
  const obs = formatDigestActions(emptyReport, 'obsidian')
  assert.match(obs, /open_tasks: 0/)
  assert.match(obs, /未提取到明确的行动项/)
  const txt = formatDigestActions(emptyReport, 'text')
  assert.match(txt, /未提取到明确的行动项/)
})

test('CLI wx digest --help 注册了 --tasks、--self 与 obsidian 格式', () => {
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', join(process.cwd(), 'bin', 'wx.ts'), 'digest', '--help'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr || res.stdout)
  assert.match(res.stdout, /--tasks/)
  assert.match(res.stdout, /--self/)
  assert.match(res.stdout, /obsidian/)
})
