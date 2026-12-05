import { randomUUID } from 'crypto'
import { ipcMain } from 'electron'
import type { FeishuSettings } from '../../shared/types'
import {
  emptySyncResult,
  FEISHU_SYNC_PROGRESS_CHANNEL,
  type FeishuRecordSnapshot,
  type FeishuSyncAck,
  type FeishuSyncPayload,
  type FeishuSyncPhase,
  type FeishuSyncProgress,
  type FeishuSyncResult,
  type FeishuSyncTaskStatus,
  type FeishuTestResult
} from '../../shared/feishu'
import { errorMessage } from '../../shared/utils'
import { syncToFeishu, testFeishu } from '../feishu/sync'
import {
  findRecordByCatalogNumber,
  isFeishuConfigured,
  normalizeFeishuSettings,
  readFeishuSettings
} from '../feishu/client'
import { toRecordSnapshot } from '../feishu/record'
import { detachLocalImages, releaseLocalImages } from '../feishu/local-image'
import { invalidateListingArchive } from '../feishu/archive-cache'
import { broadcastToWindows } from '../window-broadcast'
import { logger } from '../logger'

/** Keep a bounded retry window so a long session cannot grow without limit. */
const SYNC_TASK_LIMIT = 50

interface SyncTaskRecord {
  payload: FeishuSyncPayload
  progress: FeishuSyncProgress
  /** Epoch ms when the task was queued, shared by every frame of this task. */
  startedAt: number
}

/**
 * taskId -> { payload, progress }. Insertion order is the eviction order.
 * `progress` is refreshed on every frame; `payload` is what retry re-enqueues.
 */
const syncTasks = new Map<string, SyncTaskRecord>()

function firstCatalogNumber(payload: FeishuSyncPayload): string | null {
  const value = payload.rows[0]?.catalogNumber
  return typeof value === 'string' ? value : null
}

function rememberTask(taskId: string, payload: FeishuSyncPayload, progress: FeishuSyncProgress): void {
  const startedAt = progress.startedAt ?? Date.now()
  syncTasks.set(taskId, { payload, progress: { ...progress, startedAt }, startedAt })
  const overflow = syncTasks.size - SYNC_TASK_LIMIT
  if (overflow > 0) {
    for (const key of [...syncTasks.keys()].slice(0, overflow)) syncTasks.delete(key)
  }
}

/** Store the latest frame and push it to every window. Never throws.
 * The queue timestamp is attached here so every frame of a task carries the
 * same start time — the renderer only needs to read it, never guess it. */
function pushProgress(progress: FeishuSyncProgress): void {
  try {
    const task = syncTasks.get(progress.taskId)
    const frame: FeishuSyncProgress = task
      ? { ...progress, startedAt: task.startedAt }
      : progress
    if (task) task.progress = frame
    broadcastToWindows(FEISHU_SYNC_PROGRESS_CHANNEL, frame)
  } catch (err) {
    logger.warn('feishu', 'progress broadcast failed', { error: errorMessage(err) })
  }
}

/** Metadata only: never log the payload (results, cover URLs, credentials). */
function logTask(level: 'info' | 'warn', message: string, progress: FeishuSyncProgress): void {
  const meta = {
    taskId: progress.taskId,
    catalogNumber: progress.catalogNumber,
    phase: progress.phase,
    percent: progress.percent,
    status: progress.status
  }
  try {
    if (level === 'info') logger.info('feishu', message, meta)
    else logger.warn('feishu', message, meta)
  } catch {
    // logging must never break a background task
  }
}

function report(taskId: string, catalogNumber: string | null, phase: FeishuSyncPhase, percent: number): void {
  pushProgress({ taskId, catalogNumber, phase, percent, status: 'running' })
}

/** Map a FeishuSyncResult into the terminal progress frame. */
function terminalProgress(
  taskId: string,
  catalogNumber: string | null,
  result: FeishuSyncResult
): FeishuSyncProgress {
  const status: FeishuSyncTaskStatus =
    result.status === 'ok' ? 'ok' : result.status === 'skipped' ? 'skipped' : 'error'
  const phase: FeishuSyncPhase = status === 'error' ? 'error' : 'done'
  return {
    taskId,
    catalogNumber,
    phase,
    percent: 100,
    status,
    result,
    ...(result.message ? { message: result.message } : {})
  }
}

function finalize(
  taskId: string,
  catalogNumber: string | null,
  result: FeishuSyncResult | undefined,
  payload: FeishuSyncPayload
): void {
  // A misbehaving sync layer could resolve without a result; degrade to a
  // clean error frame instead of throwing in the background.
  const resolved: FeishuSyncResult = result ?? emptySyncResult('error', '入库任务未返回结果')
  // Keep the session-only local image bytes on failure so 重试 can reuse them;
  // release them only once the row really landed in Feishu.
  if (resolved.status === 'ok') {
    releaseLocalImages(payload)
    // The queue task has settled, so this is an immediate invalidation; the
    // running `report('done')` frame never reaches here.
    invalidateListingArchive('write')
  }
  const progress = terminalProgress(taskId, catalogNumber, resolved)
  pushProgress(progress)
  logTask(resolved.status === 'ok' ? 'info' : 'warn', 'background sync finished', progress)
}

function failTask(taskId: string, catalogNumber: string | null, err: unknown): void {
  const progress = terminalProgress(taskId, catalogNumber, emptySyncResult('error', errorMessage(err)))
  pushProgress(progress)
  logTask('warn', 'background sync threw', progress)
}

/**
 * Fire-and-forget: syncToFeishu enqueues `doSync` on the shared serial queue
 * and streams phase updates through onProgress. The IPC handler never awaits
 * this; every failure path is caught so there is no unhandled rejection.
 */
function runTask(taskId: string, catalogNumber: string | null, payload: FeishuSyncPayload): void {
  const work = (async () => {
    try {
      const result = await syncToFeishu(payload, (phase, percent) => report(taskId, catalogNumber, phase, percent))
      finalize(taskId, catalogNumber, result, payload)
    } catch (err) {
      failTask(taskId, catalogNumber, err)
    }
  })()
  // Last-resort guard: progress bookkeeping must never leak a rejection.
  void work.catch(() => {})
}

/** Shape check that never throws on malformed IPC input. */
function isValidPayload(payload: unknown): payload is FeishuSyncPayload {
  return !!payload && typeof payload === 'object' && Array.isArray((payload as FeishuSyncPayload).rows)
}

/** Immediate ack + a terminal error frame for anything we cannot enqueue. */
function degradedSync(message: string): FeishuSyncAck {
  const taskId = randomUUID()
  const startedAt = Date.now()
  const progress: FeishuSyncProgress = {
    taskId,
    catalogNumber: null,
    phase: 'error',
    percent: 100,
    status: 'error',
    startedAt,
    message,
    result: emptySyncResult('error', message)
  }
  rememberTask(taskId, { rows: [] }, progress)
  pushProgress(progress)
  logTask('warn', 'sync task degraded', progress)
  return { taskId }
}

/** Queue one 入库 payload and acknowledge immediately. */
export function startFeishuSync(payload: FeishuSyncPayload): FeishuSyncAck {
  // Move any locally picked image bytes into the bounded in-memory cache so
  // the stored/retried payload (and the retry map) never holds 8 MB of base64.
  const prepared = detachLocalImages(payload)
  const taskId = randomUUID()
  const startedAt = Date.now()
  const catalogNumber = firstCatalogNumber(prepared)
  const queued: FeishuSyncProgress = {
    taskId,
    catalogNumber,
    phase: 'queued',
    percent: 0,
    status: 'running',
    startedAt
  }
  rememberTask(taskId, prepared, queued)
  pushProgress(queued)
  logTask('info', 'background sync queued', queued)
  runTask(taskId, catalogNumber, prepared)
  return { taskId }
}

/** Re-enqueue a stored payload. Unknown ids still get an ack + error frame. */
export function retryFeishuSync(taskId: string): FeishuSyncAck {
  const record = typeof taskId === 'string' ? syncTasks.get(taskId) : undefined
  if (record) return startFeishuSync(record.payload)
  return degradedSync('找不到可重试的入库任务')
}

export function registerFeishuIpc(): void {
  ipcMain.handle('feishu:sync', async (_event, payload: FeishuSyncPayload): Promise<FeishuSyncAck> => {
    try {
      if (!isValidPayload(payload)) return degradedSync('入库数据格式无效')
      return startFeishuSync(payload)
    } catch (err) {
      logger.warn('feishu', 'sync ipc failed', { error: errorMessage(err) })
      return degradedSync(errorMessage(err))
    }
  })

  ipcMain.handle('feishu:retry', async (_event, taskId: string): Promise<FeishuSyncAck> => {
    try {
      return retryFeishuSync(taskId)
    } catch (err) {
      logger.warn('feishu', 'retry ipc failed', { error: errorMessage(err) })
      return degradedSync(errorMessage(err))
    }
  })

  /**
   * Prefill the 入库 dialog from an existing row. Never rejects: a disabled or
   * incomplete config, a miss, and a network error all degrade to exists=false
   * so the dialog can still be opened with search-derived defaults.
   */
  ipcMain.handle('feishu:record', async (_event, catalogNumber: string): Promise<FeishuRecordSnapshot> => {
    try {
      const raw = readFeishuSettings()
      if (!raw.enabled || !isFeishuConfigured(raw) || typeof catalogNumber !== 'string' || !catalogNumber.trim()) {
        return { exists: false }
      }
      const record = await findRecordByCatalogNumber(normalizeFeishuSettings(raw), catalogNumber.trim())
      return record ? toRecordSnapshot(record.fields) : { exists: false }
    } catch (err) {
      logger.warn('feishu', 'record lookup failed', { error: errorMessage(err) })
      return { exists: false }
    }
  })

  ipcMain.handle('feishu:test', async (_event, settings: FeishuSettings): Promise<FeishuTestResult> => {
    try {
      if (!settings) return { ok: false, message: '请先填写飞书配置' }
      return await testFeishu(settings)
    } catch (err) {
      return { ok: false, message: errorMessage(err) }
    }
  })
}
