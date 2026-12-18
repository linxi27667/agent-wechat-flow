import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { resolvePackageRoot } from '../utils/packageRoot.js'
import { getPythonCommand } from '../utils/python.js'
import { createPythonProcessEnv } from '../utils/pythonProcessEnv.js'
import { locateWecomMedia } from '../wecom/media.js'
import { wecomService } from '../wecom/service.js'
import { buildTruncationHint, compactText, formatTimestamp, resolveSenderLabel, sanitizeFileName, type WxFormat } from './format.js'
import { extractWxMedia } from './media.js'
import type { ChatDataProvider } from './provider.js'
import { defaultExternalMediaDir } from './safety.js'

const execFileAsync = promisify(execFile)

export interface VoiceRecordItem {
  localId: number
  time: string
  timestamp: number
  sender: string
  transcript: string
  hasTranscript: boolean
  audioPath?: string
  matchedBy?: string
}

export interface VoiceReport {
  talker: string
  source: 'wechat' | 'wecom'
  totalVoices: number
  transcribedCount: number
  items: VoiceRecordItem[]
  asrNote?: string
}

function defaultAsrCacheDir(): string {
  const base = process.env.LOCALAPPDATA || homedir()
  return join(base, 'agent-wechat-flow', 'voice-asr-cache')
}

async function runOfflineAsr(files: string[], model: string): Promise<{
  ok: boolean
  results: Record<string, string>
  missingDeps: string[]
  installHint?: string
}> {
  const pkgRoot = resolvePackageRoot(import.meta.url)
  const script = join(pkgRoot, 'scripts', 'wx_transcribe.py')
  const cacheDir = defaultAsrCacheDir()
  mkdirSync(cacheDir, { recursive: true })
  const { stdout } = await execFileAsync(
    getPythonCommand(),
    [script, '--files', JSON.stringify(files), '--cache-dir', cacheDir, '--model', model],
    {
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: createPythonProcessEnv({}),
    },
  )
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const jsonLine = [...lines].reverse().find((l) => l.startsWith('{')) || '{}'
  const raw = JSON.parse(jsonLine) as {
    ok?: boolean
    results?: Record<string, string>
    missingDeps?: string[]
    installHint?: string
  }
  return {
    ok: Boolean(raw.ok),
    results: raw.results || {},
    missingDeps: raw.missingDeps || [],
    installHint: raw.installHint,
  }
}

export async function collectVoices(opts: {
  source: 'wechat' | 'wecom'
  talker: string
  displayName: string
  provider: ChatDataProvider
  limit?: number
  sinceSec?: number
  untilSec?: number
  transcribe?: boolean
  model?: string
}): Promise<VoiceReport> {
  const limit = opts.limit && opts.limit > 0 ? opts.limit : 100
  const messages = opts.sinceSec !== undefined || opts.untilSec !== undefined
    ? await opts.provider.getMessagesInRange(opts.talker, limit, opts.sinceSec, opts.untilSec)
    : await opts.provider.getMessages(opts.talker, limit, 0)

  const voiceMsgs = messages.filter((m) =>
    opts.source === 'wecom'
      ? (m.localType === 16 || m.mediaType === '语音')
      : m.localType === 34,
  )

  const pathByKey = new Map<string, { path: string; matchedBy?: string }>()
  if (voiceMsgs.length > 0) {
    if (opts.source === 'wecom') {
      try {
        const accountRoot = await wecomService.getAccountRoot()
        const located = locateWecomMedia(accountRoot, voiceMsgs)
        for (const it of located.items) {
          pathByKey.set(`${it.localId}:${it.createTime}`, { path: it.path, matchedBy: it.matchedBy })
        }
      } catch {
        // non-fatal
      }
    } else {
      try {
        const outDir = defaultExternalMediaDir(sanitizeFileName(opts.displayName))
        const extracted = await extractWxMedia({
          talker: opts.talker,
          outDir,
          limit,
          sinceSec: opts.sinceSec,
          untilSec: opts.untilSec,
          types: ['voice'],
        })
        for (const it of extracted.items) {
          if (it.path) {
            pathByKey.set(`${it.localId}:${it.createTime}`, { path: it.path, matchedBy: it.matchedBy })
          }
        }
      } catch {
        // non-fatal
      }
    }
  }

  const items: VoiceRecordItem[] = voiceMsgs
    .sort((a, b) => (a.createTime - b.createTime) || (a.localId - b.localId))
    .map((m) => {
      const rawText = compactText(m.parsedContent || m.content || '')
      const cleaned = rawText.replace(/^\[语音转文字\]\s*/, '').trim()
      const hasTranscript = Boolean(cleaned && cleaned !== '[语音]' && !cleaned.startsWith('[语音:'))
      const hit = pathByKey.get(`${m.localId}:${m.createTime}`)
      return {
        localId: m.localId,
        time: formatTimestamp(m.createTime),
        timestamp: m.createTime,
        sender: resolveSenderLabel(m, opts.displayName),
        transcript: hasTranscript ? cleaned : '',
        hasTranscript,
        ...(hit ? { audioPath: hit.path, matchedBy: hit.matchedBy } : {}),
      }
    })

  let asrNote: string | undefined
  if (opts.transcribe) {
    const missingAudioPaths = items
      .filter((it) => !it.hasTranscript && it.audioPath && existsSync(it.audioPath))
      .map((it) => it.audioPath!)
    if (missingAudioPaths.length > 0) {
      const asr = await runOfflineAsr(missingAudioPaths, opts.model || 'small')
      for (const it of items) {
        if (!it.hasTranscript && it.audioPath && asr.results[it.audioPath]) {
          it.transcript = asr.results[it.audioPath]
          it.hasTranscript = true
        }
      }
      if (!asr.ok && asr.installHint) {
        asrNote = asr.installHint
      }
    }
  }

  return {
    talker: opts.displayName,
    source: opts.source,
    totalVoices: items.length,
    transcribedCount: items.filter((i) => i.hasTranscript).length,
    items,
    ...(asrNote ? { asrNote } : {}),
  }
}

export function formatVoiceReport(report: VoiceReport, format: WxFormat, maxChars = 12000): string {
  if (format === 'json' || format === 'jsonl') {
    return JSON.stringify({ success: true, ...report }, null, format === 'json' ? 2 : undefined)
  }

  if (report.totalVoices === 0) {
    return `[${report.talker}] 扫描范围内无语音消息`
  }

  const header = format === 'md'
    ? `## 语音汇总: ${report.talker} (${report.transcribedCount}/${report.totalVoices} 已转文字)\n\n`
    : `[${report.talker}] 语音 ${report.totalVoices} 条 (已转文字 ${report.transcribedCount} 条):\n`
  const lines = report.items.map((it) => {
    const textPart = it.hasTranscript ? `[语音转文字] ${it.transcript}` : '[语音(未转文字)]'
    const pathPart = it.audioPath ? ` → ${it.audioPath}` : ''
    return format === 'md'
      ? `- **${it.time}** · **${it.sender}**: ${textPart}${pathPart}`
      : `[${it.time}] ${it.sender}: ${textPart}${pathPart}`
  })
  if (report.asrNote) {
    lines.push(format === 'md' ? `\n> 提示：${report.asrNote}` : `提示: ${report.asrNote}`)
  }

  const body = header + lines.join('\n')
  if (maxChars > 0 && body.length > maxChars) {
    const kept = body.slice(0, Math.max(200, maxChars - 120)).replace(/\n[^\n]*$/, '')
    return `${kept}\n${buildTruncationHint(kept.split('\n').length, lines.length, kept.length)}`
  }
  return body
}
