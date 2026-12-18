import test from 'node:test'
import assert from 'node:assert/strict'
import type { ChatSession, Message } from '../src/types.js'
import { computeGlobalStats, computeTalkerStats, formatGlobalStats, formatTalkerStats } from '../src/wx/stats.js'

test('computeGlobalStats 正确统计分类、活跃窗口与 Top10', () => {
  const now = 1_700_000_000
  const sessions: ChatSession[] = [
    { username: '1@chatroom', type: 2, unreadCount: 0, summary: '', sortTimestamp: now - 100, lastTimestamp: now - 100, displayName: '群1' },
    { username: 'wxid_a', type: 1, unreadCount: 2, summary: '', sortTimestamp: now - 3 * 86400, lastTimestamp: now - 3 * 86400, displayName: '友A' },
    { username: 'gh_x', type: 3, unreadCount: 0, summary: '', sortTimestamp: now - 20 * 86400, lastTimestamp: now - 20 * 86400, displayName: '号X' },
  ]
  const stats = computeGlobalStats(sessions, now)
  assert.equal(stats.totalSessions, 3)
  assert.deepEqual(stats.byType, { group: 1, dm: 1, official: 1 })
  assert.equal(stats.active24h, 1)
  assert.equal(stats.active7d, 2)
  assert.equal(stats.active30d, 3)
  assert.equal(stats.topRecent[0].name, '群1')

  const md = formatGlobalStats(stats, 'md')
  assert.match(md, /## 微信全库会话统计/)
})

test('computeTalkerStats 正确统计类型分布、发言排行与日期分布', () => {
  const base = Math.floor(new Date(2026, 11, 17, 10, 0, 0).getTime() / 1000)
  const msgs: Message[] = [
    { localId: 1, serverId: '1', localType: 1, createTime: base, isSend: 1, senderUsername: null, content: 'hi', rawContent: 'hi', parsedContent: 'hi' },
    { localId: 2, serverId: '2', localType: 3, createTime: base + 60, isSend: 0, senderUsername: 'wxid_b', content: '', rawContent: '', parsedContent: '[图片]' },
    { localId: 3, serverId: '3', localType: 1, createTime: base + 86400, isSend: 0, senderUsername: 'wxid_b', content: 'ok', rawContent: 'ok', parsedContent: 'ok' },
  ]
  const stats = computeTalkerStats('测试对象', msgs)
  assert.equal(stats.totalMessages, 3)
  assert.equal(stats.byType['文本'], 2)
  assert.equal(stats.byType['图片'], 1)
  assert.equal(stats.topSenders[0].count, 2)
  assert.equal(stats.recentDays.length, 2)

  const text = formatTalkerStats(stats, 'text')
  assert.match(text, /采样消息: 3 条/)
})
