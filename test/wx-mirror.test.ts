import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '../src/types.js'
import { mergeMirrorEntries, writeMirrorSnapshot } from '../src/wx/mirror.js'
import { assertSafeOutputPath, findEnclosingGitRepo } from '../src/wx/safety.js'

function mkMsg(localId: number, createTime: number, content: string): Message {
  return {
    localId,
    serverId: String(localId),
    localType: 1,
    createTime,
    isSend: 0,
    senderUsername: 'wxid_demo',
    content,
    rawContent: content,
    parsedContent: content,
  }
}

test('安全门禁拦截写入 Git 仓库，显式 allowGitRepo 才放行', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'wx-safe-'))
  try {
    const fakeRepo = join(tempRoot, 'my-repo')
    mkdirSync(join(fakeRepo, '.git'), { recursive: true })
    const nested = join(fakeRepo, 'sub', 'out')

    assert.equal(findEnclosingGitRepo(nested), fakeRepo)
    assert.throws(() => assertSafeOutputPath(nested), /安全门禁拦截/)
    assert.equal(assertSafeOutputPath(nested, { allowGitRepo: true }), nested)

    const outside = join(tempRoot, 'outside-mirror')
    assert.equal(findEnclosingGitRepo(outside), null)
    assert.equal(assertSafeOutputPath(outside), outside)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('writeMirrorSnapshot 按月落盘、生成 INDEX.md，并保证二次增量幂等去重', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'wx-mirror-'))
  try {
    const outDir = join(tempRoot, 'mirror')
    const tsNov = Math.floor(new Date(2026, 10, 15, 10, 0, 0).getTime() / 1000)
    const tsDec1 = Math.floor(new Date(2026, 11, 10, 9, 0, 0).getTime() / 1000)
    const tsDec2 = Math.floor(new Date(2026, 11, 11, 9, 30, 0).getTime() / 1000)

    const first = writeMirrorSnapshot(outDir, [
      {
        username: 'wxid_alice',
        displayName: 'Alice:项目/对接',
        type: 'dm',
        messages: [mkMsg(1, tsNov, '11月消息'), mkMsg(2, tsDec1, '12月第一条')],
      },
    ])

    assert.equal(first.success, true)
    assert.equal(first.sessionsProcessed, 1)
    assert.equal(first.newMessagesWritten, 2)
    assert.ok(existsSync(join(outDir, 'INDEX.md')))
    assert.ok(existsSync(join(outDir, 'dm', 'Alice_项目_对接', '2026-11.md')))
    assert.ok(existsSync(join(outDir, 'dm', 'Alice_项目_对接', '2026-12.md')))

    // 重复写入完全相同的消息：新增数应为 0
    const replay = writeMirrorSnapshot(outDir, [
      {
        username: 'wxid_alice',
        displayName: 'Alice:项目/对接',
        type: 'dm',
        messages: [mkMsg(2, tsDec1, '12月第一条')],
      },
    ])
    assert.equal(replay.newMessagesWritten, 0)

    // 增量追加一条 12 月新消息：总数应精确等于 3（含 11 月 1 条 + 12 月 2 条）
    const inc = writeMirrorSnapshot(outDir, [
      {
        username: 'wxid_alice',
        displayName: 'Alice:项目/对接',
        type: 'dm',
        messages: [mkMsg(2, tsDec1, '12月第一条'), mkMsg(3, tsDec2, '12月第二条')],
      },
    ])
    assert.equal(inc.newMessagesWritten, 1)
    const decText = readFileSync(join(outDir, 'dm', 'Alice_项目_对接', '2026-12.md'), 'utf8')
    assert.match(decText, /12月第一条/)
    assert.match(decText, /12月第二条/)
    const idxText = readFileSync(join(outDir, 'INDEX.md'), 'utf8')
    assert.match(idxText, /\| dm \| Alice:项目\/对接 \| .* \| 3 \| `dm\/Alice_项目_对接\/` \|/)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('mergeMirrorEntries 按 createTime:localId 去重并按时间正序排序', () => {
  const { merged, added } = mergeMirrorEntries(
    [{ localId: 2, createTime: 200, sender: 'a', isSend: false, type: 'type:1', content: 'old2' }],
    [
      { localId: 2, createTime: 200, sender: 'a', isSend: false, type: 'type:1', content: 'old2' },
      { localId: 1, createTime: 100, sender: 'b', isSend: true, type: 'type:1', content: 'new1' },
    ],
  )
  assert.equal(added, 1)
  assert.equal(merged.length, 2)
  assert.equal(merged[0].localId, 1)
  assert.equal(merged[1].localId, 2)
})
