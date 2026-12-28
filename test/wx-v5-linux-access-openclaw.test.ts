import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_ACCESS_CONTROL_CONFIG,
  evaluateInboundAccess,
  evaluateToolAccess,
} from '../src/wx/accessControl.js'
import { inspectOfficialProfiles } from '../src/wx/linuxProfile.js'
import openclawPlugin from '../packages/openclaw-extension/index.js'

test('inspectOfficialProfiles inspects offline Linux xwechat_files with uh.dat, WAL, and SQLite header detection', () => {
  const base = mkdtempSync(join(tmpdir(), 'wx-v5-linux-'))
  try {
    const uhDir = join(base, '.xwechat', 'uh')
    const root = join(base, 'xwechat_files')
    const msgDir = join(root, 'wxid_linuxdemo_abcd', 'db_storage', 'message')
    const loginDir = join(root, 'all_users', 'login', 'wxid_linuxdemo')
    mkdirSync(uhDir, { recursive: true })
    mkdirSync(msgDir, { recursive: true })
    mkdirSync(loginDir, { recursive: true })

    writeFileSync(join(uhDir, 'uh.dat'), 'client_ver=4.1.13.29\n')
    writeFileSync(join(loginDir, 'key_info.db'), Buffer.from('SQLite format 3\0' + 'x'.repeat(64)))
    writeFileSync(join(msgDir, 'message_0.db'), Buffer.alloc(128, 0xaa))
    writeFileSync(join(msgDir, 'message_0.db-wal'), Buffer.alloc(32, 0xbb))
    writeFileSync(join(msgDir, 'plain.db'), Buffer.from('SQLite format 3\0' + 'y'.repeat(64)))

    const report = inspectOfficialProfiles(root)
    assert.equal(report.exists, true)
    assert.equal(report.linuxVersion, '4.1.13.29')
    assert.equal(report.accounts.length, 1)
    const acc = report.accounts[0]
    assert.equal(acc.accountDirName, 'wxid_linuxdemo_abcd')
    assert.equal(acc.hasKeyInfoDb, true)
    assert.equal(acc.dbCount, 2)
    assert.equal(acc.walCount, 1)
    const encDb = acc.dbs.find((d) => d.relPath === 'message/message_0.db')!
    const plainDb = acc.dbs.find((d) => d.relPath === 'message/plain.db')!
    assert.equal(encDb.headerKind, 'encrypted_or_other')
    assert.equal(encDb.hasWal, true)
    assert.equal(plainDb.headerKind, 'plaintext_sqlite')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('accessControl matrix is fail-closed with loop guard, per-group overrides, mention gating, and tool gates', () => {
  // Default denies DM and Group
  assert.equal(evaluateInboundAccess(DEFAULT_ACCESS_CONTROL_CONFIG, { chatType: 'dm', threadId: 'wxid_a', senderId: 'wxid_a' }).allowed, false)
  assert.equal(evaluateInboundAccess(DEFAULT_ACCESS_CONTROL_CONFIG, { chatType: 'group', threadId: 'g1@chatroom', senderId: 'wxid_a' }).allowed, false)

  // Self and @weclaw loop guards always drop
  assert.equal(evaluateInboundAccess({ dmPolicy: 'open' }, { chatType: 'dm', threadId: 'wxid_a', senderId: 'wxid_a', isSend: true }).reason, 'self_message')
  assert.equal(evaluateInboundAccess({ dmPolicy: 'open' }, { chatType: 'dm', threadId: 'bot@weclaw', senderId: 'bot@weclaw' }).reason, 'bot_loop_guard')

  // Allowlist DM
  const cfg = {
    dmPolicy: 'allowlist' as const,
    allowFrom: ['wxid_alice'],
    groupPolicy: 'allowlist' as const,
    groupAllowFrom: ['wxid_bob'],
    groups: {
      '*': { enabled: false },
      'family@chatroom': { enabled: true, requireMention: false, allowFrom: ['wxid_carol'] },
      'project@chatroom': { enabled: true },
    },
    archiveToolsEnabled: false,
    protocolToolsEnabled: false,
  }
  assert.equal(evaluateInboundAccess(cfg, { chatType: 'dm', threadId: 'wxid_alice', senderId: 'wxid_alice' }).allowed, true)
  assert.equal(evaluateInboundAccess(cfg, { chatType: 'dm', threadId: 'wxid_eve', senderId: 'wxid_eve' }).allowed, false)

  // Wildcard disabled group
  assert.equal(evaluateInboundAccess(cfg, { chatType: 'group', threadId: 'other@chatroom', senderId: 'wxid_bob', mentionedSelf: true }).reason, 'group_not_enabled')

  // Family group override (no mention needed, carol allowed)
  assert.equal(evaluateInboundAccess(cfg, { chatType: 'group', threadId: 'family@chatroom', senderId: 'wxid_carol', mentionedSelf: false }).allowed, true)

  // Project group requires mention and captures passive context when not mentioned
  const noMention = evaluateInboundAccess(cfg, { chatType: 'group', threadId: 'project@chatroom', senderId: 'wxid_bob', mentionedSelf: false })
  assert.equal(noMention.allowed, false)
  assert.equal(noMention.captureContext, true)
  assert.equal(noMention.reason, 'mention_required')
  assert.equal(evaluateInboundAccess(cfg, { chatType: 'group', threadId: 'project@chatroom', senderId: 'wxid_bob', mentionedSelf: true }).allowed, true)

  // Tool gates
  assert.equal(evaluateToolAccess(cfg, 'im_archive_threads', { isOwnerPrivateChat: true }).reason, 'archive_tools_disabled')
  assert.equal(evaluateToolAccess({ ...cfg, archiveToolsEnabled: true }, 'im_archive_threads', { isOwnerPrivateChat: false }).allowed, true)
  assert.equal(evaluateToolAccess(cfg, 'im_protocol_call', { isOwnerPrivateChat: true }).reason, 'protocol_tools_disabled')
  assert.equal(evaluateToolAccess({ ...cfg, protocolToolsEnabled: true }, 'im_protocol_call', { isOwnerPrivateChat: false, protocolPolicyAllowed: true }).reason, 'owner_private_only')
  assert.equal(evaluateToolAccess({ ...cfg, protocolToolsEnabled: true }, 'im_protocol_call', { isOwnerPrivateChat: true, protocolPolicyAllowed: false }).reason, 'protocol_tools_disabled')
  assert.equal(evaluateToolAccess({ ...cfg, protocolToolsEnabled: true }, 'im_protocol_call', { isOwnerPrivateChat: true, protocolPolicyAllowed: true }).allowed, true)
})

test('OpenClaw extension manifest is valid and registers channel + 22 gated tools', async () => {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'packages', 'openclaw-extension', 'openclaw.plugin.json'), 'utf8'))
  assert.equal(manifest.id, 'agent-wechat-flow')
  assert.equal(manifest.contracts.tools.length, 22)
  assert.equal(manifest.uiHints.token.sensitive, true)

  const channels: unknown[] = []
  const tools: Array<Record<string, any>> = []
  const services: unknown[] = []

  openclawPlugin.register({
    config: { plugins: { entries: { 'agent-wechat-flow': { config: { hubUrl: 'http://127.0.0.1:6175' } } } } },
    registerChannel: (c) => channels.push(c),
    registerTool: (t) => tools.push(t),
    registerService: (s) => services.push(s),
  })

  assert.equal(channels.length, 1)
  assert.equal(tools.length, 22)
  assert.equal(services.length, 1)

  const archiveTool = tools.find((t) => t.name === 'im_archive_threads')!
  const blocked = await archiveTool.execute({}, { isOwnerPrivateChat: true })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'tool_blocked:archive_tools_disabled')

  const protoTool = tools.find((t) => t.name === 'im_protocol_call')!
  const protoBlocked = await protoTool.execute({}, { isOwnerPrivateChat: true })
  assert.equal(protoBlocked.ok, false)
  assert.equal(protoBlocked.error, 'tool_blocked:protocol_tools_disabled')
})
