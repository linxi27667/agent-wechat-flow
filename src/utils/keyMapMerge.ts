/**
 * `dbKeyMap`（salt → key）的**合并**写入规则。
 *
 * 为什么需要：每台电脑上，多账号的库是完全独立的两整套（各自的 `db_storage/`），
 * 但每个库的 16 字节 salt 不同 ⇒ 同一个 `dbKeyMap` 天生能装下所有账号的密钥。
 * 而原来的写入是整体覆盖：给账号 B 扫完密钥，账号 A 的就没了，切回去得重扫。
 *
 * 规则：**新值优先**（同一个 salt 扫到新密钥就用新的），旧的其他条目保留。
 * 旧值解析不出来时退回"只用新的"，不要让一条坏 JSON 把功能堵死。
 */
export type KeyMap = Record<string, string>

export function mergeKeyMap(rawOld: unknown, next: KeyMap | null | undefined): KeyMap {
  const oldMap: KeyMap = {}
  if (typeof rawOld === 'string' && rawOld.trim()) {
    try {
      const parsed = JSON.parse(rawOld)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string' && v) oldMap[k] = v
        }
      }
    } catch { /* 坏 JSON 当作没有旧值 */ }
  }
  const merged: KeyMap = { ...oldMap }
  for (const [k, v] of Object.entries(next || {})) {
    if (typeof v === 'string' && v) merged[k] = v
  }
  return merged
}

export interface ScanPathFill { dbPath?: string; wxid?: string; ntDbPath?: string; contactDbPath?: string }

/**
 * 从扫描产出的 `dbStorage` 或 `messageDb` 路径推导数据根目录 `dbPath`（包含 `<wxid>` 的那一层）。
 * 兼容 Windows `\` 与 POSIX `/` 分隔符，不依赖当前运行平台。
 */
export function deriveDbRootFromStorage(dbStorage?: string, messageDb?: string): string | undefined {
  const storage = String(dbStorage || '').trim()
  if (storage) {
    const m = storage.match(/^(.*?)[/\\][^/\\]+[/\\]db_storage[/\\]?$/i)
    if (m && m[1]) return m[1]
  }
  const msg = String(messageDb || '').trim()
  if (msg) {
    const m = msg.match(/^(.*?)[/\\][^/\\]+[/\\]db_storage[/\\]message[/\\][^/\\]+$/i)
    if (m && m[1]) return m[1]
  }
  return undefined
}

/**
 * 扫描落配置时，从**扫描解析出的真实路径**补 dbPath/wxid/ntDbPath/contactDbPath（只填空值）。
 *
 * issue #24：旧逻辑要求 dbPath && wxid 都已设、且 dbPath 语义是数据根，才 join 出
 * message_0.db；只设 dbPath 没设 wxid、或 dbPath 已含账号/db_storage 时推不出，
 * sessions 回退旧布局 MSG0.db 失败。这里优先用扫描带回的 dbStorage/messageDb/wxid，
 * 并在 existing.dbPath 为空时顺便回填推导出的 dbPath，避免 check 绿灯但 sessions 报错。
 * exists/join 注入以便单测（不真碰文件系统）。
 */
export function ntPathsFromScan(
  r: { dbStorage?: string; messageDb?: string; wxid?: string },
  existing: { wxid?: string; ntDbPath?: string; contactDbPath?: string; dbPath?: string },
  exists: (p: string) => boolean,
  joinPath: (...parts: string[]) => string,
  opts?: { replaceStale?: boolean },
): ScanPathFill {
  const replaceStale = Boolean(opts?.replaceStale)
  const fill: ScanPathFill = {}
  const storage = String(r.dbStorage || '')
  const existingDbPath = String(existing.dbPath || '')
  const existingNtDbPath = String(existing.ntDbPath || '')
  const existingContactDbPath = String(existing.contactDbPath || '')
  const dbPathStale = Boolean(replaceStale && existingDbPath && !exists(existingDbPath))
  const ntDbPathStale = Boolean(replaceStale && existingNtDbPath && !exists(existingNtDbPath))
  const contactDbPathStale = Boolean(replaceStale && existingContactDbPath && !exists(existingContactDbPath))

  const needDbPath = !existingDbPath || dbPathStale
  if (needDbPath) {
    const derivedRoot = deriveDbRootFromStorage(r.dbStorage, r.messageDb)
    if (derivedRoot) fill.dbPath = derivedRoot
  }
  const canUpdateWxid = !existing.wxid || Boolean(replaceStale && (dbPathStale || ntDbPathStale) && r.wxid && r.wxid !== existing.wxid)
  if (canUpdateWxid && r.wxid) fill.wxid = String(r.wxid)

  const wxid = fill.wxid || existing.wxid || ''
  const dbPath = fill.dbPath || (dbPathStale ? '' : existingDbPath)
  if (!existingNtDbPath || ntDbPathStale) {
    const msgScan = String(r.messageDb || '') || (storage ? joinPath(storage, 'message', 'message_0.db') : '')
    if (msgScan && exists(msgScan)) fill.ntDbPath = msgScan
    else if (dbPath && wxid) {
      const m = joinPath(dbPath, wxid, 'db_storage', 'message', 'message_0.db')
      if (exists(m)) fill.ntDbPath = m
    }
  }
  if (!existingContactDbPath || contactDbPathStale) {
    const cScan = storage ? joinPath(storage, 'contact', 'contact.db') : ''
    if (cScan && exists(cScan)) fill.contactDbPath = cScan
    else if (dbPath && wxid) {
      const c = joinPath(dbPath, wxid, 'db_storage', 'contact', 'contact.db')
      if (exists(c)) fill.contactDbPath = c
    }
  }
  return fill
}
