import { chatService } from '../services/chatService.js'
import type { ChatSession } from '../types.js'
import { classifyChatType, formatTimestamp } from './format.js'
import type { ChatDataProvider } from './provider.js'

export interface ResolvedTalker {
  talker: string
  displayName: string
  type: 'group' | 'dm' | 'official'
  session?: ChatSession
}

function isRawTalkerId(input: string): boolean {
  return (
    input.startsWith('wxid_') ||
    input.includes('@chatroom') ||
    input.includes('@openim') ||
    input.startsWith('gh_') ||
    /^(S|R|M|O|T|Y|L|N):/.test(input) ||
    /^(MAIL|FILE|APP)/i.test(input)
  )
}

/**
 * 单次非交互会话解析器（利用 ChatService 会话缓存避免多次启动 Python）：
 * 1. 原始 wxid/@chatroom/@openim/gh_/企业微信 S:/R:/M:/O:/T:/Y: 直接匹配会话信息并返回
 * 2. 序号 [N] / N
 * 3. 会话 displayName / username 精确匹配 → 唯一子串匹配
 * 4. 回退通讯录精确/子串匹配（覆盖长期未发消息的联系人）
 */
export async function resolveWxTalker(
  rawInput: string,
  provider: ChatDataProvider = chatService,
): Promise<ResolvedTalker> {
  const input = String(rawInput || '').trim()
  if (!input) throw new Error('会话名称不能为空')

  const sessions = await provider.listSessions(undefined, 1000)

  if (isRawTalkerId(input)) {
    const found = sessions.find((s) => s.username === input)
    return {
      talker: input,
      displayName: found?.displayName || input,
      type: classifyChatType(input),
      session: found,
    }
  }

  const numMatch = /^\[?(\d+)\]?$/.exec(input)
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1
    if (idx < 0 || idx >= sessions.length) {
      throw new Error(`序号 ${input} 超出范围（共 ${sessions.length} 个会话），请先运行 wx ls 查看`)
    }
    const s = sessions[idx]
    return {
      talker: s.username,
      displayName: s.displayName || s.username,
      type: classifyChatType(s.username),
      session: s,
    }
  }

  const lower = input.toLowerCase()
  const exactSession = sessions.find(
    (s) => (s.displayName || '').toLowerCase() === lower || s.username.toLowerCase() === lower,
  )
  if (exactSession) {
    return {
      talker: exactSession.username,
      displayName: exactSession.displayName || exactSession.username,
      type: classifyChatType(exactSession.username),
      session: exactSession,
    }
  }

  const matchedSessions = sessions.filter(
    (s) => (s.displayName || '').toLowerCase().includes(lower) || s.username.toLowerCase().includes(lower),
  )
  if (matchedSessions.length === 1) {
    const s = matchedSessions[0]
    return {
      talker: s.username,
      displayName: s.displayName || s.username,
      type: classifyChatType(s.username),
      session: s,
    }
  }
  if (matchedSessions.length > 1) {
    const candidates = matchedSessions.slice(0, 10).map((s) => ({
      name: s.displayName || s.username,
      type: classifyChatType(s.username),
      lastTime: formatTimestamp(s.lastTimestamp || s.sortTimestamp),
      id: s.username,
    }))
    throw new Error(`"${input}" 匹配到 ${matchedSessions.length} 个会话，请指定更精确名称或使用 ID: ${JSON.stringify(candidates)}`)
  }

  // 回退通讯录搜索（覆盖有联系人但近期无活跃会话的对象）
  const contacts = await provider.listContacts(input, 50)
  if (contacts.length === 0) {
    throw new Error(`未找到 "${input}" 对应的会话或联系人，可先运行 wx ls / wx contacts 查询`)
  }
  const exactContact = contacts.find(
    (c) =>
      (c.remark || '').toLowerCase() === lower ||
      (c.displayName || '').toLowerCase() === lower ||
      (c.nickname || '').toLowerCase() === lower ||
      c.username.toLowerCase() === lower,
  )
  if (exactContact) {
    return {
      talker: exactContact.username,
      displayName: exactContact.remark || exactContact.displayName || exactContact.nickname || exactContact.username,
      type: classifyChatType(exactContact.username),
    }
  }
  if (contacts.length === 1) {
    const c = contacts[0]
    return {
      talker: c.username,
      displayName: c.remark || c.displayName || c.nickname || c.username,
      type: classifyChatType(c.username),
    }
  }
  const cands = contacts.slice(0, 10).map((c) => ({
    name: c.remark || c.displayName || c.nickname || c.username,
    type: classifyChatType(c.username),
    id: c.username,
  }))
  throw new Error(`"${input}" 在通讯录中匹配到 ${contacts.length} 个联系人，请指定更精确名称或 ID: ${JSON.stringify(cands)}`)
}
