import test from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '../src/types.js'
import { buildContextBlocks, formatContextBlocks } from '../src/wx/context.js'

function mkMsg(localId: number, createTime: number, content: string, isSend = 0): Message {
  return {
    localId,
    serverId: String(localId),
    localType: 1,
    createTime,
    isSend,
    senderUsername: isSend ? null : 'wxid_other',
    content,
    rawContent: content,
    parsedContent: content,
  }
}

test('buildContextBlocks 正确截取边界并自动合并重叠与相邻窗口', () => {
  const msgs = [
    mkMsg(1, 1000, 'm1'),
    mkMsg(2, 1060, 'm2 命中A'),
    mkMsg(3, 1120, 'm3'),
    mkMsg(4, 1180, 'm4 命中B'),
    mkMsg(5, 1240, 'm5'),
    mkMsg(6, 1300, 'm6'),
    mkMsg(7, 1360, 'm7'),
    mkMsg(8, 1420, 'm8'),
    mkMsg(9, 1480, 'm9 命中C'),
    mkMsg(10, 1540, 'm10'),
  ]

  // radius=1: hit(idx=1)->[0,2], hit(idx=3)->[2,4] 相邻合并为 [0,4]; hit(idx=8)->[7,9] 独立块
  const blocks = buildContextBlocks('测试群', msgs, [
    { localId: 2, createTime: 1060 },
    { localId: 4, createTime: 1180 },
    { localId: 9, createTime: 1480 },
  ], 1)

  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].items.length, 5)
  assert.equal(blocks[0].items[1].isHit, true)
  assert.equal(blocks[0].items[3].isHit, true)
  assert.equal(blocks[0].items[2].isHit, false)
  assert.equal(blocks[1].items.length, 3)
  assert.equal(blocks[1].items[1].isHit, true)

  const text = formatContextBlocks(blocks, 'text', { query: ['命中'] })
  assert.match(text, />>> .*m2 命中A/)
  assert.match(text, /\n---\n/)

  const parsed = JSON.parse(formatContextBlocks(blocks, 'json', { query: ['命中'] }))
  assert.equal(parsed.success, true)
  assert.equal(parsed.blockCount, 2)
  assert.equal(parsed.totalMessages, 8)
})
