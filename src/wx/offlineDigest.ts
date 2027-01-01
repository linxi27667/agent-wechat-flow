import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import type { Message } from '../types.js'
import type { DigestSection } from './digest.js'
import { extractDeadline, extractMentions, type ProvenanceRef } from './digestAction.js'
import { buildTruncationHint, compactText, formatTimestamp, resolveSenderLabel } from './format.js'

export type OfflineDigestFormat = 'json' | 'md' | 'obsidian' | 'html' | 'text'

const VALID_OFFLINE_FORMATS: readonly OfflineDigestFormat[] = [
  'json',
  'md',
  'obsidian',
  'html',
  'text',
]

export function parseOfflineDigestFormat(raw: unknown): OfflineDigestFormat {
  const value = String(raw ?? 'md').trim().toLowerCase()
  if (VALID_OFFLINE_FORMATS.includes(value as OfflineDigestFormat)) {
    return value as OfflineDigestFormat
  }
  throw new Error(`--format 必须是 ${VALID_OFFLINE_FORMATS.join(' / ')}，收到: ${value}`)
}

export interface RedactionCategoryCounts {
  phone: number
  idCard: number
  secret: number
  key: number
  email: number
  bankCard: number
}

export interface RedactionSummary {
  enabled: boolean
  totalRedactions: number
  affectedMessages: number
  byCategory: RedactionCategoryCounts
}

export interface OfflineSliceMessage {
  msgId: string
  localId: number
  timestamp: number
  time: string
  sender: string
  isSend: boolean
  type: string
  content: string
}

export interface OfflineChatSlice {
  id: string
  chat: string
  source: 'wechat' | 'wecom'
  chatType: 'group' | 'dm' | 'official'
  filePath: string
  messages: OfflineSliceMessage[]
}

export type OfflineItemPriority = 'critical' | 'high' | 'medium' | 'normal'
export type OwnerClueSource = 'explicit_assign' | 'mention' | 'self_commit' | 'sender'

export interface OfflineActionItem {
  id: string
  summary: string
  source: 'wechat' | 'wecom'
  chat: string
  chatType: 'group' | 'dm' | 'official'
  owner: string
  ownerClueSource: OwnerClueSource
  mentions: string[]
  deadline?: string
  priority: OfflineItemPriority
  status: 'open' | 'pending_approval' | 'awaiting_reply'
  tags: string[]
  duplicateCount: number
  provenance: ProvenanceRef
  citations: ProvenanceRef[]
}

export interface OfflineRiskItem {
  id: string
  summary: string
  source: 'wechat' | 'wecom'
  chat: string
  chatType: 'group' | 'dm' | 'official'
  owner: string
  severity: 'critical' | 'high' | 'medium'
  status: 'open' | 'mitigated'
  matchedKeywords: string[]
  deadline?: string
  duplicateCount: number
  provenance: ProvenanceRef
  citations: ProvenanceRef[]
}

export interface OfflineDecisionItem {
  id: string
  summary: string
  source: 'wechat' | 'wecom'
  chat: string
  chatType: 'group' | 'dm' | 'official'
  owner: string
  outcome: 'approved' | 'rejected' | 'decided'
  approvalRelated: boolean
  deadline?: string
  duplicateCount: number
  provenance: ProvenanceRef
  citations: ProvenanceRef[]
}

export interface OfflineApprovalItem {
  id: string
  summary: string
  source: 'wechat' | 'wecom'
  chat: string
  owner: string
  approvalStatus: 'pending' | 'approved' | 'rejected'
  deadline?: string
  provenance: ProvenanceRef
  citations: ProvenanceRef[]
}

export interface OfflineQuestionItem {
  id: string
  summary: string
  source: 'wechat' | 'wecom'
  chat: string
  owner: string
  priority: OfflineItemPriority
  provenance: ProvenanceRef
  citations: ProvenanceRef[]
}

export interface OfflineDigestReport {
  schema: 'im-offline-digest/v1'
  title: string
  generatedDate: string
  periodStart?: string
  periodEnd?: string
  sources: Array<'wechat' | 'wecom'>
  stats: {
    filesScanned: number
    slicesLoaded: number
    totalMessages: number
    actionItems: number
    risks: number
    openRisks: number
    decisions: number
    approvals: number
    pendingApprovals: number
    unresolvedQuestions: number
    deadlines: number
    deduplicatedCount: number
  }
  redaction: RedactionSummary
  actionItems: OfflineActionItem[]
  risks: OfflineRiskItem[]
  decisions: OfflineDecisionItem[]
  approvals: OfflineApprovalItem[]
  unresolvedQuestions: OfflineQuestionItem[]
  weeklySummary: {
    byDay: Array<{ date: string; messages: number; actions: number; risks: number; decisions: number }>
    byChat: Array<{ source: 'wechat' | 'wecom'; chat: string; messages: number; actions: number; risks: number; decisions: number }>
    byOwner: Array<{ owner: string; actions: number; risks: number; decisions: number; pendingApprovals: number }>
  }
}

export interface LoadOfflineSlicesOptions {
  sinceSec?: number
  untilSec?: number
  chats?: string[]
  source?: 'wechat' | 'wecom' | 'all'
}

export interface ExtractOfflineDigestOptions {
  title?: string
  sinceSec?: number
  untilSec?: number
  selfNames?: string[]
  redact?: boolean
  replyWindowSec?: number
  questionReplyWindowSec?: number
  maxItemsPerCategory?: number
  generatedDate?: string
  filesScanned?: number
}

// ---------- Sensitive Information Redaction Filter ----------

const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi
const BEARER_KEY_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const KNOWN_API_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g
const HEX_SECRET_RE = /\b(?:passphrase|raw_key|db_key|secret_key|access_key)\s*[:=：]\s*[0-9a-fA-F]{32,128}\b/gi
const QUERY_SECRET_RE =
  /([?&])(token|access_token|refresh_token|api_key|apikey|password|passwd|pwd|secret|key|auth)=([^&#\s]+)/gi
const SECRET_PHRASE_RE =
  /((?:登录密码|初始密码|开机密码|邮箱密码|解压密码|会议密码|临时密码|密码|口令|验证码|动态码|校验码|PIN码?|password|passwd|pwd|passcode|passphrase|secret|access_token|api_key)\s*(?:是|为|[:：=])\s*)([^\s,，。;；"'`()（）[\]【】]{2,64})/gi
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const ID_CARD_RE =
  /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g
const PHONE_RE = /(?<!\d)1[3-9]\d(?:[- ]?\d{4}){2}(?!\d)/g
const BANK_CARD_RE = /(?<!\d)[3-6]\d{3}(?:[- ]?\d{4}){3}(?:[- ]?\d{1,3})?(?!\d)/g

export function redactSensitiveText(
  input: string,
  enabled = true,
): { text: string; total: number; counts: RedactionCategoryCounts } {
  const counts: RedactionCategoryCounts = {
    phone: 0,
    idCard: 0,
    secret: 0,
    key: 0,
    email: 0,
    bankCard: 0,
  }
  if (!enabled || !input) {
    return { text: String(input ?? ''), total: 0, counts }
  }

  let text = String(input)

  text = text.replace(PEM_KEY_RE, () => {
    counts.key += 1
    return '[KEY_REDACTED]'
  })
  text = text.replace(BEARER_KEY_RE, (_m, scheme: string) => {
    counts.key += 1
    return `${scheme} [KEY_REDACTED]`
  })
  text = text.replace(KNOWN_API_KEY_RE, () => {
    counts.key += 1
    return '[KEY_REDACTED]'
  })
  text = text.replace(HEX_SECRET_RE, (m) => {
    const idx = m.search(/[:=：]/)
    counts.key += 1
    return idx >= 0 ? `${m.slice(0, idx + 1)} [KEY_REDACTED]` : '[KEY_REDACTED]'
  })
  text = text.replace(QUERY_SECRET_RE, (_m, sep: string, param: string) => {
    counts.key += 1
    return `${sep}${param}=[KEY_REDACTED]`
  })
  text = text.replace(SECRET_PHRASE_RE, (_m, prefix: string, val: string) => {
    if (val.startsWith('[') && val.endsWith('_REDACTED]')) return `${prefix}${val}`
    counts.secret += 1
    return `${prefix}[SECRET_REDACTED]`
  })
  text = text.replace(EMAIL_RE, () => {
    counts.email += 1
    return '[EMAIL_REDACTED]'
  })
  // Match 18-digit ID cards BEFORE phone & bank card patterns so digits never partially collide
  text = text.replace(ID_CARD_RE, () => {
    counts.idCard += 1
    return '[ID_CARD_REDACTED]'
  })
  text = text.replace(BANK_CARD_RE, () => {
    counts.bankCard += 1
    return '[CARD_REDACTED]'
  })
  text = text.replace(PHONE_RE, () => {
    counts.phone += 1
    return '[PHONE_REDACTED]'
  })

  const total =
    counts.phone + counts.idCard + counts.secret + counts.key + counts.email + counts.bankCard
  return { text, total, counts }
}

// ---------- Deterministic Rule Patterns ----------

const NOISE_EXACT = new Set([
  '[系统/交互事件]',
  '[表情]',
  '[动画表情]',
  '[图片]',
  '[语音]',
  '[视频]',
  '[位置]',
  '[撤回了一条消息]',
])

const PURE_ACK_RE =
  /^(?:收到|好的|好哒|好滴|好嘞|好|ok|okay|roger|got it|copy|收到谢谢|谢谢|多谢|感谢|辛苦|辛苦了|明白|了解|知道了|嗯|嗯嗯|哦|哦哦|是的|对|对的|行|可以|没问题|赞|棒|1|\+1|👍|👌|🙏|👏|🤝|💪|哈哈|哈哈哈)[！!。.~～\s]*$/i

const GREETING_MENTION_ONLY_RE =
  /^(?:@[\u4e00-\u9fffA-Za-z0-9_.-]{1,24}\s*)+(?:谢谢|感谢|辛苦|辛苦了|收到|好的|ok|早安|晚安|生日快乐|恭喜|欢迎|哈哈|👍|🙏|👏)[！!。.~～\s]*$/i

const QUESTION_SIGNAL_RE =
  /(?:[？?]\s*$|(?:请问|能不能|能否|可否|是否需要|是不是|有没有|什么时候|啥时候|几点|多久|怎么(?:办|处理|解决|弄|改|走)|哪[个里位边天次]|确认一下|问一下|麻烦问下|进展如何|完成了吗|搞定了吗|到哪一步了)|\b(?:when|where|how|why|could you|can you|is it|are we|any update)\b)/i

const QUESTION_GUARD_RE =
  /(?:[？?]\s*$|吗[？?！!。.\s]*$|是否|能不能|能否|可否|是不是|行不行|好不好|可不可以)/

const RISK_KEYWORD_RULES: ReadonlyArray<{ label: string; re: RegExp; critical?: boolean }> = [
  { label: 'P0/严重故障', re: /\b(?:P0|SEV0|SEV1)\b|宕机|停线|阻断|崩[溃了]|数据丢失|线上故障/i, critical: true },
  { label: '阻塞/卡点', re: /阻塞|卡点|卡住了?|被卡|推进受阻|\b(?:blocker|blocked)\b/i, critical: true },
  { label: '报错/异常', re: /报错|异常|失败|回滚|超时|连不上|打不开|\b(?:error|exception|failed|outage|crash|rollback)\b/i },
  { label: '延期/逾期', re: /延期|逾期|超期|来不及|风险|隐患|缺料|短缺|\b(?:delay|delayed|overdue|risk|shortage)\b/i },
  { label: 'P1/紧急', re: /\bP1\b|紧急|加急|\b(?:urgent|critical)\b/i },
]

const RISK_MITIGATED_RE =
  /(?:已恢复|已解决|已修复|已经恢复|已经解决|已经修复|问题解决|故障解除|恢复正常|搞定了|闭环了|\b(?:resolved|fixed|mitigated|recovered)\b)/i

const APPROVAL_APPROVED_RE =
  /(?:审批通过|已批准|批准通过|予以批准|同意立项|同意放行|签字确认|已签字|已同意|批准执行|\b(?:approved|signed\s*off|lgtm)\b)/i

const APPROVAL_REJECTED_RE =
  /(?:审批驳回|已驳回|驳回|否决|已否决|退回修改|不予通过|暂缓审批|\b(?:rejected|denied|vetoed)\b)/i

const APPROVAL_PENDING_RE =
  /(?:待审批|请审批|提交审批|走\s*OA|OA\s*审批|流程审批|请(?:领导|老板|总监|经理)?批复|待签字|请签字|等待审批|申请批准|\b(?:pending\s+approval|need(?:s)?\s+approval|please\s+approve|sign[- ]?off\s+required)\b)/i

const DECISION_SIGNAL_RE =
  /(?:拍板|已拍板|定下来|就这么定|最终确定|最终方案|最终结论|决议|结论[:：]|已确定|确定采用|确定用|决定采用|决定用|改用|统一按|按这个方案|按此执行|正式取消|已取消|暂停执行|暂停上线|同意该方案|同意按|\b(?:decided|agreed|finalized|confirmed\s+decision)\b)/i

const SELF_COMMITMENT_RE =
  /(?:^|[，,。；;\s])(?:我|这边|咱|稍后|晚点|待会|一会儿|回头|马上|立刻|今晚|今天|明天|本周|下周)(?:先|再|去|来|会|把|给|帮|尽快|马上|稍后|立刻|今天|今晚|明天|周[一二三四五六日天])?(?:处理|跟进|核对|核实|发你|发您|发群|发过去|发出来|发一份|提交|上线|发布|修复|修改|排查|测试|回归|确认|安排|整理|更新|补齐|导出|对接|联系|看看|改一下|做一下|跑一下|同步|回复|推进|落实|报销|审批)|\b(?:i\s+will|i'll|we\s+will|we'll|will\s+(?:send|fix|check|update|follow\s+up|share|deploy|review))\b/i

const ACTION_REQUEST_RE =
  /(?:请(?:各位|大家|尽快|务必|帮忙|协助|确认|核对|核实|处理|跟进|提交|发送|更新|安排|排查|修复|测试|审批|补充|同步|查看|回传)|麻烦(?:各位|大家|帮忙|核对|确认|处理|跟进|发一下|查一下|改一下|测一下|同步|看一下|安排)|辛苦(?:各位|大家|帮忙|核对|确认|处理|跟进|安排|整理|发一下)|务必|记得|别忘了|需要(?:尽快|今天|明天|补齐|处理|跟进|核对|确认|修复|上线|排查|审批)|待办|行动项|跟进事项|落地|交付|推进|审批|报销|拉齐|对齐|\b(?:todo|action\s*item|follow[- ]?up|please\s+(?:check|confirm|send|review|fix|update|share|approve))\b)/i

const EXPLICIT_OWNER_PATTERNS: readonly RegExp[] = [
  /(?:负责人|责任人|处理人|经办人|owner|assignee)\s*[:：=]\s*([\u4e00-\u9fffA-Za-z0-9_.-]{1,20})/i,
  /(?:由|交给|交由|安排|指派|分配给)\s*([\u4e00-\u9fffA-Za-z]{2,8}?)(?:负责|跟进|处理|核对|牵头|落实|排查|提交|对接|测试)/,
  /(?:请|麻烦|辛苦)\s*([\u4e00-\u9fff]{2,4}?)(?:这边|尽快|今天|明天|协助|帮忙|负责|跟进|处理|核对|确认|排查|测试|审批|发一下|看一下)/,
]

const EXTRA_DEADLINE_PATTERNS: readonly RegExp[] = [
  /(\d{4}年\d{1,2}月\d{1,2}[日号](?:\s*(?:前|之前|截止))?)/,
  /((?:本|下)?周[一二三四五六日天末](?:下班前|中午前|上午|下午|晚上|\s*前)?)/,
  /(Q[1-4]\s*(?:末|底|前))/,
]

const OWNER_STOPWORDS = new Set([
  '大家',
  '各位',
  '团队',
  '我们',
  '这边',
  '明天',
  '今天',
  '本周',
  '下周',
  '尽快',
  '务必',
  '帮忙',
  '协助',
  '一下',
  '核对',
  '确认',
  '处理',
  '跟进',
  '排查',
])

export function extractExtendedDeadline(text: string): string | undefined {
  const s = compactText(text)
  const fullZhDate = /(\d{4}年\d{1,2}月\d{1,2}[日号](?:\s*(?:前|之前|截止))?)/.exec(s)
  if (fullZhDate && fullZhDate[1]) return fullZhDate[1].trim()
  const base = extractDeadline(text)
  if (base) return base
  for (const re of EXTRA_DEADLINE_PATTERNS) {
    const m = re.exec(s)
    if (m && m[1]) return m[1].trim()
  }
  return undefined
}

export function extractOwnerClue(
  text: string,
  sender: string,
  mentions: string[],
  isSelfCommitment: boolean,
): { owner: string; source: OwnerClueSource } {
  const s = compactText(text)
  for (const re of EXPLICIT_OWNER_PATTERNS) {
    const m = re.exec(s)
    if (m && m[1]) {
      const candidate = m[1].trim()
      if (candidate && !OWNER_STOPWORDS.has(candidate)) {
        return { owner: candidate, source: 'explicit_assign' }
      }
    }
  }
  if (mentions.length > 0 && !isSelfCommitment) {
    return { owner: mentions.join(', '), source: 'mention' }
  }
  if (isSelfCommitment) {
    return { owner: sender || '我', source: 'self_commit' }
  }
  return { owner: sender || '未知', source: 'sender' }
}

// ---------- Local Mirror Slice Parsing (Markdown / JSONL / Plain Text) ----------

function parseTimestampString(raw: string): number {
  const s = String(raw || '').trim()
  if (!s) return 0
  if (/^\d{9,11}$/.test(s)) return Number(s)
  if (/^\d{12,14}$/.test(s)) return Math.floor(Number(s) / 1000)

  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s)
  if (m) {
    const d = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      m[4] ? Number(m[4]) : 0,
      m[5] ? Number(m[5]) : 0,
      m[6] ? Number(m[6]) : 0,
    )
    if (!Number.isNaN(d.getTime())) return Math.floor(d.getTime() / 1000)
  }
  const parsed = Date.parse(s)
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000)
}

function inferMetaFromPath(filePath: string): {
  chat: string
  source: 'wechat' | 'wecom'
  chatType: 'group' | 'dm' | 'official'
} {
  const norm = filePath.replace(/\\/g, '/')
  const parts = norm.split('/').filter(Boolean)
  const lower = norm.toLowerCase()
  const source: 'wechat' | 'wecom' = /(?:^|\/)(?:wecom|wxwork|qywx|企微)(?:\/|_|-|$)/i.test(lower)
    ? 'wecom'
    : 'wechat'

  let chatType: 'group' | 'dm' | 'official' = 'group'
  if (parts.some((p) => p.toLowerCase() === 'dm' || p.toLowerCase() === 'private')) {
    chatType = 'dm'
  } else if (parts.some((p) => p.toLowerCase() === 'official' || p.toLowerCase() === 'mp')) {
    chatType = 'official'
  }

  const fileStem = basename(filePath, extname(filePath))
  // Mirror layout: <root>/<type>/<ChatName>/YYYY-MM.md -> parent folder is ChatName
  const parent = parts.length >= 2 ? parts[parts.length - 2] : ''
  const looksLikeMonthFile = /^\d{4}-\d{2}$/.test(fileStem)
  const chat =
    looksLikeMonthFile && parent && !['group', 'dm', 'official'].includes(parent.toLowerCase())
      ? parent
      : fileStem
  return { chat, source, chatType }
}

function cleanChatHeader(rawTitle: string): { chat: string; sourceHint?: 'wechat' | 'wecom' } {
  let title = compactText(rawTitle)
  let sourceHint: 'wechat' | 'wecom' | undefined
  if (/^\[企微\]\s*/.test(title)) {
    sourceHint = 'wecom'
    title = title.replace(/^\[企微\]\s*/, '')
  } else if (/^\[微信\]\s*/.test(title)) {
    sourceHint = 'wechat'
    title = title.replace(/^\[微信\]\s*/, '')
  }
  // Strip trailing " · YYYY-MM" from mirror.ts headers
  title = title.replace(/\s*[·•]\s*\d{4}-\d{2}\s*$/, '').trim()
  return { chat: title || '未命名会话', sourceHint }
}

export function parseMarkdownMirrorSlice(content: string, filePath: string): OfflineChatSlice {
  const inferred = inferMetaFromPath(filePath)
  let chat = inferred.chat
  let source = inferred.source
  let chatType = inferred.chatType
  const messages: OfflineSliceMessage[] = []

  const lines = String(content || '').split(/\r?\n/)
  let seq = 0

  // Format 1 (mirror.ts): - **2026-05-01 09:30** · **张工**: 内容
  const MIRROR_MD_LINE_RE =
    /^-\s+\*\*([^*]+)\*\*\s*[·•]\s*\*\*([^*]+)\*\*[:：]\s*(.+)$/
  // Format 2 (bracketed): - [2026-05-01 09:30] 张工: 内容  or  [2026-05-01 09:30] 张工: 内容
  const BRACKET_LINE_RE =
    /^(?:-\s+)?\[(\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?)\]\s+([^:：]{1,48})[:：]\s*(.+)$/

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('# ')) {
      const parsedHeader = cleanChatHeader(line.slice(2))
      if (parsedHeader.chat) chat = parsedHeader.chat
      if (parsedHeader.sourceHint) source = parsedHeader.sourceHint
      continue
    }
    if (/^source\s*[:：]\s*(wecom|wechat)$/i.test(line)) {
      source = line.toLowerCase().includes('wecom') ? 'wecom' : 'wechat'
      continue
    }
    if (/^(?:type|chatType)\s*[:：]\s*(group|dm|official)$/i.test(line)) {
      const m = /(group|dm|official)$/i.exec(line)
      if (m) chatType = m[1].toLowerCase() as 'group' | 'dm' | 'official'
      continue
    }

    let timeStr = ''
    let sender = ''
    let body = ''

    const m1 = MIRROR_MD_LINE_RE.exec(line)
    if (m1) {
      timeStr = m1[1].trim()
      sender = m1[2].trim()
      body = m1[3].trim()
    } else {
      const m2 = BRACKET_LINE_RE.exec(line)
      if (m2) {
        timeStr = m2[1].trim()
        sender = m2[2].trim()
        body = m2[3].trim()
      }
    }

    if (!sender || !body) continue
    seq += 1
    const ts = parseTimestampString(timeStr)
    const isSend = /^(?:我|me|self)$/i.test(sender)
    messages.push({
      msgId: `M${seq}`,
      localId: seq,
      timestamp: ts,
      time: ts > 0 ? formatTimestamp(ts) : timeStr,
      sender,
      isSend,
      type: 'text',
      content: body,
    })
  }

  return {
    id: shortStableId(`slice:${filePath}`),
    chat,
    source,
    chatType,
    filePath,
    messages,
  }
}

export function parseJsonlMirrorSlice(content: string, filePath: string): OfflineChatSlice[] {
  const inferred = inferMetaFromPath(filePath)
  const grouped = new Map<string, OfflineChatSlice>()
  const lines = String(content || '').split(/\r?\n/)
  let seq = 0

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object') continue
    const msgText = String(obj.content ?? obj.text ?? obj.parsedContent ?? '').trim()
    if (!msgText) continue

    seq += 1
    const rawChat = obj.chat ? cleanChatHeader(String(obj.chat)) : { chat: inferred.chat, sourceHint: undefined }
    const srcRaw = String(obj.source ?? rawChat.sourceHint ?? inferred.source).toLowerCase()
    const source: 'wechat' | 'wecom' = srcRaw === 'wecom' || srcRaw === 'wxwork' ? 'wecom' : 'wechat'
    const rawType = String(obj.chatType ?? inferred.chatType).toLowerCase()
    const chatType: 'group' | 'dm' | 'official' =
      rawType === 'dm' || rawType === 'official' ? rawType : 'group'
    const chat = rawChat.chat || inferred.chat

    const sliceKey = `${source}::${chatType}::${chat}`
    let slice = grouped.get(sliceKey)
    if (!slice) {
      slice = {
        id: shortStableId(`jsonl:${filePath}:${sliceKey}`),
        chat,
        source,
        chatType,
        filePath,
        messages: [],
      }
      grouped.set(sliceKey, slice)
    }

    const ts =
      typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp)
        ? (obj.timestamp > 1e12 ? Math.floor(obj.timestamp / 1000) : Math.floor(obj.timestamp))
        : (typeof obj.createTime === 'number' && Number.isFinite(obj.createTime)
            ? Math.floor(obj.createTime)
            : parseTimestampString(String(obj.time ?? '')))
    const localId = Number.isInteger(obj.localId) ? Number(obj.localId) : seq
    const serverId = obj.serverId ? String(obj.serverId).trim() : (obj.msgId ? String(obj.msgId).trim() : '')
    const sender = compactText(String(obj.sender ?? obj.senderDisplay ?? (obj.isSend ? '我' : chat))) || '未知'
    const isSend = Boolean(obj.isSend) || /^(?:我|me|self)$/i.test(sender)

    slice.messages.push({
      msgId: serverId || `L${localId}`,
      localId,
      timestamp: ts,
      time: ts > 0 ? formatTimestamp(ts) : String(obj.time ?? '?'),
      sender,
      isSend,
      type: String(obj.type ?? 'text'),
      content: msgText,
    })
  }

  return [...grouped.values()]
}

function collectCandidateFiles(inputPaths: string[]): string[] {
  const out: string[] = []
  const visited = new Set<string>()

  const walk = (targetPath: string): void => {
    const abs = resolve(targetPath)
    if (visited.has(abs)) return
    visited.add(abs)
    if (!existsSync(abs)) {
      throw new Error(`本地镜像路径不存在: ${targetPath}`)
    }
    const st = statSync(abs)
    if (st.isFile()) {
      const ext = extname(abs).toLowerCase()
      const name = basename(abs)
      if (name === 'INDEX.md' || name.startsWith('.')) return
      if (ext === '.md' || ext === '.jsonl' || ext === '.ndjson' || ext === '.txt') {
        out.push(abs)
      }
      return
    }
    if (st.isDirectory()) {
      const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      for (const ent of entries) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue
        walk(join(abs, ent.name))
      }
    }
  }

  for (const p of inputPaths) {
    walk(p)
  }
  return out
}

/**
 * 100% 离线加载本地导出的聊天镜像切片（Markdown / JSONL / TXT 文件或镜像目录），绝不触碰微信/企微客户端或数据库。
 */
export function loadOfflineMirrorSlices(
  inputPaths: string | string[],
  opts: LoadOfflineSlicesOptions = {},
): { slices: OfflineChatSlice[]; filesScanned: number } {
  const paths = Array.isArray(inputPaths) ? inputPaths : [inputPaths]
  if (paths.length === 0) {
    throw new Error('请至少指定一个本地 Markdown/JSONL 切片文件或镜像目录')
  }

  const files = collectCandidateFiles(paths)
  const chatFilters = (opts.chats || []).map((c) => c.trim().toLowerCase()).filter(Boolean)
  const sourceFilter = opts.source && opts.source !== 'all' ? opts.source : undefined

  const mergedByChat = new Map<string, OfflineChatSlice>()

  for (const file of files) {
    const raw = readFileSync(file, 'utf8')
    const ext = extname(file).toLowerCase()
    const parsedSlices =
      ext === '.jsonl' || ext === '.ndjson'
        ? parseJsonlMirrorSlice(raw, file)
        : [parseMarkdownMirrorSlice(raw, file)]

    for (const slice of parsedSlices) {
      if (sourceFilter && slice.source !== sourceFilter) continue
      if (chatFilters.length > 0) {
        const low = slice.chat.toLowerCase()
        if (!chatFilters.some((f) => low.includes(f))) continue
      }
      const filteredMsgs = slice.messages.filter((m) => {
        if (opts.sinceSec !== undefined && m.timestamp > 0 && m.timestamp < opts.sinceSec) return false
        if (opts.untilSec !== undefined && m.timestamp > 0 && m.timestamp > opts.untilSec) return false
        return true
      })
      if (filteredMsgs.length === 0) continue

      const key = `${slice.source}::${slice.chatType}::${slice.chat}`
      const existing = mergedByChat.get(key)
      if (existing) {
        existing.messages.push(...filteredMsgs)
      } else {
        mergedByChat.set(key, {
          ...slice,
          messages: [...filteredMsgs],
        })
      }
    }
  }

  // Deduplicate exact same messages across overlapping monthly/export slices
  const slices: OfflineChatSlice[] = []
  for (const slice of mergedByChat.values()) {
    const uniq = new Map<string, OfflineSliceMessage>()
    for (const m of slice.messages) {
      const k = `${m.timestamp}:${m.sender}:${compactText(m.content)}`
      if (!uniq.has(k)) uniq.set(k, m)
    }
    const ordered = [...uniq.values()].sort((a, b) => (a.timestamp - b.timestamp) || (a.localId - b.localId))
    slices.push({ ...slice, messages: ordered })
  }

  return { slices, filesScanned: files.length }
}

/**
 * 将现有 DigestSection[] 适配为 OfflineChatSlice[]（方便与现有内存管道复用，仍保持 100% 离线）。
 */
export function sectionsToOfflineSlices(sections: DigestSection[]): OfflineChatSlice[] {
  return sections.map((sec, idx) => {
    const src: 'wechat' | 'wecom' =
      sec.source === 'wecom' || sec.chat.startsWith('[企微]') || /^(?:R:|S:|T:|M:|O:|Y:)/.test(sec.id)
        ? 'wecom'
        : 'wechat'
    const chatName = cleanChatHeader(sec.chat).chat
    const messages: OfflineSliceMessage[] = sec.messages.map((m: Message) => {
      const sender = resolveSenderLabel(m, chatName)
      const content = compactText(m.parsedContent || m.content || '')
      return {
        msgId: m.serverId ? String(m.serverId).slice(0, 32) : `L${m.localId}`,
        localId: m.localId,
        timestamp: m.createTime,
        time: formatTimestamp(m.createTime),
        sender,
        isSend: Boolean(m.isSend),
        type: m.mediaType || `type:${m.localType}`,
        content,
      }
    })
    return {
      id: shortStableId(`sec:${idx}:${sec.id}`),
      chat: chatName,
      source: src,
      chatType: sec.type,
      filePath: `memory://${sec.id}`,
      messages,
    }
  })
}

// ---------- Core Deterministic Extraction & Weekly Aggregation ----------

function shortStableId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 8)
}

function clipSummary(text: string, maxLen = 220): string {
  const s = compactText(text)
  if (s.length <= maxLen) return s
  return `${s.slice(0, maxLen - 1).trimEnd()}…`
}

function normalizeDedupCore(text: string): string {
  return compactText(text)
    .replace(/^(?:@[\u4e00-\u9fffA-Za-z0-9_.-]{1,24}\s*)+/g, '')
    .replace(/^(?:再提醒一下|提醒一下|麻烦再|再麻烦|跟进一下|同步一下|确认一下|请问一下|请问)[:：，,\s]*/g, '')
    .replace(/[，,。；;\s]*(?:联系(?:方式|电话)?|电话|手机|邮箱)\s*[:：]?\s*\[[A-Z_]+_REDACTED\]/gi, '')
    .replace(/\[[A-Z_]+_REDACTED\]/g, '')
    .toLowerCase()
    .replace(/[\s`'"“”‘’.,;:!?，。；：！？()（）[\]【】<>《》\-—_~～/\\|]+/g, '')
}

function priorityRank(p: OfflineItemPriority): number {
  return p === 'critical' ? 4 : p === 'high' ? 3 : p === 'medium' ? 2 : 1
}

function severityRank(s: 'critical' | 'high' | 'medium'): number {
  return s === 'critical' ? 3 : s === 'high' ? 2 : 1
}

function dateKeyFromSec(sec: number, fallback: string): string {
  if (!Number.isFinite(sec) || sec <= 0) return fallback
  const ts = formatTimestamp(sec)
  return ts === '?' ? fallback : ts.slice(0, 10)
}

function matchesParticipant(sender: string, target: string, isSend: boolean, selfNames: string[]): boolean {
  const sLow = sender.trim().toLowerCase()
  const tLow = target.trim().toLowerCase()
  if (!tLow) return false
  if (sLow === tLow || sLow.includes(tLow) || tLow.includes(sLow)) return true
  if (isSend) {
    for (const alias of selfNames) {
      const aLow = alias.trim().toLowerCase()
      if (aLow && (aLow === tLow || aLow.includes(tLow) || tLow.includes(aLow))) return true
    }
  }
  return false
}

function isMentionReplied(
  msgs: OfflineSliceMessage[],
  idx: number,
  mentions: string[],
  sender: string,
  replyWindowSec: number,
  selfNames: string[],
): boolean {
  const baseTs = msgs[idx].timestamp
  const isAll = mentions.some((m) => /^(?:所有人|全体成员|all)$/i.test(m))
  const maxScan = Math.min(msgs.length, idx + 16)
  for (let j = idx + 1; j < maxScan; j += 1) {
    const next = msgs[j]
    if (baseTs > 0 && next.timestamp > 0 && next.timestamp - baseTs > replyWindowSec) break
    if (!next.content || NOISE_EXACT.has(next.content)) continue
    if (next.sender === sender) continue
    if (isAll) {
      if (next.content.length >= 2) return true
      continue
    }
    for (const t of mentions) {
      if (matchesParticipant(next.sender, t, next.isSend, selfNames)) return true
    }
  }
  return false
}

function isQuestionAnswered(
  msgs: OfflineSliceMessage[],
  idx: number,
  sender: string,
  windowSec: number,
): boolean {
  const baseTs = msgs[idx].timestamp
  const maxScan = Math.min(msgs.length, idx + 10)
  for (let j = idx + 1; j < maxScan; j += 1) {
    const next = msgs[j]
    if (baseTs > 0 && next.timestamp > 0 && next.timestamp - baseTs > windowSec) break
    if (!next.content || NOISE_EXACT.has(next.content)) continue
    if (next.sender === sender) continue
    if (next.content.length >= 2 && !/[？?]\s*$/.test(next.content)) return true
  }
  return false
}

function isRiskMitigatedLater(msgs: OfflineSliceMessage[], idx: number): boolean {
  const baseTs = msgs[idx].timestamp
  const maxScan = Math.min(msgs.length, idx + 20)
  for (let j = idx + 1; j < maxScan; j += 1) {
    const next = msgs[j]
    if (baseTs > 0 && next.timestamp > 0 && next.timestamp - baseTs > 48 * 3600) break
    if (RISK_MITIGATED_RE.test(next.content)) return true
  }
  return false
}

function matchRiskKeywords(text: string): { matched: string[]; critical: boolean } {
  const matched: string[] = []
  let critical = false
  for (const rule of RISK_KEYWORD_RULES) {
    if (rule.re.test(text)) {
      matched.push(rule.label)
      if (rule.critical) critical = true
    }
  }
  return { matched, critical }
}

/**
 * 纯离线确定性待办/风险/决策/审批提取与自动脱敏周报聚合器。
 */
export function extractOfflineDigest(
  slices: OfflineChatSlice[],
  opts: ExtractOfflineDigestOptions = {},
): OfflineDigestReport {
  const redactEnabled = opts.redact !== false
  const replyWindowSec = opts.replyWindowSec ?? 24 * 3600
  const questionReplyWindowSec = opts.questionReplyWindowSec ?? 6 * 3600
  const maxPerCat = opts.maxItemsPerCategory && opts.maxItemsPerCategory > 0 ? opts.maxItemsPerCategory : 120
  const selfNames = (opts.selfNames || []).map((s) => s.trim()).filter(Boolean)

  const redactionCounts: RedactionCategoryCounts = {
    phone: 0,
    idCard: 0,
    secret: 0,
    key: 0,
    email: 0,
    bankCard: 0,
  }
  let totalRedactions = 0
  let affectedMessages = 0

  const actionMap = new Map<string, OfflineActionItem>()
  const riskMap = new Map<string, OfflineRiskItem>()
  const decisionMap = new Map<string, OfflineDecisionItem>()
  const approvalMap = new Map<string, OfflineApprovalItem>()
  const questionMap = new Map<string, OfflineQuestionItem>()

  const dayStats = new Map<string, { date: string; messages: number; actions: number; risks: number; decisions: number }>()
  const chatStats = new Map<
    string,
    { source: 'wechat' | 'wecom'; chat: string; messages: number; actions: number; risks: number; decisions: number }
  >()
  const sourceSet = new Set<'wechat' | 'wecom'>()

  let totalMessages = 0
  let deduplicatedCount = 0
  let minTs = Number.POSITIVE_INFINITY
  let maxTs = 0

  const fallbackDate = opts.generatedDate || formatTimestamp(Math.floor(Date.now() / 1000)).slice(0, 10)

  const bumpDay = (dateKey: string, field: 'messages' | 'actions' | 'risks' | 'decisions'): void => {
    let row = dayStats.get(dateKey)
    if (!row) {
      row = { date: dateKey, messages: 0, actions: 0, risks: 0, decisions: 0 }
      dayStats.set(dateKey, row)
    }
    row[field] += 1
  }

  const bumpChat = (
    source: 'wechat' | 'wecom',
    chat: string,
    field: 'messages' | 'actions' | 'risks' | 'decisions',
  ): void => {
    const key = `${source}::${chat}`
    let row = chatStats.get(key)
    if (!row) {
      row = { source, chat, messages: 0, actions: 0, risks: 0, decisions: 0 }
      chatStats.set(key, row)
    }
    row[field] += 1
  }

  for (const slice of slices) {
    sourceSet.add(slice.source)
    const chatRed = redactSensitiveText(slice.chat, redactEnabled)
    const safeChat = chatRed.text
    const ordered = [...slice.messages].sort((a, b) => (a.timestamp - b.timestamp) || (a.localId - b.localId))

    // Pre-redact all messages in slice so look-ahead checks & provenance never touch raw secrets/PII
    const safeMsgs: OfflineSliceMessage[] = ordered.map((m) => {
      const cRed = redactSensitiveText(m.content, redactEnabled)
      const sRed = redactSensitiveText(m.sender, redactEnabled)
      const hitTotal = cRed.total + sRed.total
      if (hitTotal > 0) {
        totalRedactions += hitTotal
        affectedMessages += 1
        redactionCounts.phone += cRed.counts.phone + sRed.counts.phone
        redactionCounts.idCard += cRed.counts.idCard + sRed.counts.idCard
        redactionCounts.secret += cRed.counts.secret + sRed.counts.secret
        redactionCounts.key += cRed.counts.key + sRed.counts.key
        redactionCounts.email += cRed.counts.email + sRed.counts.email
        redactionCounts.bankCard += cRed.counts.bankCard + sRed.counts.bankCard
      }
      return {
        ...m,
        sender: sRed.text,
        content: compactText(cRed.text),
      }
    })

    for (let i = 0; i < safeMsgs.length; i += 1) {
      const m = safeMsgs[i]
      totalMessages += 1
      if (m.timestamp > 0) {
        if (m.timestamp < minTs) minTs = m.timestamp
        if (m.timestamp > maxTs) maxTs = m.timestamp
      }
      const dateKey = dateKeyFromSec(m.timestamp, fallbackDate)
      bumpDay(dateKey, 'messages')
      bumpChat(slice.source, safeChat, 'messages')

      const content = m.content
      if (!content || content.length < 3 || NOISE_EXACT.has(content) || m.sender === '[系统]') continue
      if (/^\[(?:文件|图片|视频|语音|链接\/卡片)(?::\s*|\s+)[^\]]+\]$/.test(content)) continue

      const mentions = extractMentions(content)
      const deadline = extractExtendedDeadline(content)
      if (PURE_ACK_RE.test(content) && !deadline && mentions.length === 0) continue

      const prov: ProvenanceRef = {
        msgId: m.msgId,
        timestamp: m.timestamp,
        time: m.time,
        sender: m.sender,
        chat: safeChat,
        source: slice.source,
        citation: `[${m.msgId} | ${m.time} | ${m.sender}]`,
      }

      const isQuestionPhrase = QUESTION_SIGNAL_RE.test(content)
      const isQuestionGuard = QUESTION_GUARD_RE.test(content)
      const isApproved = APPROVAL_APPROVED_RE.test(content) && !isQuestionGuard
      const isRejected = APPROVAL_REJECTED_RE.test(content) && !isQuestionGuard
      const isApprovalPending = APPROVAL_PENDING_RE.test(content) && !isApproved && !isRejected
      const isDecision = (DECISION_SIGNAL_RE.test(content) || isApproved || isRejected) && !isQuestionGuard
      const isSelfCommitment = SELF_COMMITMENT_RE.test(content)
      const isActionRequest = ACTION_REQUEST_RE.test(content)
      const riskHit = matchRiskKeywords(content)
      const isRisk = riskHit.matched.length > 0 && !RISK_MITIGATED_RE.test(content)

      const summary = clipSummary(content)
      const normCore = normalizeDedupCore(content)
      const dedupSuffix = normCore.length >= 4 ? normCore : m.msgId
      const ownerInfo = extractOwnerClue(content, m.sender, mentions, isSelfCommitment)

      // 1. Risks & Blockers (tracked independently so a P0 blocker with a deadline appears in risks AND actions!)
      if (isRisk) {
        const mitigated = isRiskMitigatedLater(safeMsgs, i)
        const severity: 'critical' | 'high' | 'medium' = riskHit.critical
          ? 'critical'
          : (deadline || mentions.length > 0 ? 'high' : 'medium')
        const riskKey = `risk::${slice.source}::${safeChat}::${dedupSuffix}`
        const existing = riskMap.get(riskKey)
        if (existing) {
          existing.duplicateCount += 1
          existing.citations.push(prov)
          deduplicatedCount += 1
          if (severityRank(severity) > severityRank(existing.severity)) existing.severity = severity
          if (!existing.deadline && deadline) existing.deadline = deadline
          for (const kw of riskHit.matched) {
            if (!existing.matchedKeywords.includes(kw)) existing.matchedKeywords.push(kw)
          }
        } else {
          riskMap.set(riskKey, {
            id: shortStableId(riskKey),
            summary,
            source: slice.source,
            chat: safeChat,
            chatType: slice.chatType,
            owner: ownerInfo.owner,
            severity,
            status: mitigated ? 'mitigated' : 'open',
            matchedKeywords: [...riskHit.matched],
            ...(deadline ? { deadline } : {}),
            duplicateCount: 1,
            provenance: prov,
            citations: [prov],
          })
          bumpDay(dateKey, 'risks')
          bumpChat(slice.source, safeChat, 'risks')
        }
      }

      // 2. Finalized Decisions & Completed Approvals
      if (isDecision) {
        const outcome: 'approved' | 'rejected' | 'decided' = isRejected
          ? 'rejected'
          : (isApproved ? 'approved' : 'decided')
        const approvalRelated = isApproved || isRejected
        const decKey = `decision::${slice.source}::${safeChat}::${dedupSuffix}`
        const existing = decisionMap.get(decKey)
        if (existing) {
          existing.duplicateCount += 1
          existing.citations.push(prov)
          deduplicatedCount += 1
          if (!existing.deadline && deadline) existing.deadline = deadline
        } else {
          decisionMap.set(decKey, {
            id: shortStableId(decKey),
            summary,
            source: slice.source,
            chat: safeChat,
            chatType: slice.chatType,
            owner: m.sender,
            outcome,
            approvalRelated,
            ...(deadline ? { deadline } : {}),
            duplicateCount: 1,
            provenance: prov,
            citations: [prov],
          })
          bumpDay(dateKey, 'decisions')
          bumpChat(slice.source, safeChat, 'decisions')
        }

        if (approvalRelated) {
          const appKey = `approval::${slice.source}::${safeChat}::${dedupSuffix}`
          if (!approvalMap.has(appKey)) {
            approvalMap.set(appKey, {
              id: shortStableId(appKey),
              summary,
              source: slice.source,
              chat: safeChat,
              owner: m.sender,
              approvalStatus: outcome === 'rejected' ? 'rejected' : 'approved',
              ...(deadline ? { deadline } : {}),
              provenance: prov,
              citations: [prov],
            })
          }
        }
        continue
      }

      // 3. Pending Approvals (tracked in approvals AND as actionable items)
      if (isApprovalPending) {
        const appKey = `approval::${slice.source}::${safeChat}::${dedupSuffix}`
        const existingApp = approvalMap.get(appKey)
        if (existingApp) {
          existingApp.citations.push(prov)
        } else {
          approvalMap.set(appKey, {
            id: shortStableId(appKey),
            summary,
            source: slice.source,
            chat: safeChat,
            owner: ownerInfo.owner,
            approvalStatus: 'pending',
            ...(deadline ? { deadline } : {}),
            provenance: prov,
            citations: [prov],
          })
        }
      }

      // 4. Action Items (commitments, delegated requests, pending approvals, unanswered @mentions, open risks with actionability)
      const unansweredMention =
        mentions.length > 0
        && !GREETING_MENTION_ONLY_RE.test(content)
        && !isMentionReplied(safeMsgs, i, mentions, m.sender, replyWindowSec, selfNames)

      const isActionable =
        isApprovalPending
        || isSelfCommitment
        || isActionRequest
        || unansweredMention
        || (Boolean(deadline) && !isQuestionPhrase)
        || (isRisk && !isQuestionPhrase)

      if (isActionable) {
        const tags: string[] = []
        if (isApprovalPending) tags.push('approval')
        if (isRisk) tags.push('blocker')
        if (deadline) tags.push('deadline')
        if (unansweredMention) tags.push('mention')
        if (ownerInfo.source === 'explicit_assign') tags.push('delegated')
        if (isSelfCommitment) tags.push('commitment')

        const priority: OfflineItemPriority = riskHit.critical
          ? 'critical'
          : (isRisk || isApprovalPending ? 'high' : (deadline || mentions.length > 0 ? 'medium' : 'normal'))
        const status: OfflineActionItem['status'] = isApprovalPending
          ? 'pending_approval'
          : (unansweredMention ? 'awaiting_reply' : 'open')

        const actKey = `action::${slice.source}::${safeChat}::${dedupSuffix}`
        const existing = actionMap.get(actKey)
        if (existing) {
          existing.duplicateCount += 1
          existing.citations.push(prov)
          deduplicatedCount += 1
          if (priorityRank(priority) > priorityRank(existing.priority)) existing.priority = priority
          if (!existing.deadline && deadline) existing.deadline = deadline
          for (const t of tags) {
            if (!existing.tags.includes(t)) existing.tags.push(t)
          }
          for (const mention of mentions) {
            if (!existing.mentions.includes(mention)) existing.mentions.push(mention)
          }
          if (summary.length > existing.summary.length) existing.summary = summary
        } else {
          actionMap.set(actKey, {
            id: shortStableId(actKey),
            summary,
            source: slice.source,
            chat: safeChat,
            chatType: slice.chatType,
            owner: ownerInfo.owner,
            ownerClueSource: ownerInfo.source,
            mentions,
            ...(deadline ? { deadline } : {}),
            priority,
            status,
            tags,
            duplicateCount: 1,
            provenance: prov,
            citations: [prov],
          })
          bumpDay(dateKey, 'actions')
          bumpChat(slice.source, safeChat, 'actions')
        }
        continue
      }

      // 5. Unresolved Questions
      if (isQuestionPhrase && content.length >= 5) {
        if (!isQuestionAnswered(safeMsgs, i, m.sender, questionReplyWindowSec)) {
          const qKey = `question::${slice.source}::${safeChat}::${dedupSuffix}`
          const existing = questionMap.get(qKey)
          if (existing) {
            existing.citations.push(prov)
            deduplicatedCount += 1
          } else {
            questionMap.set(qKey, {
              id: shortStableId(qKey),
              summary,
              source: slice.source,
              chat: safeChat,
              owner: m.sender,
              priority: deadline ? 'medium' : 'normal',
              provenance: prov,
              citations: [prov],
            })
          }
        }
      }
    }
  }

  const actionItems = [...actionMap.values()]
    .sort(
      (a, b) =>
        (priorityRank(b.priority) - priorityRank(a.priority)) ||
        (b.provenance.timestamp - a.provenance.timestamp) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, maxPerCat)

  const risks = [...riskMap.values()]
    .sort(
      (a, b) =>
        (a.status === b.status ? 0 : (a.status === 'open' ? -1 : 1)) ||
        (severityRank(b.severity) - severityRank(a.severity)) ||
        (b.provenance.timestamp - a.provenance.timestamp),
    )
    .slice(0, maxPerCat)

  const decisions = [...decisionMap.values()]
    .sort((a, b) => (b.provenance.timestamp - a.provenance.timestamp) || a.id.localeCompare(b.id))
    .slice(0, maxPerCat)

  const approvals = [...approvalMap.values()]
    .sort(
      (a, b) =>
        (a.approvalStatus === b.approvalStatus ? 0 : (a.approvalStatus === 'pending' ? -1 : 1)) ||
        (b.provenance.timestamp - a.provenance.timestamp),
    )
    .slice(0, maxPerCat)

  const unresolvedQuestions = [...questionMap.values()]
    .sort((a, b) => (b.provenance.timestamp - a.provenance.timestamp) || a.id.localeCompare(b.id))
    .slice(0, maxPerCat)

  // Rollup by owner
  const ownerMap = new Map<
    string,
    { owner: string; actions: number; risks: number; decisions: number; pendingApprovals: number }
  >()
  const bumpOwner = (
    rawOwner: string,
    field: 'actions' | 'risks' | 'decisions' | 'pendingApprovals',
  ): void => {
    const names = rawOwner.split(',').map((s) => s.trim()).filter(Boolean)
    for (const name of names.length > 0 ? names : ['未指定']) {
      let row = ownerMap.get(name)
      if (!row) {
        row = { owner: name, actions: 0, risks: 0, decisions: 0, pendingApprovals: 0 }
        ownerMap.set(name, row)
      }
      row[field] += 1
    }
  }
  for (const a of actionItems) bumpOwner(a.owner, 'actions')
  for (const r of risks) bumpOwner(r.owner, 'risks')
  for (const d of decisions) bumpOwner(d.owner, 'decisions')
  for (const ap of approvals) {
    if (ap.approvalStatus === 'pending') bumpOwner(ap.owner, 'pendingApprovals')
  }

  const byOwner = [...ownerMap.values()].sort(
    (a, b) =>
      (b.actions + b.risks + b.pendingApprovals) - (a.actions + a.risks + a.pendingApprovals) ||
      a.owner.localeCompare(b.owner),
  )
  const byDay = [...dayStats.values()].sort((a, b) => a.date.localeCompare(b.date))
  const byChat = [...chatStats.values()].sort(
    (a, b) => (b.actions + b.risks + b.decisions) - (a.actions + a.risks + a.decisions) || b.messages - a.messages,
  )

  const anchorSec = opts.untilSec ?? (maxTs > 0 ? maxTs : (opts.sinceSec ?? Math.floor(Date.now() / 1000)))
  const generatedDate = opts.generatedDate || dateKeyFromSec(anchorSec, fallbackDate)
  const periodStart = opts.sinceSec
    ? formatTimestamp(opts.sinceSec)
    : (Number.isFinite(minTs) && minTs > 0 ? formatTimestamp(minTs) : undefined)
  const periodEnd = opts.untilSec
    ? formatTimestamp(opts.untilSec)
    : (maxTs > 0 ? formatTimestamp(maxTs) : undefined)

  const deadlineCount =
    actionItems.filter((x) => Boolean(x.deadline)).length +
    decisions.filter((x) => Boolean(x.deadline)).length

  return {
    schema: 'im-offline-digest/v1',
    title: opts.title || `离线聊天镜像周报与行动项清单 (${generatedDate})`,
    generatedDate,
    ...(periodStart ? { periodStart } : {}),
    ...(periodEnd ? { periodEnd } : {}),
    sources: [...sourceSet].sort(),
    stats: {
      filesScanned: opts.filesScanned ?? slices.length,
      slicesLoaded: slices.length,
      totalMessages,
      actionItems: actionItems.length,
      risks: risks.length,
      openRisks: risks.filter((r) => r.status === 'open').length,
      decisions: decisions.length,
      approvals: approvals.length,
      pendingApprovals: approvals.filter((a) => a.approvalStatus === 'pending').length,
      unresolvedQuestions: unresolvedQuestions.length,
      deadlines: deadlineCount,
      deduplicatedCount,
    },
    redaction: {
      enabled: redactEnabled,
      totalRedactions,
      affectedMessages,
      byCategory: redactionCounts,
    },
    actionItems,
    risks,
    decisions,
    approvals,
    unresolvedQuestions,
    weeklySummary: {
      byDay,
      byChat,
      byOwner,
    },
  }
}

/**
 * 一步式纯离线入口：读取本地 Markdown/JSONL 切片路径并完成脱敏与周报聚合。
 */
export function runOfflineMirrorDigest(
  inputPaths: string | string[],
  opts: LoadOfflineSlicesOptions & ExtractOfflineDigestOptions = {},
): OfflineDigestReport {
  const { slices, filesScanned } = loadOfflineMirrorSlices(inputPaths, opts)
  return extractOfflineDigest(slices, { ...opts, filesScanned })
}

// ---------- Output Renderers (JSON / Markdown / Obsidian / Zero-CDN HTML / Text) ----------

function sourceZh(src: 'wechat' | 'wecom'): string {
  return src === 'wecom' ? '企微' : '微信'
}

function priorityZh(p: OfflineItemPriority): string {
  if (p === 'critical') return '[紧急] '
  if (p === 'high') return '[高优] '
  if (p === 'medium') return '[中优] '
  return ''
}

function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function applyBudget(lines: string[], maxChars: number): string {
  const full = lines.join('\n')
  if (maxChars <= 0 || full.length <= maxChars) return full
  const budget = Math.max(200, maxChars - 140)
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const add = line.length + (kept.length > 0 ? 1 : 0)
    if (used + add > budget && kept.length > 0) break
    kept.push(line)
    used += add
  }
  const body = kept.join('\n')
  return `${body}\n${buildTruncationHint(kept.length, lines.length, body.length)}`
}

export function renderOfflineDigestHtml(report: OfflineDigestReport): string {
  const windowLabel =
    report.periodStart && report.periodEnd
      ? `${report.periodStart} ~ ${report.periodEnd}`
      : report.generatedDate

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(report.title)}</title>
  <style>
    :root {
      --bg: #0c1222;
      --surface: #131c31;
      --panel: #18233e;
      --border: #27375d;
      --text: #e8effc;
      --muted: #93a6cb;
      --accent: #38bdf8;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #fb7185;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); line-height: 1.55; }
    .wrap { max-width: 1220px; margin: 0 auto; padding: 24px 20px 48px; }
    .header {
      background: linear-gradient(135deg, #16213c 0%, #0f172a 100%);
      border: 1px solid var(--border); border-radius: 14px; padding: 20px 24px; margin-bottom: 18px;
    }
    .header-top { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center; }
    h1 { margin: 0; font-size: 20px; font-weight: 700; }
    .meta { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 14px; font-size: 12.5px; color: var(--muted); font-family: var(--mono); }
    .pill {
      display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px;
      font-size: 12px; font-weight: 600; font-family: var(--mono);
      border: 1px solid var(--border); background: var(--panel); color: var(--accent);
    }
    .pill.shield { color: var(--ok); border-color: rgba(52,211,153,0.45); background: rgba(52,211,153,0.12); }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(145px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .kpi-val { font-size: 22px; font-weight: 700; margin-top: 4px; font-family: var(--mono); }
    .kpi-val.ok { color: var(--ok); }
    .kpi-val.warn { color: var(--warn); }
    .kpi-val.err { color: var(--err); }
    .toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 16px; }
    .search {
      flex: 1 1 260px; background: var(--surface); border: 1px solid var(--border); color: var(--text);
      border-radius: 10px; padding: 9px 12px; font-size: 13px;
    }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      cursor: pointer; background: var(--surface); border: 1px solid var(--border); color: var(--muted);
      border-radius: 999px; padding: 6px 12px; font-size: 12px; font-family: var(--mono);
    }
    .chip.active { background: rgba(56,189,248,0.16); color: var(--accent); border-color: var(--accent); }
    .grid { display: grid; gap: 16px; }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; overflow: hidden; }
    .panel-head {
      padding: 12px 16px; background: var(--panel); border-bottom: 1px solid var(--border);
      display: flex; justify-content: space-between; align-items: center; font-size: 13px; font-weight: 600;
    }
    .panel-body { padding: 14px 16px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid rgba(39,55,93,0.65); vertical-align: top; }
    th { font-size: 11px; text-transform: uppercase; color: var(--muted); font-family: var(--mono); }
    code { font-family: var(--mono); font-size: 11.5px; color: #dbeafe; background: #080d1a; padding: 2px 5px; border-radius: 5px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-family: var(--mono); font-weight: 600; margin-right: 4px; }
    .badge.critical, .badge.rejected, .badge.open-risk { color: var(--err); background: rgba(251,113,133,0.15); }
    .badge.high, .badge.pending, .badge.pending_approval { color: var(--warn); background: rgba(251,191,36,0.15); }
    .badge.medium, .badge.normal, .badge.open, .badge.awaiting_reply { color: var(--accent); background: rgba(56,189,248,0.15); }
    .badge.approved, .badge.decided, .badge.mitigated { color: var(--ok); background: rgba(52,211,153,0.15); }
    .empty { padding: 24px; text-align: center; color: var(--muted); font-size: 13px; }
    footer { margin-top: 24px; color: var(--muted); font-size: 12px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
    @media print {
      body { background: #fff; color: #111; }
      .header, .kpi, .panel { background: #fff; border-color: #d1d5db; color: #111; }
      .panel-head { background: #f3f4f6; }
      .toolbar { display: none; }
      code { background: #f3f4f6; color: #111; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="header">
      <div class="header-top">
        <h1>${escapeHtml(report.title)}</h1>
        <div>
          <span class="pill">Zero-CDN Offline Weekly Report</span>
          <span class="pill shield">${report.redaction.enabled ? `已自动脱敏 ${report.redaction.totalRedactions} 处敏感信息` : '未启用脱敏'}</span>
        </div>
      </div>
      <div class="meta">
        <span>Schema: ${escapeHtml(report.schema)}</span>
        <span>周期: ${escapeHtml(windowLabel)}</span>
        <span>文件: ${report.stats.filesScanned} · 会话: ${report.stats.slicesLoaded} · 消息: ${report.stats.totalMessages}</span>
        <span>去重合并: ${report.stats.deduplicatedCount}</span>
      </div>
    </header>

    <section class="kpis">
      <div class="kpi"><div class="kpi-label">待办行动项</div><div class="kpi-val">${report.stats.actionItems}</div></div>
      <div class="kpi"><div class="kpi-label">未闭环风险/阻塞</div><div class="kpi-val ${report.stats.openRisks ? 'err' : 'ok'}">${report.stats.openRisks}/${report.stats.risks}</div></div>
      <div class="kpi"><div class="kpi-label">待审批事项</div><div class="kpi-val ${report.stats.pendingApprovals ? 'warn' : 'ok'}">${report.stats.pendingApprovals}</div></div>
      <div class="kpi"><div class="kpi-label">决策与批复</div><div class="kpi-val ok">${report.stats.decisions}</div></div>
      <div class="kpi"><div class="kpi-label">含截止日事项</div><div class="kpi-val warn">${report.stats.deadlines}</div></div>
      <div class="kpi"><div class="kpi-label">脱敏拦截数</div><div class="kpi-val ok">${report.redaction.totalRedactions}</div></div>
    </section>

    <section class="toolbar">
      <input id="q" class="search" type="search" placeholder="按负责人、群聊、关键词、截止日或消息编号检索..." />
      <div class="chips" id="tabs">
        <button class="chip active" data-tab="all">全部视图</button>
        <button class="chip" data-tab="actions">待办 (${report.stats.actionItems})</button>
        <button class="chip" data-tab="risks">风险阻塞 (${report.stats.risks})</button>
        <button class="chip" data-tab="decisions">决策审批 (${report.stats.decisions + report.stats.pendingApprovals})</button>
        <button class="chip" data-tab="owners">按负责人汇总</button>
        <button class="chip" data-tab="questions">未决问题 (${report.stats.unresolvedQuestions})</button>
      </div>
    </section>

    <main id="content" class="grid"></main>

    <footer>
      <span>agent-wechat-flow · 纯离线聊天镜像聚合周报（零客户端依赖 · 零外部 CDN）</span>
      <span>脱敏明细: 手机 ${report.redaction.byCategory.phone} · 身份证 ${report.redaction.byCategory.idCard} · 口令 ${report.redaction.byCategory.secret} · 密钥 ${report.redaction.byCategory.key} · 邮箱 ${report.redaction.byCategory.email}</span>
    </footer>
  </div>

  <script id="digest-data" type="application/json">${safeJsonForScript(report)}</script>
  <script>
    (function () {
      var data = JSON.parse(document.getElementById('digest-data').textContent || '{}');
      var state = { tab: 'all', query: '' };
      var root = document.getElementById('content');
      var search = document.getElementById('q');
      var tabs = document.getElementById('tabs');

      Array.prototype.forEach.call(tabs.children, function (btn) {
        btn.addEventListener('click', function () {
          state.tab = btn.getAttribute('data-tab');
          Array.prototype.forEach.call(tabs.children, function (c) {
            c.classList.toggle('active', c.getAttribute('data-tab') === state.tab);
          });
          render();
        });
      });

      search.addEventListener('input', function () {
        state.query = String(search.value || '').trim().toLowerCase();
        render();
      });

      function hit(obj) {
        if (!state.query) return true;
        return JSON.stringify(obj).toLowerCase().indexOf(state.query) !== -1;
      }

      function el(tag, cls, txt) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (txt !== undefined && txt !== null) n.textContent = String(txt);
        return n;
      }

      function makePanel(title, right) {
        var p = el('section', 'panel');
        var h = el('div', 'panel-head');
        h.appendChild(el('span', '', title));
        h.appendChild(el('span', '', right));
        var b = el('div', 'panel-body');
        p.appendChild(h);
        p.appendChild(b);
        return { panel: p, body: b };
      }

      function makeTable(headers, rows) {
        var t = el('table');
        var th = el('thead');
        var hr = el('tr');
        headers.forEach(function (h) { hr.appendChild(el('th', '', h)); });
        th.appendChild(hr);
        t.appendChild(th);
        var tb = el('tbody');
        rows.forEach(function (r) { tb.appendChild(r); });
        t.appendChild(tb);
        return t;
      }

      function renderRisks() {
        var items = (data.risks || []).filter(hit);
        var box = makePanel('风险与阻塞清单', items.length + ' 项');
        if (!items.length) {
          box.body.appendChild(el('div', 'empty', '无匹配风险或阻塞项。'));
          return box.panel;
        }
        var rows = items.map(function (r) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'badge ' + r.severity, r.severity.toUpperCase()));
          td0.appendChild(el('span', 'badge ' + (r.status === 'open' ? 'open-risk' : 'mitigated'), r.status === 'open' ? '未闭环' : '已缓解'));
          tr.appendChild(td0);
          tr.appendChild(el('td', '', r.chat));
          tr.appendChild(el('td', '', r.owner));
          tr.appendChild(el('td', '', r.summary));
          tr.appendChild(el('td', '', (r.matchedKeywords || []).join(', ')));
          var td5 = el('td');
          td5.appendChild(el('code', '', r.provenance ? r.provenance.citation : ''));
          tr.appendChild(td5);
          return tr;
        });
        box.body.appendChild(makeTable(['级别/状态', '会话', '负责人线索', '风险摘要', '命中信号', '溯源'], rows));
        return box.panel;
      }

      function renderActions() {
        var items = (data.actionItems || []).filter(hit);
        var box = makePanel('行动项与待办清单', items.length + ' 项');
        if (!items.length) {
          box.body.appendChild(el('div', 'empty', '无匹配行动项。'));
          return box.panel;
        }
        var rows = items.map(function (a) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'badge ' + a.priority, a.priority.toUpperCase()));
          td0.appendChild(el('span', 'badge ' + a.status, a.status));
          tr.appendChild(td0);
          tr.appendChild(el('td', '', a.owner));
          tr.appendChild(el('td', '', a.deadline || '—'));
          tr.appendChild(el('td', '', '[' + (a.source === 'wecom' ? '企微' : '微信') + '/' + a.chat + '] ' + a.summary + (a.duplicateCount > 1 ? ' (合并×' + a.duplicateCount + ')' : '')));
          var td4 = el('td');
          td4.appendChild(el('code', '', a.provenance ? a.provenance.citation : ''));
          tr.appendChild(td4);
          return tr;
        });
        box.body.appendChild(makeTable(['优先级/状态', '负责人', '截止时间', '行动项内容', '溯源'], rows));
        return box.panel;
      }

      function renderDecisions() {
        var decs = (data.decisions || []).filter(hit);
        var apps = (data.approvals || []).filter(function (a) { return a.approvalStatus === 'pending' && hit(a); });
        var box = makePanel('决策与审批台账', decs.length + ' 条决策 · ' + apps.length + ' 条待审批');
        if (!decs.length && !apps.length) {
          box.body.appendChild(el('div', 'empty', '无匹配决策或审批记录。'));
          return box.panel;
        }
        var rows = [];
        apps.forEach(function (a) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'badge pending', '待审批'));
          tr.appendChild(td0);
          tr.appendChild(el('td', '', a.chat));
          tr.appendChild(el('td', '', a.owner));
          tr.appendChild(el('td', '', a.summary));
          var td4 = el('td');
          td4.appendChild(el('code', '', a.provenance ? a.provenance.citation : ''));
          tr.appendChild(td4);
          rows.push(tr);
        });
        decs.forEach(function (d) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'badge ' + d.outcome, d.outcome.toUpperCase()));
          tr.appendChild(td0);
          tr.appendChild(el('td', '', d.chat));
          tr.appendChild(el('td', '', d.owner));
          tr.appendChild(el('td', '', d.summary));
          var td4 = el('td');
          td4.appendChild(el('code', '', d.provenance ? d.provenance.citation : ''));
          tr.appendChild(td4);
          rows.push(tr);
        });
        box.body.appendChild(makeTable(['结果', '会话', '提出/批复人', '结论内容', '溯源'], rows));
        return box.panel;
      }

      function renderOwners() {
        var owners = (data.weeklySummary && data.weeklySummary.byOwner || []).filter(hit);
        var box = makePanel('按负责人负荷汇总', owners.length + ' 位');
        if (!owners.length) {
          box.body.appendChild(el('div', 'empty', '无匹配负责人统计。'));
          return box.panel;
        }
        var rows = owners.map(function (o) {
          var tr = el('tr');
          tr.appendChild(el('td', '', o.owner));
          tr.appendChild(el('td', '', String(o.actions)));
          tr.appendChild(el('td', '', String(o.risks)));
          tr.appendChild(el('td', '', String(o.pendingApprovals)));
          tr.appendChild(el('td', '', String(o.decisions)));
          return tr;
        });
        box.body.appendChild(makeTable(['负责人线索', '待办数', '关联风险', '待审批', '参与决策'], rows));
        return box.panel;
      }

      function renderQuestions() {
        var qs = (data.unresolvedQuestions || []).filter(hit);
        var box = makePanel('未决问题', qs.length + ' 项');
        if (!qs.length) {
          box.body.appendChild(el('div', 'empty', '无匹配未决问题。'));
          return box.panel;
        }
        var rows = qs.map(function (q) {
          var tr = el('tr');
          tr.appendChild(el('td', '', q.chat));
          tr.appendChild(el('td', '', q.owner));
          tr.appendChild(el('td', '', q.summary));
          var td3 = el('td');
          td3.appendChild(el('code', '', q.provenance ? q.provenance.citation : ''));
          tr.appendChild(td3);
          return tr;
        });
        box.body.appendChild(makeTable(['会话', '提问人', '问题内容', '溯源'], rows));
        return box.panel;
      }

      function render() {
        root.textContent = '';
        var list = [];
        if (state.tab === 'all' || state.tab === 'risks') list.push(renderRisks());
        if (state.tab === 'all' || state.tab === 'actions') list.push(renderActions());
        if (state.tab === 'all' || state.tab === 'decisions') list.push(renderDecisions());
        if (state.tab === 'all' || state.tab === 'owners') list.push(renderOwners());
        if (state.tab === 'all' || state.tab === 'questions') list.push(renderQuestions());
        list.filter(Boolean).forEach(function (n) { root.appendChild(n); });
      }

      render();
    })();
  </script>
</body>
</html>
`
}

export function formatOfflineDigest(
  report: OfflineDigestReport,
  format: OfflineDigestFormat,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 0

  if (format === 'json') {
    return JSON.stringify({ success: true, ...report }, null, 2)
  }

  if (format === 'html') {
    return renderOfflineDigestHtml(report)
  }

  const windowStr =
    report.periodStart && report.periodEnd
      ? `${report.periodStart} ~ ${report.periodEnd}`
      : report.generatedDate

  if (format === 'md' || format === 'obsidian') {
    const lines: string[] = []
    if (format === 'obsidian') {
      lines.push('---')
      lines.push(`title: ${JSON.stringify(report.title)}`)
      lines.push(`date: ${report.generatedDate}`)
      lines.push('type: im-offline-digest')
      lines.push(`schema: ${report.schema}`)
      lines.push(`redactions: ${report.redaction.totalRedactions}`)
      lines.push(`action_items: ${report.stats.actionItems}`)
      lines.push(`open_risks: ${report.stats.openRisks}`)
      lines.push(`decisions: ${report.stats.decisions}`)
      lines.push(`pending_approvals: ${report.stats.pendingApprovals}`)
      lines.push('tags:')
      lines.push('  - im-offline-digest')
      lines.push('  - weekly-report')
      lines.push('---')
      lines.push('')
    }

    lines.push(`# ${report.title}`)
    lines.push('')
    lines.push(
      `> 周期: \`${windowStr}\` | 扫描 **${report.stats.filesScanned}** 份本地切片 / **${report.stats.slicesLoaded}** 个会话 / **${report.stats.totalMessages}** 条消息 | ` +
        `待办 **${report.stats.actionItems}** · 风险/阻塞 **${report.stats.openRisks}/${report.stats.risks}** · ` +
        `决策 **${report.stats.decisions}** · 待审批 **${report.stats.pendingApprovals}** · 去重 **${report.stats.deduplicatedCount}**`,
    )
    lines.push(
      `> 脱敏护盾: ${report.redaction.enabled ? `已自动拦截 **${report.redaction.totalRedactions}** 处敏感信息（手机 ${report.redaction.byCategory.phone} / 身份证 ${report.redaction.byCategory.idCard} / 口令 ${report.redaction.byCategory.secret} / 密钥 ${report.redaction.byCategory.key} / 邮箱 ${report.redaction.byCategory.email}）` : '已关闭'}`,
    )

    if (report.risks.length > 0) {
      lines.push('')
      lines.push(`## 风险与阻塞清单 (${report.risks.length})`)
      lines.push('')
      lines.push('| 级别 | 状态 | 会话 | 负责人线索 | 风险摘要 | 信号 | 溯源 |')
      lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |')
      for (const r of report.risks) {
        const safeSum = r.summary.replace(/\|/g, '\\|')
        lines.push(
          `| ${r.severity.toUpperCase()} | ${r.status === 'open' ? '未闭环' : '已缓解'} | ${r.chat} | ${r.owner} | ${safeSum} | ${r.matchedKeywords.join('/')} | \`${r.provenance.citation}\` |`,
        )
      }
    }

    if (report.actionItems.length > 0) {
      lines.push('')
      lines.push(`## 行动项与待办清单 (${report.actionItems.length})`)
      lines.push('')
      for (const item of report.actionItems) {
        const meta: string[] = [`负责人: ${item.owner}`]
        if (item.deadline) meta.push(`截止: ${item.deadline}`)
        if (item.status === 'pending_approval') meta.push('状态: 待审批')
        const dup = item.duplicateCount > 1 ? ` (合并×${item.duplicateCount})` : ''
        lines.push(
          `- [ ] ${priorityZh(item.priority)}[${sourceZh(item.source)}/${item.chat}] ${item.summary} (${meta.join(' | ')}) \`${item.provenance.citation}\`${dup}`,
        )
      }
    }

    if (report.decisions.length > 0 || report.approvals.length > 0) {
      lines.push('')
      lines.push(`## 决策与审批台账 (${report.decisions.length} 决策 / ${report.stats.pendingApprovals} 待审批)`)
      lines.push('')
      for (const ap of report.approvals.filter((a) => a.approvalStatus === 'pending')) {
        lines.push(
          `- [ ] [待审批] [${sourceZh(ap.source)}/${ap.chat}] ${ap.summary} (关联: ${ap.owner}${ap.deadline ? ` | 截止: ${ap.deadline}` : ''}) \`${ap.provenance.citation}\``,
        )
      }
      for (const d of report.decisions) {
        lines.push(
          `- [${d.outcome.toUpperCase()}] [${sourceZh(d.source)}/${d.chat}] ${d.summary} (确认人: ${d.owner}) \`${d.provenance.citation}\``,
        )
      }
    }

    if (report.unresolvedQuestions.length > 0) {
      lines.push('')
      lines.push(`## 未决问题 (${report.unresolvedQuestions.length})`)
      lines.push('')
      for (const q of report.unresolvedQuestions) {
        lines.push(`- [ ] [${sourceZh(q.source)}/${q.chat}] ${q.summary} (提问: ${q.owner}) \`${q.provenance.citation}\``)
      }
    }

    if (report.weeklySummary.byOwner.length > 0) {
      lines.push('')
      lines.push('## 按负责人负荷汇总')
      lines.push('')
      lines.push('| 负责人线索 | 待办 | 风险 | 待审批 | 决策 |')
      lines.push('| :--- | ---: | ---: | ---: | ---: |')
      for (const row of report.weeklySummary.byOwner) {
        lines.push(`| ${row.owner} | ${row.actions} | ${row.risks} | ${row.pendingApprovals} | ${row.decisions} |`)
      }
    }

    return applyBudget(lines, maxChars)
  }

  // Plain text
  const lines: string[] = [
    `=== ${report.title} (${windowStr}) ===`,
    `统计: 切片=${report.stats.filesScanned} | 会话=${report.stats.slicesLoaded} | 消息=${report.stats.totalMessages} | 待办=${report.stats.actionItems} | 风险=${report.stats.openRisks}/${report.stats.risks} | 决策=${report.stats.decisions} | 待审批=${report.stats.pendingApprovals} | 脱敏=${report.redaction.totalRedactions}`,
  ]
  if (report.risks.length > 0) {
    lines.push('', `--- 风险与阻塞 (${report.risks.length}) ---`)
    report.risks.forEach((r, idx) => {
      lines.push(
        `  ${idx + 1}. [${r.severity.toUpperCase()}/${r.status}] [${sourceZh(r.source)}:${r.chat}] ${r.summary} (负责人=${r.owner}) ${r.provenance.citation}`,
      )
    })
  }
  if (report.actionItems.length > 0) {
    lines.push('', `--- 行动项与待办 (${report.actionItems.length}) ---`)
    report.actionItems.forEach((a, idx) => {
      lines.push(
        `  ${idx + 1}. ${priorityZh(a.priority)}[${sourceZh(a.source)}:${a.chat}] ${a.summary} (负责人=${a.owner}${a.deadline ? `, 截止=${a.deadline}` : ''}) ${a.provenance.citation}`,
      )
    })
  }
  if (report.decisions.length > 0) {
    lines.push('', `--- 决策与批复 (${report.decisions.length}) ---`)
    report.decisions.forEach((d, idx) => {
      lines.push(
        `  ${idx + 1}. [${d.outcome.toUpperCase()}] [${sourceZh(d.source)}:${d.chat}] ${d.summary} (${d.owner}) ${d.provenance.citation}`,
      )
    })
  }
  return applyBudget(lines, maxChars)
}
