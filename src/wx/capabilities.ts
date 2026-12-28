import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { inspectProtocolPolicy, loadProtocolConfig } from './backend.js'
import { resolveDocPythonCommand } from './doc.js'
import { checkRiskCooldown, discoverDesktopBridge, inspectLedgerHealth, loadWebhookAliases, readSendLedger, resolveDesktopEngine } from './send.js'
import { listScopedTokens } from './tokens.js'

export interface PlatformCapabilities {
  backend?: {
    defaultMode: 'local'
    protocolPolicyAllowed: boolean
    protocolPolicySource: string
    protocolConfigured: boolean
    protocolBanRiskAcknowledged: boolean
  }
  hub?: {
    activeScopedTokens: number
    openclawExtensionPresent: boolean
  }
  delivery: {
    desktopEngine: { available: boolean; mode: 'builtin-win32' | 'external' | 'none'; detail: string }
    desktopBridge: { available: boolean; agentDesktopReady: boolean; dir?: string }
    riskCooldown: { wechat: boolean; wecom: boolean }
    webhookAliases: number
    sendLedgerEntries: number
    unresolvedSendCount: number
    ledgerStatus: 'ok' | 'missing' | 'corrupted'
  }
  multimodal: {
    docPython: string
    docEngines: {
      pymupdf: boolean
      pypdf: boolean
      openpyxl: boolean
      docx: boolean
      pptx: boolean
    }
    ffmpeg: boolean
    wxDatKeyCached: boolean
  }
}

/**
 * 探测文档解析 Python 引擎、ffmpeg、微信 `.dat` 密钥缓存与发送通道就绪度（全只读、秒级返回）。
 */
export function inspectCapabilities(): PlatformCapabilities {
  const engine = resolveDesktopEngine()
  const bridge = discoverDesktopBridge()
  const webhooks = loadWebhookAliases()
  const ledger = readSendLedger({ limit: 200 })
  const ledgerHealth = inspectLedgerHealth()
  const wechatCooldown = checkRiskCooldown('wechat').active
  const wecomCooldown = checkRiskCooldown('wecom').active

  const docPy = resolveDocPythonCommand()
  const docEngines = {
    pymupdf: false,
    pypdf: false,
    openpyxl: false,
    docx: false,
    pptx: false,
  }
  try {
    const prefix = docPy === 'py' ? ['-3'] : []
    const code = 'import importlib.util, json; mods=["fitz","pypdf","openpyxl","docx","pptx"]; print(json.dumps({m: importlib.util.find_spec(m) is not None for m in mods}))'
    const res = spawnSync(docPy, [...prefix, '-c', code], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    })
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(String(res.stdout).trim().split(/\r?\n/).pop() || '{}') as Record<string, boolean>
      docEngines.pymupdf = Boolean(parsed.fitz)
      docEngines.pypdf = Boolean(parsed.pypdf)
      docEngines.openpyxl = Boolean(parsed.openpyxl)
      docEngines.docx = Boolean(parsed.docx)
      docEngines.pptx = Boolean(parsed.pptx)
    }
  } catch {
    // non-fatal probe
  }

  let hasFfmpeg = false
  try {
    const ff = spawnSync('ffmpeg', ['-version'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
    })
    hasFfmpeg = ff.status === 0
  } catch {
    hasFfmpeg = false
  }

  const localAppData = process.env.LOCALAPPDATA || homedir()
  const wxDatKeyCached = existsSync(join(localAppData, 'agent-wechat-flow', 'wx-cache', 'dat-key.json'))

  const policy = inspectProtocolPolicy()
  const protoCfg = loadProtocolConfig()
  let activeScopedTokens = 0
  try {
    activeScopedTokens = listScopedTokens().filter((t) => !t.revokedAt).length
  } catch {
    activeScopedTokens = 0
  }
  const openclawExtensionPresent = existsSync(join(resolvePackageRoot(import.meta.url), 'packages', 'openclaw-extension', 'openclaw.plugin.json'))

  return {
    backend: {
      defaultMode: 'local',
      protocolPolicyAllowed: policy.allowed,
      protocolPolicySource: policy.source,
      protocolConfigured: protoCfg.enabled,
      protocolBanRiskAcknowledged: Boolean(protoCfg.banRiskAcknowledgedAt),
    },
    hub: {
      activeScopedTokens,
      openclawExtensionPresent,
    },
    delivery: {
      desktopEngine: { available: engine.available, mode: engine.mode, detail: engine.detail },
      desktopBridge: bridge.available
        ? { available: true, agentDesktopReady: bridge.agentDesktopReady, dir: bridge.dir }
        : { available: false, agentDesktopReady: bridge.agentDesktopReady },
      riskCooldown: { wechat: wechatCooldown, wecom: wecomCooldown },
      webhookAliases: Object.keys(webhooks.webhooks).length,
      sendLedgerEntries: ledger.length,
      unresolvedSendCount: ledgerHealth.unresolvedCount,
      ledgerStatus: ledgerHealth.status,
    },
    multimodal: {
      docPython: docPy,
      docEngines,
      ffmpeg: hasFfmpeg,
      wxDatKeyCached,
    },
  }
}

export function formatCapabilitiesText(cap: PlatformCapabilities): string {
  const eng = cap.delivery.desktopEngine
  const b = cap.delivery.desktopBridge
  const e = cap.multimodal.docEngines
  const yn = (v: boolean) => (v ? 'Y' : 'N')
  const extNote = !eng.available && b.available && !b.agentDesktopReady ? ' | externalBridge=MISSING_AGENT_DESKTOP' : ''
  const cool = cap.delivery.riskCooldown
  const coolNote = cool.wechat || cool.wecom ? ` | cooldown[wx=${yn(cool.wechat)},wecom=${yn(cool.wecom)}]` : ''
  const unresNote = cap.delivery.unresolvedSendCount > 0 ? ` | unresolved=${cap.delivery.unresolvedSendCount}` : ''
  const healthNote = cap.delivery.ledgerStatus === 'corrupted' ? ' | ledger=CORRUPTED' : ''
  const lines: string[] = []
  if (cap.backend) {
    const hubNote = cap.hub
      ? ` | hubTokens=${cap.hub.activeScopedTokens} | openclaw=${yn(cap.hub.openclawExtensionPresent)}`
      : ''
    lines.push(
      `backend: default=${cap.backend.defaultMode} | protocolPolicy=${cap.backend.protocolPolicyAllowed ? 'allowed' : `LOCKED(${cap.backend.protocolPolicySource})`} | protocolEnabled=${yn(cap.backend.protocolConfigured)} | banRiskAck=${yn(cap.backend.protocolBanRiskAcknowledged)}${hubNote}`,
    )
  }
  lines.push(
    `delivery: desktopEngine=${eng.mode}(${eng.available ? 'OK' : 'MISSING'})${extNote} | webhooks=${cap.delivery.webhookAliases} | ledger=${cap.delivery.sendLedgerEntries}${unresNote}${healthNote}${coolNote}`,
    `multimodal: docPy=${cap.multimodal.docPython} [fitz=${yn(e.pymupdf)} pypdf=${yn(e.pypdf)} openpyxl=${yn(e.openpyxl)} docx=${yn(e.docx)} pptx=${yn(e.pptx)}] | ffmpeg=${yn(cap.multimodal.ffmpeg)} | wxDatKey=${yn(cap.multimodal.wxDatKeyCached)}`,
  )
  return lines.join('\n')
}
