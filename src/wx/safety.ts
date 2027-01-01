import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * 向上遍历目录祖先，检查目标路径是否位于某个 Git 仓库内（存在 `.git` 目录或文件）。
 */
export function findEnclosingGitRepo(targetPath: string): string | null {
  let current = resolve(targetPath)
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * 安全输出路径门禁：禁止意外把聊天记录或解密媒体写入 Git 仓库或 Obsidian 知识库，
 * 除非调用方显式传入 `allowGitRepo: true`。
 */
export function assertSafeOutputPath(targetPath: string, opts: { allowGitRepo?: boolean } = {}): string {
  const abs = resolve(String(targetPath || '').trim())
  if (!abs) throw new Error('输出路径不能为空')
  if (!opts.allowGitRepo) {
    const repo = findEnclosingGitRepo(abs)
    if (repo) {
      throw new Error(
        `安全门禁拦截：禁止将私人聊天数据或媒体写入 Git 仓库 (${repo})。请改用外部目录，或显式加 --allow-git-repo`,
      )
    }
  }
  return abs
}

export function defaultExternalMediaDir(safeName: string): string {
  const clean = String(safeName || 'media').trim() || 'media'
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(base, 'agent-wechat-flow', 'media', clean)
  }
  return join(homedir(), '.cache', 'agent-wechat-flow', 'media', clean)
}

export function writeSafeOutputFile(
  outPath: string,
  content: string,
  opts: { allowGitRepo?: boolean } = {},
): string {
  const abs = assertSafeOutputPath(outPath, opts)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
  return abs
}

const SECRET_RULES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /(?:密码|口令|验证码|密钥|passw(?:or)?d|\bpwd\b|\b[AS]K\b(?=\s*[:：=])|passphrase|secret|token|api[_-]?key|cookie|\bPIN\b)\s*(?:是|为|is)?\s*[:：=]?\s*[^\s,，。;；]{3,}/gi,
  /\b(?:sk|ghp|gho|ghs|glpat|xox[abprs]|AKIA)[-_]?[A-Za-z0-9_-]{12,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
  /\b(?=[A-Za-z0-9+/]*\d)(?=[A-Za-z0-9+/]*[A-Za-z])[A-Za-z0-9+/]{32,}={0,2}/g,
  /([?&](?:key|token|secret|sig|signature|access_token)=)[^&\s]+/gi,
]

/**
 * Mask obvious secrets/tokens/credentials in labels, summaries, ledgers, and error strings.
 * Outbound message bodies themselves are never mutated by this helper.
 */
export function maskSecrets(text: string): string {
  return SECRET_RULES.reduce((s, re) => s.replace(re, '[凭据已隐藏]'), String(text || ''))
}
