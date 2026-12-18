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
  if (/^CIGAB[A-Za-z0-9+/=]{12,}$/.test(compact)) return true
  return false
}

function isWecomMobileCachePath(value: string): boolean {
  return /^\/storage\/emulated\/\d+\//.test(value.trim())
}

function isWecomCdnImageUrl(value: string): boolean {
  return /^https?:\/\/(?:[^/]+\.)?wework\.qpic\.cn(?:\/|$)/i.test(value.trim())
}

function isWecomMetadataNoise(value: string): boolean {
  return isOpaqueIdentifier(value) || isWecomMobileCachePath(value) || isWecomCdnImageUrl(value)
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
    const textBytes = contentFields.find((f) => f.wireType === 2 && f.field === 1)
    if (!textBytes || textBytes.wireType !== 2) return null
    const text = tryUtf8Strict(textBytes.bytes)
    if (text === null) return null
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
    if (!seen.has(v)) {
      seen.add(v)
      deduped.push(v)
    }
  }
  const withoutMobileCache = deduped.filter((v) => !isWecomMobileCachePath(v))
  const pool = withoutMobileCache.length > 0 ? withoutMobileCache : deduped
  const hasReadable = pool.some((v) => !isWecomMetadataNoise(v))
  const filtered = hasReadable ? pool.filter((v) => !isWecomMetadataNoise(v)) : withoutMobileCache
  if (filtered.length === 0) return null
  return filtered.slice(0, 12).join('\n')
}

export interface DecodedWecomPayload {
  text?: string
  mediaType?: string
  mediaFileName?: string
  appTitle?: string
  appDescription?: string
  appUrl?: string
  size?: number
  md5?: string
}

export function decodeWecomMessagePayload(
  rawType: string | number,
  raw: Uint8Array,
  voiceText?: string | null,
): DecodedWecomPayload {
  const t = String(rawType ?? '').trim()

  if (t === '2063') {
    return { text: '消息已撤回' }
  }

  // Image (14, 29)
  if (t === '14' || t === '29') {
    const fields = parseProtobufFields(raw)
    if (fields) {
      let name: string | undefined
      for (const f of fields) {
        if (f.wireType !== 2) continue
        const s = tryUtf8Strict(f.bytes)
        if (!s) continue
        if (t === '14' && f.field === 2) {
          const base = s.replace(/\\/g, '/').split('/').pop() || ''
          name = cleanReadableText(base) || undefined
        }
      }
      return {
        mediaType: '图片',
        mediaFileName: name,
        text: name ? `[图片: ${name}]` : '[图片]',
      }
    }
    return { mediaType: '图片', text: '[图片]' }
  }

  // File (15, 20)
  if (t === '20' || t === '15') {
    const fields = parseProtobufFields(raw)
    if (fields) {
      let name: string | undefined
      let size: number | undefined
      let md5: string | undefined
      for (const f of fields) {
        if (f.field === 2 && f.wireType === 2) {
          const s = tryUtf8Strict(f.bytes)
          if (s) name = cleanReadableText(s) || undefined
        } else if (f.field === 4 && f.wireType === 0) {
          size = Number(f.intVal)
        } else if (f.field === 10 && f.wireType === 2) {
          const s = tryUtf8Strict(f.bytes)
          if (s && /^[0-9a-fA-F]{32}$/.test(s)) md5 = s.toLowerCase()
        }
      }
      if (name) {
        return {
          mediaType: '文件',
          mediaFileName: name,
          size,
          md5,
          text: `[文件: ${name}]`,
        }
      }
    }
  }

  // Voice (16)
  if (t === '16') {
    const transcript = voiceText ? cleanReadableText(voiceText) : null
    return {
      mediaType: '语音',
      text: transcript ? `[语音转文字] ${transcript}` : '[语音]',
    }
  }

  // Video (23, 43)
  if (t === '23' || t === '43') {
    const vals = decodeWecomValues(raw)
    const name = vals.find((v) => /\.(mp4|mov|avi|mkv)$/i.test(v))
    return {
      mediaType: '视频',
      mediaFileName: name,
      text: name ? `[视频: ${name}]` : '[视频]',
    }
  }

  // JSON payload fallback
  const asText = tryUtf8Strict(raw)
  if (asText && asText.trimStart().startsWith('{')) {
    try {
      const obj = JSON.parse(asText) as Record<string, unknown>
      if (obj && typeof obj === 'object') {
        const text =
          (typeof obj.text === 'string' && cleanReadableText(obj.text)) ||
          (typeof obj.content === 'string' && cleanReadableText(obj.content)) ||
          (typeof obj.title === 'string' && cleanReadableText(obj.title)) ||
          (typeof obj.name === 'string' && cleanReadableText(obj.name)) ||
          undefined
        const appTitle = typeof obj.title === 'string' ? cleanReadableText(obj.title) || undefined : undefined
        const appDescription =
          typeof obj.description === 'string' ? cleanReadableText(obj.description) || undefined : undefined
        const appUrl = typeof obj.url === 'string' ? obj.url : undefined
        if (text || appTitle) {
          return { text: text || appTitle, appTitle, appDescription, appUrl }
        }
      }
    } catch {
      // fall through to protobuf text extraction
    }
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

export function decodeWecomUserProfile(id: string, raw: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {}
  const fields = parseProtobufFields(raw)
  if (!fields) return out
  const idMatch = fields.some((f) => f.field === 1 && f.wireType === 0 && f.intVal.toString() === id)
  if (!idMatch) return out

  for (const f of fields) {
    if (f.wireType !== 2) continue
    const text = tryUtf8Strict(f.bytes)?.trim()
    if (text && !/[ \r\n\t]/.test(text) === false && text.length <= 2048) {
      // ignore control check below
    }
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
