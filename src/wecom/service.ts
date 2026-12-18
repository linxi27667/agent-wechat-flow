import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ChatSession, Contact, Message } from '../types.js'
import { classifyReadError, type ReadFailure } from '../services/readFailure.js'
import type { ChatDataProvider } from '../wx/provider.js'
import { syncWecomSnapshot, type WecomSyncReport } from './bridge.js'
import { searchWecomIndex, type WecomSearchOptions } from './search.js'
import {
  WecomStore,
  type WecomDatabasePaths,
  type WecomGroupMember,
  type WecomOrgMember,
} from './store.js'
import type { SearchPayload } from '../wx/format.js'

export class WecomService implements ChatDataProvider {
  private cached: { fingerprint: string; sync: WecomSyncReport; store: WecomStore; fetchedAt: number } | null = null

  clearCache(): void {
    this.cached = null
  }

  async ensureReadyStore(forceProbe = false): Promise<{ sync: WecomSyncReport; store: WecomStore }> {
    if (!forceProbe && this.cached && Date.now() - this.cached.fetchedAt < 3000) {
      return { sync: this.cached.sync, store: this.cached.store }
    }
    const sync = await syncWecomSnapshot({ probe: forceProbe })
    const paths: WecomDatabasePaths = {
      message: sync.databases.message,
      session: sync.databases.session,
      user: sync.databases.user,
      company: sync.databases.company,
    }
    if (!paths.message || !existsSync(paths.message)) {
      throw new Error('企业微信解密快照缺少 message.db')
    }
    const reuseExisting = this.cached && this.cached.fingerprint === sync.fingerprint
    const store = reuseExisting ? this.cached!.store : WecomStore.open(paths, sync.accountId)
    this.cached = { fingerprint: sync.fingerprint, sync, store, fetchedAt: Date.now() }
    return { sync, store }
  }

  async listSessions(keyword?: string, limit = 50): Promise<ChatSession[]> {
    try {
      const { store } = await this.ensureReadyStore()
      return store.listSessions(keyword, limit)
    } catch {
      return []
    }
  }

  async listSessionsDetailed(keyword?: string, limit = 50): Promise<{
    sessions: ChatSession[]
    failure?: ReadFailure
  }> {
    try {
      const { store } = await this.ensureReadyStore()
      return { sessions: store.listSessions(keyword, limit) }
    } catch (e: any) {
      const msg = String(e?.message || e)
      return {
        sessions: [],
        failure: {
          ...classifyReadError(msg),
          message: msg,
          next: '请确认企业微信已登录并运行 wecom ready 刷新只读快照',
        },
      }
    }
  }

  async listContacts(keyword?: string, limit = 50): Promise<Contact[]> {
    const { store } = await this.ensureReadyStore()
    return store.listContacts(keyword, limit)
  }

  async getMessages(talker: string, limit = 50, offset = 0): Promise<Message[]> {
    const { store } = await this.ensureReadyStore()
    return store.getMessages(talker, limit, offset)
  }

  async getMessagesDetailed(talker: string, limit = 50, offset = 0): Promise<{
    messages: Message[]
    failure?: ReadFailure
  }> {
    try {
      const { store } = await this.ensureReadyStore()
      return { messages: store.getMessages(talker, limit, offset) }
    } catch (e: any) {
      const msg = String(e?.message || e)
      return {
        messages: [],
        failure: {
          ...classifyReadError(msg),
          message: msg,
          next: '请确认企业微信已登录并运行 wecom ready 刷新只读快照',
        },
      }
    }
  }

  async getMessagesInRange(
    talker: string,
    limit = 500,
    startSec?: number,
    endSec?: number,
  ): Promise<Message[]> {
    const { store } = await this.ensureReadyStore()
    return store.getMessagesInRange(talker, limit, startSec, endSec)
  }

  async search(opts: WecomSearchOptions): Promise<SearchPayload> {
    const { sync, store } = await this.ensureReadyStore()
    return searchWecomIndex(sync.sourceId, sync.fingerprint, store, opts)
  }

  async getAccountRoot(): Promise<string> {
    const { sync } = await this.ensureReadyStore()
    return dirname(sync.dataDir)
  }

  async listConversationMembers(talker: string): Promise<WecomGroupMember[]> {
    const { store } = await this.ensureReadyStore()
    return store.listConversationMembers(talker)
  }

  async listOrganization(keyword?: string, limit = 500): Promise<WecomOrgMember[]> {
    const { store } = await this.ensureReadyStore()
    return store.listOrganization(keyword, limit)
  }
}

export const wecomService = new WecomService()
