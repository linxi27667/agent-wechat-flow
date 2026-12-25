import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'

export const MAX_DESKTOP_FILE_BYTES = 100 * 1024 * 1024
export const MAX_WEBHOOK_IMAGE_BYTES = 2 * 1024 * 1024

export interface InspectedOutboundFile {
  absPath: string
  sizeBytes: number
  sha256: string
  detectedFormat: string
}

const FORBIDDEN_PATH_SEGMENTS = [
  '/.ssh/',
  '/.gnupg/',
  '/.aws/',
  '/.kube/',
  '/.weflow-cli/keys/',
]

const FORBIDDEN_FILE_NAMES = new Set([
  'keys.enc',
  'send-ledger.json',
  'webhooks.json',
  'risk-cooldown.json',
  'contacts.local.toml',
  'host_keys.json',
  'chat_auth_keys.json',
])

const FORBIDDEN_EXTS = new Set([
  '.pem',
  '.key',
  '.pfx',
  '.p12',
  '.kdbx',
])

const DANGEROUS_EXEC_EXTS = new Set([
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.js',
  '.scr',
  '.msi',
  '.com',
])

const DOCUMENT_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.zip'])

function normSlashLower(p: string): string {
  return `/${p.replace(/\\/g, '/').toLowerCase()}/`
}

function assertSafeOutboundPath(absPath: string): void {
  const candidates = [absPath]
  try {
    const real = realpathSync(absPath)
    if (resolve(real) !== resolve(absPath)) candidates.push(real)
  } catch {
    // ignore realpath error here; statSync/existsSync checks below handle missing files
  }

  for (const cand of candidates) {
    const norm = normSlashLower(cand)
    for (const seg of FORBIDDEN_PATH_SEGMENTS) {
      if (norm.includes(seg)) {
        throw new Error(`安全门禁拦截：禁止外发敏感目录内的文件 (${basename(absPath)})`)
      }
    }
    const base = basename(cand).toLowerCase()
    if (base === '.env' || base.startsWith('.env.')) {
      throw new Error(`安全门禁拦截：禁止外发环境变量密钥文件 (${basename(absPath)})`)
    }
    if (FORBIDDEN_FILE_NAMES.has(base)) {
      throw new Error(`安全门禁拦截：禁止外发本地凭据或台账文件 (${basename(absPath)})`)
    }
    const ext = extname(base)
    if (FORBIDDEN_EXTS.has(ext)) {
      throw new Error(`安全门禁拦截：禁止外发私钥/证书文件 (${basename(absPath)})`)
    }
    if (
      (ext === '.db' || ext === '.sqlite' || ext === '.sqlite3' || base.endsWith('.db-wal') || base.endsWith('.db-shm'))
      && (norm.includes('/xwechat_files/') || norm.includes('/wxwork/') || norm.includes('/db_storage/'))
    ) {
      throw new Error(`安全门禁拦截：禁止外发聊天客户端本地数据库文件 (${basename(absPath)})`)
    }
  }
}

function hasPngValidChunks(buf: Buffer): boolean {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) return false
  let offset = 8
  let sawIhdr = false
  let sawIdat = false
  let sawIend = false
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const chunkEnd = offset + 12 + len
    if (chunkEnd > buf.length) return false
    if (offset === 8 && type !== 'IHDR') return false
    if (type === 'IHDR') sawIhdr = true
    if (type === 'IDAT') sawIdat = true
    if (type === 'IEND') {
      sawIend = true
      break
    }
    offset = chunkEnd
  }
  return sawIhdr && sawIdat && sawIend
}

function hasJpegValidStructure(buf: Buffer): boolean {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return false
  // Check trailing EOI (FF D9), tolerating trailing whitespace/padding up to 64 bytes
  const scanStart = Math.max(2, buf.length - 64)
  for (let i = buf.length - 2; i >= scanStart; i--) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd9) return true
  }
  return false
}

function hasGifValidStructure(buf: Buffer): boolean {
  if (buf.length < 14) return false
  const hdr = buf.subarray(0, 6).toString('ascii')
  if (hdr !== 'GIF87a' && hdr !== 'GIF89a') return false
  return buf[buf.length - 1] === 0x3b
}

function hasWebpValidStructure(buf: Buffer): boolean {
  if (buf.length < 16) return false
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF') return false
  if (buf.subarray(8, 12).toString('ascii') !== 'WEBP') return false
  const chunk = buf.subarray(12, 16).toString('ascii')
  return chunk === 'VP8 ' || chunk === 'VP8L' || chunk === 'VP8X'
}

function hasBmpValidStructure(buf: Buffer): boolean {
  return buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d
}

function isExecutableMagic(buf: Buffer): boolean {
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true // MZ
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true // ELF
  return false
}

function detectImageFormat(buf: Buffer): string | null {
  if (hasPngValidChunks(buf)) return 'png'
  if (hasJpegValidStructure(buf)) return 'jpeg'
  if (hasGifValidStructure(buf)) return 'gif'
  if (hasWebpValidStructure(buf)) return 'webp'
  if (hasBmpValidStructure(buf)) return 'bmp'
  return null
}

function computeFileSha256(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex')
}

function readHeadAndTail(absPath: string, sizeBytes: number): { head: Buffer; tail: Buffer } {
  const headLen = Math.min(sizeBytes, 4096)
  const tailLen = Math.min(sizeBytes, 2048)
  const head = Buffer.alloc(headLen)
  const tail = Buffer.alloc(tailLen)
  const fd = openSync(absPath, 'r')
  try {
    readSync(fd, head, 0, headLen, 0)
    readSync(fd, tail, 0, tailLen, Math.max(0, sizeBytes - tailLen))
  } finally {
    closeSync(fd)
  }
  return { head, tail }
}

/**
 * Inspect outbound media/file attachment for path safety, size bounds, magic/structure integrity, and SHA-256.
 */
export function inspectOutboundFile(
  filePath: string,
  itemType: 'image' | 'file' | 'sticker',
  channel: 'desktop' | 'webhook' = 'desktop',
): InspectedOutboundFile {
  const rawPath = String(filePath || '').trim()
  if (!rawPath) {
    throw new Error(`${itemType} 消息缺少文件路径`)
  }
  const absPath = resolve(rawPath)
  if (!existsSync(absPath)) {
    throw new Error(`文件不存在: ${absPath}`)
  }
  assertSafeOutboundPath(absPath)

  const st = statSync(absPath)
  if (!st.isFile() || st.size <= 0) {
    throw new Error(`文件必须是空字节以上的普通文件: ${absPath}`)
  }
  const maxBytes = channel === 'webhook' && itemType === 'image' ? MAX_WEBHOOK_IMAGE_BYTES : MAX_DESKTOP_FILE_BYTES
  if (st.size > maxBytes) {
    const label = channel === 'webhook' && itemType === 'image' ? '2MB' : '100MB'
    throw new Error(`文件 ${basename(absPath)} 超过 ${label} 上限`)
  }

  let detectedFormat = 'binary'
  if (itemType === 'image' || itemType === 'sticker') {
    const buf = readFileSync(absPath)
    const fmt = detectImageFormat(buf)
    if (!fmt) {
      throw new Error(`图片文件结构校验失败（不支持或已损坏/截断）: ${basename(absPath)}`)
    }
    if (channel === 'webhook' && fmt !== 'png' && fmt !== 'jpeg') {
      throw new Error(`企微 Webhook 图片仅支持 PNG 或 JPEG 格式（收到 ${fmt.toUpperCase()}）: ${basename(absPath)}`)
    }
    detectedFormat = fmt
    const sha256 = createHash('sha256').update(buf).digest('hex')
    return { absPath, sizeBytes: st.size, sha256, detectedFormat }
  }

  const ext = extname(absPath).toLowerCase()
  const { head, tail } = readHeadAndTail(absPath, st.size)
  if (DOCUMENT_EXTS.has(ext) && isExecutableMagic(head)) {
    throw new Error(`安全门禁拦截：文档扩展名 (${ext}) 内容实际为可执行文件 (${basename(absPath)})`)
  }
  if (DANGEROUS_EXEC_EXTS.has(ext)) {
    throw new Error(`安全门禁拦截：禁止发送危险可执行脚本或程序 (${basename(absPath)})`)
  }
  if (ext === '.pdf') {
    if (!head.includes(Buffer.from('%PDF-', 'ascii')) || !tail.includes(Buffer.from('%%EOF', 'ascii'))) {
      throw new Error(`PDF 文件结构校验失败（缺少 %PDF- 或 %%EOF 标记）: ${basename(absPath)})`)
    }
    detectedFormat = 'pdf'
  } else if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx' || ext === '.zip') {
    const isPk = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05) && (head[3] === 0x04 || head[3] === 0x06)
    if (!isPk) {
      throw new Error(`压缩文档结构校验失败（缺少 ZIP/OOXML PK 魔数）: ${basename(absPath)}`)
    }
    detectedFormat = ext.slice(1)
  }

  return {
    absPath,
    sizeBytes: st.size,
    sha256: computeFileSha256(absPath),
    detectedFormat,
  }
}

export function verifyFileIntegrity(expected: { absPath: string; sizeBytes: number; sha256: string }): {
  ok: boolean
  error?: string
} {
  try {
    if (!existsSync(expected.absPath)) {
      return { ok: false, error: `附件文件在派发前已丢失: ${basename(expected.absPath)}` }
    }
    const st = statSync(expected.absPath)
    if (!st.isFile() || st.size !== expected.sizeBytes) {
      return { ok: false, error: `附件文件大小在预检后发生变化: ${basename(expected.absPath)}` }
    }
    const actualSha = computeFileSha256(expected.absPath)
    if (actualSha !== expected.sha256) {
      return { ok: false, error: `附件文件 SHA-256 在预检后发生变化: ${basename(expected.absPath)}` }
    }
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: `附件完整性复核异常: ${String(err?.message || err)}` }
  }
}
