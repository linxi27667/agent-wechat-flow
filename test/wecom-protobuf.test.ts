import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decodeWecomMessagePayload,
  decodeWecomMetadataBody,
  decodeWecomUserProfile,
  normalizeWecomTimestampSec,
} from '../src/wecom/protobuf.js'

function encodeVarint(n: bigint | number): Uint8Array {
  let v = typeof n === 'bigint' ? n : BigInt(n)
  const out: number[] = []
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  out.push(Number(v))
  return Uint8Array.from(out)
}

function fieldBytes(fieldNum: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNum << 3) | 2)
  const len = encodeVarint(payload.length)
  const out = new Uint8Array(tag.length + len.length + payload.length)
  out.set(tag, 0)
  out.set(len, tag.length)
  out.set(payload, tag.length + len.length)
  return out
}

function fieldInt(fieldNum: number, val: bigint | number): Uint8Array {
  const tag = encodeVarint(fieldNum << 3)
  const num = encodeVarint(val)
  const out = new Uint8Array(tag.length + num.length)
  out.set(tag, 0)
  out.set(num, tag.length)
  return out
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

test('decodeWecomMessagePayload 解码富文本、图片、文件、语音、链接与撤回', () => {
  // Rich text (type=2): field1 -> { field1=0, field2={ field1=utf8 } }
  const textLeaf = fieldBytes(1, Buffer.from('项目按期推进中', 'utf8'))
  const seg1 = fieldBytes(1, concatBytes(fieldInt(1, 0), fieldBytes(2, textLeaf)))
  const emojiLeaf = fieldBytes(1, Buffer.from('[微笑]', 'utf8'))
  const seg2 = fieldBytes(1, concatBytes(fieldInt(1, 3), fieldBytes(2, emojiLeaf)))
  const rich = decodeWecomMessagePayload(2, concatBytes(seg1, seg2))
  assert.equal(rich.text, '项目按期推进中[微笑]')

  // Image (type=14)
  const imgRaw = concatBytes(
    fieldBytes(2, Buffer.from('C:\\temp\\spec_diagram.png', 'utf8')),
    fieldBytes(8, Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')),
  )
  const img = decodeWecomMessagePayload(14, imgRaw)
  assert.equal(img.mediaType, '图片')
  assert.equal(img.mediaFileName, 'spec_diagram.png')
  assert.equal(img.text, '[图片: spec_diagram.png]')

  // File (type=15 / 20)
  const fileRaw = concatBytes(
    fieldBytes(2, Buffer.from('报销明细表.xlsx', 'utf8')),
    fieldInt(4, 24576),
    fieldBytes(10, Buffer.from('abcdef0123456789abcdef0123456789', 'utf8')),
  )
  const file = decodeWecomMessagePayload(15, fileRaw)
  assert.equal(file.mediaType, '文件')
  assert.equal(file.mediaFileName, '报销明细表.xlsx')
  assert.equal(file.size, 24576)

  // Voice (type=16) with transcription
  const voice = decodeWecomMessagePayload(16, new Uint8Array(0), '今天下午三点开会')
  assert.equal(voice.mediaType, '语音')
  assert.equal(voice.text, '[语音转文字] 今天下午三点开会')

  // Link / metadata (type=13)
  const linkRaw = concatBytes(fieldBytes(1, Buffer.from('测试周报汇总', 'utf8')))
  const link = decodeWecomMessagePayload(13, linkRaw)
  assert.equal(link.appTitle, '测试周报汇总')
  assert.match(link.text || '', /测试周报汇总/)

  // Recall (type=2063)
  const recalled = decodeWecomMessagePayload(2063, Buffer.from('12345', 'utf8'))
  assert.equal(recalled.text, '消息已撤回')
})

test('decodeWecomUserProfile 解析邮箱、职位和自定义属性', () => {
  const id = '1688850000000001'
  const attr = fieldBytes(
    1,
    concatBytes(
      fieldBytes(1, Buffer.from('工号', 'utf8')),
      fieldBytes(2, Buffer.from('GC-042', 'utf8')),
    ),
  )
  const pb = concatBytes(
    fieldInt(1, BigInt(id)),
    fieldBytes(3, Buffer.from('test@example.com', 'utf8')),
    fieldBytes(55, Buffer.from('研发工程师', 'utf8')),
    fieldBytes(33, attr),
  )
  const prof = decodeWecomUserProfile(id, pb)
  assert.equal(prof.email, 'test@example.com')
  assert.equal(prof.position, '研发工程师')
  assert.equal(prof.employeeNo, 'GC-042')
})

test('normalizeWecomTimestampSec 兼容秒/毫秒/微秒/纳秒', () => {
  assert.equal(normalizeWecomTimestampSec(1797562652), 1797562652)
  assert.equal(normalizeWecomTimestampSec(1797562652123), 1797562652)
  assert.equal(normalizeWecomTimestampSec(1797562652123456), 1797562652)
  assert.equal(normalizeWecomTimestampSec(1797562652123456789), 1797562652)
})

test('decodeWecomMetadataBody 过滤手机缓存路径、wework.qpic.cn CDN 链接与 CIGAB 噪声并保留正文与文件名', () => {
  const noisyWithText = concatBytes(
    fieldBytes(1, Buffer.from('/storage/emulated/0/Android/data/com.tencent.wework/files/cache/img_01.jpg', 'utf8')),
    fieldBytes(2, Buffer.from('https://wework.qpic.cn/wwpic3az/99887766/0', 'utf8')),
    fieldBytes(3, Buffer.from('CIGABxYz1234567890abcdef', 'utf8')),
    fieldBytes(4, Buffer.from('年度项目验收清单.xlsx', 'utf8')),
    fieldBytes(5, Buffer.from('https://example.com/docs/spec', 'utf8')),
    fieldBytes(6, Buffer.from('请各位同事查收附件', 'utf8')),
  )
  assert.equal(
    decodeWecomMetadataBody(noisyWithText),
    '年度项目验收清单.xlsx\nhttps://example.com/docs/spec\n请各位同事查收附件',
  )

  // Only mobile cache path -> null
  const onlyMobileCache = concatBytes(
    fieldBytes(2, Buffer.from('/storage/emulated/0/Tencent/WeixinWork/cache/a.bin', 'utf8')),
  )
  assert.equal(decodeWecomMetadataBody(onlyMobileCache), null)

  // Only CDN URL without readable text -> preserved as fallback
  const onlyCdn = fieldBytes(2, Buffer.from('https://wework.qpic.cn/wwpic3az/12345/0', 'utf8'))
  assert.equal(decodeWecomMetadataBody(onlyCdn), 'https://wework.qpic.cn/wwpic3az/12345/0')
})
