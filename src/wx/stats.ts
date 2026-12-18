import type { ChatSession, Message } from '../types.js'
import { classifyChatType, compactText, formatTimestamp, resolveSenderLabel, type WxFormat } from './format.js'

export interface GlobalStats {
  totalSessions: number
  byType: { group: number; dm: number; official: number }
  active24h: number
  active7d: number
  active30d: number
  topRecent: Array<{ name: string; type: 'group' | 'dm' | 'official'; time: string; unreadCount: number }>
}

export interface TalkerStats {
  talker: string
  totalMessages: number
  firstTime: string
  lastTime: string
  spanDays: number
  avgPerDay: number
  byType: Record<string, number>
  topSenders: Array<{ sender: string; count: number }>
  recentDays: Array<{ date: string; count: number }>
}

export function computeGlobalStats(
  sessions: ChatSession[],
  nowSec = Math.floor(Date.now() / 1000),
): GlobalStats {
  const byType = { group: 0, dm: 0, official: 0 }
  let active24h = 0
  let active7d = 0
  let active30d = 0

  for (const s of sessions) {
    const t = classifyChatType(s.username)
    byType[t] += 1
    const ts = s.lastTimestamp || s.sortTimestamp || 0
    if (ts >= nowSec - 86400) active24h += 1
    if (ts >= nowSec - 7 * 86400) active7d += 1
    if (ts >= nowSec - 30 * 86400) active30d += 1
  }

  const topRecent = [...sessions]
    .sort((a, b) => (b.lastTimestamp || b.sortTimestamp || 0) - (a.lastTimestamp || a.sortTimestamp || 0))
    .slice(0, 10)
    .map((s) => ({
      name: compactText(s.displayName || '') || s.username,
      type: classifyChatType(s.username),
      time: formatTimestamp(s.lastTimestamp || s.sortTimestamp || 0),
      unreadCount: s.unreadCount || 0,
    }))

  return {
    totalSessions: sessions.length,
    byType,
    active24h,
    active7d,
    active30d,
    topRecent,
  }
}

function messageCategory(m: Message): string {
  if (m.mediaType) return m.mediaType
  switch (m.localType) {
    case 0:
    case 1:
    case 2:
      return '文本'
    case 3:
    case 14:
    case 29:
      return '图片'
    case 4:
      return '多图/复合消息'
    case 13:
      return '链接/卡片'
    case 15:
    case 20:
      return '文件'
    case 16:
    case 34:
      return '语音'
    case 23:
    case 43:
      return '视频'
    case 42:
      return '名片'
    case 47:
      return '表情'
    case 48:
      return '位置'
    case 49:
      return '链接/引用/文件'
    case 123:
      return '引用回复'
    case 1001:
    case 1002:
    case 1006:
    case 1011:
    case 1022:
    case 1052:
    case 1073:
    case 2063:
      return '系统/事件'
    case 10000:
      return '系统消息'
    default:
      return `其他(${m.localType})`
  }
}

function localDateKey(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return 'unknown'
  const d = new Date(sec * 1000)
  if (Number.isNaN(d.getTime())) return 'unknown'
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function computeTalkerStats(talkerLabel: string, messages: Message[]): TalkerStats {
  if (messages.length === 0) {
    return {
      talker: talkerLabel,
      totalMessages: 0,
      firstTime: '-',
      lastTime: '-',
      spanDays: 0,
      avgPerDay: 0,
      byType: {},
      topSenders: [],
      recentDays: [],
    }
  }

  const sorted = [...messages].sort((a, b) => (a.createTime - b.createTime) || (a.localId - b.localId))
  const firstTs = sorted[0].createTime
  const lastTs = sorted[sorted.length - 1].createTime
  const spanDays = Math.max(1, Math.ceil((lastTs - firstTs) / 86400) || 1)
  const avgPerDay = Number((sorted.length / spanDays).toFixed(1))

  const byType: Record<string, number> = {}
  const senderCounts = new Map<string, number>()
  const dayCounts = new Map<string, number>()

  for (const m of sorted) {
    const cat = messageCategory(m)
    byType[cat] = (byType[cat] || 0) + 1
    const sender = resolveSenderLabel(m, talkerLabel)
    senderCounts.set(sender, (senderCounts.get(sender) || 0) + 1)
    const dk = localDateKey(m.createTime)
    dayCounts.set(dk, (dayCounts.get(dk) || 0) + 1)
  }

  const topSenders = [...senderCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([sender, count]) => ({ sender, count }))

  const recentDays = [...dayCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-7)
    .map(([date, count]) => ({ date, count }))

  return {
    talker: talkerLabel,
    totalMessages: sorted.length,
    firstTime: formatTimestamp(firstTs),
    lastTime: formatTimestamp(lastTs),
    spanDays,
    avgPerDay,
    byType,
    topSenders,
    recentDays,
  }
}

export function formatGlobalStats(stats: GlobalStats, format: WxFormat): string {
  if (format === 'json' || format === 'jsonl') {
    return JSON.stringify({ success: true, ...stats }, null, format === 'json' ? 2 : undefined)
  }
  const topLines = stats.topRecent.map((s, idx) =>
    format === 'md'
      ? `| ${idx + 1} | ${s.type} | ${s.name.replace(/\|/g, '\\|')} | ${s.time} |`
      : `  ${String(idx + 1).padStart(2)}. [${s.type}] ${s.name} (${s.time})`,
  )
  if (format === 'md') {
    return [
      '## 微信全库会话统计',
      '',
      `- 总会话: **${stats.totalSessions}**（群聊 ${stats.byType.group} / 单聊 ${stats.byType.dm} / 公众号 ${stats.byType.official}）`,
      `- 活跃度: 近 24h **${stats.active24h}** 个 · 近 7d **${stats.active7d}** 个 · 近 30d **${stats.active30d}** 个`,
      '',
      '### 最近活跃 Top 10',
      '',
      '| # | 类型 | 会话 | 最近时间 |',
      '| :--- | :--- | :--- | :--- |',
      ...topLines,
    ].join('\n')
  }
  return [
    `总会话: ${stats.totalSessions} (群聊=${stats.byType.group}, 单聊=${stats.byType.dm}, 公众号=${stats.byType.official})`,
    `活跃度: 24h=${stats.active24h}, 7d=${stats.active7d}, 30d=${stats.active30d}`,
    '最近活跃 Top 10:',
    ...topLines,
  ].join('\n')
}

export function formatTalkerStats(stats: TalkerStats, format: WxFormat): string {
  if (format === 'json' || format === 'jsonl') {
    return JSON.stringify({ success: true, ...stats }, null, format === 'json' ? 2 : undefined)
  }
  const typeEntries = Object.entries(stats.byType).sort((a, b) => b[1] - a[1])
  const typeText = typeEntries.map(([k, v]) => `${k}:${v}`).join(' · ') || '-'
  const senderText = stats.topSenders.map((s) => `${s.sender}(${s.count})`).join(' · ') || '-'
  const dayText = stats.recentDays.map((d) => `${d.date}:${d.count}`).join(' · ') || '-'

  if (format === 'md') {
    return [
      `## 会话统计：${stats.talker}`,
      '',
      `- 采样消息: **${stats.totalMessages}** 条（${stats.firstTime} ~ ${stats.lastTime}，跨度 ${stats.spanDays} 天，日均 ${stats.avgPerDay} 条）`,
      `- 消息类型: ${typeText}`,
      `- 发言分布: ${senderText}`,
      `- 近 7 个有消息日: ${dayText}`,
    ].join('\n')
  }
  return [
    `会话统计: ${stats.talker}`,
    `  采样消息: ${stats.totalMessages} 条 (${stats.firstTime} ~ ${stats.lastTime}, 跨度 ${stats.spanDays} 天, 日均 ${stats.avgPerDay} 条/天)`,
    `  消息类型: ${typeText}`,
    `  发言分布: ${senderText}`,
    `  近期日分布: ${dayText}`,
  ].join('\n')
}
