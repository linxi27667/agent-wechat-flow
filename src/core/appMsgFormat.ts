/**
 * Type=49 AppMsg 的**显示形态**：链接、文件、引用、转账…
 *
 * 为什么单独一个文件：这段解析此前是 `sqlcipherCore` 的私有方法，**一行测试都没有**——
 * 而它们其实都是纯函数（字符串进、字符串出），提到模块级就能直接测。
 *
 * 它是 Python 侧 `nt_decrypt.py` 的 `non_text_display()` 的**第二份实现**：微信 4.x 走
 * Python 那份（`ntCore` 是个 Python 桥），3.x 走这份。两边的格式必须一致，否则同一条消息
 * 在不同微信版本里读起来不一样——截断长度与分隔符尤其容易分叉，所以下面三个常量在两个
 * 文件里是同一组值。
 */

import { clipWithMarker } from '../utils/text.js'

export interface ForwardItem {
  type: 'text' | 'image' | 'voice' | 'video' | 'link' | 'location' | 'file' | 'record' | 'miniprogram' | 'other'
  datatype: string
  title: string
  desc: string
  source: string
  time: string
  link?: string
  fileExt?: string
  fileSize?: string
  items?: ForwardItem[]
  truncated?: string
}

export interface AppMsgInfo {
  title?: string
  description?: string
  url?: string
  type?: string
  /** 引用消息里被引用的原文（`refermsg/content`），与 Python 侧同名 */
  quotedText?: string
  /** 合并转发（type 19）展开后的子消息列表，与 Python 侧 `nt_common.parse_forward_items` 同口径 */
  forwardItems?: ForwardItem[]
  forwardTruncated?: string
}

/** 回复正文与被引原文之间的分隔。用词而不是符号：下游会把它读成一句话。 */
export const QUOTE_SEP = ' ｜ 引：'
/** 被引原文的截断长度。实测 37 条真实引用消息：中位 36 字、最长的 12733 字。 */
export const QUOTE_CLIP = 120
/** 标题类文本的截断长度（链接/文件/未知 AppMsg 的 `<title>`） */
export const TITLE_CLIP = 60
/**
 * 引用回复（type 57）**回复正文**的截断长度。
 *
 * `<title>` 在 57 里不是标题，是**这条消息自己说的话**——普通文本没有长度上限，回复正文
 * 也不该有。此前它跟着标题一起走 60 字：本机 402 条真实引用回复里有 8 条正文超过 60 字
 * （最长 208 字），输出被压成固定 192 字（issue #22）。
 *
 * 留一个上限只为"解析走偏时别把整段 XML 当正文"——4000 字远大于任何真实回复，
 * 不会咬到正常消息。**这个值必须与 `nt_decrypt.py` 的 `REPLY_CLIP` 相同**，否则同一条
 * 消息在 3.x 与 4.x 下读起来不一样。
 */
export const REPLY_CLIP = 4000
/** 合并转发（type 19）展开上限与 Python 侧 `nt_common.py` 保持严格同值 */
export const FORWARD_CLIP = 4000
export const FORWARD_MAX_ITEMS = 30
export const FORWARD_ITEM_CLIP = 1000
const MAX_FORWARD_DEPTH = 12
const MAX_FORWARD_NODES = 2000

const FORWARD_DATATYPE_LABELS: Record<string, string> = {
  '2': '[图片]',
  '3': '[语音]',
  '4': '[视频]',
  '5': '[链接]',
  '6': '[位置]',
  '8': '[文件]',
  '17': '[聊天记录]',
  '19': '[小程序]',
}

const FORWARD_DATATYPE_KINDS: Record<string, ForwardItem['type']> = {
  '1': 'text',
  '2': 'image',
  '3': 'voice',
  '4': 'video',
  '5': 'link',
  '6': 'location',
  '8': 'file',
  '17': 'record',
  '19': 'miniprogram',
}

/** 占位值不是内容——`<content>null</content>` 按"没有原文"处理 */
const PLACEHOLDERS = ['null', 'undefined', '0']

export function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

/**
 * 取一个标签的文本，取不到回 undefined（自闭合 `<title />` 也算取不到）。
 *
 * 起始标签里不许出现 `/`：否则 `<title />` 会被当成开标签，一路吃到后面某个 `</title>`，
 * 把中间整段 XML 当成文本返回。这条纪律与 Python 侧的 `_xml_text` 相同。
 */
function tagText(xml: string, tag: string): string | undefined {
  const pattern = new RegExp(`<${tag}(?:\\s[^>/]*)?>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`)
  const match = xml.match(pattern)
  const text = match ? decodeXmlEntities(match[1].trim()) : ''
  return text || undefined
}

/**
 * 解析 Type=49 AppMsg XML。
 *
 * 引用消息（`<type>57</type>`）的形状是**实测**出来的，不是猜的：`<title>` 是回复正文，
 * 被引用的原文在 `<refermsg><content>`。此前只取 title，于是模型看到的是一句
 * "是呀，够得意个"却不知道在回什么——引用不带原文等于没引用。
 */
function sanitizeCtrl(str: string): string {
  return String(str || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .join('\n')
    .trim()
}

function stripCdata(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
}

function xmlBalancedBlocks(src: string, tag: string): Array<{ attrs: string; inner: string }> {
  const out: Array<{ attrs: string; inner: string }> = []
  const openRe = new RegExp(`<${tag}(\\s[^>]*)?>`, 'g')
  const close = `</${tag}>`
  let pos = 0
  while (pos < src.length) {
    openRe.lastIndex = pos
    const m = openRe.exec(src)
    if (!m) break
    const attrs = m[1] || ''
    if (attrs.trimEnd().endsWith('/')) {
      pos = m.index + m[0].length
      continue
    }
    let depth = 1
    let i = m.index + m[0].length
    while (depth > 0 && i < src.length) {
      openRe.lastIndex = i
      const nxtOpen = openRe.exec(src)
      const nxtClose = src.indexOf(close, i)
      if (nxtClose < 0) return out
      if (nxtOpen && nxtOpen.index < nxtClose) {
        const nAttrs = nxtOpen[1] || ''
        if (!nAttrs.trimEnd().endsWith('/')) depth++
        i = nxtOpen.index + nxtOpen[0].length
      } else {
        depth--
        if (depth === 0) {
          out.push({ attrs, inner: src.slice(m.index + m[0].length, nxtClose) })
          pos = nxtClose + close.length
          break
        }
        i = nxtClose + close.length
      }
    }
    if (depth > 0) break
  }
  return out
}

function forwardTagText(block: string, ...tags: string[]): string {
  for (const tag of tags) {
    const pattern = new RegExp(`<${tag}(?:\\s[^>/]*)?>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`)
    const m = block.match(pattern)
    if (m) {
      const plain = decodeXmlEntities(m[1].trim()).replace(/<[^>]+>/g, ' ')
      const cleaned = sanitizeCtrl(plain)
      if (cleaned) return cleaned
    }
  }
  return ''
}

function extractRecordInner(raw: string): string {
  if (!raw) return ''
  let record = xmlBalancedBlocks(raw, 'recorditem')[0]?.inner
  if (!record && (raw.includes('&lt;recorditem') || raw.includes('&lt;recordinfo'))) {
    const unescaped = decodeXmlEntities(stripCdata(raw))
    record = xmlBalancedBlocks(unescaped, 'recorditem')[0]?.inner
    if (!record && unescaped.includes('<recordinfo')) return unescaped
  }
  if (!record) return ''
  let inner = stripCdata(record)
  if (
    inner.includes('&lt;recordinfo') ||
    inner.includes('&lt;datalist') ||
    inner.includes('&lt;dataitem') ||
    inner.includes('&lt;recorditem')
  ) {
    inner = decodeXmlEntities(inner)
  }
  return inner
}

/** 递归解析微信合并转发 `<recorditem>` XML（与 Python 侧 `nt_common.parse_forward_items` 对齐）。 */
export function parseForwardRecordXml(
  raw: string,
  depth = 0,
  state: { nodes: number; truncated?: string } = { nodes: 0 },
): { items: ForwardItem[]; truncated?: string } {
  if (!raw) return { items: [], truncated: state.truncated }
  if (depth > MAX_FORWARD_DEPTH) {
    state.truncated = state.truncated || 'depth'
    return { items: [], truncated: state.truncated }
  }
  const recordInner = extractRecordInner(raw)
  if (!recordInner) return { items: [], truncated: state.truncated }

  const items: ForwardItem[] = []
  for (const { attrs, inner } of xmlBalancedBlocks(recordInner, 'dataitem')) {
    if (state.nodes >= MAX_FORWARD_NODES) {
      state.truncated = state.truncated || 'nodes'
      break
    }
    state.nodes++
    const dtMatch = attrs.match(/datatype\s*=\s*["']?(\d+)["']?/)
    const datatype = dtMatch ? dtMatch[1] : '1'
    const type = FORWARD_DATATYPE_KINDS[datatype] || 'other'
    const title = forwardTagText(inner, 'datatitle', 'title').slice(0, 200)
    const desc = forwardTagText(inner, 'datadesc', 'desc', 'description').slice(0, FORWARD_ITEM_CLIP)
    const source = forwardTagText(inner, 'sourcename').slice(0, 60)
    const time = forwardTagText(inner, 'sourcetime').slice(0, 40)
    const link = datatype === '5' ? forwardTagText(inner, 'link').slice(0, 500) : ''
    const fileExt = datatype === '8' ? forwardTagText(inner, 'datafmt').slice(0, 20) : ''
    const fileSize = datatype === '8' ? forwardTagText(inner, 'datasize').slice(0, 32) : ''

    let nestedItems: ForwardItem[] = []
    if (datatype === '17' || inner.includes('<recorditem') || inner.includes('&lt;recorditem')) {
      const nestedSrc = inner.includes('&lt;recorditem') ? decodeXmlEntities(stripCdata(inner)) : inner
      if (nestedSrc.includes('<recorditem') || nestedSrc.includes('<recordinfo')) {
        nestedItems = parseForwardRecordXml(nestedSrc, depth + 1, state).items
      }
    }

    const entry: ForwardItem = { type, datatype, title, desc, source, time }
    if (link) entry.link = link
    if (fileExt) entry.fileExt = fileExt
    if (fileSize) entry.fileSize = fileSize
    if (nestedItems.length > 0) entry.items = nestedItems
    if (state.truncated && depth === 0) entry.truncated = state.truncated

    if (title || desc || nestedItems.length > 0 || datatype in FORWARD_DATATYPE_LABELS) {
      items.push(entry)
    }
  }
  return { items, truncated: state.truncated }
}

function formatForwardItemText(item: ForwardItem): string {
  const title = sanitizeCtrl(item.title)
  const desc = sanitizeCtrl(item.desc)
  const link = sanitizeCtrl(item.link || '')
  if (item.items && item.items.length > 0) {
    return `[聊天记录] ${title || '合并转发'}（${item.items.length}条）`
  }
  if (item.datatype === '8') return title ? `[文件] ${title}` : '[文件]'
  if (item.datatype === '5') {
    const base = title ? `[链接] ${title}` : (desc ? `[链接] ${desc}` : '[链接]')
    return link ? `${base} (${link})` : base
  }
  const label = FORWARD_DATATYPE_LABELS[item.datatype]
  if (label) {
    const detail = title || desc
    return detail ? `${label} ${detail}` : label
  }
  return desc || title || '[消息]'
}

function renderForwardLines(items: ForwardItem[], indent: number, budget: { left: number }): { lines: string[]; omitted: number } {
  const lines: string[] = []
  let omitted = 0
  const prefix = '  '.repeat(indent)
  for (const it of items) {
    if (budget.left <= 0) {
      omitted++
      continue
    }
    budget.left--
    const headParts: string[] = []
    if (it.time) headParts.push(`[${sanitizeCtrl(it.time)}]`)
    if (it.source) headParts.push(sanitizeCtrl(it.source))
    const head = headParts.join(' ')
    const body = formatForwardItemText(it)
    lines.push(head ? `${prefix}${head}: ${body}` : `${prefix}${body}`)
    if (it.items && it.items.length > 0) {
      const sub = renderForwardLines(it.items, indent + 1, budget)
      lines.push(...sub.lines)
      omitted += sub.omitted
    }
  }
  return { lines, omitted }
}

export function parseAppMsgXml(xml: string): AppMsgInfo {
  try {
    // 一律在 `<appmsg>` 段里找：`<refermsg>` 里的 `<type>` 是**被引消息**的类型，
    // 全文档取第一个会把它当成这条消息的类型（实测真的会）。没有 `<appmsg>` 外层
    // 包装的载荷退回整份文档——与原行为一致，不因为这次改动少读到东西。
    const appmsg = xml.match(/<appmsg(?:\s[^>]*)?>([\s\S]*?)<\/appmsg>/)
    const inner = appmsg ? appmsg[1] : xml

    const referBlock = inner.match(/<refermsg>([\s\S]*?)<\/refermsg>/)
    const rawQuoted = referBlock ? tagText(referBlock[1], 'content') : undefined
    // 摘掉 `<refermsg>` 再取本条消息自己的字段：被引消息的 `<type>`/`<title>` 不是这条的。
    const scope = referBlock ? inner.replace(referBlock[0], '') : inner

    const rawType = tagText(scope, 'type')
    const type = rawType && /^\d+$/.test(rawType) ? rawType : undefined
    const forward = type === '19' ? parseForwardRecordXml(xml) : undefined

    return {
      title: tagText(scope, 'title'),
      description: tagText(scope, 'des'),
      url: tagText(scope, 'url'),
      type,
      quotedText: rawQuoted && !PLACEHOLDERS.includes(rawQuoted.toLowerCase()) ? rawQuoted : undefined,
      ...(forward && forward.items.length > 0 ? { forwardItems: forward.items } : {}),
      ...(forward?.truncated ? { forwardTruncated: forward.truncated } : {}),
    }
  } catch {
    return {}
  }
}

/**
 * 被引原文若是媒体（`<img>` / `<videomsg>` …），`<content>` 里是原始 XML ——
 * 连 `aeskey` 一起吐出去会像乱码。换成固定标签，与 `nt_decrypt.py::_quote_display` 同口径。
 */
const MEDIA_QUOTE_LABELS: Array<[string, string]> = [
  ['<videomsg', '[视频]'],
  ['<img', '[图片]'],
  ['<voicemsg', '[语音]'],
  ['<emoji', '[表情]'],
  ['<location', '[位置]'],
  ['<appmsg', '[链接]'],
  ['<file', '[文件]'],
]

function quoteDisplay(quoted: string): string {
  const text = (quoted || '').trim()
  if (!text || !/^\s*(?:<\?xml|<msg[\s>])/i.test(text)) return text
  const low = text.toLowerCase()
  for (const [tag, label] of MEDIA_QUOTE_LABELS) {
    if (low.includes(tag)) return label
  }
  return '[被引用的消息]'
}


/** 转账/红包的金额：`<feedesc>￥67.70</feedesc>` 优先，其次 `<des>` 里的「67.70元」。 */
export function payAmount(info: AppMsgInfo): string {
  const source = `${info.title ?? ''}
${info.description ?? ''}`
  const feed = source.match(/[￥¥]\s*([0-9]+(?:\.[0-9]{1,2})?)/)
  if (feed) return `￥${feed[1]}`
  const des = source.match(/([0-9]+(?:\.[0-9]{1,2})?)\s*元/)
  return des ? `￥${des[1]}` : ''
}

/** AppMsgInfo → 给人看的文本。取不到任何东西时回 `[链接/文件]`（原有兜底）。 */
export function formatAppMsg(info: AppMsgInfo): string {
  const parts: string[] = []
  // 57 的 `<title>` 是回复正文，按正文的上限；其余才是"标题"，走 TITLE_CLIP。
  const title = clipWithMarker(info.title ?? '',
    info.type === '57' ? REPLY_CLIP : TITLE_CLIP)

  switch (info.type) {
    case '5': // 链接分享
      if (title) parts.push(`[分享] ${title}`)
      if (info.description) parts.push(info.description)
      if (info.url) parts.push(info.url)
      break
    case '6': // 文件分享
      if (title) parts.push(`[文件] ${title}`)
      break
    case '19': { // 合并转发聊天记录：递归展开，无 recorditem 时回退 des/title
      const cleanTitle = sanitizeCtrl(info.title ?? '')
      const safeTitle = PLACEHOLDERS.includes(cleanTitle.toLowerCase()) ? '' : cleanTitle
      const cleanDes = sanitizeCtrl(info.description ?? '')
      const safeDes = PLACEHOLDERS.includes(cleanDes.toLowerCase()) ? '' : cleanDes
      if (info.forwardItems && info.forwardItems.length > 0) {
        const header = `[聊天记录] ${safeTitle || '合并转发'}（共 ${info.forwardItems.length} 条）`
        const { lines: bodyLines, omitted: subOmitted } = renderForwardLines(info.forwardItems, 0, { left: FORWARD_MAX_ITEMS })
        const kept = [header]
        let used = header.length
        let omitted = subOmitted
        for (let i = 0; i < bodyLines.length; i++) {
          const line = bodyLines[i]
          if (used + line.length + 1 > FORWARD_CLIP && kept.length > 1) {
            omitted += bodyLines.length - i
            break
          }
          kept.push(line)
          used += line.length + 1
        }
        if (omitted > 0) kept.push(`…（其余 ${omitted} 条已省略）`)
        else if (info.forwardTruncated) kept.push(`…（已达安全护栏：${info.forwardTruncated}）`)
        const joined = kept.join('\n')
        parts.push(joined.length > FORWARD_CLIP ? `${joined.slice(0, FORWARD_CLIP)}…` : joined)
      } else if (safeDes) {
        const joined = safeTitle ? `[聊天记录] ${safeTitle}\n${safeDes}` : `[聊天记录]\n${safeDes}`
        parts.push(joined.length > FORWARD_CLIP ? `${joined.slice(0, FORWARD_CLIP)}…` : joined)
      } else {
        parts.push(safeTitle ? `[聊天记录] ${safeTitle}` : '[聊天记录]')
      }
      break
    }
    case '57': { // 引用回复：回复正文 + 被引原文
      const quoted = clipWithMarker(quoteDisplay(info.quotedText ?? ''), QUOTE_CLIP)
      if (quoted) parts.push(title ? `[引用] ${title}${QUOTE_SEP}${quoted}` : `[引用] ${quoted}`)
      else if (title) parts.push(`[引用] ${title}`)
      break
    }
    case '2000': // 转账
    case '2001': { // 红包：金额**不在消息体里**时只写标签，不编数字
      const amount = payAmount(info)
      parts.push(amount ? `[${info.type === '2000' ? '转账' : '红包'}] ${amount}`
        : `[${info.type === '2000' ? '转账' : '红包'}]`)
      break
    }
    default:
      if (title) parts.push(`[AppMsg] ${title}`)
      if (info.description) parts.push(info.description)
      break
  }

  return parts.join('\n') || '[链接/文件]'
}
