// Wire-format protobuf and message-payload decoder for Enterprise WeChat (WXWork 5.x).
// Based on MIT-licensed TorbenXiong/wecom-archive source_protobuf.rs & source_messages.rs.

export type ProtobufField =
  | { field: number; wireType: 0; intVal: bigint }
  | { field: number; wireType: 2; bytes: Uint8Array }
  | { field: number; wireType: 1 | 5 }

function readVarint(buf: Uint8Array, state: { offset: number }): bigint | null {
  let value = 0n
  let shift = 0n
  for (let i = 0; i < 10; i++) {
    if (state.offset >= buf.length) return null
    const byte = buf[state.offset++]
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return value
    shift += 7n
  }
  return null
}

export function parseProtobufFields(raw: Uint8Array): ProtobufField[] | null {
  if (!raw || raw.length === 0) return null
  const state = { offset: 0 }
  const fields: ProtobufField[] = []
  while (state.offset < raw.length) {
    const tag = readVarint(raw, state)
    if (tag === null) return null
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    if (!Number.isFinite(field) || field <= 0) return null
    if (wire === 0) {
      const intVal = readVarint(raw, state)
      if (intVal === null) return null
      fields.push({ field, wireType: 0, intVal })
    } else if (wire === 1) {
      if (state.offset + 8 > raw.length) return null
      state.offset += 8
      fields.push({ field, wireType: 1 })
    } else if (wire === 2) {
      const lenBig = readVarint(raw, state)
      if (lenBig === null || lenBig < 0n || lenBig > BigInt(raw.length - state.offset)) return null
      const len = Number(lenBig)
      const bytes = raw.subarray(state.offset, state.offset + len)
      state.offset += len
      fields.push({ field, wireType: 2, bytes })
    } else if (wire === 5) {
      if (state.offset + 4 > raw.length) return null
      state.offset += 4
      fields.push({ field, wireType: 5 })
    } else {
      return null
    }
  }
  return fields.length > 0 ? fields : null
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export function tryUtf8Strict(bytes: Uint8Array): string | null {
  if (!bytes || bytes.length === 0) return null
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return null
  }
}

export function cleanReadableText(value: string): string | null {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\n' || ch === '\r' || ch === '\t') {
      out += ch
    } else if (code >= 0x20 && code !== 0x7f && ch !== '\ufffd') {
      out += ch
    }
  }
  const trimmed = out.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readableProtobufSegment(raw: Uint8Array): string | null {
  if (raw.includes(0)) return null
  const text = tryUtf8Strict(raw)
  if (!text) return null
  return cleanReadableText(text)
}

function parseProtobufText(raw: Uint8Array, depth: number, out: string[]): boolean {
  if (!raw || raw.length === 0 || depth > 4) return false
  const fields = parseProtobufFields(raw)
  if (!fields) return false
  for (const f of fields) {
    if (f.wireType !== 2) continue
    const nested: string[] = []
    if (parseProtobufText(f.bytes, depth + 1, nested) && nested.length > 0) {
      out.push(...nested)
    } else {
      const text = readableProtobufSegment(f.bytes)
      if (text) out.push(text)
    }
  }
  return true
}

export function isOpaqueIdentifier(value: string): boolean {
  const compact = value.trim()
  if (!compact) return false
  if (/^\d+$/.test(compact)) return true
  if (compact.length >= 24 && /^[0-9a-fA-F-]+$/.test(compact)) return true
  if (/^C(?:AEQ|AMQ|IGAB)[A-Za-z0-9+/=_-]{8,}$/.test(compact)) return true
  if (/^\*1\*[A-Za-z0-9+/=_-]{16,}/.test(compact)) return true
  if (/^wxwork:\/\/jump\b/i.test(compact)) return true
  return false
}

function isMobileCachePath(value: string): boolean {
  const s = value.trim()
  return /^\/storage\/emulated\/\d+\//i.test(s) || /^\/data\/user\/\d+\//i.test(s)
}

function isWeworkImageCdnUrl(value: string): boolean {
  const s = value.trim()
  return (
    /^https?:\/\/wework\.qpic\.cn\//i.test(s) ||
    /^https?:\/\/wwcdn\.weixin\.qq\.com\/node\/wework\/images\//i.test(s)
  )
}

function isMediaFileNameCandidate(value: string): string | null {
  const s = value.trim()
  if (!s || s.startsWith('http://') || s.startsWith('https://') || isMobileCachePath(s)) return null
  const base = s.replace(/\\/g, '/').split('/').pop()?.trim() || ''
  if (!base || base.length > 180) return null
  if (/\.(?:png|jpe?g|gif|webp|bmp|heic|pdf|docx?|xlsx?|xlsm|pptx?|csv|txt|md|zip|rar|7z|dwg|mp4|mov|avi|mkv|m4v|aac|mp3|silk|opus|wav)$/i.test(base)) {
    return cleanReadableText(base)
  }
  return null
}

function extractEmbeddedMediaRefs(raw: Uint8Array): {
  fileIds: string[]
  md5Hints: string[]
  mediaFileNames: string[]
} {
  const fileIds: string[] = []
  const md5Hints: string[] = []
  const mediaFileNames: string[] = []
  const seenFile = new Set<string>()
  const seenMd5 = new Set<string>()
  const seenName = new Set<string>()

  const walk = (buf: Uint8Array, depth: number) => {
    if (!buf || buf.length === 0 || depth > 5) return
    const fields = parseProtobufFields(buf)
    if (!fields) return
    for (const f of fields) {
      if (f.wireType !== 2) continue
      const s = tryUtf8Strict(f.bytes)?.trim()
      if (s) {
        if ((/^30[0-9a-fA-F]{40,}$/.test(s) || /^\*1\*[A-Za-z0-9+/=_-]{16,}/.test(s)) && !seenFile.has(s)) {
          seenFile.add(s)
          fileIds.push(s)
          continue
        }
        if (/^[0-9a-fA-F]{32}$/.test(s)) {
          const low = s.toLowerCase()
          if (!seenMd5.has(low)) {
            seenMd5.add(low)
            md5Hints.push(low)
          }
          continue
        }
        const fname = isMediaFileNameCandidate(s)
        if (fname && !seenName.has(fname.toLowerCase())) {
          seenName.add(fname.toLowerCase())
          mediaFileNames.push(fname)
          continue
        }
      }
      walk(f.bytes, depth + 1)
    }
  }
  walk(raw, 0)
  return { fileIds, md5Hints, mediaFileNames }
}

/**
 * Extracts concise human-readable titles/summaries from WeCom JSON card envelopes
 * (attendance notifications, salary slips, admin notices, approval cards, etc.).
 */
export function summarizeEmbeddedCardJson(rawJson: string): string | null {
  const trimmed = rawJson.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  let obj: any
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null

  const parts: string[] = []
  const pushStr = (v: unknown) => {
    if (typeof v !== 'string') return
    const cleaned = cleanReadableText(v)
    if (cleaned && !parts.includes(cleaned)) parts.push(cleaned)
  }

  pushStr(obj.header?.title)
  pushStr(obj.header?.subtitle)
  pushStr(obj.main_title?.title)
  pushStr(obj.main_title?.desc)
  pushStr(obj.card_desc?.title)
  pushStr(obj.card_desc?.desc)
  pushStr(obj.source_icon_desc?.desc)
  pushStr(typeof obj.card_title === 'string' ? obj.card_title : obj.card_title?.title)
  pushStr(obj.card_title?.sub_title)
  pushStr(obj.title)
  pushStr(obj.title_span?.text || obj.title_span)
  pushStr(obj.sub_title)
  pushStr(obj.sub_title_span?.text || obj.sub_title_span)
  pushStr(obj.quote_info?.title)
  pushStr(obj.text)
  pushStr(obj.content)
  pushStr(obj.description || obj.desc)

  if (Array.isArray(obj.detail_list)) {
    for (const item of obj.detail_list.slice(0, 4)) {
      if (item && typeof item === 'object') {
        const k = cleanReadableText(String(item.title || ''))
        const v = cleanReadableText(String(item.sub_title || item.desc || ''))
        if (k && v) pushStr(`${k}${k.endsWith('：') || k.endsWith(':') ? '' : ':'}${v}`)
        else if (k || v) pushStr(k || v)
      }
    }
  }

  if (Array.isArray(obj.horizontal_content_list)) {
    for (const item of obj.horizontal_content_list.slice(0, 3)) {
      if (item && typeof item === 'object') {
        const k = cleanReadableText(String(item.keyname || ''))
        const v = cleanReadableText(String(item.value || ''))
        if (k && v) pushStr(`${k}:${v}`)
        else if (v) pushStr(v)
      }
    }
  }

  if (parts.length === 0) return null
  return parts.slice(0, 5).join(' · ')
}

function normalizeMetadataSegment(rawVal: string): string | null {
  const s = rawVal.trim()
  if (!s || isOpaqueIdentifier(s) || isMobileCachePath(s)) return null
  if (s.startsWith('{') && s.endsWith('}')) {
    const summarized = summarizeEmbeddedCardJson(s)
    if (summarized) return `[卡片] ${summarized}`
    try {
      const parsed = JSON.parse(s)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return '[卡片消息]'
      }
    } catch {
      // not valid json; treat as text
    }
  }
  return cleanReadableText(s)
}

export function decodeWecomValues(raw: Uint8Array): string[] {
  if (!raw || raw.length === 0) return []
  const asUtf8 = tryUtf8Strict(raw)
  if (asUtf8 !== null) {
    const ok = [...asUtf8].every((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return ch === '\n' || ch === '\r' || ch === '\t' || (code >= 0x20 && code !== 0x7f)
    })
    if (ok) {
      const cleaned = cleanReadableText(asUtf8)
      return cleaned ? [cleaned] : []
    }
  }
  const values: string[] = []
  parseProtobufText(raw, 0, values)
  return values
}

export function decodeWecomRichSegments(raw: Uint8Array): Array<{ kind: 'text' | 'emoji'; text: string }> | null {
  const outer = parseProtobufFields(raw)
  if (!outer) return null
  const segments: Array<{ kind: 'text' | 'emoji'; text: string }> = []
  for (const item of outer) {
    if (item.wireType !== 2 || item.field !== 1) return null
    const inner = parseProtobufFields(item.bytes)
    if (!inner) return null
    let kind = 0
    let contentBytes: Uint8Array | null = null
    for (const sub of inner) {
      if (sub.wireType === 0 && sub.field === 1) kind = Number(sub.intVal)
      if (sub.wireType === 2 && sub.field === 2) contentBytes = sub.bytes
    }
    if (!contentBytes) return null
    const contentFields = parseProtobufFields(contentBytes)
    if (!contentFields) return null
    // kind=5 is an @member segment: field 1 is member ID, field 2 is "Name " without leading '@'
    const mention = kind === 5
    const textBytes = contentFields.find((f) => f.wireType === 2 && f.field === (mention ? 2 : 1))
    if (!textBytes || textBytes.wireType !== 2) return null
    const plain = tryUtf8Strict(textBytes.bytes)
    if (plain === null) return null
    const text = mention && !plain.startsWith('@') ? `@${plain}` : plain
    for (const ch of text) {
      const code = ch.codePointAt(0) ?? 0
      if (code < 0x20 && ch !== '\n' && ch !== '\r' && ch !== '\t') return null
    }
    segments.push({ kind: kind === 3 ? 'emoji' : 'text', text })
  }
  return segments.length > 0 ? segments : null
}

function decodeWecomBody(raw: Uint8Array): string | null {
  const segs = decodeWecomRichSegments(raw)
  if (segs) {
    return cleanReadableText(segs.map((s) => s.text).join(''))
  }
  const values = decodeWecomValues(raw)
  return values.length > 0 ? values.join('\n') : null
}

export function decodeWecomMetadataBody(raw: Uint8Array): string | null {
  const rawValues = decodeWecomValues(raw)
  const seen = new Set<string>()
  const deduped: string[] = []
  for (const v of rawValues) {
    const norm = normalizeMetadataSegment(v)
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      deduped.push(norm)
    }
  }
  if (deduped.length === 0) return null

  const nonCdn = deduped.filter((v) => !isWeworkImageCdnUrl(v))
  const finalList = nonCdn.length > 0 ? nonCdn : deduped
  return finalList.slice(0, 10).join('\n')
}

export interface DecodedWecomPayload {
  text?: string
  mediaType?: string
  mediaFileName?: string
  mediaFileNames?: string[]
  fileIds?: string[]
  appTitle?: string
  appDescription?: string
  appUrl?: string
  size?: number
  md5?: string
  mediaHints?: string[]
}

export function decodeWecomMessagePayload(
  rawType: string | number,
  raw: Uint8Array,
  voiceText?: string | null,
): DecodedWecomPayload {
  const t = String(rawType ?? '').trim()

  if (t === '2063') {
    return { mediaType: '事件', text: '消息已撤回' }
  }

  if (t === '1011') {
    return { mediaType: '事件', text: '[系统/交互事件]' }
  }

  // Image (14, 29)
  if (t === '14' || t === '29') {
    const fields = parseProtobufFields(raw)
    if (fields) {
      let name: string | undefined
      let fileId: string | undefined
      const hints: string[] = []
      for (const f of fields) {
        if (f.wireType !== 2) continue
        const s = tryUtf8Strict(f.bytes)?.trim()
        if (!s) continue
        if (f.field === 1 && (/^30[0-9a-fA-F]{20,}$/.test(s) || /^\*1\*[A-Za-z0-9+/=_-]{12,}/.test(s))) {
          fileId = s
        } else if (t === '14' && f.field === 2) {
          const base = s.replace(/\\/g, '/').split('/').pop() || ''
          name = cleanReadableText(base) || undefined
        } else if (
          ((t === '14' && (f.field === 8 || f.field === 10 || f.field === 30)) ||
            (t === '29' && f.field === 6)) &&
          /^[0-9a-fA-F]{32}$/.test(s)
        ) {
          hints.push(s.toLowerCase())
        }
      }
      return {
        mediaType: '图片',
        mediaFileName: name,
        fileIds: fileId ? [fileId] : undefined,
        mediaHints: hints.length > 0 ? [...new Set(hints)] : undefined,
        text: name ? `[图片: ${name}]` : '[图片]',
      }
    }
    return { mediaType: '图片', text: '[图片]' }
  }

  // Composite / multi-image (4) & mixed/quoted rich message (123)
  if (t === '4' || t === '123') {
    const meta = decodeWecomMetadataBody(raw)
    const refs = extractEmbeddedMediaRefs(raw)
    const hasRefs = refs.fileIds.length > 0 || refs.md5Hints.length > 0 || refs.mediaFileNames.length > 0
    return {
      ...(t === '4' || hasRefs ? { mediaType: '图片' } : {}),
      ...(refs.mediaFileNames.length > 0
        ? { mediaFileName: refs.mediaFileNames[0], mediaFileNames: refs.mediaFileNames }
        : {}),
      ...(refs.fileIds.length > 0 ? { fileIds: refs.fileIds } : {}),
      ...(refs.md5Hints.length > 0 ? { mediaHints: refs.md5Hints } : {}),
      text: meta
        ? (t === '4' ? `[复合图片/图文] ${meta}` : meta)
        : (t === '4' ? '[图文/复合消息]' : '[复合消息]'),
    }
  }

  // File (15, 20)
  if (t === '20' || t === '15') {
    const fields = parseProtobufFields(raw)
    if (fields) {
      let name: string | undefined
      let fileId: string | undefined
      let size: number | undefined
      let md5: string | undefined
      for (const f of fields) {
        if (f.field === 1 && f.wireType === 2) {
          const s = tryUtf8Strict(f.bytes)?.trim()
          if (s && (/^30[0-9a-fA-F]{20,}$/.test(s) || /^\*1\*[A-Za-z0-9+/=_-]{12,}/.test(s))) {
            fileId = s
          }
        } else if (f.field === 2 && f.wireType === 2) {
          const s = tryUtf8Strict(f.bytes)
          if (s) name = cleanReadableText(s) || undefined
        } else if (f.field === 4 && f.wireType === 0) {
          size = Number(f.intVal)
        } else if (f.field === 10 && f.wireType === 2) {
          const s = tryUtf8Strict(f.bytes)
          if (s && /^[0-9a-fA-F]{32}$/.test(s)) md5 = s.toLowerCase()
        }
      }
      if (name || fileId) {
        return {
          mediaType: '文件',
          mediaFileName: name,
          fileIds: fileId ? [fileId] : undefined,
          size,
          md5,
          mediaHints: md5 ? [md5] : undefined,
          text: name ? `[文件: ${name}]` : '[文件]',
        }
      }
    }
  }

  // Voice (16)
  if (t === '16') {
    const transcript = voiceText ? cleanReadableText(voiceText) : null
    const fields = parseProtobufFields(raw)
    let fileId: string | undefined
    let fname: string | undefined
    let md5: string | undefined
    if (fields) {
      for (const f of fields) {
        if (f.wireType !== 2) continue
        const s = tryUtf8Strict(f.bytes)?.trim()
        if (!s) continue
        if (f.field === 1 && (/^30[0-9a-fA-F]{20,}$/.test(s) || /^\*1\*[A-Za-z0-9+/=_-]{12,}/.test(s))) {
          fileId = s
        } else if (f.field === 2 && /\.silk$/i.test(s)) {
          fname = cleanReadableText(s) || undefined
        } else if ((f.field === 8 || f.field === 10) && /^[0-9a-fA-F]{32}$/.test(s)) {
          md5 = s.toLowerCase()
        }
      }
    }
    return {
      mediaType: '语音',
      mediaFileName: fname,
      fileIds: fileId ? [fileId] : undefined,
      md5,
      mediaHints: md5 ? [md5] : undefined,
      text: transcript ? `[语音转文字] ${transcript}` : '[语音]',
    }
  }

  // Video (23, 43)
  if (t === '23' || t === '43') {
    const refs = extractEmbeddedMediaRefs(raw)
    const rawVals = decodeWecomValues(raw)
    let baseName: string | undefined
    for (const v of rawVals) {
      if (/\.(mp4|mov|avi|mkv|m4v)$/i.test(v)) {
        const last = v.replace(/\\/g, '/').split('/').pop()
        if (last) {
          baseName = cleanReadableText(last) || undefined
          break
        }
      }
    }
    return {
      mediaType: '视频',
      mediaFileName: baseName,
      fileIds: refs.fileIds.length > 0 ? refs.fileIds : undefined,
      mediaHints: refs.md5Hints.length > 0 ? refs.md5Hints : undefined,
      text: baseName ? `[视频: ${baseName}]` : '[视频]',
    }
  }

  // Pure JSON envelope
  const asText = tryUtf8Strict(raw)
  if (asText && asText.trimStart().startsWith('{')) {
    const summary = summarizeEmbeddedCardJson(asText)
    return { appTitle: summary || '卡片消息', text: summary ? `[卡片] ${summary}` : '[卡片消息]' }
  }

  if (t === '2' || t === '0' || t === '1') {
    const body = decodeWecomBody(raw)
    if (body) return { text: body }
  }

  const metaBody = decodeWecomMetadataBody(raw)
  if (t === '13') {
    return {
      appTitle: metaBody || undefined,
      text: metaBody ? `[链接/卡片] ${metaBody}` : '[链接/卡片]',
    }
  }

  if (metaBody) {
    return { text: metaBody }
  }
  return {}
}

/**
 * Decodes WeCom `M:*` document / journal conversation titles from `conversation_table.type_content`.
 */
export function decodeDocumentConversationMeta(
  conversationId: string,
  raw: Uint8Array,
): { title: string; isReport: boolean } | null {
  const entityStr = conversationId.startsWith('M:') ? conversationId.slice(2).trim() : ''
  if (!/^\d+$/.test(entityStr)) return null
  const entityId = BigInt(entityStr)
  const fields = parseProtobufFields(raw)
  if (!fields) return null

  let entityMatches = false
  let url: string | null = null
  let title: string | null = null

  for (const f of fields) {
    if (f.field === 1 && f.wireType === 0 && f.intVal === entityId) {
      entityMatches = true
    } else if (f.field === 4 && f.wireType === 2) {
      url = tryUtf8Strict(f.bytes)?.trim() || null
    } else if (f.field === 5 && f.wireType === 2) {
      title = cleanReadableText(tryUtf8Strict(f.bytes) || '')
    }
  }

  if (!entityMatches || !url || !url.startsWith('https://doc.weixin.qq.com/') || !title) {
    return null
  }
  return {
    title: title.slice(0, 128),
    isReport: url.startsWith('https://doc.weixin.qq.com/journal/'),
  }
}

export function decodeWecomUserProfile(id: string, raw: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {}
  const fields = parseProtobufFields(raw)
  if (!fields) return out
  const idMatch = fields.some((f) => f.field === 1 && f.wireType === 0 && f.intVal.toString() === id)
  if (!idMatch) return out

  for (const f of fields) {
    if (f.wireType !== 2) continue
    const text = tryUtf8Strict(f.bytes)?.trim()
    if (text && text.length <= 2048 && ![...text].some((c) => {
      const cp = c.codePointAt(0) ?? 0
      return cp < 0x20 && c !== '\n' && c !== '\t'
    })) {
      if ((f.field === 3 || f.field === 17) && text.includes('@') && !/\s/.test(text)) {
        out.email ??= text
      } else if (f.field === 5) {
        out.mobile ??= text
      } else if (f.field === 6 && /^\d{3,20}$/.test(text.replace(/[\s+\-()]/g, ''))) {
        out.phone ??= text
      } else if (f.field === 22) {
        out.englishName ??= text
      } else if (f.field === 50) {
        out.signature ??= text
      } else if (f.field === 55) {
        out.position ??= text
      }
    }
    if (f.field === 33) {
      const outer = parseProtobufFields(f.bytes) || []
      for (const entry of outer) {
        if (entry.field !== 1 || entry.wireType !== 2) continue
        const attrs = parseProtobufFields(entry.bytes) || []
        const label = attrs.find((a) => a.field === 1 && a.wireType === 2)
        const val = attrs.find((a) => a.field === 2 && a.wireType === 2)
        if (!label || label.wireType !== 2 || !val || val.wireType !== 2) continue
        const labelStr = cleanReadableText(tryUtf8Strict(label.bytes) || '')
        const valStr = cleanReadableText(tryUtf8Strict(val.bytes) || '')
        if (!labelStr || !valStr || labelStr.length > 128) continue
        const keyMap: Record<string, string> = {
          手机: 'mobile',
          手机号: 'mobile',
          手机号码: 'mobile',
          座机: 'officePhone',
          办公电话: 'officePhone',
          电话: 'phone',
          联系电话: 'phone',
          邮箱: 'email',
          电子邮箱: 'email',
          企业邮箱: 'email',
          工号: 'employeeNo',
          员工编号: 'employeeNo',
          员工工号: 'employeeNo',
          部门: 'department',
          企业: 'organization',
          公司: 'organization',
          职位: 'position',
          职务: 'position',
          地址: 'address',
          英文名: 'englishName',
        }
        out[keyMap[labelStr] || `custom:${labelStr}`] = valStr
      }
    }
  }
  return out
}

export function normalizeWecomTimestampSec(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0
  const abs = Math.abs(raw)
  if (abs < 100_000_000_000) return Math.floor(raw) // seconds
  if (abs < 100_000_000_000_000) return Math.floor(raw / 1_000) // ms
  if (abs < 100_000_000_000_000_000) return Math.floor(raw / 1_000_000) // us
  return Math.floor(raw / 1_000_000_000) // ns
}
