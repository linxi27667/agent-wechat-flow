import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { readJsonSafe, writeJsonAtomicSync } from './sendStore.js'

export type WxBackendMode = 'local' | 'protocol'

export const DEFAULT_PROTOCOL_HUB_URL = 'http://127.0.0.1:6174'
export const PROTOCOL_BAN_RISK_NOTICE =
  '2026-12-27 微信服务端已对非官方直连协议客户端（thisnick/agent-wechat）发动跨版本同步风控拉网（push -13 / renewal -100，限制扫码登录 72 小时，零发消息账号亦中招）。严禁用于主力或公司工作微信号，仅限测试小号与受控实验环境。'

export interface ProtocolBackendConfig {
  enabled: boolean
  hubUrl: string
  accountId?: string
  token?: string
  tokenEnv?: string
  allowRemote?: boolean
  banRiskAcknowledgedAt?: string
  updatedAt?: string
}

export interface ProtocolPolicyStatus {
  allowed: boolean
  source: 'default' | 'env' | 'repo_policy' | 'user_policy'
  policyPath?: string
  reason?: string
}

export interface BackendResolution {
  ok: boolean
  mode: WxBackendMode
  code?:
    | 'INVALID_BACKEND'
    | 'PROTOCOL_BACKEND_DISABLED_BY_POLICY'
    | 'PROTOCOL_BAN_RISK_UNACKNOWLEDGED'
    | 'PROTOCOL_NOT_CONFIGURED'
    | 'PROTOCOL_INVALID_URL'
  error?: string
  policy: ProtocolPolicyStatus
  config?: ProtocolBackendConfig
  resolvedToken?: string
}

export function resolveWxStateDir(overrideDir?: string): string {
  const explicit = overrideDir?.trim() || process.env.WX_STATE_DIR?.trim()
  if (explicit) return explicit
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(base, 'agent-wechat-flow')
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  return xdg ? join(xdg, 'agent-wechat-flow') : join(homedir(), '.config', 'agent-wechat-flow')
}

export function protocolConfigPath(stateDir?: string): string {
  return join(resolveWxStateDir(stateDir), 'protocol-config.json')
}

export function userProtocolPolicyPath(stateDir?: string): string {
  return join(resolveWxStateDir(stateDir), 'protocol-policy.json')
}

export function repoProtocolPolicyPath(pkgRoot?: string): string {
  const root = pkgRoot || resolvePackageRoot(import.meta.url)
  return join(root, 'config', 'protocol-policy.json')
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    const h = u.hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
  } catch {
    return false
  }
}

export function validateProtocolHubUrl(
  rawUrl: string,
  opts: { allowRemote?: boolean } = {},
): { ok: boolean; normalized?: string; error?: string } {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) {
    return { ok: false, error: 'protocol Hub URL 不能为空' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: `无效的 protocol Hub URL: ${trimmed}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `仅支持 http:// 或 https:// 协议，收到: ${parsed.protocol}` }
  }
  if (!opts.allowRemote && !isLoopbackUrl(parsed.toString())) {
    return {
      ok: false,
      error: `默认仅允许连接本机回环地址 (127.0.0.1 / localhost / ::1)，收到: ${parsed.hostname}。远程 Hub 请显式开启 allowRemote`,
    }
  }
  return { ok: true, normalized: parsed.toString().replace(/\/+$/, '') }
}

export function maskSecretToken(token: string | undefined): string {
  const raw = String(token || '').trim()
  if (!raw) return ''
  if (raw.length <= 8) return '***'
  return `${raw.slice(0, 4)}***${raw.slice(-4)}`
}

function readPolicyFile(filePath: string): { allowProtocolBackend?: boolean; reason?: string } | null {
  if (!existsSync(filePath)) return null
  const res = readJsonSafe<{ allowProtocolBackend?: boolean; reason?: string } | null>(
    filePath,
    (raw) => {
      if (!raw || typeof raw !== 'object') return null
      return raw as { allowProtocolBackend?: boolean; reason?: string }
    },
    null,
    { backupCorrupt: false },
  )
  return res.data
}

/**
 * Fail-closed check across env override, repo policy (`config/protocol-policy.json`),
 * and user policy (`<stateDir>/protocol-policy.json`). Any `allowProtocolBackend: false`
 * permanently blocks the unofficial protocol backend.
 */
export function inspectProtocolPolicy(opts: { pkgRoot?: string; stateDir?: string } = {}): ProtocolPolicyStatus {
  const envDisable = String(process.env.WX_DISABLE_PROTOCOL_BACKEND ?? '').trim().toLowerCase()
  if (envDisable === '1' || envDisable === 'true' || envDisable === 'yes') {
    return {
      allowed: false,
      source: 'env',
      reason: '环境变量 WX_DISABLE_PROTOCOL_BACKEND 已禁用非官方协议后端',
    }
  }

  const repoPath = repoProtocolPolicyPath(opts.pkgRoot)
  const repoPolicy = readPolicyFile(repoPath)
  if (repoPolicy && repoPolicy.allowProtocolBackend === false) {
    return {
      allowed: false,
      source: 'repo_policy',
      policyPath: repoPath,
      reason: String(repoPolicy.reason || '仓库安全策略已禁用非官方协议后端'),
    }
  }

  const userPath = userProtocolPolicyPath(opts.stateDir)
  const userPolicy = readPolicyFile(userPath)
  if (userPolicy && userPolicy.allowProtocolBackend === false) {
    return {
      allowed: false,
      source: 'user_policy',
      policyPath: userPath,
      reason: String(userPolicy.reason || '本机安全策略已禁用非官方协议后端'),
    }
  }

  return { allowed: true, source: 'default' }
}

const DEFAULT_PROTOCOL_CONFIG: ProtocolBackendConfig = {
  enabled: false,
  hubUrl: DEFAULT_PROTOCOL_HUB_URL,
}

export function loadProtocolConfig(stateDir?: string): ProtocolBackendConfig {
  const p = protocolConfigPath(stateDir)
  const res = readJsonSafe<ProtocolBackendConfig>(
    p,
    (raw) => {
      if (!raw || typeof raw !== 'object') return null
      const obj = raw as Record<string, unknown>
      return {
        enabled: Boolean(obj.enabled),
        hubUrl: typeof obj.hubUrl === 'string' && obj.hubUrl.trim() ? obj.hubUrl.trim() : DEFAULT_PROTOCOL_HUB_URL,
        ...(typeof obj.accountId === 'string' && obj.accountId.trim() ? { accountId: obj.accountId.trim() } : {}),
        ...(typeof obj.token === 'string' && obj.token.trim() ? { token: obj.token.trim() } : {}),
        ...(typeof obj.tokenEnv === 'string' && obj.tokenEnv.trim() ? { tokenEnv: obj.tokenEnv.trim() } : {}),
        ...(obj.allowRemote === true ? { allowRemote: true } : {}),
        ...(typeof obj.banRiskAcknowledgedAt === 'string' && obj.banRiskAcknowledgedAt
          ? { banRiskAcknowledgedAt: obj.banRiskAcknowledgedAt }
          : {}),
        ...(typeof obj.updatedAt === 'string' && obj.updatedAt ? { updatedAt: obj.updatedAt } : {}),
      }
    },
    { ...DEFAULT_PROTOCOL_CONFIG },
    { backupCorrupt: true },
  )
  return res.data
}

export function saveProtocolConfig(cfg: ProtocolBackendConfig, stateDir?: string): string {
  const p = protocolConfigPath(stateDir)
  const next: ProtocolBackendConfig = {
    ...cfg,
    updatedAt: new Date().toISOString(),
  }
  writeJsonAtomicSync(p, next)
  return p
}

export function enableProtocolBackend(opts: {
  ackBanRisk: boolean
  hubUrl?: string
  accountId?: string
  token?: string
  tokenEnv?: string
  allowRemote?: boolean
  stateDir?: string
  pkgRoot?: string
}): { ok: boolean; code?: string; error?: string; config?: ProtocolBackendConfig; path?: string } {
  const policy = inspectProtocolPolicy({ pkgRoot: opts.pkgRoot, stateDir: opts.stateDir })
  if (!policy.allowed) {
    return {
      ok: false,
      code: 'PROTOCOL_BACKEND_DISABLED_BY_POLICY',
      error: `${policy.reason} (${policy.source}${policy.policyPath ? `: ${policy.policyPath}` : ''})`,
    }
  }
  if (!opts.ackBanRisk) {
    return {
      ok: false,
      code: 'PROTOCOL_BAN_RISK_UNACKNOWLEDGED',
      error: `启用外部协议后端必须显式传入 --ack-ban-risk。${PROTOCOL_BAN_RISK_NOTICE}`,
    }
  }
  const prev = loadProtocolConfig(opts.stateDir)
  const targetUrl = opts.hubUrl ?? prev.hubUrl ?? DEFAULT_PROTOCOL_HUB_URL
  const allowRemote = opts.allowRemote ?? prev.allowRemote ?? false
  const urlCheck = validateProtocolHubUrl(targetUrl, { allowRemote })
  if (!urlCheck.ok || !urlCheck.normalized) {
    return { ok: false, code: 'PROTOCOL_INVALID_URL', error: urlCheck.error }
  }
  const next: ProtocolBackendConfig = {
    ...prev,
    enabled: true,
    hubUrl: urlCheck.normalized,
    allowRemote,
    ...(opts.accountId !== undefined ? { accountId: opts.accountId.trim() || undefined } : {}),
    ...(opts.token !== undefined ? { token: opts.token.trim() || undefined } : {}),
    ...(opts.tokenEnv !== undefined ? { tokenEnv: opts.tokenEnv.trim() || undefined } : {}),
    banRiskAcknowledgedAt: new Date().toISOString(),
  }
  const savedPath = saveProtocolConfig(next, opts.stateDir)
  return { ok: true, config: next, path: savedPath }
}

export function disableProtocolBackend(stateDir?: string): { ok: true; config: ProtocolBackendConfig; path: string } {
  const prev = loadProtocolConfig(stateDir)
  const next: ProtocolBackendConfig = {
    ...prev,
    enabled: false,
  }
  const savedPath = saveProtocolConfig(next, stateDir)
  return { ok: true, config: next, path: savedPath }
}

export function resolveProtocolToken(cfg: ProtocolBackendConfig): string {
  const envName = cfg.tokenEnv?.trim()
  if (envName && process.env[envName]?.trim()) {
    return process.env[envName]!.trim()
  }
  if (process.env.AGENT_WECHAT_TOKEN?.trim()) {
    return process.env.AGENT_WECHAT_TOKEN.trim()
  }
  if (cfg.token?.trim()) {
    return cfg.token.trim()
  }
  return ''
}

export function redactProtocolConfig(cfg: ProtocolBackendConfig): Record<string, unknown> {
  const resolved = resolveProtocolToken(cfg)
  return {
    enabled: cfg.enabled,
    hubUrl: cfg.hubUrl,
    accountId: cfg.accountId || null,
    tokenEnv: cfg.tokenEnv || null,
    hasToken: Boolean(resolved),
    tokenMasked: resolved ? maskSecretToken(resolved) : '',
    allowRemote: Boolean(cfg.allowRemote),
    banRiskAcknowledgedAt: cfg.banRiskAcknowledgedAt || null,
    updatedAt: cfg.updatedAt || null,
  }
}

export function resolveBackendAccess(opts: {
  requested?: string
  ackBanRisk?: boolean
  stateDir?: string
  pkgRoot?: string
} = {}): BackendResolution {
  const policy = inspectProtocolPolicy({ pkgRoot: opts.pkgRoot, stateDir: opts.stateDir })
  const rawMode = String(opts.requested ?? process.env.WX_BACKEND ?? 'local').trim().toLowerCase()
  if (rawMode === 'local' || rawMode === '') {
    return { ok: true, mode: 'local', policy }
  }
  if (rawMode !== 'protocol') {
    return {
      ok: false,
      mode: 'local',
      code: 'INVALID_BACKEND',
      error: `--backend 必须是 local 或 protocol，收到: ${rawMode}`,
      policy,
    }
  }
  if (!policy.allowed) {
    return {
      ok: false,
      mode: 'protocol',
      code: 'PROTOCOL_BACKEND_DISABLED_BY_POLICY',
      error: `${policy.reason} (${policy.source}${policy.policyPath ? `: ${policy.policyPath}` : ''})`,
      policy,
    }
  }

  const cfg = loadProtocolConfig(opts.stateDir)
  const envAck = String(process.env.WX_ACK_PROTOCOL_BAN_RISK ?? '').trim().toLowerCase()
  const acknowledged = Boolean(
    opts.ackBanRisk
    || envAck === '1'
    || envAck === 'true'
    || cfg.banRiskAcknowledgedAt,
  )
  if (!acknowledged) {
    return {
      ok: false,
      mode: 'protocol',
      code: 'PROTOCOL_BAN_RISK_UNACKNOWLEDGED',
      error: `使用 --backend protocol 需显式确认封号风险（--ack-ban-risk 或先运行 wx protocol enable --ack-ban-risk）。${PROTOCOL_BAN_RISK_NOTICE}`,
      policy,
      config: cfg,
    }
  }

  const urlCheck = validateProtocolHubUrl(cfg.hubUrl, { allowRemote: cfg.allowRemote })
  if (!urlCheck.ok) {
    return {
      ok: false,
      mode: 'protocol',
      code: 'PROTOCOL_INVALID_URL',
      error: urlCheck.error,
      policy,
      config: cfg,
    }
  }

  if (!cfg.enabled && !opts.ackBanRisk && envAck !== '1' && envAck !== 'true') {
    return {
      ok: false,
      mode: 'protocol',
      code: 'PROTOCOL_NOT_CONFIGURED',
      error: '外部协议后端尚未启用，请先运行: wx protocol enable --ack-ban-risk [--url http://127.0.0.1:6174] [--token-env AGENT_WECHAT_TOKEN]',
      policy,
      config: cfg,
    }
  }

  return {
    ok: true,
    mode: 'protocol',
    policy,
    config: { ...cfg, hubUrl: urlCheck.normalized! },
    resolvedToken: resolveProtocolToken(cfg),
  }
}
