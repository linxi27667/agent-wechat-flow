import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBriefingFromMessages, formatBriefing, scoreActionSignal } from '../src/wx/briefing.js'
import type { ChatSession, Message } from '../src/types.js'

test('scoreActionSignal 识别 @提及、拍板决策、阻塞异常与待办时间节点并忽略系统噪音', () => {
  const noise = scoreActionSignal('[系统/交互事件]')
  assert.equal(noise.score, 0)

  const urgent = scoreActionSignal('@张工 请在今天 17:00 前核对电机报价，现在产线卡点阻塞了，需要拍板确认！')
  assert.ok(urgent.score >= 8)
  assert.ok(urgent.reasons.includes('@提及'))
  assert.ok(urgent.reasons.includes('决策/确认'))
  assert.ok(urgent.reasons.includes('问题/优先级'))
  assert.ok(urgent.reasons.includes('时间节点'))
})

test('buildBriefingFromMessages 与 formatBriefing 支持多源聚合、文件提取与 text/md/json 输出', () => {
  const nowSec = 1797600000
  const s1: ChatSession = {
    username: 'R:1001',
    displayName: '研发联调群',
    type: 0,
    unreadCount: 0,
    summary: '',
    sortTimestamp: nowSec,
    lastTimestamp: nowSec,
  }
  const m1: Message[] = [
    {
      localId: 1,
      talkerId: 0,
      type: 2,
      subType: 0,
      isSend: 0,
      createTime: nowSec - 120,
      source: '',
      senderName: '王工',
      parsedContent: '@李工 请确认今天完成 485 总线回归测试，目前上位机超时报错。',
      rawContent: '',
    },
    {
      localId: 2,
      talkerId: 0,
      type: 15,
      subType: 0,
      isSend: 1,
      createTime: nowSec - 60,
      source: '',
      parsedContent: '[文件: 控制板原理图V2.pdf]',
      rawContent: '',
      mediaType: '文件',
    },
  ]

  const report = buildBriefingFromMessages(
    [{ sourceLabel: '企微', session: s1, messages: m1 }],
    { sinceSec: nowSec - 3600, totalActiveSessions: 3 },
  )
  assert.equal(report.totalMessages, 2)
  assert.equal(report.highlights.length, 1)
  assert.equal(report.highlights[0].source, '企微')
  assert.equal(report.files.length, 1)
  assert.equal(report.files[0].name, '[文件: 控制板原理图V2.pdf]')

  const txt = formatBriefing(report, 'text')
  assert.match(txt, /聊天高密简报/)
  assert.match(txt, /控制板原理图V2\.pdf/)

  const md = formatBriefing(report, 'md')
  assert.match(md, /^# 聊天高密简报/m)

  const jsonParsed = JSON.parse(formatBriefing(report, 'json'))
  assert.equal(jsonParsed.highlights.length, 1)
  assert.equal(jsonParsed.files.length, 1)
})
