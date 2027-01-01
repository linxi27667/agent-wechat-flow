import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decodeDocumentConversationMeta,
  decodeWecomMessagePayload,
  decodeWecomMetadataBody,
  decodeWecomUserProfile,
  isOpaqueIdentifier,
  normalizeWecomTimestampSec,
  summarizeEmbeddedCardJson,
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

test('summarizeEmbeddedCardJson、isOpaqueIdentifier、视频与系统事件及 M: 文档元信息解码', () => {
  // JSON card envelope (ct=561 / 573)
  const cardJson = JSON.stringify({
    header: { title: '考勤异常提醒', subtitle: '昨日漏打卡1次' },
    horizontal_content_list: [
      { keyname: '日期', value: '2026-12-17' },
      { keyname: '状态', value: '待补卡' },
    ],
  })
  assert.equal(
    summarizeEmbeddedCardJson(cardJson),
    '考勤异常提醒 · 昨日漏打卡1次 · 日期:2026-12-17 · 状态:待补卡',
  )
  const cardPayload = decodeWecomMessagePayload(561, fieldBytes(1, Buffer.from(cardJson, 'utf8')))
  assert.equal(cardPayload.text, '[卡片] 考勤异常提醒 · 昨日漏打卡1次 · 日期:2026-12-17 · 状态:待补卡')

  // Opaque tokens & jump URIs filtered
  assert.equal(isOpaqueIdentifier('CAEQ1234567890abcdef'), true)
  assert.equal(isOpaqueIdentifier('CAMQabcdef1234567890'), true)
  assert.equal(isOpaqueIdentifier('*1*abcdef0123456789abcdef'), true)
  assert.equal(isOpaqueIdentifier('wxwork://jump?page=mail'), true)
  assert.equal(isOpaqueIdentifier('正常业务标题'), false)

  // Video (ct=23) prefers readable filename over hashes
  const videoRaw = concatBytes(
    fieldBytes(2, Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')),
    fieldBytes(3, Buffer.from('C:\\temp\\设备测试实拍.mp4', 'utf8')),
  )
  const video = decodeWecomMessagePayload(23, videoRaw)
  assert.equal(video.mediaType, '视频')
  assert.equal(video.mediaFileName, '设备测试实拍.mp4')
  assert.equal(video.text, '[视频: 设备测试实拍.mp4]')

  // Short binary interaction event (ct=1011)
  const sysEvt = decodeWecomMessagePayload(1011, Buffer.from([0x08, 0x01, 0x10, 0x02]))
  assert.equal(sysEvt.text, '[系统/交互事件]')

  // M: doc & journal metadata
  const docMetaRaw = concatBytes(
    fieldInt(1, 9001002),
    fieldBytes(4, Buffer.from('https://doc.weixin.qq.com/journal/e3_abc123', 'utf8')),
    fieldBytes(5, Buffer.from('研发日报-12月第3周', 'utf8')),
  )
  assert.deepEqual(decodeDocumentConversationMeta('M:9001002', docMetaRaw), {
    title: '研发日报-12月第3周',
    isReport: true,
  })
  assert.equal(decodeDocumentConversationMeta('R:9001002', docMetaRaw), null)
})

test('ct=573 detail_list 卡片、wwcdn 图标过滤与 ct=123 多图片/fileId 复合提取', () => {
  const hrJson = JSON.stringify({
    logo_image: { url: 'https://wwcdn.weixin.qq.com/node/wework/images/icon_____10085headicon.png' },
    card_title: { title: '待处理事项提醒' },
    detail_list: [
      { title: '待转正：', sub_title: '8人' },
      { title: '合同到期：', sub_title: '98人' },
    ],
  })
  assert.equal(
    summarizeEmbeddedCardJson(hrJson),
    '待处理事项提醒 · 待转正：8人 · 合同到期：98人',
  )

  const mixed123 = concatBytes(
    fieldBytes(1, Buffer.from('https://wwcdn.weixin.qq.com/node/wework/images/icon.png', 'utf8')),
    fieldBytes(2, Buffer.from('请查看以下两张现场截图和说明文档', 'utf8')),
    fieldBytes(3, fieldBytes(1, Buffer.from('306b020102046430620201000204df8f849b02030f4df90204db752fb70204', 'utf8'))),
    fieldBytes(4, fieldBytes(2, Buffer.from('现场图1.png', 'utf8'))),
    fieldBytes(5, fieldBytes(2, Buffer.from('现场图2.png', 'utf8'))),
  )
  const decoded123 = decodeWecomMessagePayload(123, mixed123)
  assert.equal(decoded123.text, '请查看以下两张现场截图和说明文档\n现场图1.png\n现场图2.png')
  assert.equal(decoded123.fileIds?.length, 1)
  assert.deepEqual(decoded123.mediaFileNames, ['现场图1.png', '现场图2.png'])
})

test('decodeWecomMessagePayload 解码企微富文本 kind=5 @成员段并对齐回读格式', () => {
  // kind=5 (@member): field1=5, field2={ field1=userId, field2=displayName }
  const atWithoutPrefix = fieldBytes(1, concatBytes(
    fieldInt(1, 5),
    fieldBytes(2, concatBytes(fieldInt(1, 1688850000000123n), fieldBytes(2, Buffer.from('陈工 ', 'utf8')))),
  ))
  const atWithPrefix = fieldBytes(1, concatBytes(
    fieldInt(1, 5),
    fieldBytes(2, concatBytes(fieldInt(1, 1688850000000456n), fieldBytes(2, Buffer.from('@林经理 ', 'utf8')))),
  ))
  const bodySeg = fieldBytes(1, concatBytes(
    fieldInt(1, 0),
    fieldBytes(2, fieldBytes(1, Buffer.from('请确认最终方案', 'utf8'))),
  ))
  const decoded = decodeWecomMessagePayload(2, concatBytes(atWithoutPrefix, atWithPrefix, bodySeg))
  assert.equal(decoded.text, '@陈工 @林经理 请确认最终方案')
})
