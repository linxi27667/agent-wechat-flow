import type { ChatSession, Contact, Message } from '../types.js'
import type { ReadFailure } from '../services/readFailure.js'

/**
 * Abstract read-only chat data provider shared across WeChat (`wechat`) and
 * Enterprise WeChat (`wecom`) sources so `resolver`, `digest`, `mirror`,
 * and `stats` work identically across both sources.
 */
export interface ChatDataProvider {
  listSessions(keyword?: string, limit?: number): Promise<ChatSession[]>
  listSessionsDetailed(keyword?: string, limit?: number): Promise<{
    sessions: ChatSession[]
    failure?: ReadFailure
  }>
  listContacts(keyword?: string, limit?: number): Promise<Contact[]>
  listContactsDetailed?(keyword?: string, limit?: number): Promise<{
    contacts: Contact[]
    failure?: ReadFailure
  }>
  getMessages(talker: string, limit?: number, offset?: number): Promise<Message[]>
  getMessagesDetailed(talker: string, limit?: number, offset?: number): Promise<{
    messages: Message[]
    failure?: ReadFailure
  }>
  getMessagesInRange(
    talker: string,
    limit?: number,
    startSec?: number,
    endSec?: number,
  ): Promise<Message[]>
  getMessagesWithShards?(
    talker: string,
    limit?: number,
    offset?: number,
    sinceSec?: number,
  ): Promise<{ messages: Message[]; shards?: { items?: Array<{ reason?: string | null }> } }>
}
