import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveWxStateDir } from './backend.js'
import { readJsonSafe, writeJsonAtomicSync } from './sendStore.js'

export const HUB_TOKEN_SCOPES = [
  'read',
  'media',
  'send',
  'read-state',
  'login',
  'admin',
  'calls',
] as const

export type HubTokenScope = (typeof HUB_TOKEN_SCOPES)[number]

export interface StoredScopedToken {
  id: string
  name: string
  tokenPrefix: string
  tokenHash: string
  accounts: string[]
  scopes: HubTokenScope[]
  createdAt: string
  expiresAt?: string
  revokedAt?: string
  lastUsedAt?: string
}

export interface ScopedTokenPublic {
  id: string
  name: string
  tokenPrefix: string
  accounts: string[]
  scopes: HubTokenScope[]
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}

interface TokenStoreFile {
  version: 1
  tokens: StoredScopedToken[]
}

export interface VerifyTokenResult {
  ok: boolean
  isOwner: boolean
  tokenId?: string
  name?: string
  accounts?: string[]
  scopes?: HubTokenScope[]
  reason?: 'missing' | 'invalid' | 'revoked' | 'expired' | 'owner_required' | 'scope_denied' | 'account_denied'
}

export function hashToken(rawToken: string): string {
  return createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex')
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function hubTokensStorePath(stateDir?: string): string {
  return join(resolveWxStateDir(stateDir), 'hub-tokens.json')
}

export function hubOwnerTokenPath(stateDir?: string): string {
  return join(resolveWxStateDir(stateDir), 'hub-owner-token')
}

function tryChmod600(filePath: string): void {
  if (process.platform === 'win32') return
  try { chmodSync(filePath, 0o600) } catch { /* ignore */ }
}

export function ensureHubOwnerToken(stateDir?: string): { token: string; path: string; created: boolean } {
  const p = hubOwnerTokenPath(stateDir)
  if (existsSync(p)) {
    const existing = readFileSync(p, 'utf8').trim()
    if (existing.length >= 24) {
      return { token: existing, path: p, created: false }
    }
  }
  const token = `wxo_${randomBytes(32).toString('hex')}`
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
  tryChmod600(p)
  return { token, path: p, created: true }
}

function loadStore(stateDir?: string): TokenStoreFile {
  const p = hubTokensStorePath(stateDir)
  const res = readJsonSafe<TokenStoreFile>(
    p,
    (raw) => {
      if (!raw || typeof raw !== 'object') return null
      const obj = raw as Record<string, unknown>
      if (!Array.isArray(obj.tokens)) return null
      return { version: 1, tokens: obj.tokens as StoredScopedToken[] }
    },
    { version: 1, tokens: [] },
    { backupCorrupt: true },
  )
  return res.data
}

function saveStore(store: TokenStoreFile, stateDir?: string): void {
  const p = hubTokensStorePath(stateDir)
  writeJsonAtomicSync(p, store)
  tryChmod600(p)
}

function toPublic(rec: StoredScopedToken): ScopedTokenPublic {
  return {
    id: rec.id,
    name: rec.name,
    tokenPrefix: rec.tokenPrefix,
    accounts: [...rec.accounts],
    scopes: [...rec.scopes],
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt || null,
    revokedAt: rec.revokedAt || null,
    lastUsedAt: rec.lastUsedAt || null,
  }
}

export function normalizeScopes(rawScopes: string[]): HubTokenScope[] {
  const allowed = new Set<string>(HUB_TOKEN_SCOPES)
  const out = new Set<HubTokenScope>()
  for (const s of rawScopes) {
    const clean = String(s || '').trim().toLowerCase()
    if (!clean) continue
    if (!allowed.has(clean)) {
      throw new Error(`未知 token scope: ${clean}（可选: ${HUB_TOKEN_SCOPES.join(', ')}）`)
    }
    out.add(clean as HubTokenScope)
  }
  if (out.size === 0) {
    throw new Error('至少需要指定一个 token scope（如 read）')
  }
  return [...out]
}

export function createScopedToken(opts: {
  name: string
  accounts?: string[]
  scopes: string[]
  expiresInDays?: number
  expiresAt?: string
  stateDir?: string
}): { token: string; record: ScopedTokenPublic } {
  const name = String(opts.name || '').trim()
  if (!name) throw new Error('token 名称不能为空')
  const scopes = normalizeScopes(opts.scopes)
  const accounts = (opts.accounts && opts.accounts.length > 0 ? opts.accounts : ['*'])
    .map((a) => String(a || '').trim())
    .filter(Boolean)
  if (accounts.length === 0) accounts.push('*')

  let expiresAt: string | undefined
  if (opts.expiresAt?.trim()) {
    const ms = Date.parse(opts.expiresAt.trim())
    if (!Number.isFinite(ms)) throw new Error(`无效的 expiresAt 时间: ${opts.expiresAt}`)
    expiresAt = new Date(ms).toISOString()
  } else if (opts.expiresInDays !== undefined && opts.expiresInDays > 0) {
    expiresAt = new Date(Date.now() + opts.expiresInDays * 86_400_000).toISOString()
  }

  const secret = `wxk_${randomBytes(24).toString('hex')}`
  const id = `tok_${randomBytes(8).toString('hex')}`
  const stored: StoredScopedToken = {
    id,
    name,
    tokenPrefix: secret.slice(0, 10),
    tokenHash: hashToken(secret),
    accounts,
    scopes,
    createdAt: new Date().toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
  }
  const store = loadStore(opts.stateDir)
  store.tokens.push(stored)
  saveStore(store, opts.stateDir)
  return { token: secret, record: toPublic(stored) }
}

export function listScopedTokens(stateDir?: string): ScopedTokenPublic[] {
  return loadStore(stateDir).tokens.map(toPublic)
}

export function revokeScopedToken(id: string, stateDir?: string): { ok: boolean; record?: ScopedTokenPublic } {
  const store = loadStore(stateDir)
  const rec = store.tokens.find((t) => t.id === id)
  if (!rec) return { ok: false }
  if (!rec.revokedAt) {
    rec.revokedAt = new Date().toISOString()
    saveStore(store, stateDir)
  }
  return { ok: true, record: toPublic(rec) }
}

export function extractBearerToken(header: string | undefined): string | null {
  const raw = String(header ?? '')
  const space = raw.indexOf(' ')
  if (space < 0) return null
  if (raw.slice(0, space).toLowerCase() !== 'bearer') return null
  const val = raw.slice(space + 1).trim()
  return val || null
}

export function verifyHubToken(
  authHeader: string | undefined,
  opts: {
    ownerToken: string
    requiredScope?: HubTokenScope
    accountId?: string
    requireOwner?: boolean
    stateDir?: string
    touchLastUsed?: boolean
  },
): VerifyTokenResult {
  const presented = extractBearerToken(authHeader)
  if (!presented) return { ok: false, isOwner: false, reason: 'missing' }

  const presentedHash = hashToken(presented)
  const ownerHash = hashToken(opts.ownerToken)
  if (opts.ownerToken && timingSafeHexEqual(presentedHash, ownerHash)) {
    return {
      ok: true,
      isOwner: true,
      name: 'owner',
      accounts: ['*'],
      scopes: [...HUB_TOKEN_SCOPES],
    }
  }

  if (opts.requireOwner) {
    return { ok: false, isOwner: false, reason: 'owner_required' }
  }

  const store = loadStore(opts.stateDir)
  const match = store.tokens.find((t) => timingSafeHexEqual(presentedHash, t.tokenHash))
  if (!match) return { ok: false, isOwner: false, reason: 'invalid' }
  if (match.revokedAt) return { ok: false, isOwner: false, reason: 'revoked', tokenId: match.id, name: match.name }
  if (match.expiresAt && Date.parse(match.expiresAt) <= Date.now()) {
    return { ok: false, isOwner: false, reason: 'expired', tokenId: match.id, name: match.name }
  }
  if (opts.requiredScope && !match.scopes.includes(opts.requiredScope)) {
    return { ok: false, isOwner: false, reason: 'scope_denied', tokenId: match.id, name: match.name, scopes: match.scopes }
  }
  if (opts.accountId && !match.accounts.includes('*') && !match.accounts.includes(opts.accountId)) {
    return { ok: false, isOwner: false, reason: 'account_denied', tokenId: match.id, name: match.name, accounts: match.accounts }
  }

  if (opts.touchLastUsed !== false) {
    match.lastUsedAt = new Date().toISOString()
    try { saveStore(store, opts.stateDir) } catch { /* non-fatal */ }
  }

  return {
    ok: true,
    isOwner: false,
    tokenId: match.id,
    name: match.name,
    accounts: [...match.accounts],
    scopes: [...match.scopes],
  }
}
