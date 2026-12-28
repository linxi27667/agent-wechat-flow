import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectWechatRecFiles } from '../src/wx/doc.js'

test('collectWechatRecFiles 发现 Rec/F/<idx> 文档并跳过 Img 缓存与临时文件', () => {
  const root = mkdtempSync(join(tmpdir(), 'wx-rec-doc-'))
  try {
    const fDir = join(root, 'a'.repeat(32), '2026-12', 'Rec', '0123456789abcdef', 'F', '1')
    const imgDir = join(root, 'a'.repeat(32), '2026-12', 'Rec', '0123456789abcdef', 'Img')
    mkdirSync(fDir, { recursive: true })
    mkdirSync(imgDir, { recursive: true })
    const docFile = join(fDir, 'sample (1).docx')
    writeFileSync(docFile, Buffer.from('PK\x03\x04content'))
    writeFileSync(join(fDir, 'sample (1).docx.tmp'), Buffer.from('partial'))
    writeFileSync(join(fDir, 'sample (1).docx.downloading'), Buffer.from('partial'))
    writeFileSync(join(imgDir, '0'), Buffer.from('image-bytes'))

    const out: Array<{ path: string; mtimeMs: number }> = []
    collectWechatRecFiles(root, out)
    assert.equal(out.length, 1)
    assert.equal(out[0].path, docFile)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
