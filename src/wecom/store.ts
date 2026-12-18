import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ChatSession, Contact, Message } from '../types.js'
import { classifyChatType, compactText } from '../wx/format.js'
import { openSqliteDb, type NodeSqliteDatabase } from './nodeSqlite.js'
import {
  cleanReadableText,
  decodeDocumentConversationMeta,
  decodeWecomMessagePayload,
  decodeWecomUserProfile,
  normalizeWecomTimestampSec,
} from './protobuf.js'

export interface WecomDatabasePaths {
  message: string
  session?: string
  user?: string
  company?: string
}

export interface WecomContactDetail extends Contact {
  id?: string
  mobile?: string
  email?: string
  position?: string
  organization?: string
  department?: string
}

export interface WecomGroupMember {
  id: string
  name: string
  groupNickname?: string
  department?: string
  position?: string
  organization?: string
  messageCount: number
}

export interface WecomOrgMember {
  id: string
  name: string
  department: string
  position?: string
  organization?: string
  email?: string
  mobile?: string
}

export interface WecomDirectoryIndex {
  selfId: string | null
  participants: Map<string, string>
  participantPriorities: Map<string, number>
  conversations: Map<string, string>
  conversationMembers: Map<string, Map<string, string>>
  unreadCounts: Map<string, number>
  contacts: WecomContactDetail[]
}

export interface WecomMessageWithSender extends Message {
  senderDisplay?: string
  mediaFileNames?: string[]
  fileIds?: string[]
  mediaHints?: string[]
  mediaSize?: number
}

export interface WecomIndexableRow {
  localId: number
  talker: string
  displayName: string
  kind: string
  sender: string
  createTime: number
  contentType: number
  mediaKind: string | null
  body: string
}

interface RawMsgRow {
  messageId: string
  serverId: string
  senderId: string
  conversationId: string
  contentType: number
  sendTime: number
  flag: number
  content: Uint8Array
  voiceText: string | null
}

function tableExists(db: NodeSqliteDatabase, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name)
  return Boolean(row?.ok)
}

function getColumns(db: NodeSqliteDatabase, table: string): Set<string> {
  if (!tableExists(db, table)) return new Set()
  const rows = db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all()
  return new Set(rows.map((r) => String(r.name || '')))
}

function toBytes(val: unknown): Uint8Array {
  if (val === null || val === undefined) return new Uint8Array(0)
  if (val instanceof Uint8Array) return val
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength)
  if (typeof val === 'string') return Buffer.from(val, 'utf8')
  return Buffer.from(String(val), 'utf8')
}

function cleanName(val: unknown): string | null {
  if (val === null || val === undefined) return null
  const s = cleanReadableText(String(val))
  if (!s || s === '-') return null
  return s.slice(0, 128)
}

function setPriority(map: Map<string, string>, prioMap: Map<string, number>, id: string, name: string | null, prio: number): void {
  const cleanId = String(id || '').trim()
  if (!cleanId || !name || cleanId === name) return
  const prev = prioMap.get(cleanId) ?? -1
  if (prio >= prev) {
    map.set(cleanId, name)
    prioMap.set(cleanId, prio)
  }
}

export function inferWecomSelfId(conversationIds: Iterable<string>, accountId?: string | null): string | null {
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  for (const cid of conversationIds) {
    if (!cid || seen.has(cid)) continue
    seen.add(cid)
    if (!cid.startsWith('S:')) continue
    const parts = cid.slice(2).split('_').filter(Boolean)
    for (const part of parts) {
      counts.set(part, (counts.get(part) || 0) + 1)
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
  if (ranked.length === 0) return accountId || null
  if (ranked.length === 1 || ranked[0][1] > ranked[1][1]) {
    return ranked[0][0]
  }
  if (accountId && counts.has(accountId)) return accountId
  return ranked[0][0]
}

function computeDirStamp(paths: WecomDatabasePaths, accountId?: string | null): string {
  const stamp = (p?: string) => {
    if (!p || !existsSync(p)) return '-'
    try {
      const st = statSync(p, { bigint: true })
      return `${st.size}:${st.mtimeNs}`
    } catch {
      return '-'
    }
  }
  return `v2|${accountId || ''}|${stamp(paths.user)}|${stamp(paths.session)}`
}

interface SerializedDirCache {
  stamp: string
  selfId: string | null
  participants: Array<[string, string]>
  participantPriorities: Array<[string, number]>
  conversations: Array<[string, string]>
  conversationMembers: Array<[string, Array<[string, string]>]>
  unreadCounts: Array<[string, number]>
  contacts: WecomContactDetail[]
}

function tryLoadDirCache(paths: WecomDatabasePaths, accountId?: string | null): WecomDirectoryIndex | null {
  try {
    const cacheFile = join(dirname(paths.message), '.dir-cache.json')
    if (!existsSync(cacheFile)) return null
    const raw = JSON.parse(readFileSync(cacheFile, 'utf8')) as SerializedDirCache
    if (!raw || raw.stamp !== computeDirStamp(paths, accountId)) return null
    return {
      selfId: raw.selfId,
      participants: new Map(raw.participants),
      participantPriorities: new Map(raw.participantPriorities),
      conversations: new Map(raw.conversations),
      conversationMembers: new Map(raw.conversationMembers.map(([k, arr]) => [k, new Map(arr)])),
      unreadCounts: new Map(raw.unreadCounts),
      contacts: raw.contacts,
    }
  } catch {
    return null
  }
}

function saveDirCache(paths: WecomDatabasePaths, accountId: string | null | undefined, dir: WecomDirectoryIndex): void {
  try {
    const cacheFile = join(dirname(paths.message), '.dir-cache.json')
    const payload: SerializedDirCache = {
      stamp: computeDirStamp(paths, accountId),
      selfId: dir.selfId,
      participants: [...dir.participants.entries()],
      participantPriorities: [...dir.participantPriorities.entries()],
      conversations: [...dir.conversations.entries()],
      conversationMembers: [...dir.conversationMembers.entries()].map(([k, m]) => [k, [...m.entries()]]),
      unreadCounts: [...dir.unreadCounts.entries()],
      contacts: dir.contacts,
    }
    writeFileSync(cacheFile, JSON.stringify(payload), 'utf8')
  } catch {
    // non-fatal disk cache write
  }
}

export function loadWecomDirectory(paths: WecomDatabasePaths, accountId?: string | null): WecomDirectoryIndex {
  const cached = tryLoadDirCache(paths, accountId)
  if (cached) return cached

  const participants = new Map<string, string>()
  const participantPriorities = new Map<string, number>()
  const conversations = new Map<string, string>()
  const conversationMembers = new Map<string, Map<string, string>>()
  const unreadCounts = new Map<string, number>()
  const contactsById = new Map<string, WecomContactDetail>()

  const convIdsForSelf: string[] = []

  // 1. user.db -> colleagues, departments, external WeChat contacts
  if (paths.user && existsSync(paths.user)) {
    const db = openSqliteDb(paths.user, true)
    try {
      const deptMap = new Map<string, { name: string; parentId: string }>()
      if (tableExists(db, 'department_tableV2')) {
        for (const r of db.prepare('SELECT CAST(id AS TEXT) AS id, name, CAST(parent_id AS TEXT) AS parentId FROM department_tableV2').all()) {
          const id = String(r.id || '').trim()
          const name = cleanName(r.name)
          if (id && name) deptMap.set(id, { name, parentId: String(r.parentId || '') })
        }
      }

      const userDepts = new Map<string, { depts: string[]; job?: string }>()
      if (tableExists(db, 'user_dept_tableV2')) {
        const rows = db
          .prepare('SELECT CAST(user_id AS TEXT) AS uid, CAST(department_id AS TEXT) AS did, job FROM user_dept_tableV2 ORDER BY is_main_job DESC, sort ASC')
          .all()
        for (const r of rows) {
          const uid = String(r.uid || '').trim()
          let did = String(r.did || '').trim()
          if (!uid) continue
          const chain: string[] = []
          const seen = new Set<string>()
          while (did && !seen.has(did) && seen.size < 20) {
            seen.add(did)
            const d = deptMap.get(did)
            if (!d) break
            if (d.parentId && d.parentId !== '0') chain.unshift(d.name)
            did = d.parentId
          }
          const entry = userDepts.get(uid) || { depts: [] }
          const pathStr = chain.join('/')
          if (pathStr && !entry.depts.includes(pathStr)) entry.depts.push(pathStr)
          const job = cleanName(r.job)
          if (job && !entry.job) entry.job = job
          userDepts.set(uid, entry)
        }
      }

      if (tableExists(db, 'user_table')) {
        const cols = getColumns(db, 'user_table')
        const realCol = cols.has('real_name') ? 'real_name' : "''"
        const engCol = cols.has('english_name') ? 'english_name' : "''"
        const extCorpCol = cols.has('external_corp_name') ? 'external_corp_name' : "''"
        const extJobCol = cols.has('external_job') ? 'external_job' : "''"
        const posCol = cols.has('position') ? 'position' : "''"
        const mobCol = cols.has('mobile') ? 'mobile' : "''"
        const emailCol = cols.has('email') ? 'email' : "''"
        const pbCol = cols.has('pb_content') ? 'pb_content' : 'NULL'

        const sql = `SELECT CAST(id AS TEXT) AS id, name, ${realCol} AS realName, ${engCol} AS engName,
          ${extCorpCol} AS extCorp, ${extJobCol} AS extJob, ${posCol} AS position,
          ${mobCol} AS mobile, ${emailCol} AS email, ${pbCol} AS pbContent FROM user_table`
        for (const r of db.prepare(sql).all()) {
          const id = String(r.id || '').trim()
          if (!id) continue
          const primaryName = cleanName(r.realName) || cleanName(r.name) || cleanName(r.engName)
          const nick = cleanName(r.name)
          const pbProfile = r.pbContent ? decodeWecomUserProfile(id, toBytes(r.pbContent)) : {}
          const deptInfo = userDepts.get(id)
          const org = cleanName(r.extCorp) || cleanName(pbProfile.organization) || undefined
          const position = cleanName(r.position) || cleanName(r.extJob) || cleanName(pbProfile.position) || deptInfo?.job || undefined
          const department = deptInfo?.depts.length ? deptInfo.depts.join('；') : cleanName(pbProfile.department) || undefined

          if (primaryName) {
            setPriority(participants, participantPriorities, id, primaryName, 100)
          }
          const display = primaryName || (org ? `${id}@${org}` : id)
          const detailParts = [org, department, position, nick && nick !== display ? nick : undefined].filter(
            (v): v is string => Boolean(v),
          )
          contactsById.set(id, {
            id,
            username: accountId && id === accountId ? id : `S:${accountId || 'me'}_${id}`,
            displayName: display,
            nickname: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
            alias: position,
            type: 'dm',
            mobile: cleanName(r.mobile) || pbProfile.mobile || undefined,
            email: cleanName(r.email) || pbProfile.email || undefined,
            position,
            organization: org,
            department,
          })
        }
      }

      if (tableExists(db, 'wechat_contactV1')) {
        for (const r of db.prepare('SELECT wxid, name FROM wechat_contactV1 WHERE name IS NOT NULL').all()) {
          const id = String(r.wxid || '').trim()
          const name = cleanName(r.name)
          if (id && name) {
            setPriority(participants, participantPriorities, id, name, 80)
          }
        }
      }
    } finally {
      db.close()
    }
  }

  // 2. session.db -> conversation_table (including M: doc/journal metadata), conversation_user_table, unread_conversation_table
  if (paths.session && existsSync(paths.session)) {
    const db = openSqliteDb(paths.session, true)
    try {
      if (tableExists(db, 'conversation_table')) {
        const cols = getColumns(db, 'conversation_table')
        const remarkExpr = cols.has('roomname_remark') ? 'roomname_remark' : "''"
        const typeContentExpr = cols.has('type_content') ? 'type_content' : 'NULL'
        const rows = db
          .prepare(`SELECT id, name, ${remarkExpr} AS remarkName, ${typeContentExpr} AS typeContent FROM conversation_table`)
          .all()
        for (const r of rows) {
          const cid = String(r.id || '').trim()
          if (!cid) continue
          convIdsForSelf.push(cid)
          const title = cleanName(r.remarkName) || cleanName(r.name)
          if (title) {
            conversations.set(cid, title)
            if (cid.startsWith('O:') || cid.startsWith('M:')) {
              setPriority(participants, participantPriorities, cid.slice(2), title, 95)
            }
          } else if (cid.startsWith('M:') && r.typeContent) {
            const docMeta = decodeDocumentConversationMeta(cid, toBytes(r.typeContent))
            if (docMeta) {
              const label = docMeta.isReport ? `[汇报] ${docMeta.title}` : `[文档] ${docMeta.title}`
              conversations.set(cid, label)
              setPriority(participants, participantPriorities, cid.slice(2), docMeta.isReport ? '汇报提醒' : '文档通知', 105)
            }
          }
        }
      }

      if (tableExists(db, 'conversation_user_table')) {
        const rows = db
          .prepare('SELECT conversation_id AS cid, CAST(user_id AS TEXT) AS uid, nick_name AS nick FROM conversation_user_table')
          .all()
        for (const r of rows) {
          const cid = String(r.cid || '').trim()
          const uid = String(r.uid || '').trim()
          const nick = cleanName(r.nick) || ''
          if (!cid || !uid) continue
          convIdsForSelf.push(cid)
          let members = conversationMembers.get(cid)
          if (!members) {
            members = new Map<string, string>()
            conversationMembers.set(cid, members)
          }
          if (!members.has(uid) || (!members.get(uid) && nick)) {
            members.set(uid, nick)
          }
          if (nick) {
            setPriority(participants, participantPriorities, uid, nick, 40)
          }
        }
      }

      if (tableExists(db, 'unread_conversation_table')) {
        for (const r of db.prepare('SELECT conversation_id AS cid, unread_count AS cnt FROM unread_conversation_table').all()) {
          const cid = String(r.cid || '').trim()
          const cnt = Number(r.cnt || 0)
          if (cid && Number.isFinite(cnt) && cnt > 0) unreadCounts.set(cid, cnt)
        }
      }
    } finally {
      db.close()
    }
  }

  // Fallback selfId inference from message.db conversation_id if session.db didn't provide enough S: IDs
  if (convIdsForSelf.filter((c) => c.startsWith('S:')).length < 3 && existsSync(paths.message)) {
    const db = openSqliteDb(paths.message, true)
    try {
      for (const r of db.prepare("SELECT DISTINCT conversation_id AS cid FROM message_table WHERE conversation_id LIKE 'S:%' LIMIT 500").all()) {
        convIdsForSelf.push(String(r.cid || ''))
      }
    } finally {
      db.close()
    }
  }

  const selfId = inferWecomSelfId(convIdsForSelf, accountId)

  const contacts: WecomContactDetail[] = []
  for (const [id, c] of contactsById.entries()) {
    if (selfId && id === selfId) continue
    contacts.push({
      ...c,
      username: selfId ? `S:${selfId}_${id}` : c.username,
    })
  }
  for (const [cid, name] of conversations.entries()) {
    if (!cid.startsWith('R:')) continue
    contacts.push({
      username: cid,
      displayName: name,
      type: 'group',
    })
  }

  const result: WecomDirectoryIndex = {
    selfId,
    participants,
    participantPriorities,
    conversations,
    conversationMembers,
    unreadCounts,
    contacts,
  }
  saveDirCache(paths, accountId, result)
  return result
}

export function resolveConversationTitle(cid: string, dir: WecomDirectoryIndex): string {
  const explicit = dir.conversations.get(cid)
  const scoped = dir.conversationMembers.get(cid)

  if (cid.startsWith('S:') || cid.startsWith('T:')) {
    const ids = cid.slice(2).split('_').filter(Boolean)
    const peers = dir.selfId ? ids.filter((id) => id !== dir.selfId) : ids
    const lookupIds = peers.length > 0 ? peers : ids
    const names = lookupIds
      .map((id) => dir.participants.get(id) || scoped?.get(id))
      .filter((n): n is string => Boolean(n))
    if (names.length > 0) return [...new Set(names)].join('、')
    if (explicit) return explicit
    return cid
  }

  if (explicit) return explicit

  if (cid.startsWith('R:') && scoped && scoped.size > 0) {
    const names: string[] = []
    for (const [uid, nick] of scoped.entries()) {
      if (dir.selfId && uid === dir.selfId) continue
      const n = dir.participants.get(uid) || nick
      if (n && !names.includes(n)) names.push(n)
      if (names.length >= 3) break
    }
    if (names.length > 0) return `群聊(${names.join('、')})`
  }

  if (cid.startsWith('M:')) return `文档通知(${cid.slice(2)})`
  if (cid.startsWith('Y:')) return `系统通知(${cid.slice(2)})`
  if (cid.startsWith('O:')) return `工作台应用(${cid.slice(2)})`
  if (cid.startsWith('L:')) return `日程/会议(${cid.slice(2)})`
  return cid
}

function rowToMessage(row: RawMsgRow, dir: WecomDirectoryIndex): WecomMessageWithSender {
  const createTime = normalizeWecomTimestampSec(row.sendTime)
  const decoded = decodeWecomMessagePayload(row.contentType, row.content, row.voiceText)
  const localIdNum = Number(row.messageId)
  const localId = Number.isSafeInteger(localIdNum) ? localIdNum : 0
  const isSelf = Boolean(dir.selfId && row.senderId && row.senderId === dir.selfId)

  const scoped = dir.conversationMembers.get(row.conversationId)
  const senderDisplay = row.senderId
    ? dir.participants.get(row.senderId) || scoped?.get(row.senderId) || row.senderId
    : undefined

  const text = decoded.text || `[消息 contentType=${row.contentType}]`
  return {
    localId,
    serverId: row.serverId || row.messageId,
    localType: row.contentType,
    createTime,
    isSend: row.senderId ? (isSelf ? 1 : 0) : null,
    senderUsername: row.senderId || null,
    senderDisplay: isSelf ? '我' : senderDisplay,
    content: text,
    rawContent: text,
    parsedContent: text,
    mediaType: decoded.mediaType,
    mediaFileName: decoded.mediaFileName,
    mediaFileNames: decoded.mediaFileNames,
    fileIds: decoded.fileIds,
    mediaHints: decoded.mediaHints,
    mediaSize: decoded.size,
    appTitle: decoded.appTitle,
    appDescription: decoded.appDescription,
    appUrl: decoded.appUrl,
  }
}

export class WecomStore {
  constructor(
    private readonly paths: WecomDatabasePaths,
    private readonly dir: WecomDirectoryIndex,
  ) {}

  static open(paths: WecomDatabasePaths, accountId?: string | null): WecomStore {
    const dir = loadWecomDirectory(paths, accountId)
    return new WecomStore(paths, dir)
  }

  getDirectory(): WecomDirectoryIndex {
    return this.dir
  }

  getMessageTableStats(): { count: number; maxMessageId: number } {
    const db = openSqliteDb(this.paths.message, true)
    try {
      const row = db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(message_id), 0) AS maxId FROM message_table')
        .get()
      return {
        count: Number(row?.cnt ?? 0),
        maxMessageId: Number(row?.maxId ?? 0),
      }
    } finally {
      db.close()
    }
  }

  listSessions(keyword?: string, limit = 500): ChatSession[] {
    const db = openSqliteDb(this.paths.message, true)
    try {
      const hasVoice = tableExists(db, 'msg_voice2text')
      const voiceJoin = hasVoice
        ? 'LEFT JOIN (SELECT CAST(message_id AS TEXT) AS mid, MAX(text) AS vtext FROM msg_voice2text GROUP BY message_id) v ON v.mid = CAST(m.server_id AS TEXT)'
        : ''
      const voiceCol = hasVoice ? 'v.vtext AS voiceText' : 'NULL AS voiceText'

      const rows = db
        .prepare(
          `SELECT CAST(m.message_id AS TEXT) AS messageId,
                  CAST(m.server_id AS TEXT) AS serverId,
                  CAST(m.sender_id AS TEXT) AS senderId,
                  m.conversation_id AS conversationId,
                  m.content_type AS contentType,
                  m.send_time AS sendTime,
                  m.flag AS flag,
                  m.content AS content,
                  ${voiceCol}
           FROM message_table m
           JOIN (
             SELECT conversation_id, MAX(message_id) AS max_mid, MAX(send_time) AS max_ts
             FROM message_table
             GROUP BY conversation_id
           ) latest ON m.message_id = latest.max_mid
           ${voiceJoin}
           ORDER BY latest.max_ts DESC, m.message_id DESC`,
        )
        .all()

      const sessions: ChatSession[] = []
      const seen = new Set<string>()
      for (const r of rows) {
        const cid = String(r.conversationId || '').trim()
        if (!cid || seen.has(cid)) continue
        seen.add(cid)
        const ts = normalizeWecomTimestampSec(Number(r.sendTime || 0))
        const decoded = decodeWecomMessagePayload(
          Number(r.contentType || 0),
          toBytes(r.content),
          r.voiceText ? String(r.voiceText) : null,
        )
        const displayName = resolveConversationTitle(cid, this.dir)
        sessions.push({
          username: cid,
          type: classifyChatType(cid) === 'group' ? 2 : 0,
          unreadCount: this.dir.unreadCounts.get(cid) ?? 0,
          summary: compactText(decoded.text || ''),
          sortTimestamp: ts,
          lastTimestamp: ts,
          displayName,
          lastMsgType: Number(r.contentType || 0),
        })
      }

      if (keyword && keyword.trim()) {
        const kw = keyword.trim().toLowerCase()
        return sessions
          .filter(
            (s) =>
              (s.displayName || '').toLowerCase().includes(kw) ||
              s.username.toLowerCase().includes(kw) ||
              (s.summary || '').toLowerCase().includes(kw),
          )
          .slice(0, limit)
      }
      return sessions.slice(0, limit)
    } finally {
      db.close()
    }
  }

  listContacts(keyword?: string, limit = 500): Contact[] {
    let items = this.dir.contacts
    if (keyword && keyword.trim()) {
      const kw = keyword.trim().toLowerCase()
      items = items.filter(
        (c) =>
          (c.displayName || '').toLowerCase().includes(kw) ||
          (c.nickname || '').toLowerCase().includes(kw) ||
          (c.remark || '').toLowerCase().includes(kw) ||
          (c.department || '').toLowerCase().includes(kw) ||
          (c.position || '').toLowerCase().includes(kw) ||
          c.username.toLowerCase().includes(kw),
      )
    }
    return items.slice(0, limit)
  }

  listConversationMembers(talker: string): WecomGroupMember[] {
    const counts = new Map<string, number>()
    const db = openSqliteDb(this.paths.message, true)
    try {
      const rows = db
        .prepare('SELECT CAST(sender_id AS TEXT) AS sid, COUNT(*) AS cnt FROM message_table WHERE conversation_id = ? GROUP BY sender_id')
        .all(talker)
      for (const r of rows) {
        const sid = String(r.sid || '').trim()
        if (sid && sid !== '0') counts.set(sid, Number(r.cnt || 0))
      }
    } finally {
      db.close()
    }

    const contactById = new Map<string, WecomContactDetail>()
    for (const c of this.dir.contacts) {
      if (c.id) contactById.set(c.id, c)
    }

    const scoped = this.dir.conversationMembers.get(talker)
    const memberIds = new Set<string>([...counts.keys()])
    if (scoped) {
      for (const uid of scoped.keys()) memberIds.add(uid)
    }

    const members: WecomGroupMember[] = []
    for (const id of memberIds) {
      const detail = contactById.get(id)
      const isSelf = this.dir.selfId && id === this.dir.selfId
      const name = isSelf
        ? `${this.dir.participants.get(id) || '我'} (我)`
        : (this.dir.participants.get(id) || scoped?.get(id) || id)
      const gNick = scoped?.get(id)
      members.push({
        id,
        name,
        groupNickname: gNick && gNick !== name ? gNick : undefined,
        department: detail?.department,
        position: detail?.position,
        organization: detail?.organization,
        messageCount: counts.get(id) || 0,
      })
    }

    members.sort((a, b) => (b.messageCount - a.messageCount) || a.name.localeCompare(b.name))
    return members
  }

  listOrganization(keyword?: string, limit = 500): WecomOrgMember[] {
    const out: WecomOrgMember[] = []
    const kw = keyword ? keyword.trim().toLowerCase() : ''

    for (const c of this.dir.contacts) {
      if (c.type !== 'dm' || !c.id) continue
      const dept = c.department || (c.organization ? `外部联系人/${c.organization}` : '未分配部门')
      if (kw) {
        const hay = `${c.displayName} ${dept} ${c.position || ''} ${c.organization || ''}`.toLowerCase()
        if (!hay.includes(kw)) continue
      }
      out.push({
        id: c.id,
        name: c.displayName,
        department: dept,
        position: c.position,
        organization: c.organization,
        email: c.email,
        mobile: c.mobile,
      })
    }
    out.sort((a, b) => a.department.localeCompare(b.department) || a.name.localeCompare(b.name))
    return out.slice(0, limit)
  }

  getMessages(talker: string, limit = 50, offset = 0): WecomMessageWithSender[] {
    const db = openSqliteDb(this.paths.message, true)
    try {
      const hasVoice = tableExists(db, 'msg_voice2text')
      const voiceJoin = hasVoice
        ? 'LEFT JOIN (SELECT CAST(message_id AS TEXT) AS mid, MAX(text) AS vtext FROM msg_voice2text GROUP BY message_id) v ON v.mid = CAST(m.server_id AS TEXT)'
        : ''
      const voiceCol = hasVoice ? 'v.vtext AS voiceText' : 'NULL AS voiceText'

      const rows = db
        .prepare(
          `SELECT CAST(m.message_id AS TEXT) AS messageId,
                  CAST(m.server_id AS TEXT) AS serverId,
                  CAST(m.sender_id AS TEXT) AS senderId,
                  m.conversation_id AS conversationId,
                  m.content_type AS contentType,
                  m.send_time AS sendTime,
                  m.flag AS flag,
                  m.content AS content,
                  ${voiceCol}
           FROM message_table m
           ${voiceJoin}
           WHERE m.conversation_id = ?
           ORDER BY m.send_time DESC, m.message_id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(talker, limit, offset)

      const parsed = rows.map((r) =>
        rowToMessage(
          {
            messageId: String(r.messageId || '0'),
            serverId: String(r.serverId || ''),
            senderId: String(r.senderId || ''),
            conversationId: String(r.conversationId || ''),
            contentType: Number(r.contentType || 0),
            sendTime: Number(r.sendTime || 0),
            flag: Number(r.flag || 0),
            content: toBytes(r.content),
            voiceText: r.voiceText ? String(r.voiceText) : null,
          },
          this.dir,
        ),
      )
      parsed.reverse()
      return parsed
    } finally {
      db.close()
    }
  }

  getMessagesInRange(talker: string, limit = 500, startSec?: number, endSec?: number): WecomMessageWithSender[] {
    const db = openSqliteDb(this.paths.message, true)
    try {
      const sample = db.prepare('SELECT MAX(send_time) AS maxTs FROM message_table').get()
      const maxTs = Math.abs(Number(sample?.maxTs || 0))
      const factor = maxTs >= 1e17 ? 1e9 : maxTs >= 1e14 ? 1e6 : maxTs >= 1e11 ? 1e3 : 1

      const where: string[] = ['m.conversation_id = ?']
      const params: unknown[] = [talker]
      if (startSec !== undefined) {
        where.push('m.send_time >= ?')
        params.push(Math.floor(startSec * factor))
      }
      if (endSec !== undefined) {
        where.push('m.send_time <= ?')
        params.push(Math.floor(endSec * factor))
      }

      const hasVoice = tableExists(db, 'msg_voice2text')
      const voiceJoin = hasVoice
        ? 'LEFT JOIN (SELECT CAST(message_id AS TEXT) AS mid, MAX(text) AS vtext FROM msg_voice2text GROUP BY message_id) v ON v.mid = CAST(m.server_id AS TEXT)'
        : ''
      const voiceCol = hasVoice ? 'v.vtext AS voiceText' : 'NULL AS voiceText'

      const rows = db
        .prepare(
          `SELECT CAST(m.message_id AS TEXT) AS messageId,
                  CAST(m.server_id AS TEXT) AS serverId,
                  CAST(m.sender_id AS TEXT) AS senderId,
                  m.conversation_id AS conversationId,
                  m.content_type AS contentType,
                  m.send_time AS sendTime,
                  m.flag AS flag,
                  m.content AS content,
                  ${voiceCol}
           FROM message_table m
           ${voiceJoin}
           WHERE ${where.join(' AND ')}
           ORDER BY m.send_time DESC, m.message_id DESC
           LIMIT ?`,
        )
        .all(...params, limit)

      const parsed = rows.map((r) =>
        rowToMessage(
          {
            messageId: String(r.messageId || '0'),
            serverId: String(r.serverId || ''),
            senderId: String(r.senderId || ''),
            conversationId: String(r.conversationId || ''),
            contentType: Number(r.contentType || 0),
            sendTime: Number(r.sendTime || 0),
            flag: Number(r.flag || 0),
            content: toBytes(r.content),
            voiceText: r.voiceText ? String(r.voiceText) : null,
          },
          this.dir,
        ),
      )
      parsed.reverse()
      return parsed
    } finally {
      db.close()
    }
  }

  private extractRowsWithWhere(whereClause: string, params: unknown[]): WecomIndexableRow[] {
    const db = openSqliteDb(this.paths.message, true)
    try {
      const hasVoice = tableExists(db, 'msg_voice2text')
      const voiceJoin = hasVoice
        ? 'LEFT JOIN (SELECT CAST(message_id AS TEXT) AS mid, MAX(text) AS vtext FROM msg_voice2text GROUP BY message_id) v ON v.mid = CAST(m.server_id AS TEXT)'
        : ''
      const voiceCol = hasVoice ? 'v.vtext AS voiceText' : 'NULL AS voiceText'

      const rows = db
        .prepare(
          `SELECT CAST(m.message_id AS TEXT) AS messageId,
                  CAST(m.sender_id AS TEXT) AS senderId,
                  m.conversation_id AS conversationId,
                  m.content_type AS contentType,
                  m.send_time AS sendTime,
                  m.content AS content,
                  ${voiceCol}
           FROM message_table m
           ${voiceJoin}
           ${whereClause}
           ORDER BY m.send_time ASC, m.message_id ASC`,
        )
        .all(...params)

      const titleCache = new Map<string, { displayName: string; kind: string }>()
      const out: WecomIndexableRow[] = []

      for (const r of rows) {
        const cid = String(r.conversationId || '').trim()
        if (!cid) continue
        let meta = titleCache.get(cid)
        if (!meta) {
          const kind = classifyChatType(cid)
          meta = { displayName: resolveConversationTitle(cid, this.dir), kind }
          titleCache.set(cid, meta)
        }
        const senderId = String(r.senderId || '').trim()
        const isSelf = Boolean(this.dir.selfId && senderId === this.dir.selfId)
        const scoped = this.dir.conversationMembers.get(cid)
        const sender = isSelf
          ? '我'
          : (senderId ? this.dir.participants.get(senderId) || scoped?.get(senderId) || senderId : '系统')
        const decoded = decodeWecomMessagePayload(
          Number(r.contentType || 0),
          toBytes(r.content),
          r.voiceText ? String(r.voiceText) : null,
        )
        const body = compactText(decoded.text || '')
        if (!body) continue
        const lid = Number(r.messageId || 0)
        out.push({
          localId: Number.isSafeInteger(lid) ? lid : 0,
          talker: cid,
          displayName: meta.displayName,
          kind: meta.kind,
          sender,
          createTime: normalizeWecomTimestampSec(Number(r.sendTime || 0)),
          contentType: Number(r.contentType || 0),
          mediaKind: decoded.mediaType || null,
          body,
        })
      }
      return out
    } finally {
      db.close()
    }
  }

  extractAllIndexableRows(): WecomIndexableRow[] {
    return this.extractRowsWithWhere('', [])
  }

  extractIndexableRowsSince(minMessageId: number): WecomIndexableRow[] {
    return this.extractRowsWithWhere('WHERE m.message_id > ?', [minMessageId])
  }
}
