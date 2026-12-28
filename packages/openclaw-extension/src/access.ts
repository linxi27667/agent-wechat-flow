export type DmPolicy = 'disabled' | 'allowlist' | 'open'
export type GroupPolicy = 'disabled' | 'allowlist' | 'open'

export interface GroupAccessRule {
  enabled?: boolean
  allowFrom?: string[]
  requireMention?: boolean
}

export interface ExtensionAccessConfig {
  dmPolicy: DmPolicy
  allowFrom: string[]
  groupPolicy: GroupPolicy
  groupAllowFrom: string[]
  groups: Record<string, GroupAccessRule>
  archiveToolsEnabled: boolean
  protocolToolsEnabled: boolean
}

export const DEFAULT_EXTENSION_ACCESS: ExtensionAccessConfig = {
  dmPolicy: 'disabled',
  allowFrom: [],
  groupPolicy: 'disabled',
  groupAllowFrom: [],
  groups: {},
  archiveToolsEnabled: false,
  protocolToolsEnabled: false,
}

const OWNER_PRIVATE_ONLY = new Set([
  'im_protocol_contacts',
  'im_protocol_official_accounts',
  'im_protocol_stickers',
  'im_protocol_call',
])

function isClawBotId(id: string): boolean {
  return String(id || '').trim().toLowerCase().endsWith('@weclaw')
}

export function evaluateInboundAccess(
  config: Partial<ExtensionAccessConfig> | undefined,
  msg: {
    chatType: 'dm' | 'group'
    threadId: string
    senderId: string
    isSend?: boolean
    mentionedSelf?: boolean
    mentionedAll?: boolean
  },
): { allowed: boolean; captureContext: boolean; reason: string } {
  const cfg: ExtensionAccessConfig = { ...DEFAULT_EXTENSION_ACCESS, ...(config || {}), groups: config?.groups || {} }
  if (msg.isSend) return { allowed: false, captureContext: false, reason: 'self_message' }
  if (isClawBotId(msg.threadId) || isClawBotId(msg.senderId)) {
    return { allowed: false, captureContext: false, reason: 'bot_loop_guard' }
  }
  if (msg.chatType === 'dm') {
    if (cfg.dmPolicy === 'disabled') return { allowed: false, captureContext: false, reason: 'dm_disabled' }
    if (cfg.dmPolicy === 'open') return { allowed: true, captureContext: true, reason: 'allowed' }
    const allow = new Set((cfg.allowFrom || []).map((s) => s.trim()).filter(Boolean))
    return allow.has('*') || allow.has(msg.senderId) || allow.has(msg.threadId)
      ? { allowed: true, captureContext: true, reason: 'allowed' }
      : { allowed: false, captureContext: false, reason: 'dm_sender_not_allowed' }
  }

  const rule = cfg.groups[msg.threadId] ?? cfg.groups['*']
  if (rule && rule.enabled === false) return { allowed: false, captureContext: false, reason: 'group_not_enabled' }
  if (cfg.groupPolicy === 'disabled' && rule?.enabled !== true) {
    return { allowed: false, captureContext: false, reason: 'group_disabled' }
  }
  const effective: GroupPolicy = rule?.enabled === true && cfg.groupPolicy === 'disabled'
    ? (rule.allowFrom && rule.allowFrom.length > 0 ? 'allowlist' : 'open')
    : cfg.groupPolicy
  if (effective === 'allowlist') {
    const raw = (rule?.allowFrom && rule.allowFrom.length > 0)
      ? rule.allowFrom
      : (cfg.groupAllowFrom.length > 0 ? cfg.groupAllowFrom : cfg.allowFrom)
    const allow = new Set((raw || []).map((s) => s.trim()).filter(Boolean))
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
  config: Partial<ExtensionAccessConfig> | undefined,
  toolName: string,
  ctx: { isOwnerPrivateChat: boolean; protocolPolicyAllowed?: boolean },
): { allowed: boolean; reason: string } {
  if (toolName.startsWith('im_archive_') && !config?.archiveToolsEnabled) {
    return { allowed: false, reason: 'archive_tools_disabled' }
  }
  if (toolName.startsWith('im_protocol_')) {
    if (ctx.protocolPolicyAllowed === false || !config?.protocolToolsEnabled) {
      return { allowed: false, reason: 'protocol_tools_disabled' }
    }
  }
  if (OWNER_PRIVATE_ONLY.has(toolName) && !ctx.isOwnerPrivateChat) {
    return { allowed: false, reason: 'owner_private_only' }
  }
  return { allowed: true, reason: 'allowed' }
}
