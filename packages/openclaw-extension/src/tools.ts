import { randomUUID } from 'node:crypto'
import { evaluateToolAccess, type ExtensionAccessConfig } from './access.js'
import type { HubClient } from './client.js'

export interface ExtensionToolDef {
  name: string
  description: string
  category: 'core' | 'archive' | 'protocol'
  parameters: Record<string, unknown>
  execute: (args: Record<string, any>, ctx?: { threadId?: string; isOwnerPrivateChat?: boolean }) => Promise<unknown>
}

export function createExtensionTools(
  client: HubClient,
  accessCfg: Partial<ExtensionAccessConfig>,
  getProtocolPolicyAllowed: () => boolean = () => true,
): ExtensionToolDef[] {
  const wrap = (
    name: string,
    category: ExtensionToolDef['category'],
    description: string,
    parameters: Record<string, unknown>,
    fn: (args: Record<string, any>, ctx?: { threadId?: string; isOwnerPrivateChat?: boolean }) => Promise<unknown>,
  ): ExtensionToolDef => ({
    name,
    category,
    description,
    parameters,
    execute: async (args, ctx) => {
      const gate = evaluateToolAccess(accessCfg, name, {
        isOwnerPrivateChat: Boolean(ctx?.isOwnerPrivateChat),
        protocolPolicyAllowed: getProtocolPolicyAllowed(),
      })
      if (!gate.allowed) {
        return { ok: false, error: `tool_blocked:${gate.reason}`, tool: name }
      }
      return fn(args, ctx)
    },
  })

  return [
    // ---- 12 Core Tools (WeChat + Enterprise WeChat via Hub) ----
    wrap('im_history', 'core', 'Read recent messages in the current chat', {
      type: 'object',
      properties: { threadId: { type: 'string' }, account: { type: 'string' }, limit: { type: 'number' }, since: { type: 'string' } },
    }, (a, c) => client.getMessages(String(a.threadId || c?.threadId || ''), a.account, a.limit ?? 30, a.since)),

    wrap('im_search', 'core', 'Search messages across chat history (WeCom / Protocol)', {
      type: 'object',
      required: ['query'],
      properties: { query: { type: 'string' }, account: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => client.searchMessages(String(a.query), a.account, a.limit ?? 20)),

    wrap('im_message', 'core', 'Inspect a specific send or recent message record', {
      type: 'object',
      properties: { threadId: { type: 'string' }, account: { type: 'string' }, limit: { type: 'number' } },
    }, (a, c) => client.getMessages(String(a.threadId || c?.threadId || ''), a.account, a.limit ?? 10)),

    wrap('im_media', 'core', 'Locate media hints within the current chat', {
      type: 'object',
      properties: { threadId: { type: 'string' }, account: { type: 'string' }, limit: { type: 'number' } },
    }, (a, c) => client.getMessages(String(a.threadId || c?.threadId || ''), a.account, a.limit ?? 20)),

    wrap('im_doc', 'core', 'List document attachments referenced in recent chat messages', {
      type: 'object',
      properties: { threadId: { type: 'string' }, account: { type: 'string' } },
    }, (a, c) => client.getMessages(String(a.threadId || c?.threadId || ''), a.account, 50)),

    wrap('im_voice', 'core', 'Inspect voice messages and transcripts in the current chat', {
      type: 'object',
      properties: { threadId: { type: 'string' }, account: { type: 'string' } },
    }, (a, c) => client.getMessages(String(a.threadId || c?.threadId || ''), a.account, 50)),

    wrap('im_briefing', 'core', 'Generate high-density action briefing for recent messages', {
      type: 'object',
      properties: { account: { type: 'string' }, since: { type: 'string' } },
    }, (a) => client.getBriefing(a.account, a.since || '24h')),

    wrap('im_send', 'core', 'Send message safely (defaults to dryRun:true unless explicitly set false)', {
      type: 'object',
      required: ['threadId', 'text'],
      properties: {
        threadId: { type: 'string' },
        text: { type: 'string' },
        account: { type: 'string' },
        dryRun: { type: 'boolean' },
        idempotencyKey: { type: 'string' },
        channel: { type: 'string', enum: ['desktop', 'webhook'] },
      },
    }, (a) => client.sendMessage(
      { threadId: String(a.threadId), text: String(a.text), dryRun: a.dryRun !== false, channel: a.channel },
      String(a.idempotencyKey || `openclaw-${randomUUID()}`),
      a.account,
    )),

    wrap('im_group_info', 'core', 'List active group members and titles (WeCom / Protocol)', {
      type: 'object',
      required: ['groupId'],
      properties: { groupId: { type: 'string' }, account: { type: 'string' } },
    }, (a) => client.getGroupMembers(String(a.groupId), a.account)),

    wrap('im_org', 'core', 'Query Enterprise WeChat local organization directory', {
      type: 'object',
      properties: { keyword: { type: 'string' }, account: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => client.getOrg(a.keyword, a.account || 'local:wecom', a.limit ?? 50)),

    wrap('im_send_log', 'core', 'Read local send ledger and delivery states', {
      type: 'object',
      properties: { account: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => client.listSends(a.account, a.limit ?? 20)),

    wrap('im_status', 'core', 'Read Hub health, accounts, and backend status', {
      type: 'object',
      properties: {},
    }, () => client.status()),

    // ---- 5 Opt-In Archive Tools (default off) ----
    wrap('im_archive_threads', 'archive', 'List all threads across the entire account (opt-in)', {
      type: 'object',
      properties: { account: { type: 'string' }, limit: { type: 'number' }, keyword: { type: 'string' } },
    }, (a) => client.listThreads(a.account, a.limit ?? 50, a.keyword)),

    wrap('im_archive_search', 'archive', 'Search across all archived chats (opt-in)', {
      type: 'object',
      required: ['query'],
      properties: { query: { type: 'string' }, account: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => client.searchMessages(String(a.query), a.account, a.limit ?? 30)),

    wrap('im_archive_history', 'archive', 'Read message history from any thread (opt-in)', {
      type: 'object',
      required: ['threadId'],
      properties: { threadId: { type: 'string' }, account: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => client.getMessages(String(a.threadId), a.account, a.limit ?? 50)),

    wrap('im_archive_moments', 'archive', 'Read local cached Moments timeline (opt-in)', {
      type: 'object',
      properties: { account: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => client.getMoments(a.account || 'local:wechat', a.limit ?? 20)),

    wrap('im_archive_favorites', 'archive', 'Read local cached WeChat Favorites (opt-in)', {
      type: 'object',
      properties: { account: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => client.getFavorites(a.account || 'local:wechat', a.limit ?? 20)),

    // ---- 5 Opt-In Protocol Tools (default off, blocked when Hub locks protocol) ----
    wrap('im_protocol_moments', 'protocol', 'List or post Moments via opt-in protocol backend', {
      type: 'object',
      properties: { action: { type: 'string', enum: ['list', 'post'] }, text: { type: 'string' }, limit: { type: 'number' } },
    }, (a) => a.action === 'post' ? client.postMoment(String(a.text || '')) : client.getMoments('protocol:default', a.limit ?? 20)),

    wrap('im_protocol_contacts', 'protocol', 'Manage contacts via opt-in protocol backend (owner private only)', {
      type: 'object',
      properties: { keyword: { type: 'string' } },
    }, (a) => client.request('GET', '/v1/accounts/protocol%3Adefault/contacts', { query: { keyword: a.keyword } })),

    wrap('im_protocol_official_accounts', 'protocol', 'Browse Official Accounts via opt-in protocol backend (owner private only)', {
      type: 'object',
      properties: {},
    }, () => client.status()),

    wrap('im_protocol_stickers', 'protocol', 'Inspect saved stickers via opt-in protocol backend (owner private only)', {
      type: 'object',
      properties: {},
    }, () => client.status()),

    wrap('im_protocol_call', 'protocol', 'Inspect active voice call state via opt-in protocol backend (owner private only)', {
      type: 'object',
      properties: {},
    }, () => client.status()),
  ]
}
