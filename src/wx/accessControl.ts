export type DmPolicy = 'disabled' | 'allowlist' | 'open'
export type GroupPolicy = 'disabled' | 'allowlist' | 'open'

export interface GroupAccessRule {
  enabled?: boolean
  allowFrom?: string[]
  requireMention?: boolean
}

export interface AccessControlConfig {
  dmPolicy: DmPolicy
  allowFrom: string[]
  groupPolicy: GroupPolicy
  groupAllowFrom: string[]
  groups: Record<string, GroupAccessRule>
  archiveToolsEnabled: boolean
  protocolToolsEnabled?: boolean
}

export interface InboundMessageContext {
  chatType: 'dm' | 'group'
  threadId: string
  senderId: string
  isSend?: boolean
  mentionedSelf?: boolean
  mentionedAll?: boolean
}

export interface AccessDecision {
  allowed: boolean
  captureContext: boolean
  reason:
    | 'allowed'
    | 'self_message'
    | 'bot_loop_guard'
    | 'dm_disabled'
    | 'dm_sender_not_allowed'
    | 'group_disabled'
    | 'group_not_enabled'
    | 'group_sender_not_allowed'
    | 'mention_required'
}

export interface ToolAccessDecision {
  allowed: boolean
  reason: 'allowed' | 'archive_tools_disabled' | 'protocol_tools_disabled' | 'owner_private_only'
}

export const DEFAULT_ACCESS_CONTROL_CONFIG: AccessControlConfig = {
  dmPolicy: 'disabled',
  allowFrom: [],
  groupPolicy: 'disabled',
  groupAllowFrom: [],
  groups: {},
  archiveToolsEnabled: false,
  protocolToolsEnabled: false,
}

const ARCHIVE_TOOL_PREFIX = 'im_archive_'
const PROTOCOL_TOOL_PREFIX = 'im_protocol_'
const OWNER_PRIVATE_ONLY_TOOLS = new Set([
  'im_protocol_contacts',
  'im_protocol_official_accounts',
  'im_protocol_stickers',
  'im_protocol_call',
])

function isClawBotId(id: string): boolean {
  return String(id || '').trim().toLowerCase().endsWith('@weclaw')
}

function normalizeIdList(list?: string[]): Set<string> {
  return new Set((list || []).map((x) => String(x || '').trim()).filter(Boolean))
}

/**
 * Defense-in-depth access-control evaluator aligned with `thisnick/agent-wechat`
 * OpenClaw policy semantics: fail-closed by default, loop guard for self/`@weclaw`,
 * per-group overrides, and mention gating with passive context capture.
 */
export function evaluateInboundAccess(
  config: Partial<AccessControlConfig> | undefined,
  msg: InboundMessageContext,
): AccessDecision {
  const cfg: AccessControlConfig = {
    ...DEFAULT_ACCESS_CONTROL_CONFIG,
    ...(config || {}),
    groups: config?.groups || {},
    allowFrom: config?.allowFrom || [],
    groupAllowFrom: config?.groupAllowFrom || [],
  }

  if (msg.isSend) {
    return { allowed: false, captureContext: false, reason: 'self_message' }
  }
  if (isClawBotId(msg.threadId) || isClawBotId(msg.senderId)) {
    return { allowed: false, captureContext: false, reason: 'bot_loop_guard' }
  }

  if (msg.chatType === 'dm') {
    if (cfg.dmPolicy === 'disabled') {
      return { allowed: false, captureContext: false, reason: 'dm_disabled' }
    }
    if (cfg.dmPolicy === 'open') {
      return { allowed: true, captureContext: true, reason: 'allowed' }
    }
    const allow = normalizeIdList(cfg.allowFrom)
    if (allow.has('*') || allow.has(msg.senderId) || allow.has(msg.threadId)) {
      return { allowed: true, captureContext: true, reason: 'allowed' }
    }
    return { allowed: false, captureContext: false, reason: 'dm_sender_not_allowed' }
  }

  // Group chat evaluation
  const specific = cfg.groups[msg.threadId]
  const wildcard = cfg.groups['*']
  const rule: GroupAccessRule | undefined = specific ?? wildcard

  if (rule && rule.enabled === false) {
    return { allowed: false, captureContext: false, reason: 'group_not_enabled' }
  }

  if (cfg.groupPolicy === 'disabled' && rule?.enabled !== true) {
    return { allowed: false, captureContext: false, reason: 'group_disabled' }
  }

  const effectivePolicy: GroupPolicy = rule?.enabled === true && cfg.groupPolicy === 'disabled'
    ? (rule.allowFrom && rule.allowFrom.length > 0 ? 'allowlist' : 'open')
    : cfg.groupPolicy

  if (effectivePolicy === 'allowlist') {
    const rawList = (rule?.allowFrom && rule.allowFrom.length > 0)
      ? rule.allowFrom
      : (cfg.groupAllowFrom.length > 0 ? cfg.groupAllowFrom : cfg.allowFrom)
    const allow = normalizeIdList(rawList)
    if (!allow.has('*') && !allow.has(msg.senderId)) {
      return { allowed: false, captureContext: false, reason: 'group_sender_not_allowed' }
    }
  }

  const requireMention = rule?.requireMention !== undefined ? rule.requireMention : true
  if (requireMention && !msg.mentionedSelf && !msg.mentionedAll) {
    return { allowed: false, captureContext: true, reason: 'mention_required' }
  }

  return { allowed: true, captureContext: true, reason: 'allowed' }
}

export function evaluateToolAccess(
  config: Partial<AccessControlConfig> | undefined,
  toolName: string,
  ctx: { isOwnerPrivateChat: boolean; protocolPolicyAllowed?: boolean },
): ToolAccessDecision {
  const name = String(toolName || '').trim()
  if (name.startsWith(ARCHIVE_TOOL_PREFIX) && !config?.archiveToolsEnabled) {
    return { allowed: false, reason: 'archive_tools_disabled' }
  }
  if (name.startsWith(PROTOCOL_TOOL_PREFIX)) {
    if (ctx.protocolPolicyAllowed === false || !config?.protocolToolsEnabled) {
      return { allowed: false, reason: 'protocol_tools_disabled' }
    }
  }
  if (OWNER_PRIVATE_ONLY_TOOLS.has(name) && !ctx.isOwnerPrivateChat) {
    return { allowed: false, reason: 'owner_private_only' }
  }
  return { allowed: true, reason: 'allowed' }
}
