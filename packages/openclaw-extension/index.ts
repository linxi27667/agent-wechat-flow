import { DEFAULT_EXTENSION_ACCESS, type ExtensionAccessConfig } from './src/access.js'
import { HubClient } from './src/client.js'
import { createExtensionTools } from './src/tools.js'

export interface OpenClawPluginApiLike {
  config?: Record<string, any>
  registerChannel: (entry: { plugin: Record<string, unknown> }) => void
  registerTool: (tool: Record<string, unknown>) => void
  registerService?: (service: { id: string; start: () => Promise<void>; stop: () => Promise<void> }) => void
}

const plugin = {
  id: 'agent-wechat-flow',
  name: 'WeChat & WeCom (agent-wechat-flow)',
  description: 'Dual-source WeChat + Enterprise WeChat channel backed by agent-wechat-flow Hub (with optional protocol backend gate)',
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      hubUrl: { type: 'string', default: 'http://127.0.0.1:6175' },
      token: { type: 'string' },
      accounts: { type: 'array', items: { type: 'string' } },
      dmPolicy: { type: 'string', enum: ['disabled', 'allowlist', 'open'], default: 'disabled' },
      allowFrom: { type: 'array', items: { type: 'string' } },
      groupPolicy: { type: 'string', enum: ['disabled', 'allowlist', 'open'], default: 'disabled' },
      groupAllowFrom: { type: 'array', items: { type: 'string' } },
      groups: { type: 'object' },
      archiveToolsEnabled: { type: 'boolean', default: false },
      protocolToolsEnabled: { type: 'boolean', default: false },
    },
  },
  register(api: OpenClawPluginApiLike): void {
    const extCfg = (api.config?.plugins?.entries?.['agent-wechat-flow']?.config
      || api.config?.channels?.['agent-wechat-flow']
      || {}) as Partial<ExtensionAccessConfig & { hubUrl?: string; token?: string; accounts?: string[] }>

    const client = new HubClient({
      hubUrl: extCfg.hubUrl || 'http://127.0.0.1:6175',
      token: extCfg.token,
      defaultAccount: extCfg.accounts?.[0] || 'local:wecom',
    })

    const accessCfg: ExtensionAccessConfig = {
      ...DEFAULT_EXTENSION_ACCESS,
      ...extCfg,
    }

    let protocolPolicyAllowed = true

    api.registerChannel({
      plugin: {
        id: 'agent-wechat-flow',
        label: 'WeChat & WeCom',
        accounts: extCfg.accounts || ['local:wecom', 'local:wechat'],
      },
    })

    for (const tool of createExtensionTools(client, accessCfg, () => protocolPolicyAllowed)) {
      api.registerTool(tool as unknown as Record<string, unknown>)
    }

    let abortCtrl: AbortController | null = null
    api.registerService?.({
      id: 'agent-wechat-flow-hub-monitor',
      start: async () => {
        try {
          const h = await client.health()
          protocolPolicyAllowed = h?.protocolPolicyAllowed !== false
        } catch {
          protocolPolicyAllowed = false
        }
        abortCtrl = new AbortController()
        const acc = extCfg.accounts?.[0] || 'local:wecom'
        void client.subscribeEvents(acc, abortCtrl.signal, () => {}).catch(() => {})
      },
      stop: async () => {
        abortCtrl?.abort()
        abortCtrl = null
      },
    })
  },
}

export default plugin
