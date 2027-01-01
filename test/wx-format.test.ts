import test from 'node:test'
import assert from 'node:assert/strict'
import type { ChatSession, Contact, Message } from '../src/types.js'
import {
  classifyChatType,
  formatContacts,
  formatMessages,
  formatSearchHits,
  formatSessions,
  parseFormat,
  parseSinceToTimestamp,
  parseUntilToTimestamp,
  sanitizeFileName,
} from '../src/wx/format.js'

test('parseFormat 校验合法与非法格式', () => {
  assert.equal(parseFormat('text'), 'text')
  assert.equal(parseFormat('MD'), 'md')
  assert.equal(parseFormat('json'), 'json')
  assert.equal(parseFormat('jsonl'), 'jsonl')
  assert.throws(() => parseFormat('xml'), /--format/)
})

test('classifyChatType 正确区分个人微信与企业微信会话类型', () => {
  assert.equal(classifyChatType('123456@chatroom'), 'group')
  assert.equal(classifyChatType('gh_abcdef12345'), 'official')
  assert.equal(classifyChatType('wxid_alice'), 'dm')

  assert.equal(classifyChatType('R:10896200123'), 'group')
  assert.equal(classifyChatType('S:1001_1002'), 'dm')
  assert.equal(classifyChatType('T:78813001'), 'dm')
  assert.equal(classifyChatType('M:9001'), 'official')
  assert.equal(classifyChatType('O:5001'), 'official')
  assert.equal(classifyChatType('Y:100'), 'official')
})

test('parseSinceToTimestamp 支持相对时间、日期、日期时间和 Unix 秒', () => {
  const now = 1_700_000_000
  assert.equal(parseSinceToTimestamp('30m', now), now - 1800)
  assert.equal(parseSinceToTimestamp('24h', now), now - 86400)
  assert.equal(parseSinceToTimestamp('7d', now), now - 7 * 86400)
  assert.equal(parseSinceToTimestamp('2w', now), now - 14 * 86400)
  assert.equal(parseSinceToTimestamp('1700000000', now), 1_700_000_000)

  const localStart = parseSinceToTimestamp('2026-12-18', now)
  const expectedStart = Math.floor(new Date(2026, 11, 18, 0, 0, 0, 0).getTime() / 1000)
  assert.equal(localStart, expectedStart)

  const localEnd = parseUntilToTimestamp('2026-12-18', now)
  const expectedEnd = Math.floor(new Date(2026, 11, 18, 23, 59, 59, 0).getTime() / 1000)
  assert.equal(localEnd, expectedEnd)

  assert.throws(() => parseSinceToTimestamp('2026-02-30'), /无效日期/)
  assert.throws(() => parseSinceToTimestamp('invalid-date'), /无法解析时间/)
})

test('formatSessions 默认隐藏 wxid，--show-id 时显示，且零 ANSI', () => {
  const sessions: ChatSession[] = [
    {
      username: '111@chatroom',
      type: 2,
      unreadCount: 0,
      summary: '明天开会\n别忘了带材料',
      sortTimestamp: 1700000000,
      lastTimestamp: 1700000000,
      displayName: '研发群',
    },
    {
      username: 'wxid_secret_123',
      type: 1,
      unreadCount: 1,
      summary: '收到',
      sortTimestamp: 1700000100,
      lastTimestamp: 1700000100,
      displayName: '张三',
    },
  ]

  const text = formatSessions(sessions, 'text')
  assert.match(text, /\[group\] 研发群/)
  assert.match(text, /明天开会 \/ 别忘了带材料/)
  assert.doesNotMatch(text, /wxid_secret_123/)
  assert.doesNotMatch(text, /\x1b\[/)

  const textWithId = formatSessions(sessions, 'text', { showId: true })
  assert.match(textWithId, /wxid_secret_123/)

  const parsed = JSON.parse(formatSessions(sessions, 'json'))
  assert.equal(parsed.success, true)
  assert.equal(parsed.count, 2)
  assert.equal(parsed.sessions[0].id, undefined)
})

test('formatMessages 按时间正序输出完整文本并支持 maxChars 截断保护', () => {
  const messages: Message[] = [
    {
      localId: 2,
      serverId: '2',
      localType: 1,
      createTime: 1700000200,
      isSend: 1,
      senderUsername: null,
      content: '第二条较晚的消息，内容要足够长以触发字符预算截断测试，补充更多测试文本确保单条长度超过一百二十个字符以上以便精确验证预算截断逻辑',
      rawContent: '',
      parsedContent: '第二条较晚的消息，内容要足够长以触发字符预算截断测试，补充更多测试文本确保单条长度超过一百二十个字符以上以便精确验证预算截断逻辑',
    },
    {
      localId: 1,
      serverId: '1',
      localType: 1,
      createTime: 1700000100,
      isSend: 0,
      senderUsername: 'wxid_a',
      content: '第一条较早的消息，内容同样很长很长很长很长很长很长很长很长很长很长很长很长并且补充足够长度以确保两条合并后必然触发截断',
      rawContent: '',
      parsedContent: '第一条较早的消息，内容同样很长很长很长很长很长很长很长很长很长很长很长很长并且补充足够长度以确保两条合并后必然触发截断',
    },
  ]

  const text = formatMessages('研发群', messages, 'text')
  const firstIdx = text.indexOf('第一条较早的消息')
  const secondIdx = text.indexOf('第二条较晚的消息')
  assert.ok(firstIdx >= 0 && secondIdx > firstIdx, '应按时间正序输出')
  assert.match(text, /我: 第二条/)

  const truncated = formatMessages('研发群', messages, 'text', { maxChars: 120 })
  assert.match(truncated, /\[truncated: shown 1\/2 messages/)
  assert.match(truncated, /第二条较晚的消息/, '预算截断时应优先保留最新消息')

  const jsonTrunc = JSON.parse(formatMessages('研发群', messages, 'json', { maxChars: 240 }))
  assert.equal(jsonTrunc.success, true)
  assert.equal(jsonTrunc.truncated, true)
  assert.equal(jsonTrunc.shown, 1)
})

test('formatSearchHits 正确渲染搜索命中与 JSON 输出', () => {
  const out = formatSearchHits(
    {
      success: true,
      query: ['部署'],
      elapsedMs: 120,
      coverage: { percent: 100 },
      hits: [
        {
          talker: '111@chatroom',
          displayName: '运维群',
          kind: '群聊',
          time: 1700000300,
          localId: 10,
          snippet: '今晚准备部署新版本',
          media: { kind: '文本' },
        },
      ],
    },
    'text',
  )
  assert.match(out, /命中 1 条/)
  assert.match(out, /\[运维群\]/)
  assert.doesNotMatch(out, /111@chatroom/)
})

test('sanitizeFileName、formatContacts、倒序与媒体路径内联标注', () => {
  assert.equal(sanitizeFileName('a/b:c*d?"<>|'), 'a_b_c_d_____')
  assert.equal(sanitizeFileName('...'), 'unknown')

  const contacts: Contact[] = [
    { username: 'wxid_123', displayName: '张三', remark: '张总', nickname: '阿三' },
  ]
  const cText = formatContacts(contacts, 'text')
  assert.match(cText, /张总/)
  assert.doesNotMatch(cText, /wxid_123/)

  const msgs: Message[] = [
    { localId: 10, serverId: '10', localType: 3, createTime: 1700000100, isSend: 0, senderUsername: 'wxid_123', content: '', rawContent: '', parsedContent: '[图片]' },
    { localId: 11, serverId: '11', localType: 1, createTime: 1700000200, isSend: 1, senderUsername: null, content: '收到', rawContent: '收到', parsedContent: '收到' },
  ]
  const desc = formatMessages('张总', msgs, 'text', {
    order: 'desc',
    mediaMap: { '10:1700000100': { path: 'wxid_123_assets/img_10.jpg', kind: 'image' } },
    mediaBaseDir: 'C:\\media',
  })
  assert.ok(desc.indexOf('收到') < desc.indexOf('[图片]'), 'desc 应最新消息在前')
  assert.match(desc, /→ C:\\media[\\/]wxid_123_assets[\\/]img_10\.jpg/)
})

test('formatSessions 清理 @openim 前缀；resolveSenderLabel 识别系统消息与 multi extraPaths 渲染', () => {
  const sess = formatSessions(
    [
      {
        username: '888@chatroom',
        displayName: '测试大群',
        type: 0,
        unreadCount: 0,
        summary: '25984982265153376@openim:收到请回复',
        sortTimestamp: 1700000000,
        lastTimestamp: 1700000000,
      },
    ],
    'text',
  )
  assert.match(sess, /\[成员\]: 收到请回复/)
  assert.doesNotMatch(sess, /@openim/)

  const msgs: Message[] = [
    {
      localId: 20,
      serverId: '20',
      localType: 10000,
      createTime: 1700000100,
      isSend: 0,
      senderUsername: null,
      content: '拍了拍',
      rawContent: '拍了拍',
      parsedContent: '[应用消息] "A" 拍了拍 "B"',
    },
    {
      localId: 21,
      serverId: '21',
      localType: 123,
      createTime: 1700000200,
      isSend: 1,
      senderUsername: null,
      content: '汇总见两图',
      rawContent: '汇总见两图',
      parsedContent: '汇总见两图',
    },
  ]
  const rendered = formatMessages('测试大群', msgs, 'text', {
    mediaMap: {
      '21:1700000200': {
        kind: 'image',
        path: 'C:\\cache\\a.png',
        extraPaths: ['C:\\cache\\b.png'],
      } as any,
    },
  })
  assert.match(rendered, /\[系统\]: \[应用消息\]/)
  assert.match(rendered, /→ C:\\cache\\a\.png \| C:\\cache\\b\.png/)
})

test('formatSearchHits 保留对象型 forward 并清理控制字符', () => {
  const payload = {
    success: true,
    query: ['示例'],
    elapsedMs: 12,
    hits: [
      {
        talker: 'wxid_demo',
        displayName: '示例联系人',
        kind: '单聊',
        time: 1700000000,
        localId: 10,
        snippet: '示例群\x08联系人A: 正文',
        forward: {
          items: [
            { type: 'text', datatype: '1', source: '联系人A', time: '2026-12-04 10:19:53', title: '', desc: '要求正文' },
            { type: 'file', datatype: '8', source: '联系人A', time: '2026-12-04 10:19:54', title: '模板.docx', desc: '' },
          ],
          count: 2,
          preview: '[聊天记录] 合并转发（共 2 条）',
          truncated: null,
        },
      },
    ],
  }

  const json = JSON.parse(formatSearchHits(payload, 'json'))
  assert.equal(json.hits[0].content, '示例群 联系人A: 正文')
  assert.equal(json.hits[0].forward.count, 2)
  assert.equal(json.hits[0].forward.items[1].title, '模板.docx')

  const text = formatSearchHits(payload, 'text')
  assert.ok(!text.includes('\x08'))
  assert.match(text, /\{转发\(2条\):/)
  assert.match(text, /\[文件\] 模板\.docx/)
})
