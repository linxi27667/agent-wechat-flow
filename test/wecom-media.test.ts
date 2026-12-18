import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { copyMatchedWecomMedia, indexWecomCacheFiles, locateWecomMedia } from '../src/wecom/media.js'
import type { WecomMessageWithSender } from '../src/wecom/store.js'

test('wecom/media 按月份+文件名、全局文件名及 MD5 stem 定位本地缓存并支持安全拷贝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-media-test-'))
  try {
    const accountRoot = join(dir, 'account')
    const fileMonthDir = join(accountRoot, 'Cache', 'File', '2026-12', 'hash1')
    const oldFileMonthDir = join(accountRoot, 'Cache', 'File', '2025-01', 'hash0')
    const imageMonthDir = join(accountRoot, 'Cache', 'Image', '2026-12', 'thumb')
    mkdirSync(fileMonthDir, { recursive: true })
    mkdirSync(oldFileMonthDir, { recursive: true })
    mkdirSync(imageMonthDir, { recursive: true })

    const targetPdf = join(fileMonthDir, '方案评审.pdf')
    const decoyPdf = join(oldFileMonthDir, '方案评审.pdf')
    const md5Img = join(imageMonthDir, '0123456789abcdef0123456789abcdef_t.jpg')
    writeFileSync(targetPdf, 'pdf-new-content')
    writeFileSync(decoyPdf, 'pdf-old-content')
    writeFileSync(md5Img, 'jpeg-bytes')

    const idx = indexWecomCacheFiles(accountRoot)
    assert.equal(idx.allCount, 3)

    // 2026-12-10 12:00:00 UTC -> month 2026-12
    const decSec = Math.floor(new Date(2026, 11, 10, 12, 0, 0).getTime() / 1000)
    const msgs: WecomMessageWithSender[] = [
      {
        localId: 101,
        talkerId: 0,
        type: 15,
        subType: 0,
        isSend: 0,
        createTime: decSec,
        source: '',
        parsedContent: '[文件: 方案评审.pdf]',
        rawContent: '',
        mediaType: '文件',
        mediaFileName: '方案评审.pdf',
      },
      {
        localId: 102,
        talkerId: 0,
        type: 14,
        subType: 0,
        isSend: 1,
        createTime: decSec + 5,
        source: '',
        parsedContent: '[图片]',
        rawContent: '',
        mediaType: '图片',
        mediaHints: ['0123456789abcdef0123456789abcdef'],
      },
    ]

    const located = locateWecomMedia(accountRoot, msgs)
    assert.equal(located.items.length, 2)
    assert.equal(located.items[0].path, targetPdf)
    assert.equal(located.items[0].matchedBy, 'month+name')
    assert.equal(located.items[1].path, md5Img)
    assert.equal(located.items[1].matchedBy, 'md5-hint')

    assert.equal(located.mediaMap[`101:${decSec}`].kind, 'file')
    assert.equal(located.mediaMap[`101:${decSec}`].path, targetPdf)
    assert.equal(located.mediaMap[`102:${decSec + 5}`].kind, 'image')

    const exportDir = join(dir, 'exported')
    const copied = copyMatchedWecomMedia(located.items, exportDir)
    assert.equal(copied.length, 2)
    assert.equal(existsSync(copied[0].copiedPath), true)
    assert.equal(existsSync(copied[1].copiedPath), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
