import { createHash } from 'node:crypto'
import type { Message } from '../types.js'
import type { DigestSection } from './digest.js'
import {
  buildTruncationHint,
  compactText,
  extractMessageContent,
  formatTimestamp,
  resolveSenderLabel,
  type WxFormat,
} from './format.js'

export type DigestFormat = WxFormat | 'obsidian'

const VALID_DIGEST_FORMATS: readonly DigestFormat[] = ['text', 'md', 'json', 'jsonl', 'obsidian']

export function parseDigestFormat(raw: unknown): DigestFormat {
  const value = String(raw ?? 'text').trim().toLowerCase()
  if (VALID_DIGEST_FORMATS.includes(value as DigestFormat)) {
    return value as DigestFormat
  }
  throw new Error(`--format 必须是 ${VALID_DIGEST_FORMATS.join(' / ')}，收到: ${value}`)
}

export type DigestActionCategory = 'action' | 'decision' | 'mention' | 'question'
export type DigestActionPriority = 'high' | 'medium' | 'normal'

export interface ProvenanceRef {
  msgId: string
  timestamp: number
  time: string
  sender: string
  chat: string
  source: 'wechat' | 'wecom'
  citation: string
}

export interface ExtractedActionItem {
  id: string
  category: DigestActionCategory
  summary: string
  source: 'wechat' | 'wecom'
  chat: string
  chatType: 'group' | 'dm' | 'official'
  owner?: string
  mentions: string[]
  deadline?: string
  priority: DigestActionPriority
  status: 'open' | 'awaiting_reply' | 'decided'
  duplicateCount: number
  provenance: ProvenanceRef
  citations: ProvenanceRef[]
}

export interface ExtractedAttachment {
  id: string
  name: string
  kind: string
  mediaPaths: string[]
  source: 'wechat' | 'wecom'
  chat: string
  duplicateCount: number
  provenance: ProvenanceRef
  citations: ProvenanceRef[]
}

export interface DigestActionStats {
  sessionCount: number
  totalMessages: number
  actionItems: number
  decisions: number
  mentionsAwaitingReply: number
  unresolvedQuestions: number
  deadlines: number
  attachments: number
  deduplicatedCount: number
}

export interface DigestActionReport {
  schema: 'im-digest-actions/v1'
  since?: string
  until?: string
  generatedDate: string
  sources: Array<'wechat' | 'wecom'>
  stats: DigestActionStats
  actionItems: ExtractedActionItem[]
  decisions: ExtractedActionItem[]
  mentionsAwaitingReply: ExtractedActionItem[]
  unresolvedQuestions: ExtractedActionItem[]
  attachments: ExtractedAttachment[]
}

export interface ExtractDigestActionsOptions {
  sinceSec?: number
  untilSec?: number
  selfNames?: string[]
  replyWindowSec?: number
  questionReplyWindowSec?: number
  maxItemsPerCategory?: number
  generatedDate?: string
}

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
  /^(?:收到|好的|好哒|好滴|好嘞|好|ok|okay|roger|got it|copy|收到谢谢|谢谢|多谢|感谢|辛苦|辛苦了|明白|了解|知道了|嗯|嗯嗯|哦|哦哦|是的|对|对的|行|可以|没问题|同意|赞|棒|1|\+1|👍|👌|🙏|👏|🤝|💪|哈哈|哈哈哈)[！!。.~～\s]*$/i

const GREETING_MENTION_ONLY_RE =
  /^(?:@[\u4e00-\u9fffA-Za-z0-9_.-]{1,24}\s*)+(?:谢谢|感谢|辛苦|辛苦了|收到|好的|ok|早安|晚安|生日快乐|恭喜|欢迎|哈哈|👍|🙏|👏)[！!。.~～\s]*$/i

const MENTION_EMAIL_OR_ID_SUFFIX_RE =
  /^(?:chatroom|openim|qq\.com|163\.com|126\.com|gmail\.com|outlook\.com|hotmail\.com|icloud\.com|foxmail\.com|sina\.com|aliyun\.com|example\.com)$/i

const QUESTION_SIGNAL_RE =
  /(?:[？?]\s*$|(?:请问|能不能|能否|可否|是否需要|是不是|有没有|什么时候|啥时候|几点|多久|怎么(?:办|处理|解决|弄|改|走)|哪[个里位边天次]|确认一下|问一下|麻烦问下|进展如何|完成了吗|搞定了吗|到哪一步了)|\b(?:when|where|how|why|could you|can you|is it|are we|any update)\b)/i

const QUESTION_GUARD_RE =
  /(?:[？?]\s*$|吗[？?！!。.\s]*$|是否|能不能|能否|可否|是不是|行不行|好不好|可不可以)/

const DECISION_SIGNAL_RE =
  /(?:拍板|已拍板|定下来|就这么定|最终确定|最终方案|最终结论|决议|结论[:：]|已确定|确定采用|确定用|决定采用|决定用|改用|统一按|按这个方案|按此执行|已批准|批准通过|审批通过|已通过|予以通过|驳回|否决|已否决|正式取消|已取消|暂停执行|暂停上线|同意该方案|同意按|\b(?:decided|agreed|approved|rejected|finalized|confirmed decision)\b)/i

const SELF_COMMITMENT_RE =
  /(?:^|[，,。；;\s])(?:我|这边|咱|稍后|晚点|待会|一会儿|回头|马上|立刻|今晚|今天|明天|本周|下周)(?:先|再|去|来|会|把|给|帮|尽快|马上|稍后|立刻|今天|今晚|明天|周[一二三四五六日天])?(?:处理|跟进|核对|核实|发你|发您|发群|发过去|发出来|发一份|提交|上线|发布|修复|修改|排查|测试|回归|确认|安排|整理|更新|补齐|导出|对接|联系|问下|问一下|看看|改一下|做一下|跑一下|同步|回复|推进|落实|报销|审批)|\b(?:i\s+will|i'll|we\s+will|we'll|will\s+(?:send|fix|check|update|follow\s+up|share|deploy|review))\b/i

const ACTION_REQUEST_RE =
  /(?:请(?:各位|大家|尽快|务必|帮忙|协助|确认|核对|核实|处理|跟进|提交|发送|更新|安排|排查|修复|测试|审批|补充|同步|查看|回传)|麻烦(?:各位|大家|帮忙|核对|确认|处理|跟进|发一下|查一下|改一下|测一下|同步|看一下|安排)|辛苦(?:各位|大家|帮忙|核对|确认|处理|跟进|安排|整理|发一下)|务必|记得|别忘了|需要(?:尽快|今天|明天|补齐|处理|跟进|核对|确认|修复|上线|排查|审批)|待办|行动项|跟进事项|落地|交付|推进|审批|报销|拉齐|对齐|\b(?:todo|action\s*item|follow[- ]?up|please\s+(?:check|confirm|send|review|fix|update|share|approve))\b)/i

const HIGH_PRIORITY_RE =
  /(?:P0|P1|紧急|加急|立刻|马上|阻塞|卡点|报错|故障|异常|失败|崩溃|宕机|停线|逾期|超期|严禁|阻断|\b(?:urgent|asap|blocker|critical|sev[01]|outage|crash)\b)/i

const DEADLINE_PATTERNS: readonly RegExp[] = [
  /(?:截止(?:时间|日期)?|deadline|due(?:\s+by)?|before|by)\s*[:：]?\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:\s+\d{1,2}:\d{2})?|(?:今天|今晚|今早|明天|明早|明晚|后天|本周[一二三四五六日天]|下周[一二三四五六日天]|周[一二三四五六日天]|月底|\d{1,2}月\d{1,2}[日号])(?:\s*(?:上午|下午|晚上|下班前|中午前|前|之前|\d{1,2}[:点]\d{0,2}(?:前)?))?|\b(?:EOD|EOW|today|tomorrow)\b)/i,
  /(\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2})?(?:\s*(?:前|之前|截止))?)/,
  /(\d{1,2}月\d{1,2}[日号](?:\s*(?:上午|下午|晚上|下班前|中午前|\d{1,2}[:点]\d{0,2}))?(?:\s*(?:前|之前|截止))?)/,
  /((?:今天|今晚|今早|明天|明早|明晚|后天|本周[一二三四五六日天]|下周[一二三四五六日天]|周[一二三四五六日天]|月底|本月底|下月底)(?:\s*(?:上午|下午|晚上|下班前|中午前|\d{1,2}[:点]\d{0,2}))?(?:\s*(?:前|之前|截止))?)/,
  /(\d{1,2}[:点]\d{2}\s*(?:前|之前|截止))/,
  /\b(EOD|EOW|ASAP)\b/i,
]

const FILE_TAG_RE = /^\[(文件|图片|视频|语音|链接\/卡片)(?::\s*|\s+)([^\]]+)\]$/

function normalizeSource(sec: DigestSection): 'wechat' | 'wecom' {
  if (sec.source === 'wecom' || sec.source === 'wechat') return sec.source
  if (sec.chat.startsWith('[企微]') || /^(?:R:|S:|T:|M:|O:|Y:)/.test(sec.id)) return 'wecom'
  return 'wechat'
}

function cleanChatLabel(chat: string): string {
  return compactText(chat.replace(/^\[(?:企微|微信)\]\s*/, '')) || chat
}

function resolveStableMsgId(m: Message): string {
  const sid = String(m.serverId || '').trim()
  if (sid && sid !== '0' && sid.toLowerCase() !== 'null' && sid.toLowerCase() !== 'undefined') {
    return sid.slice(0, 32)
  }
  return `L${m.localId}`
}

function makeProvenance(
  m: Message,
  sec: DigestSection,
  source: 'wechat' | 'wecom',
  chatName: string,
): ProvenanceRef {
  const msgId = resolveStableMsgId(m)
  const time = formatTimestamp(m.createTime)
  const sender = resolveSenderLabel(m, chatName)
  return {
    msgId,
    timestamp: m.createTime,
    time,
    sender,
    chat: chatName,
    source,
    citation: `[${msgId} | ${time} | ${sender}]`,
  }
}

export function extractMentions(text: string): string[] {
  const raw = String(text || '')
  const out: string[] = []
  const seen = new Set<string>()
  // Require start-of-string or non-identifier char before '@' so emails like user@domain.com are skipped.
  const re = /(?:^|[\s，,。；;！!？?（(【\[：:])@([\u4e00-\u9fffA-Za-z0-9_.-]{1,24})/g
  let match: RegExpExecArray | null
  while ((match = re.exec(raw)) !== null) {
    const candidate = match[1].replace(/[.,;:!?。，；：！？]+$/, '').trim()
    if (!candidate) continue
    if (MENTION_EMAIL_OR_ID_SUFFIX_RE.test(candidate)) continue
    if (/^\d+$/.test(candidate)) continue
    const key = candidate.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(candidate)
    }
  }
  return out
}

export function extractDeadline(text: string): string | undefined {
  const s = compactText(text)
  if (!s) return undefined
  for (const re of DEADLINE_PATTERNS) {
    const m = re.exec(s)
    if (m && m[1]) {
      const cleaned = m[1].replace(/\s+/g, ' ').trim()
      if (cleaned.length >= 2) return cleaned
    }
  }
  return undefined
}

function normalizeDedupCore(text: string): string {
  return compactText(text)
    .replace(/^(?:@[\u4e00-\u9fffA-Za-z0-9_.-]{1,24}\s*)+/g, '')
    .replace(/^(?:再提醒一下|提醒一下|麻烦再|再麻烦|跟进一下|同步一下|确认一下|请问一下|请问)[:：，,\s]*/g, '')
    .toLowerCase()
    .replace(/[\s`'"“”‘’.,;:!?，。；：！？()（）[\]【】<>《》\-—_~～/\\|]+/g, '')
}

function shortStableId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 8)
}

function clipSummary(text: string, maxLen = 220): string {
  const s = compactText(text)
  if (s.length <= maxLen) return s
  return `${s.slice(0, maxLen - 1).trimEnd()}…`
}

function isSystemOrNoise(m: Message, content: string, sender: string): boolean {
  if (m.localType === 10000 || sender === '[系统]') return true
  if (!content || content.length < 3) return true
  if (NOISE_EXACT.has(content)) return true
  if (/^\[消息 type=\d+\]$/.test(content)) return true
  return false
}

function matchesParticipant(sender: string, target: string, isSend: boolean, selfNames: string[]): boolean {
  const sLow = sender.trim().toLowerCase()
  const tLow = target.trim().toLowerCase()
  if (!tLow) return false
  if (sLow === tLow || sLow.includes(tLow) || tLow.includes(sLow)) return true
  if (isSend) {
    for (const selfAlias of selfNames) {
      const aLow = selfAlias.trim().toLowerCase()
      if (aLow && (aLow === tLow || aLow.includes(tLow) || tLow.includes(aLow))) {
        return true
      }
    }
  }
  return false
}

function isMentionReplied(
  messages: Message[],
  index: number,
  mentions: string[],
  sender: string,
  chatName: string,
  replyWindowSec: number,
  selfNames: string[],
): boolean {
  const baseTs = messages[index].createTime
  const isAllMention = mentions.some((m) => /^(?:所有人|全体成员|all)$/i.test(m))
  const maxScan = Math.min(messages.length, index + 16)

  for (let j = index + 1; j < maxScan; j++) {
    const next = messages[j]
    if (baseTs > 0 && next.createTime > 0 && next.createTime - baseTs > replyWindowSec) break
    const nextContent = extractMessageContent(next)
    const nextSender = resolveSenderLabel(next, chatName)
    if (isSystemOrNoise(next, nextContent, nextSender)) continue
    if (nextSender === sender) continue

    if (isAllMention) {
      if (nextContent.length >= 2) return true
      continue
    }

    for (const target of mentions) {
      if (matchesParticipant(nextSender, target, Boolean(next.isSend), selfNames)) {
        return true
      }
    }
  }
  return false
}

function isQuestionAnswered(
  messages: Message[],
  index: number,
  sender: string,
  chatName: string,
  questionReplyWindowSec: number,
): boolean {
  const baseTs = messages[index].createTime
  const maxScan = Math.min(messages.length, index + 9)

  for (let j = index + 1; j < maxScan; j++) {
    const next = messages[j]
    if (baseTs > 0 && next.createTime > 0 && next.createTime - baseTs > questionReplyWindowSec) break
    const nextContent = extractMessageContent(next)
    const nextSender = resolveSenderLabel(next, chatName)
    if (isSystemOrNoise(next, nextContent, nextSender)) continue
    if (nextSender === sender) continue
    // Another participant replying with a non-question statement counts as answering.
    if (nextContent.length >= 2 && !/[？?]\s*$/.test(nextContent)) {
      return true
    }
  }
  return false
}

function detectAttachment(
  m: Message,
  sec: DigestSection,
  content: string,
): { name: string; kind: string; mediaPaths: string[] } | null {
  const rec = sec.mediaMap?.[`${m.localId}:${m.createTime}`] ?? sec.mediaMap?.[String(m.localId)]
  const mediaPaths = rec ? [rec.path, ...(rec.extraPaths || [])].filter(Boolean) : []

  if (m.mediaFileName) {
    return {
      name: compactText(m.mediaFileName),
      kind: m.mediaType || '文件',
      mediaPaths,
    }
  }
  if (m.appTitle) {
    return {
      name: compactText(m.appTitle),
      kind: m.mediaType || '链接/卡片',
      mediaPaths,
    }
  }
  if (m.mediaType === '文件') {
    const tagMatch = FILE_TAG_RE.exec(content)
    const name = tagMatch ? compactText(tagMatch[2]) : compactText(content)
    return {
      name: name.slice(0, 120),
      kind: '文件',
      mediaPaths,
    }
  }
  const tagMatch = FILE_TAG_RE.exec(content)
  if (tagMatch && (tagMatch[1] === '文件' || tagMatch[1] === '链接/卡片')) {
    return {
      name: compactText(tagMatch[2]).slice(0, 120),
      kind: tagMatch[1],
      mediaPaths,
    }
  }
  if (mediaPaths.length > 0) {
    const fallbackName = rec?.kind ? `${rec.kind}` : '附件'
    return {
      name: m.imageFileName || fallbackName,
      kind: rec?.kind || m.mediaType || '附件',
      mediaPaths,
    }
  }
  return null
}

function formatDateOnly(sec: number): string {
  const ts = formatTimestamp(sec)
  return ts === '?' ? '1970-01-01' : ts.slice(0, 10)
}

function computePriority(
  content: string,
  deadline: string | undefined,
  category: DigestActionCategory,
  mentions: string[],
): DigestActionPriority {
  if (HIGH_PRIORITY_RE.test(content)) return 'high'
  if (deadline || mentions.length > 0 || category === 'decision') return 'medium'
  return 'normal'
}

function priorityRank(p: DigestActionPriority): number {
  return p === 'high' ? 3 : p === 'medium' ? 2 : 1
}

function upsertDedupItem(
  bucket: Map<string, ExtractedActionItem>,
  item: ExtractedActionItem,
  dedupKey: string,
): boolean {
  const existing = bucket.get(dedupKey)
  if (!existing) {
    bucket.set(dedupKey, item)
    return false
  }
  existing.duplicateCount += 1
  existing.citations.push(item.provenance)
  if (priorityRank(item.priority) > priorityRank(existing.priority)) {
    existing.priority = item.priority
  }
  if (!existing.deadline && item.deadline) {
    existing.deadline = item.deadline
  }
  for (const mention of item.mentions) {
    if (!existing.mentions.includes(mention)) {
      existing.mentions.push(mention)
    }
  }
  // Prefer slightly richer summary if current one was shorter.
  if (item.summary.length > existing.summary.length && item.summary.length <= 220) {
    existing.summary = item.summary
  }
  return true
}

export function extractDigestActions(
  sections: DigestSection[],
  opts: ExtractDigestActionsOptions = {},
): DigestActionReport {
  const replyWindowSec = opts.replyWindowSec ?? 24 * 3600
  const questionReplyWindowSec = opts.questionReplyWindowSec ?? 6 * 3600
  const maxPerCat = opts.maxItemsPerCategory && opts.maxItemsPerCategory > 0 ? opts.maxItemsPerCategory : 100
  const selfNames = (opts.selfNames || []).map((s) => s.trim()).filter(Boolean)

  const actionMap = new Map<string, ExtractedActionItem>()
  const decisionMap = new Map<string, ExtractedActionItem>()
  const mentionMap = new Map<string, ExtractedActionItem>()
  const questionMap = new Map<string, ExtractedActionItem>()
  const attachmentMap = new Map<string, ExtractedAttachment>()

  const sourceSet = new Set<'wechat' | 'wecom'>()
  let totalMessages = 0
  let deduplicatedCount = 0
  let maxMsgTs = 0

  for (const sec of sections) {
    const source = normalizeSource(sec)
    sourceSet.add(source)
    const chatName = cleanChatLabel(sec.chat)
    const ordered = [...sec.messages].sort((a, b) => (a.createTime - b.createTime) || (a.localId - b.localId))

    for (let i = 0; i < ordered.length; i++) {
      const m = ordered[i]
      totalMessages += 1
      if (m.createTime > maxMsgTs) maxMsgTs = m.createTime

      const content = extractMessageContent(m)
      const prov = makeProvenance(m, sec, source, chatName)

      // 1. Always inspect attachments independently so files accompanying text are never lost.
      const att = detectAttachment(m, sec, content)
      if (att) {
        const attKey = `${source}::${chatName}::${att.kind}::${att.name.toLowerCase()}`
        const existingAtt = attachmentMap.get(attKey)
        if (existingAtt) {
          existingAtt.duplicateCount += 1
          existingAtt.citations.push(prov)
          for (const p of att.mediaPaths) {
            if (!existingAtt.mediaPaths.includes(p)) existingAtt.mediaPaths.push(p)
          }
          deduplicatedCount += 1
        } else {
          attachmentMap.set(attKey, {
            id: shortStableId(`att:${attKey}`),
            name: att.name,
            kind: att.kind,
            mediaPaths: [...att.mediaPaths],
            source,
            chat: chatName,
            duplicateCount: 1,
            provenance: prov,
            citations: [prov],
          })
        }
      }

      if (isSystemOrNoise(m, content, prov.sender)) continue
      // Skip attachment-only placeholder tags from text task mining.
      if (FILE_TAG_RE.test(content)) continue

      const mentions = extractMentions(content)
      const deadline = extractDeadline(content)
      const isPureAck = PURE_ACK_RE.test(content) && !deadline && mentions.length === 0
      if (isPureAck) continue

      const isQuestionPhrase = QUESTION_SIGNAL_RE.test(content)
      const isQuestionGuard = QUESTION_GUARD_RE.test(content)
      const isDecision = DECISION_SIGNAL_RE.test(content) && !isQuestionGuard
      const isSelfCommitment = SELF_COMMITMENT_RE.test(content)
      const isActionRequest = ACTION_REQUEST_RE.test(content)
      const isHighUrgency = HIGH_PRIORITY_RE.test(content)

      const summary = clipSummary(content)
      const normCore = normalizeDedupCore(content)
      const dedupSuffix = normCore.length >= 4 ? normCore : `${prov.msgId}`

      // 2. Finalized decisions / confirmations.
      if (isDecision) {
        const key = `decision::${source}::${chatName}::${dedupSuffix}`
        const item: ExtractedActionItem = {
          id: shortStableId(key),
          category: 'decision',
          summary,
          source,
          chat: chatName,
          chatType: sec.type,
          owner: prov.sender,
          mentions,
          ...(deadline ? { deadline } : {}),
          priority: computePriority(content, deadline, 'decision', mentions),
          status: 'decided',
          duplicateCount: 1,
          provenance: prov,
          citations: [prov],
        }
        if (upsertDedupItem(decisionMap, item, key)) deduplicatedCount += 1
        continue
      }

      // 3. @Mentions awaiting reply (excluding greetings/thanks & already-replied mentions).
      if (mentions.length > 0 && !GREETING_MENTION_ONLY_RE.test(content)) {
        const replied = isMentionReplied(ordered, i, mentions, prov.sender, chatName, replyWindowSec, selfNames)
        if (!replied) {
          const key = `mention::${source}::${chatName}::${mentions.map((x) => x.toLowerCase()).sort().join(',')}::${dedupSuffix}`
          const item: ExtractedActionItem = {
            id: shortStableId(key),
            category: 'mention',
            summary,
            source,
            chat: chatName,
            chatType: sec.type,
            owner: mentions.join(', '),
            mentions,
            ...(deadline ? { deadline } : {}),
            priority: computePriority(content, deadline, 'mention', mentions),
            status: 'awaiting_reply',
            duplicateCount: 1,
            provenance: prov,
            citations: [prov],
          }
          if (upsertDedupItem(mentionMap, item, key)) deduplicatedCount += 1
          continue
        }
      }

      // 4. Actionable commitments, delegated tasks, blockers, or deadline-bearing items.
      const hasActionSignal = isSelfCommitment || isActionRequest || isHighUrgency || Boolean(deadline)
      if (hasActionSignal && !(isQuestionPhrase && !isSelfCommitment && !isActionRequest && !isHighUrgency)) {
        const owner = isSelfCommitment
          ? prov.sender
          : mentions.length > 0
            ? mentions.join(', ')
            : prov.sender
        const key = `action::${source}::${chatName}::${dedupSuffix}`
        const item: ExtractedActionItem = {
          id: shortStableId(key),
          category: 'action',
          summary,
          source,
          chat: chatName,
          chatType: sec.type,
          owner,
          mentions,
          ...(deadline ? { deadline } : {}),
          priority: computePriority(content, deadline, 'action', mentions),
          status: 'open',
          duplicateCount: 1,
          provenance: prov,
          citations: [prov],
        }
        if (upsertDedupItem(actionMap, item, key)) deduplicatedCount += 1
        continue
      }

      // 5. Unresolved questions without a subsequent substantive reply from another sender.
      if (isQuestionPhrase && content.length >= 5) {
        const answered = isQuestionAnswered(ordered, i, prov.sender, chatName, questionReplyWindowSec)
        if (!answered) {
          const key = `question::${source}::${chatName}::${dedupSuffix}`
          const item: ExtractedActionItem = {
            id: shortStableId(key),
            category: 'question',
            summary,
            source,
            chat: chatName,
            chatType: sec.type,
            owner: prov.sender,
            mentions,
            ...(deadline ? { deadline } : {}),
            priority: computePriority(content, deadline, 'question', mentions),
            status: 'awaiting_reply',
            duplicateCount: 1,
            provenance: prov,
            citations: [prov],
          }
          if (upsertDedupItem(questionMap, item, key)) deduplicatedCount += 1
        }
      }
    }
  }

  const sortItems = (items: ExtractedActionItem[]): ExtractedActionItem[] =>
    items
      .sort(
        (a, b) =>
          (priorityRank(b.priority) - priorityRank(a.priority)) ||
          (b.provenance.timestamp - a.provenance.timestamp) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, maxPerCat)

  const actionItems = sortItems([...actionMap.values()])
  const decisions = sortItems([...decisionMap.values()])
  const mentionsAwaitingReply = sortItems([...mentionMap.values()])
  const unresolvedQuestions = sortItems([...questionMap.values()])
  const attachments = [...attachmentMap.values()]
    .sort((a, b) => (b.provenance.timestamp - a.provenance.timestamp) || a.id.localeCompare(b.id))
    .slice(0, maxPerCat)

  const allActionBuckets = [...actionItems, ...decisions, ...mentionsAwaitingReply, ...unresolvedQuestions]
  const deadlines = allActionBuckets.filter((it) => Boolean(it.deadline)).length

  const anchorSec = opts.untilSec ?? (maxMsgTs > 0 ? maxMsgTs : (opts.sinceSec ?? Math.floor(Date.now() / 1000)))
  const generatedDate = opts.generatedDate || formatDateOnly(anchorSec)

  return {
    schema: 'im-digest-actions/v1',
    ...(opts.sinceSec ? { since: formatTimestamp(opts.sinceSec) } : {}),
    ...(opts.untilSec ? { until: formatTimestamp(opts.untilSec) } : {}),
    generatedDate,
    sources: [...sourceSet].sort(),
    stats: {
      sessionCount: sections.length,
      totalMessages,
      actionItems: actionItems.length,
      decisions: decisions.length,
      mentionsAwaitingReply: mentionsAwaitingReply.length,
      unresolvedQuestions: unresolvedQuestions.length,
      deadlines,
      attachments: attachments.length,
      deduplicatedCount,
    },
    actionItems,
    decisions,
    mentionsAwaitingReply,
    unresolvedQuestions,
    attachments,
  }
}

function sourceTagZh(src: 'wechat' | 'wecom'): string {
  return src === 'wecom' ? '企微' : '微信'
}

function priorityTagZh(priority: DigestActionPriority): string {
  if (priority === 'high') return '[高优] '
  if (priority === 'medium') return '[中优] '
  return ''
}

function yamlQuote(value: string): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function formatDuplicateSuffix(citations: ProvenanceRef[]): string {
  if (citations.length <= 1) return ''
  const extra = citations.slice(1, 3).map((c) => c.citation).join(', ')
  const more = citations.length > 3 ? ` +${citations.length - 3}` : ''
  return ` (合并×${citations.length}, 另见 ${extra}${more})`
}

function renderTaskLineObsidian(item: ExtractedActionItem, checkbox: boolean): string {
  const prefix = checkbox ? '- [ ] ' : '- '
  const prio = priorityTagZh(item.priority)
  const metaParts: string[] = []
  if (item.deadline) metaParts.push(`截止: ${item.deadline}`)
  if (item.owner && item.category !== 'question') metaParts.push(`关联: ${item.owner}`)
  const meta = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : ''
  const dup = formatDuplicateSuffix(item.citations)
  return `${prefix}${prio}[${sourceTagZh(item.source)}/${item.chat}] ${item.summary}${meta} \`${item.provenance.citation}\`${dup}`
}

function renderTextItemLine(item: ExtractedActionItem, idx: number): string {
  const prio = priorityTagZh(item.priority)
  const metaParts: string[] = []
  if (item.deadline) metaParts.push(`截止=${item.deadline}`)
  if (item.owner) metaParts.push(`关联=${item.owner}`)
  const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : ''
  const dup = formatDuplicateSuffix(item.citations)
  return `  ${idx + 1}. ${prio}[${sourceTagZh(item.source)}:${item.chat}] ${item.summary}${meta} ${item.provenance.citation}${dup}`
}

function applyLineBudget(lines: string[], maxChars: number): string {
  const full = lines.join('\n')
  if (maxChars <= 0 || full.length <= maxChars) return full
  const budget = Math.max(180, maxChars - 130)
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

export function formatDigestActions(
  report: DigestActionReport,
  format: DigestFormat,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 0

  if (format === 'json') {
    const payload = { success: true, ...report }
    let json = JSON.stringify(payload, null, 2)
    if (maxChars > 0 && json.length > maxChars) {
      const trimmed: DigestActionReport = {
        ...report,
        actionItems: report.actionItems.slice(0, 20),
        decisions: report.decisions.slice(0, 15),
        mentionsAwaitingReply: report.mentionsAwaitingReply.slice(0, 15),
        unresolvedQuestions: report.unresolvedQuestions.slice(0, 15),
        attachments: report.attachments.slice(0, 15),
      }
      json = JSON.stringify({ success: true, ...trimmed, truncated: true }, null, 2)
    }
    return json
  }

  if (format === 'jsonl') {
    const records: string[] = [
      JSON.stringify({
        recordType: 'meta',
        schema: report.schema,
        generatedDate: report.generatedDate,
        since: report.since,
        until: report.until,
        sources: report.sources,
        stats: report.stats,
      }),
      ...report.actionItems.map((it) => JSON.stringify({ recordType: 'action', ...it })),
      ...report.mentionsAwaitingReply.map((it) => JSON.stringify({ recordType: 'mention', ...it })),
      ...report.unresolvedQuestions.map((it) => JSON.stringify({ recordType: 'question', ...it })),
      ...report.decisions.map((it) => JSON.stringify({ recordType: 'decision', ...it })),
      ...report.attachments.map((it) => JSON.stringify({ recordType: 'attachment', ...it })),
    ]
    return applyLineBudget(records, maxChars)
  }

  const windowStr = report.since
    ? `${report.since}${report.until ? ` ~ ${report.until}` : ' ~ now'}`
    : 'all'
  const openTasks =
    report.stats.actionItems + report.stats.mentionsAwaitingReply + report.stats.unresolvedQuestions

  if (format === 'obsidian' || format === 'md') {
    const lines: string[] = []
    if (format === 'obsidian') {
      lines.push('---')
      lines.push(`title: ${yamlQuote(`IM 行动项与决策摘要 (${report.generatedDate})`)}`)
      lines.push(`date: ${report.generatedDate}`)
      lines.push('type: im-digest')
      lines.push(`schema: ${report.schema}`)
      lines.push('sources:')
      for (const src of report.sources.length > 0 ? report.sources : ['wechat']) {
        lines.push(`  - ${src}`)
      }
      lines.push(`window: ${yamlQuote(windowStr)}`)
      lines.push(`sessions: ${report.stats.sessionCount}`)
      lines.push(`messages: ${report.stats.totalMessages}`)
      lines.push(`open_tasks: ${openTasks}`)
      lines.push(`decisions: ${report.stats.decisions}`)
      lines.push(`attachments: ${report.stats.attachments}`)
      lines.push('tags:')
      lines.push('  - im-digest')
      lines.push('  - action-items')
      lines.push('---')
      lines.push('')
    }

    lines.push(`# IM 行动项与决策摘要 (${report.generatedDate})`)
    lines.push('')
    lines.push(
      `> 窗口: \`${windowStr}\` | 扫描 **${report.stats.sessionCount}** 个会话 / **${report.stats.totalMessages}** 条消息 | ` +
        `待办 **${report.stats.actionItems}** · 待回复@ **${report.stats.mentionsAwaitingReply}** · ` +
        `未决问题 **${report.stats.unresolvedQuestions}** · 决策 **${report.stats.decisions}** · ` +
        `附件 **${report.stats.attachments}** · 去重合并 **${report.stats.deduplicatedCount}**`,
    )

    const hasAny =
      openTasks > 0 || report.decisions.length > 0 || report.attachments.length > 0

    if (!hasAny) {
      lines.push('')
      lines.push('_该时间范围内未提取到明确的行动项、待回复 @提及、未决问题、决策或流转附件。_')
      return applyLineBudget(lines, maxChars)
    }

    if (report.actionItems.length > 0) {
      lines.push('')
      lines.push(`## 行动项与承诺 (${report.actionItems.length})`)
      lines.push('')
      for (const item of report.actionItems) {
        lines.push(renderTaskLineObsidian(item, true))
      }
    }

    if (report.mentionsAwaitingReply.length > 0) {
      lines.push('')
      lines.push(`## @提及待回复 (${report.mentionsAwaitingReply.length})`)
      lines.push('')
      for (const item of report.mentionsAwaitingReply) {
        lines.push(renderTaskLineObsidian(item, true))
      }
    }

    if (report.unresolvedQuestions.length > 0) {
      lines.push('')
      lines.push(`## 未决问题 (${report.unresolvedQuestions.length})`)
      lines.push('')
      for (const item of report.unresolvedQuestions) {
        lines.push(renderTaskLineObsidian(item, true))
      }
    }

    if (report.decisions.length > 0) {
      lines.push('')
      lines.push(`## 决策与拍板 (${report.decisions.length})`)
      lines.push('')
      for (const item of report.decisions) {
        lines.push(renderTaskLineObsidian(item, false))
      }
    }

    if (report.attachments.length > 0) {
      lines.push('')
      lines.push(`## 流转附件与卡片 (${report.attachments.length})`)
      lines.push('')
      for (const att of report.attachments) {
        const pathPart = att.mediaPaths.length > 0 ? ` -> \`${att.mediaPaths.join(' | ')}\`` : ''
        const dup = formatDuplicateSuffix(att.citations)
        lines.push(
          `- [${sourceTagZh(att.source)}/${att.chat}] [${att.kind}] ${att.name}${pathPart} \`${att.provenance.citation}\`${dup}`,
        )
      }
    }

    return applyLineBudget(lines, maxChars)
  }

  // Plain text format
  const lines: string[] = [
    `=== IM 行动项与决策摘要 (${report.generatedDate} | ${windowStr}) ===`,
    `统计: 会话=${report.stats.sessionCount} | 消息=${report.stats.totalMessages} | 待办=${report.stats.actionItems} | 待回复@=${report.stats.mentionsAwaitingReply} | 未决问题=${report.stats.unresolvedQuestions} | 决策=${report.stats.decisions} | 附件=${report.stats.attachments} | 去重=${report.stats.deduplicatedCount}`,
  ]

  if (openTasks === 0 && report.decisions.length === 0 && report.attachments.length === 0) {
    lines.push('该时间范围内未提取到明确的行动项、待回复 @提及、未决问题、决策或附件')
    return applyLineBudget(lines, maxChars)
  }

  if (report.actionItems.length > 0) {
    lines.push('')
    lines.push(`--- 行动项与承诺 (${report.actionItems.length}) ---`)
    report.actionItems.forEach((item, idx) => lines.push(renderTextItemLine(item, idx)))
  }
  if (report.mentionsAwaitingReply.length > 0) {
    lines.push('')
    lines.push(`--- @提及待回复 (${report.mentionsAwaitingReply.length}) ---`)
    report.mentionsAwaitingReply.forEach((item, idx) => lines.push(renderTextItemLine(item, idx)))
  }
  if (report.unresolvedQuestions.length > 0) {
    lines.push('')
    lines.push(`--- 未决问题 (${report.unresolvedQuestions.length}) ---`)
    report.unresolvedQuestions.forEach((item, idx) => lines.push(renderTextItemLine(item, idx)))
  }
  if (report.decisions.length > 0) {
    lines.push('')
    lines.push(`--- 决策与拍板 (${report.decisions.length}) ---`)
    report.decisions.forEach((item, idx) => lines.push(renderTextItemLine(item, idx)))
  }
  if (report.attachments.length > 0) {
    lines.push('')
    lines.push(`--- 流转附件与卡片 (${report.attachments.length}) ---`)
    report.attachments.forEach((att, idx) => {
      const pathPart = att.mediaPaths.length > 0 ? ` -> ${att.mediaPaths.join(' | ')}` : ''
      const dup = formatDuplicateSuffix(att.citations)
      lines.push(
        `  ${idx + 1}. [${sourceTagZh(att.source)}:${att.chat}] [${att.kind}] ${att.name}${pathPart} ${att.provenance.citation}${dup}`,
      )
    })
  }

  return applyLineBudget(lines, maxChars)
}
