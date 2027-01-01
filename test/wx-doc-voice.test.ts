import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readChatDocument, resolveDocPythonCommand } from '../src/wx/doc.js'
import { getPythonCommand } from '../src/utils/python.js'

test('readChatDocument 支持纯文本与内建 stdlib PPTX 正文提取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wx-doc-test-'))
  try {
    const txtPath = join(dir, 'notes.md')
    writeFileSync(txtPath, '# 验收记录\n第一条：PLC 通信已联调通过。', 'utf8')
    const txtRes = await readChatDocument(txtPath, { maxChars: 2000 })
    assert.equal(txtRes.ok, true)
    assert.equal(txtRes.format, '.md')
    assert.match(txtRes.text, /PLC 通信已联调通过/)

    // Build minimal .pptx via Python zipfile
    const pptxPath = join(dir, 'demo.pptx')
    const py = resolveDocPythonCommand()
    const pyArgs = [
      ...(py === 'py' ? ['-3'] : []),
      '-c',
      `import zipfile, sys
p = sys.argv[1]
xml = '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>HelloSlideText</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
with zipfile.ZipFile(p, 'w') as z:
    z.writestr('ppt/slides/slide1.xml', xml)`,
      pptxPath,
    ]
    execFileSync(py, pyArgs, { windowsHide: true })
    const pptRes = await readChatDocument(pptxPath, { maxChars: 2000 })
    assert.equal(pptRes.ok, true)
    assert.equal(pptRes.format, '.pptx')
    assert.match(pptRes.text, /HelloSlideText/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nt_decrypt._extract_wx_voice_text 准确解码 short 与 >=128 字节长语音转文字 protobuf', () => {
  const py = getPythonCommand()
  const out = execFileSync(
    py,
    [
      '-c',
      `import sys, json
sys.path.insert(0, r'scripts')
import nt_decrypt as nd

def varint(n):
    b = bytearray()
    while n >= 0x80:
        b.append((n & 0x7f) | 0x80)
        n >>= 7
    b.append(n)
    return bytes(b)

def make_packed(text):
    utf = text.encode('utf-8')
    inner = b'\\x08\\x02\\x12' + varint(len(utf)) + utf
    return b'\\x08\\x01\\x10\\x01\\x2a' + varint(len(inner)) + inner + b'\\x58\\x00'

short_txt = nd._extract_wx_voice_text(make_packed('收到马上处理'))
long_src = '测试长语音转文字分段内容，' * 12
long_txt = nd._extract_wx_voice_text(make_packed(long_src))
bad = nd._extract_wx_voice_text(b'\\x08\\x02\\x10\\x01X\\x00')
print(json.dumps({'short': short_txt, 'long_ok': long_txt == long_src, 'bad': bad}, ensure_ascii=True))`,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    },
  )
  const parsed = JSON.parse(out.trim())
  assert.equal(parsed.short, '收到马上处理')
  assert.equal(parsed.long_ok, true)
  assert.equal(parsed.bad, null)
})
