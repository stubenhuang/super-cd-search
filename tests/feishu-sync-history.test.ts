import { describe, it, expect } from 'vitest'
import type { FeishuSyncProgress } from '../src/shared/feishu'
import {
  SYNC_HISTORY_LIMIT,
  formatSyncTime,
  localErrorProgress,
  sortSyncHistory,
  summarizeSyncHistory,
  syncProblemText,
  trimSyncHistory,
  upsertSyncHistory,
  type SyncHistoryEntry
} from '../src/renderer/src/feishuSyncHistory'

const NOW = 1_700_000_000_000

function frame(overrides: Partial<FeishuSyncProgress> & { taskId: string }): FeishuSyncProgress {
  return {
    catalogNumber: 'X-1',
    phase: 'queued',
    percent: 0,
    status: 'running',
    ...overrides
  }
}

function entry(progress: FeishuSyncProgress, startedAt: number, retryable = true): SyncHistoryEntry {
  return { progress, startedAt, retryable }
}

/** Build n terminal tasks with increasing start times. */
function terminalRows(count: number): SyncHistoryEntry[] {
  return Array.from({ length: count }, (_, i) => entry(
    frame({ taskId: `task-${i}`, phase: 'done', percent: 100, status: 'ok' }),
    NOW + i * 1000
  ))
}

describe('upsertSyncHistory', () => {
  it('adds a frame with the main-process start time', () => {
    const progress = frame({ taskId: 'a', startedAt: NOW - 5000 })
    const result = upsertSyncHistory([], progress, NOW)
    expect(result).toHaveLength(1)
    expect(result[0]).toEqual({ progress, startedAt: NOW - 5000, retryable: true })
  })

  it('falls back to the receive time when no timestamp is present', () => {
    const result = upsertSyncHistory([], frame({ taskId: 'a' }), NOW)
    expect(result[0].startedAt).toBe(NOW)
  })

  it('replaces later frames but keeps the first start time', () => {
    const first = upsertSyncHistory([], frame({ taskId: 'a', startedAt: NOW - 9000 }), NOW)
    const updated = frame({ taskId: 'a', phase: 'writing', percent: 85, startedAt: NOW })
    const result = upsertSyncHistory(first, updated, NOW + 1000)
    expect(result).toHaveLength(1)
    expect(result[0].progress.phase).toBe('writing')
    expect(result[0].startedAt).toBe(NOW - 9000)
  })

  it('keeps a locally synthesized error non-retryable across frames', () => {
    const local = upsertSyncHistory([], localErrorProgress('IPC boom', NOW), NOW, false)
    expect(local[0].retryable).toBe(false)
    const replaced = upsertSyncHistory(local, localErrorProgress('IPC boom', NOW), NOW + 1, false)
    expect(replaced[0].retryable).toBe(false)
  })

  it('ignores malformed frames without touching the input', () => {
    const rows = terminalRows(2)
    expect(upsertSyncHistory(rows, null, NOW)).toBe(rows)
    expect(upsertSyncHistory(rows, undefined, NOW)).toBe(rows)
    expect(upsertSyncHistory(rows, frame({ taskId: '' }), NOW)).toBe(rows)
  })

  it('caps the history at ten rows, dropping the oldest terminal task', () => {
    const rows = terminalRows(SYNC_HISTORY_LIMIT + 1)
    const result = upsertSyncHistory(rows, frame({ taskId: 'fresh', phase: 'done', percent: 100, status: 'ok', startedAt: NOW + 99_000 }), NOW)
    expect(result).toHaveLength(SYNC_HISTORY_LIMIT)
    expect(result.some(row => row.progress.taskId === 'task-0')).toBe(false)
    expect(result.some(row => row.progress.taskId === 'fresh')).toBe(true)
  })
})

describe('sortSyncHistory / trimSyncHistory', () => {
  it('puts running rows first, then sorts each group newest first', () => {
    const rows = [
      entry(frame({ taskId: 'old-done', status: 'ok', phase: 'done', percent: 100 }), NOW),
      entry(frame({ taskId: 'old-running', percent: 25 }), NOW + 1000),
      entry(frame({ taskId: 'new-done', status: 'ok', phase: 'done', percent: 100 }), NOW + 2000),
      entry(frame({ taskId: 'new-running', percent: 65 }), NOW + 3000)
    ]
    expect(sortSyncHistory(rows).map(row => row.progress.taskId)).toEqual([
      'new-running', 'old-running', 'new-done', 'old-done'
    ])
    expect(rows[0].progress.taskId).toBe('old-done') // never mutates
  })

  it('never trims a running task out of the last ten', () => {
    const rows = terminalRows(10)
    const oldestRunning = entry(frame({ taskId: 'still-running', percent: 45 }), NOW - 10_000)
    const result = trimSyncHistory([...rows, oldestRunning])
    expect(result).toHaveLength(10)
    expect(result.some(row => row.progress.taskId === 'still-running')).toBe(true)
    expect(result.some(row => row.progress.taskId === 'task-0')).toBe(false)
  })

  it('keeps at most ten rows even when every task is running', () => {
    const rows = Array.from({ length: 12 }, (_, i) => entry(frame({ taskId: `run-${i}` }), NOW + i * 1000))
    const result = trimSyncHistory(rows)
    expect(result).toHaveLength(10)
    expect(result.map(row => row.progress.taskId)).toEqual([
      'run-11', 'run-10', 'run-9', 'run-8', 'run-7', 'run-6', 'run-5', 'run-4', 'run-3', 'run-2'
    ])
  })

  it('handles an empty list and a non-positive limit', () => {
    expect(trimSyncHistory([])).toEqual([])
    expect(trimSyncHistory(terminalRows(3), 0)).toEqual([])
    expect(trimSyncHistory(terminalRows(3), 2)).toHaveLength(2)
  })
})

describe('summarizeSyncHistory', () => {
  it('reports an empty tone when there is no history', () => {
    expect(summarizeSyncHistory([])).toEqual({ total: 0, running: 0, failed: 0, ok: 0, tone: 'empty' })
  })

  it('prioritizes running over failed and counts skipped as a problem', () => {
    const rows = [
      entry(frame({ taskId: 'a', status: 'error', phase: 'error', percent: 100 }), NOW),
      entry(frame({ taskId: 'b', status: 'skipped', phase: 'done', percent: 100 }), NOW + 1),
      entry(frame({ taskId: 'c', status: 'ok', phase: 'done', percent: 100 }), NOW + 2),
      entry(frame({ taskId: 'd' }), NOW + 3)
    ]
    expect(summarizeSyncHistory(rows)).toEqual({ total: 4, running: 1, failed: 2, ok: 1, tone: 'running' })
  })

  it('highlights failures when nothing is running, else reports completion', () => {
    const failed = entry(frame({ taskId: 'a', status: 'error', phase: 'error', percent: 100 }), NOW)
    expect(summarizeSyncHistory([failed]).tone).toBe('failed')
    const done = entry(frame({ taskId: 'b', status: 'ok', phase: 'done', percent: 100 }), NOW + 1)
    expect(summarizeSyncHistory([done]).tone).toBe('done')
  })
})

describe('formatSyncTime', () => {
  it('formats a local timestamp as HH:mm:ss', () => {
    const local = new Date(2026, 10, 30, 22, 41, 3).getTime()
    expect(formatSyncTime(local)).toBe('22:41:03')
  })

  it('returns a placeholder for unusable timestamps', () => {
    expect(formatSyncTime(0)).toBe('--:--:--')
    expect(formatSyncTime(Number.NaN)).toBe('--:--:--')
    expect(formatSyncTime(Number.POSITIVE_INFINITY)).toBe('--:--:--')
  })
})

describe('problem text and local failures', () => {
  it('prefers the frame message, then the result message', () => {
    expect(syncProblemText(frame({ taskId: 'a', status: 'error', message: 'boom', result: { status: 'error', created: 0, updated: 0, failed: 1, message: 'inner' } }))).toBe('boom')
    expect(syncProblemText(frame({ taskId: 'b', status: 'error', result: { status: 'error', created: 0, updated: 0, failed: 1, message: 'inner' } }))).toBe('inner')
    expect(syncProblemText(frame({ taskId: 'c', status: 'error' }))).toBe('')
    expect(syncProblemText(frame({ taskId: 'd', status: 'skipped' }))).toBe('')
    expect(syncProblemText(frame({
      taskId: 'e', status: 'ok', message: '已跳过写入：数量',
      result: { status: 'ok', created: 1, updated: 0, failed: 0 }
    }))).toBe('已跳过写入：数量')
    expect(syncProblemText(frame({ taskId: 'f', status: 'ok' }))).toBe('')
  })

  it('builds a terminal, timestamped error frame for an IPC failure', () => {
    expect(localErrorProgress('IPC boom', NOW)).toEqual({
      taskId: `local-error-${NOW}`,
      catalogNumber: null,
      phase: 'error',
      percent: 100,
      status: 'error',
      startedAt: NOW,
      message: 'IPC boom'
    })
  })
})
