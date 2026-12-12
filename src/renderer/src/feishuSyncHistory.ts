import type { FeishuSyncProgress } from '../../shared/feishu'

/** How many recent 入库 tasks the results-page indicator keeps in memory. */
export const SYNC_HISTORY_LIMIT = 10

/**
 * One row in the indicator popover. `startedAt` is the moment the task was
 * queued (main-process timestamp), frozen on the first frame we see so the
 * displayed time never moves while a task runs.
 */
export interface SyncHistoryEntry {
  progress: FeishuSyncProgress
  startedAt: number
  /** Local IPC failures have no server-side task to re-enqueue. */
  retryable: boolean
}

export interface SyncHistorySummary {
  total: number
  running: number
  /** Terminal problems: errors plus skipped (unconfigured) tasks. */
  failed: number
  ok: number
  /** Which badge the trigger shows, in priority order. */
  tone: 'empty' | 'running' | 'failed' | 'done'
}

function isRunning(entry: SyncHistoryEntry): boolean {
  return entry.progress.status === 'running'
}

/** Running tasks first, newest first within each group. Pure: never mutates. */
export function sortSyncHistory(entries: SyncHistoryEntry[]): SyncHistoryEntry[] {
  return [...entries].sort((a, b) => {
    const aRunning = isRunning(a) ? 1 : 0
    const bRunning = isRunning(b) ? 1 : 0
    if (aRunning !== bRunning) return bRunning - aRunning
    if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt
    return a.progress.taskId.localeCompare(b.progress.taskId)
  })
}

/**
 * Keep the newest `limit` rows, but never let an in-flight task be pushed out
 * by finished ones — a running task disappearing from the popover looks like a
 * lost write. If more than `limit` tasks are running, only the newest `limit`
 * are kept (the queue is serial, so this is a pathological case).
 */
export function trimSyncHistory(
  entries: SyncHistoryEntry[],
  limit: number = SYNC_HISTORY_LIMIT
): SyncHistoryEntry[] {
  if (limit <= 0) return []
  const sorted = sortSyncHistory(entries)
  if (sorted.length <= limit) return sorted
  const running = sorted.filter(isRunning).slice(0, limit)
  const terminal = sorted.filter(entry => !isRunning(entry)).slice(0, Math.max(0, limit - running.length))
  return sortSyncHistory([...running, ...terminal])
}

/**
 * Merge one progress frame into the history. Repeated frames of the same task
 * replace the payload but keep the first observed start time. The result is
 * always sorted and capped, ready to render.
 */
export function upsertSyncHistory(
  entries: SyncHistoryEntry[],
  progress: FeishuSyncProgress | null | undefined,
  now: number,
  retryable: boolean = true
): SyncHistoryEntry[] {
  if (!progress || typeof progress.taskId !== 'string' || progress.taskId.length === 0) return entries
  const existing = entries.find(entry => entry.progress.taskId === progress.taskId)
  const startedAt = existing?.startedAt ??
    (typeof progress.startedAt === 'number' && Number.isFinite(progress.startedAt) ? progress.startedAt : now)
  const next: SyncHistoryEntry = {
    progress,
    startedAt,
    retryable: existing ? existing.retryable && retryable : retryable
  }
  const rest = entries.filter(entry => entry.progress.taskId !== progress.taskId)
  return trimSyncHistory(sortSyncHistory([...rest, next]))
}

/** Badge counts. `failed` includes skipped tasks so an unconfigured write is
 * never reported as "all done". */
export function summarizeSyncHistory(entries: SyncHistoryEntry[]): SyncHistorySummary {
  let running = 0
  let failed = 0
  let ok = 0
  for (const entry of entries) {
    switch (entry.progress.status) {
      case 'running': running++; break
      case 'error':
      case 'skipped': failed++; break
      case 'ok': ok++; break
    }
  }
  const tone: SyncHistorySummary['tone'] =
    running > 0 ? 'running' : failed > 0 ? 'failed' : entries.length > 0 ? 'done' : 'empty'
  return { total: entries.length, running, failed, ok, tone }
}

/** Local-time HH:mm:ss, or a placeholder when the timestamp is unusable. */
export function formatSyncTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '--:--:--'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Error text for a failed frame, or a warning note on a successful one. */
export function syncProblemText(progress: FeishuSyncProgress): string {
  if (progress.status === 'skipped') return ''
  return progress.message || progress.result?.message || ''
}

/**
 * A frame synthesized when the IPC call itself throws before any task exists.
 * No server task id means no retry button; `taskId` embeds `now` so two
 * failures within the same millisecond merge instead of stacking.
 */
export function localErrorProgress(message: string, now: number): FeishuSyncProgress {
  return {
    taskId: `local-error-${now}`,
    catalogNumber: null,
    phase: 'error',
    percent: 100,
    status: 'error',
    startedAt: now,
    message
  }
}
