import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export interface NodeSqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[]
  get(...params: unknown[]): Record<string, unknown> | undefined
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
}

export interface NodeSqliteDatabase {
  prepare(sql: string): NodeSqliteStatement
  close(): void
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean; open?: boolean }) => NodeSqliteDatabase & {
    [k: string]: unknown
  }
}

let cachedMod: NodeSqliteModule | null = null

function loadNodeSqlite(): NodeSqliteModule {
  if (!cachedMod) {
    cachedMod = require('node:sqlite') as NodeSqliteModule
  }
  return cachedMod
}

export function openSqliteDb(path: string, readOnly = true): NodeSqliteDatabase {
  const { DatabaseSync } = loadNodeSqlite()
  return new DatabaseSync(path, { readOnly })
}

export function execSqliteBatch(db: NodeSqliteDatabase, sql: string): void {
  const fn = (db as unknown as Record<string, (s: string) => void>)['exec']
  fn.call(db, sql)
}
