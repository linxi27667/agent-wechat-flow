import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { configService } from '../services/configService.js'
import { loadCacheMappingIndex } from '../wecom/media.js'
import { wecomService } from '../wecom/service.js'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { getPythonCommand } from '../utils/python.js'
import { createPythonProcessEnv } from '../utils/pythonProcessEnv.js'
import type { WxFormat } from './format.js'

const execFileAsync = promisify(execFile)

export interface DocReadResult {
  ok: boolean
  path: string
  format: string
  text: string
  chars: number
  truncated: boolean
  scanned: boolean
  pages: number | null
  renderedPages: string[]
  error?: string
}

let cachedDocPy: string | null = null

export function resolveDocPythonCommand(): string {
  if (cachedDocPy) return cachedDocPy
  const candidates = process.platform === 'win32'
    ? ['python', 'py', getPythonCommand()]
    : [getPythonCommand(), 'python3', 'python']

  for (const cmd of candidates) {
    try {
      const args = cmd === 'py'
        ? ['-3', '-c', 'import fitz; print("ok")']
        : ['-c', 'import fitz; print("ok")']
      const res = spawnSync(cmd, args, {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
      })
      if (res.status === 0 && String(res.stdout || '').includes('ok')) {
        cachedDocPy = cmd
        return cmd
      }
    } catch {
      // try next interpreter
    }
  }
  cachedDocPy = getPythonCommand()
  return cachedDocPy
}

export async function readChatDocument(
  filePath: string,
  opts: {
    maxChars?: number
    renderScannedDir?: string
    maxPages?: number
  } = {},
): Promise<DocReadResult> {
  const pkgRoot = resolvePackageRoot(import.meta.url)
  const script = join(pkgRoot, 'scripts', 'read_document.py')
  const py = resolveDocPythonCommand()
  const baseArgs = [script, '--path', filePath, '--json']
  if (opts.maxChars && opts.maxChars > 0) baseArgs.push('--max-chars', String(opts.maxChars))
  if (opts.renderScannedDir) baseArgs.push('--render-scanned-dir', opts.renderScannedDir)
  if (opts.maxPages && opts.maxPages > 0) baseArgs.push('--max-pages', String(opts.maxPages))
  const finalArgs = py === 'py' ? ['-3', ...baseArgs] : baseArgs

  const { stdout } = await execFileAsync(py, finalArgs, {
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: createPythonProcessEnv({}),
  })
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const jsonLine = [...lines].reverse().find((l) => l.startsWith('{')) || '{}'
  const raw = JSON.parse(jsonLine) as {
    ok?: boolean
    found_path?: string
    format?: string
    text?: string
    chars?: number
    truncated?: boolean
    scanned?: boolean
    pages?: number | null
    rendered_pages?: string[]
    error?: string
  }
  return {
    ok: Boolean(raw.ok),
    path: raw.found_path || filePath,
    format: raw.format || '',
    text: raw.text || '',
    chars: Number(raw.chars || 0),
    truncated: Boolean(raw.truncated),
    scanned: Boolean(raw.scanned),
    pages: raw.pages ?? null,
    renderedPages: Array.isArray(raw.rendered_pages) ? raw.rendered_pages : [],
    error: raw.error,
  }
}

function collectFilesRecursive(dir: string, depth: number, out: Array<{ path: string; mtimeMs: number }>): void {
  if (depth > 4 || !existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      collectFilesRecursive(full, depth + 1, out)
    } else if (e.isFile()) {
      try {
        const st = statSync(full)
        if (st.size > 0) out.push({ path: full, mtimeMs: st.mtimeMs })
      } catch {
        // ignore stat failure
      }
    }
  }
}

export function collectWechatRecFiles(
  attachRoot: string,
  out: Array<{ path: string; mtimeMs: number }>,
): void {
  if (!existsSync(attachRoot)) return
  let talkers
  try {
    talkers = readdirSync(attachRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const t of talkers) {
    if (!t.isDirectory()) continue
    const tDir = join(attachRoot, t.name)
    let months
    try {
      months = readdirSync(tDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const m of months) {
      if (!m.isDirectory()) continue
      const recDir = join(tDir, m.name, 'Rec')
      if (!existsSync(recDir)) continue
      let recIds
      try {
        recIds = readdirSync(recDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const r of recIds) {
        if (!r.isDirectory()) continue
        const fDir = join(recDir, r.name, 'F')
        if (!existsSync(fDir)) continue
        let idxDirs
        try {
          idxDirs = readdirSync(fDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const idx of idxDirs) {
          if (!idx.isDirectory()) continue
          const leafDir = join(fDir, idx.name)
          let files
          try {
            files = readdirSync(leafDir, { withFileTypes: true })
          } catch {
            continue
          }
          for (const f of files) {
            if (!f.isFile()) continue
            const low = f.name.toLowerCase()
            if (low.endsWith('.tmp') || low.endsWith('.downloading')) continue
            const full = join(leafDir, f.name)
            try {
              const st = statSync(full)
              if (st.size > 0) out.push({ path: full, mtimeMs: st.mtimeMs })
            } catch {
              // ignore stat failure
            }
          }
        }
      }
    }
  }
}

export async function findChatDocumentByName(
  keyword: string,
  source: 'wechat' | 'wecom' | 'all',
): Promise<Array<{ source: 'wechat' | 'wecom'; name: string; path: string; mtimeMs: number }>> {
  const kw = keyword.trim().toLowerCase()
  const candidates: Array<{ source: 'wechat' | 'wecom'; name: string; path: string; mtimeMs: number }> = []
  const seenPath = new Set<string>()

  const pushHit = (src: 'wechat' | 'wecom', p: string, mtimeMs?: number) => {
    const low = p.toLowerCase()
    if (seenPath.has(low) || !existsSync(p)) return
    const name = basename(p)
    if (kw && !name.toLowerCase().includes(kw) && !low.includes(kw)) return
    seenPath.add(low)
    let mt = mtimeMs ?? 0
    if (!mt) {
      try {
        mt = statSync(p).mtimeMs
      } catch {
        mt = 0
      }
    }
    candidates.push({ source: src, name, path: p, mtimeMs: mt })
  }

  if (source === 'wecom' || source === 'all') {
    try {
      const accountRoot = await wecomService.getAccountRoot()
      const mapping = loadCacheMappingIndex(accountRoot)
      for (const entry of mapping.byKey.values()) {
        if (entry.kind === 'file') pushHit('wecom', entry.path)
      }
      const list: Array<{ path: string; mtimeMs: number }> = []
      collectFilesRecursive(join(accountRoot, 'Cache', 'File'), 0, list)
      for (const f of list) pushHit('wecom', f.path, f.mtimeMs)
    } catch {
      // ignore if WeCom not initialized
    }
  }

  if (source === 'wechat' || source === 'all') {
    try {
      const ntDb = configService.get('ntDbPath')
      if (ntDb) {
        const accountRoot = join(ntDb, '..', '..', '..')
        const list: Array<{ path: string; mtimeMs: number }> = []
        collectFilesRecursive(join(accountRoot, 'msg', 'file'), 0, list)
        collectWechatRecFiles(join(accountRoot, 'msg', 'attach'), list)
        for (const f of list) pushHit('wechat', f.path, f.mtimeMs)
      }
    } catch {
      // ignore if WeChat not initialized
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates
}

export function formatDocResult(
  doc: DocReadResult,
  format: WxFormat,
  candidates: Array<{ source: string; name: string; path: string }> = [],
): string {
  if (format === 'json' || format === 'jsonl') {
    return JSON.stringify({
      success: doc.ok,
      ...doc,
      ...(candidates.length > 1 ? { candidates: candidates.slice(0, 10) } : {}),
    }, null, format === 'json' ? 2 : undefined)
  }

  const lines: string[] = []
  if (format === 'md') {
    lines.push(`## 文档: ${basename(doc.path)}`)
    lines.push(`- 路径: \`${doc.path}\` | 类型: \`${doc.format}\` | 字数: ${doc.chars}${doc.pages ? ` | 页数: ${doc.pages}` : ''}${doc.scanned ? ' | **纯扫描件**' : ''}`)
  } else {
    lines.push(`[文档] ${basename(doc.path)} | ${doc.path}`)
    lines.push(`信息: format=${doc.format} | chars=${doc.chars}${doc.pages ? ` | pages=${doc.pages}` : ''}${doc.scanned ? ' | SCANNED_PDF' : ''}${doc.truncated ? ' | truncated=true' : ''}`)
  }

  if (candidates.length > 1) {
    lines.push(`同名候选(${candidates.length}): ${candidates.slice(0, 5).map((c) => c.path).join(' ; ')}`)
  }
  if (doc.renderedPages.length > 0) {
    lines.push(`扫描页渲染PNG:\n${doc.renderedPages.map((p, i) => `  ${i + 1}. ${p}`).join('\n')}`)
  }
  if (doc.text.trim()) {
    lines.push('')
    lines.push(doc.text.trim())
  } else if (doc.scanned && doc.renderedPages.length === 0) {
    lines.push('')
    lines.push('(该 PDF 为纯扫描图片型文档且无文本层，可加 --render-scanned 渲染高清页面 PNG 供视觉读取)')
  }
  return lines.join('\n')
}
