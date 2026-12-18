import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { copyMatchedWecomMedia, indexWecomCacheFiles, locateWecomMedia } from '../src/wecom/media.js'
import { execSqliteBatch, openSqliteDb } from '../src/wecom/nodeSqlite.js'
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

test('wecom/media 通过 CacheMapping 数据库精确匹配 fileId/thumb/md5 与多附件 ct=123', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-cachemapping-'))
  try {
    const accountRoot = join(dir, 'account')
    const imgDir = join(accountRoot, 'Cache', 'Image', '2026-12')
    const fileDir = join(accountRoot, 'Cache', 'File', '2026-12')
    const mapDir = join(accountRoot, 'CacheMapping')
    mkdirSync(imgDir, { recursive: true })
    mkdirSync(fileDir, { recursive: true })
    mkdirSync(mapDir, { recursive: true })

    const thumbPath = join(imgDir, 'uuid-thumb.jpg')
    const origPath = join(imgDir, 'uuid-orig.jpg')
    const pdfPath = join(fileDir, '规格说明书.pdf')
    writeFileSync(thumbPath, 'thumb-bytes')
    writeFileSync(origPath, 'orig-bytes')
    writeFileSync(pdfPath, 'pdf-bytes')

    const mdb = openSqliteDb(join(mapDir, 'test.db'), false)
    execSqliteBatch(mdb, 'CREATE TABLE mapping (type INTEGER, key TEXT, file_name TEXT, last_modify_time INTEGER, file_md5 TEXT);')
    const ins = mdb.prepare('INSERT INTO mapping VALUES (?, ?, ?, 1797500000, ?)')
    const fid1 = '30690201020462306002010002045ac8036102030f42430204e4e69b2402046b2387fb'
    const fid2 = '30690201020462306002010002045ac8036102030f42430204e4e69b2402046b2387fc'
    ins.run(2, `${fid1}_thumb`, '2026-12\\uuid-thumb.jpg', '11111111111111111111111111111111')
    ins.run(2, fid2, '2026-12\\uuid-orig.jpg', '22222222222222222222222222222222')
    ins.run(1, '306a_pdf_key', '2026-12\\规格说明书.pdf', '33333333333333333333333333333333')
    mdb.close()

    const msgs: WecomMessageWithSender[] = [
      // 1. Missing filename image matched purely by fileId -> _thumb
      {
        localId: 201,
        talkerId: 0,
        type: 14,
        subType: 0,
        isSend: 0,
        createTime: 1797500100,
        source: '',
        parsedContent: '[图片]',
        rawContent: '',
        mediaType: '图片',
        fileIds: [fid1],
      },
      // 2. Mixed ct=123 with 2 fileIds -> both attached via extraPaths
      {
        localId: 202,
        talkerId: 0,
        type: 123,
        subType: 0,
        isSend: 1,
        createTime: 1797500200,
        source: '',
        parsedContent: '请看这两张图',
        rawContent: '',
        mediaType: '图片',
        fileIds: [fid1, fid2],
      },
      // 3. File matched by MD5 in CacheMapping
      {
        localId: 203,
        talkerId: 0,
        type: 15,
        subType: 0,
        isSend: 0,
        createTime: 1797500300,
        source: '',
        parsedContent: '[文件: 规格说明书.pdf]',
        rawContent: '',
        mediaType: '文件',
        mediaHints: ['33333333333333333333333333333333'],
      },
    ]

    const located = locateWecomMedia(accountRoot, msgs)
    assert.equal(located.items.length, 4)
    assert.equal(located.items[0].path, thumbPath)
    assert.equal(located.items[0].matchedBy, 'mapping-thumb')
    assert.equal(located.mediaMap['202:1797500200'].path, thumbPath)
    assert.deepEqual(located.mediaMap['202:1797500200'].extraPaths, [origPath])
    assert.equal(located.mediaMap['203:1797500300'].path, pdfPath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
