import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  computeWxSessionStamp,
  loadWxSessionDiskCache,
  saveWxSessionDiskCache,
} from '../src/wx/sessionCache.js'
import type { ChatSession } from '../src/types.js'

test('wx/sessionCache 在 DB 或 WAL 文件变更时自动失效并在一致时毫秒复用', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-session-cache-test-'))
  const prevLocalAppData = process.env.LOCALAPPDATA
  const prevNoCache = process.env.WX_NO_CACHE
  process.env.LOCALAPPDATA = dir
  delete process.env.WX_NO_CACHE

  try {
    const storageRoot = join(dir, 'db_storage')
    const msgDir = join(storageRoot, 'message')
    const sessDir = join(storageRoot, 'session')
    const contactDir = join(storageRoot, 'contact')
    mkdirSync(msgDir, { recursive: true })
    mkdirSync(sessDir, { recursive: true })
    mkdirSync(contactDir, { recursive: true })

    const ntDbPath = join(msgDir, 'message_0.db')
    const sessDbPath = join(sessDir, 'session.db')
    const contactDbPath = join(contactDir, 'contact.db')
    writeFileSync(ntDbPath, 'msg')
    writeFileSync(sessDbPath, 'sess-v1')
    writeFileSync(contactDbPath, 'contact-v1')

    const stamp1 = computeWxSessionStamp(ntDbPath, contactDbPath)
    assert.notEqual(stamp1, '-|-|-|-')
    assert.equal(loadWxSessionDiskCache(ntDbPath, contactDbPath), null)

    const sampleSessions: ChatSession[] = [
      {
        username: 'wxid_demo123',
        displayName: '测试联系人',
        type: 0,
        unreadCount: 1,
        summary: '你好',
        sortTimestamp: 1797600000,
        lastTimestamp: 1797600000,
      },
    ]
    saveWxSessionDiskCache(ntDbPath, contactDbPath, sampleSessions)

    const loaded = loadWxSessionDiskCache(ntDbPath, contactDbPath)
    assert.ok(loaded)
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].displayName, '测试联系人')

    // Mutate session.db-wal -> stamp changes -> cache misses automatically
    writeFileSync(`${sessDbPath}-wal`, 'wal-delta-bytes')
    assert.notEqual(computeWxSessionStamp(ntDbPath, contactDbPath), stamp1)
    assert.equal(loadWxSessionDiskCache(ntDbPath, contactDbPath), null)

    // WX_NO_CACHE=1 bypasses cache
    saveWxSessionDiskCache(ntDbPath, contactDbPath, sampleSessions)
    process.env.WX_NO_CACHE = '1'
    assert.equal(loadWxSessionDiskCache(ntDbPath, contactDbPath), null)
  } finally {
    process.env.LOCALAPPDATA = prevLocalAppData
    if (prevNoCache === undefined) delete process.env.WX_NO_CACHE
    else process.env.WX_NO_CACHE = prevNoCache
    rmSync(dir, { recursive: true, force: true })
  }
})
