import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execSqliteBatch, openSqliteDb, type NodeSqliteDatabase } from '../src/wecom/nodeSqlite.js'
import { WecomStore } from '../src/wecom/store.js'
import { resolveWxTalker } from '../src/wx/resolver.js'
import type { ChatDataProvider } from '../src/wx/provider.js'

function encTextField(text: string): Uint8Array {
  const utf8 = Buffer.from(text, 'utf8')
  // field 1 -> { field 1=0, field 2={ field 1=utf8 } }
  const innerText = Buffer.concat([Buffer.from([0x0a, utf8.length]), utf8])
  const innerSeg = Buffer.concat([
    Buffer.from([0x08, 0x00, 0x12, innerText.length]),
    innerText,
  ])
  return Buffer.concat([Buffer.from([0x0a, innerSeg.length]), innerSeg])
}

test('WecomStore 准确解析 64 位 ID、单聊/群聊命名、语音转文字与范围查询', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-store-test-'))
  try {
    const msgDbPath = join(dir, 'message.db')
    const sessDbPath = join(dir, 'session.db')
    const userDbPath = join(dir, 'user.db')

    const udb = openSqliteDb(userDbPath, false)
    execSqliteBatch(udb, `
      CREATE TABLE user_table (
        id INTEGER PRIMARY KEY,
        name TEXT,
        real_name TEXT,
        english_name TEXT,
        external_corp_name TEXT,
        external_job TEXT,
        position TEXT,
        mobile TEXT,
        email TEXT,
        pb_content BLOB
      );
      CREATE TABLE department_tableV2 (
        id INTEGER PRIMARY KEY,
        name TEXT,
        parent_id INTEGER
      );
      CREATE TABLE user_dept_tableV2 (
        department_id INTEGER,
        user_id INTEGER,
        job TEXT,
        is_main_job INTEGER,
        sort INTEGER
      );
    `)
    // Test 64-bit IDs > MAX_SAFE_INTEGER (e.g. 78813000000000123)
    udb.prepare("INSERT INTO user_table (id, name, real_name, position) VALUES (1688850000000001, '刘工', '刘工', '工程师')").run()
    udb.prepare("INSERT INTO user_table (id, name, real_name, external_corp_name) VALUES (78813000000000123, '高空', '高空', '外部协作方')").run()
    udb.prepare("INSERT INTO department_tableV2 VALUES (1, '公司总部', 0), (2, '电气研发部', 1)").run()
    udb.prepare("INSERT INTO user_dept_tableV2 VALUES (2, 1688850000000001, '嵌入式软件', 1, 0)").run()
    udb.close()

    const sdb = openSqliteDb(sessDbPath, false)
    execSqliteBatch(sdb, `
      CREATE TABLE conversation_table (id TEXT PRIMARY KEY, name TEXT, roomname_remark TEXT);
      CREATE TABLE conversation_user_table (conversation_id TEXT, user_id INTEGER, nick_name TEXT);
      CREATE TABLE unread_conversation_table (conversation_id TEXT PRIMARY KEY, unread_count INTEGER);
    `)
    sdb.prepare("INSERT INTO conversation_table VALUES ('R:998877', '项目推进群', ''), ('S:1688850000000001_78813000000000123', '', '')").run()
    sdb.prepare("INSERT INTO unread_conversation_table VALUES ('S:1688850000000001_78813000000000123', 2)").run()
    sdb.close()

    const mdb = openSqliteDb(msgDbPath, false)
    execSqliteBatch(mdb, `
      CREATE TABLE message_table (
        message_id INTEGER PRIMARY KEY,
        server_id INTEGER,
        sender_id INTEGER,
        conversation_id TEXT,
        content_type INTEGER,
        send_time INTEGER,
        flag INTEGER,
        content BLOB
      );
      CREATE TABLE msg_voice2text (message_id INTEGER PRIMARY KEY, text TEXT);
    `)
    const insMsg = mdb.prepare('INSERT INTO message_table VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
    insMsg.run(1, 1001, 78813000000000123n, 'S:1688850000000001_78813000000000123', 2, 1797500000, encTextField('固件版号确认一下'))
    insMsg.run(2, 1002, 1688850000000001n, 'S:1688850000000001_78813000000000123', 16, 1797500100, Buffer.alloc(0))
    insMsg.run(3, 1003, 78813000000000123n, 'R:998877', 2, 1797500200, encTextField('明天联调举升机控制器'))
    mdb.prepare("INSERT INTO msg_voice2text VALUES (1002, '好的马上核对')").run()
    mdb.close()

    const store = WecomStore.open({ message: msgDbPath, session: sessDbPath, user: userDbPath }, '1688850000000001')
    assert.equal(store.getDirectory().selfId, '1688850000000001')

    const sessions = store.listSessions()
    assert.equal(sessions.length, 2)
    assert.equal(sessions[0].displayName, '项目推进群')
    assert.equal(sessions[1].displayName, '高空')
    assert.equal(sessions[1].unreadCount, 2)
    assert.match(sessions[1].summary, /好的马上核对/)

    const msgs = store.getMessages('S:1688850000000001_78813000000000123', 10, 0)
    assert.equal(msgs.length, 2)
    assert.equal(msgs[0].isSend, 0)
    assert.equal(msgs[0].parsedContent, '固件版号确认一下')
    assert.equal(msgs[1].isSend, 1)
    assert.equal(msgs[1].parsedContent, '[语音转文字] 好的马上核对')

    const rangeMsgs = store.getMessagesInRange('S:1688850000000001_78813000000000123', 10, 1797500050, undefined)
    assert.equal(rangeMsgs.length, 1)

    // Test shared resolveWxTalker against WecomStore as ChatDataProvider
    const provider: ChatDataProvider = {
      listSessions: async (kw, l) => store.listSessions(kw, l),
      listSessionsDetailed: async (kw, l) => ({ sessions: store.listSessions(kw, l) }),
      listContacts: async (kw, l) => store.listContacts(kw, l),
      getMessages: async (t, l, o) => store.getMessages(t, l, o),
      getMessagesDetailed: async (t, l, o) => ({ messages: store.getMessages(t, l, o) }),
      getMessagesInRange: async (t, l, s, e) => store.getMessagesInRange(t, l, s, e),
    }
    const resolved = await resolveWxTalker('高空', provider)
    assert.equal(resolved.talker, 'S:1688850000000001_78813000000000123')
    assert.equal(resolved.displayName, '高空')
    assert.equal(resolved.type, 'dm')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
