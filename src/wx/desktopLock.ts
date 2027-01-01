import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getProcessStartApproxMs, isProcessAlive } from './sendStore.js'

export interface DesktopLockInfo {
  pid: number
  ownerStartedAtMs?: number
  source: 'wechat' | 'wecom'
  action: 'send' | 'open'
  acquiredAt: string
}

export type DesktopLockResult =
  | {
      acquired: true
      release: () => void
      lockPath: string
      mutexName?: string
    }
  | {
      acquired: false
      code: 'DESKTOP_BUSY'
      holder?: Partial<DesktopLockInfo>
      message: string
    }

export const DEFAULT_LOCK_WAIT_MS = 8000
export const DEFAULT_LOCK_STALE_MS = 120_000
export const GLOBAL_DESKTOP_MUTEX_NAME = 'Global\\AgentWechatFlowDesktopLock'
export const LOCAL_DESKTOP_MUTEX_NAME = 'Local\\AgentWechatFlowDesktopLock'

const WAIT_OBJECT_0 = 0x00000000
const WAIT_ABANDONED = 0x00000080

export function defaultDesktopLockPath(): string {
  const base = process.env.LOCALAPPDATA || homedir()
  return join(base, 'agent-wechat-flow', 'desktop.lock')
}

function readLockInfo(lockPath: string): Partial<DesktopLockInfo> | undefined {
  try {
    if (!existsSync(lockPath)) return undefined
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<DesktopLockInfo>
    if (raw && typeof raw === 'object') return raw
  } catch {
    // ignore malformed lock file
  }
  return undefined
}

function tryUnlink(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    // ignore missing or locked file
  }
}

interface WinMutexBindings {
  CreateMutexW: (lpMutexAttributes: unknown, bInitialOwner: number, lpName: string) => unknown
  WaitForSingleObject: (hHandle: unknown, dwMilliseconds: number) => number
  ReleaseMutex: (hMutex: unknown) => number
  CloseHandle: (hObject: unknown) => number
}

let cachedWinMutex: WinMutexBindings | null | undefined

function loadWinMutexBindings(): WinMutexBindings | null {
  if (process.platform !== 'win32') return null
  if (cachedWinMutex !== undefined) return cachedWinMutex
  try {
    const req = createRequire(import.meta.url)
    const koffi = req('koffi')
    const kernel32 = koffi.load('kernel32.dll')
    cachedWinMutex = {
      CreateMutexW: kernel32.func('void* __stdcall CreateMutexW(void* lpMutexAttributes, int bInitialOwner, str16 lpName)'),
      WaitForSingleObject: kernel32.func('uint32 __stdcall WaitForSingleObject(void* hHandle, uint32 dwMilliseconds)'),
      ReleaseMutex: kernel32.func('int __stdcall ReleaseMutex(void* hMutex)'),
      CloseHandle: kernel32.func('int __stdcall CloseHandle(void* hObject)'),
    }
    return cachedWinMutex
  } catch {
    cachedWinMutex = null
    return null
  }
}

function resolveMutexCandidates(lockPath: string): string[] {
  const defaultPath = resolve(defaultDesktopLockPath()).toLowerCase()
  const targetPath = resolve(lockPath).toLowerCase()
  const tmpRoot = resolve(tmpdir()).toLowerCase()
  const inTempDir = targetPath.startsWith(tmpRoot.endsWith('\\') || tmpRoot.endsWith('/') ? tmpRoot : `${tmpRoot}${process.platform === 'win32' ? '\\' : '/'}`)
  if (targetPath === defaultPath && !inTempDir) {
    return [GLOBAL_DESKTOP_MUTEX_NAME, LOCAL_DESKTOP_MUTEX_NAME]
  }
  const tag = createHash('sha256').update(targetPath).digest('hex').slice(0, 8)
  return [`Local\\AgentWechatFlowDesktopLock-${tag}`]
}

interface HeldWinMutex {
  handle: unknown
  name: string
  bindings: WinMutexBindings
}

function tryAcquireWinMutex(lockPath: string): { status: 'acquired'; mutex: HeldWinMutex } | { status: 'busy'; name: string } | { status: 'unavailable' } {
  const bindings = loadWinMutexBindings()
  if (!bindings) return { status: 'unavailable' }

  const candidates = resolveMutexCandidates(lockPath)
  for (const name of candidates) {
    let handle: unknown = null
    try {
      handle = bindings.CreateMutexW(null, 0, name)
    } catch {
      handle = null
    }
    if (!handle) {
      continue
    }
    let waitRes = 0xffffffff
    try {
      waitRes = bindings.WaitForSingleObject(handle, 0) >>> 0
    } catch {
      try { bindings.CloseHandle(handle) } catch {}
      return { status: 'unavailable' }
    }
    if (waitRes === WAIT_OBJECT_0 || waitRes === WAIT_ABANDONED) {
      return { status: 'acquired', mutex: { handle, name, bindings } }
    }
    try { bindings.CloseHandle(handle) } catch {}
    return { status: 'busy', name }
  }
  return { status: 'unavailable' }
}

function releaseWinMutex(mutex: HeldWinMutex | null): void {
  if (!mutex) return
  try {
    mutex.bindings.ReleaseMutex(mutex.handle)
  } catch {
    // ignore
  }
  try {
    mutex.bindings.CloseHandle(mutex.handle)
  } catch {
    // ignore
  }
}

function isLockStale(info: Partial<DesktopLockInfo> | undefined, staleMs: number, nowMs: number): boolean {
  if (!info) return false
  if (typeof info.pid === 'number' && !isProcessAlive(info.pid)) {
    return true
  }
  if (typeof info.acquiredAt === 'string') {
    const acquiredMs = Date.parse(info.acquiredAt)
    if (Number.isFinite(acquiredMs) && nowMs - acquiredMs > staleMs) {
      return true
    }
  }
  return false
}

export async function acquireDesktopLock(opts: {
  source: 'wechat' | 'wecom'
  action: 'send' | 'open'
  waitMs?: number
  staleMs?: number
  lockPath?: string
  pollIntervalMs?: number
}): Promise<DesktopLockResult> {
  const lockPath = resolve(opts.lockPath || defaultDesktopLockPath())
  const waitMs = Math.max(0, Math.floor(opts.waitMs ?? DEFAULT_LOCK_WAIT_MS))
  const staleMs = Math.max(1000, Math.floor(opts.staleMs ?? DEFAULT_LOCK_STALE_MS))
  const pollIntervalMs = Math.max(20, Math.min(500, Math.floor(opts.pollIntervalMs ?? 80)))
  const deadline = Date.now() + waitMs

  mkdirSync(dirname(lockPath), { recursive: true })

  let lastHolder: Partial<DesktopLockInfo> | undefined
  while (true) {
    let heldMutex: HeldWinMutex | null = null
    const winRes = tryAcquireWinMutex(lockPath)
    if (winRes.status === 'busy') {
      lastHolder = readLockInfo(lockPath)
      if (Date.now() >= deadline) {
        const holderDesc = lastHolder?.pid ? ` (pid=${lastHolder.pid}, source=${lastHolder.source || '?'})` : ''
        return {
          acquired: false,
          code: 'DESKTOP_BUSY',
          holder: lastHolder,
          message: `另一会话进程正在操作桌面窗口${holderDesc}，已礼让中止以防抢焦/剪贴板冲突`,
        }
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs))
      continue
    }
    if (winRes.status === 'acquired') {
      heldMutex = winRes.mutex
    }

    const nowMs = Date.now()
    const info: DesktopLockInfo = {
      pid: process.pid,
      ownerStartedAtMs: getProcessStartApproxMs(),
      source: opts.source,
      action: opts.action,
      acquiredAt: new Date(nowMs).toISOString(),
    }

    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeSync(fd, JSON.stringify(info), undefined, 'utf8')
      } finally {
        closeSync(fd)
      }

      let released = false
      const onExit = () => {
        if (released) return
        released = true
        const current = readLockInfo(lockPath)
        if (!current || current.pid === process.pid) {
          tryUnlink(lockPath)
        }
        releaseWinMutex(heldMutex)
        heldMutex = null
      }
      process.once('exit', onExit)

      const release = () => {
        if (released) return
        released = true
        process.removeListener('exit', onExit)
        const current = readLockInfo(lockPath)
        if (!current || current.pid === process.pid) {
          tryUnlink(lockPath)
        }
        releaseWinMutex(heldMutex)
        heldMutex = null
      }

      return {
        acquired: true,
        release,
        lockPath,
        ...(heldMutex ? { mutexName: heldMutex.name } : {}),
      }
    } catch (err: any) {
      if (err?.code !== 'EEXIST') {
        releaseWinMutex(heldMutex)
        throw err
      }
      const existing = readLockInfo(lockPath)
      lastHolder = existing
      if (isLockStale(existing, staleMs, nowMs)) {
        tryUnlink(lockPath)
        releaseWinMutex(heldMutex)
        continue
      }
      releaseWinMutex(heldMutex)
      if (Date.now() >= deadline) {
        const holderDesc = existing?.pid ? ` (pid=${existing.pid}, source=${existing.source || '?'})` : ''
        return {
          acquired: false,
          code: 'DESKTOP_BUSY',
          holder: existing,
          message: `另一会话进程正在操作桌面窗口${holderDesc}，已礼让中止以防抢焦/剪贴板冲突`,
        }
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs))
    }
  }
}
