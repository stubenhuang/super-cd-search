import { TAOBAO_LIMITS } from '../../shared/taobao-search'
import { abortableDelay, createAbortError, throwIfAborted } from '../browser/abort'
import { logger } from '../logger'
import { TaobaoChallengeError } from './challenge'

/**
 * One global serial queue for the local Taobao session. A hidden
 * WebContentsView can only run one 拍立淘 search at a time, and Taobao's slider
 * risk grows with concurrency, so every catalog's job goes through here even
 * though the orchestrator runs three catalogs concurrently.
 *
 * A verification the user skips (or lets time out) trips a batch-level circuit:
 * every remaining catalog is rejected immediately instead of reopening the
 * login dialog one catalog at a time. Only a new batch resets it. The
 * orchestrator starts a job as soon as a cover is available, so the queue has
 * no phase-one barrier; jobs still wait for a verification dialog to finish,
 * for a login-state clear, and for the anti-risk pacing between image searches.
 */

interface QueueJob<T> {
  run: (signal?: AbortSignal) => Promise<T>
  signal?: AbortSignal
  catalogNumber?: string | null
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

const pending: Array<QueueJob<unknown>> = []
let active = false
let paused = false
let blocked = false
let blockedMessage = '淘宝搜索需要登录或滑动验证'
let activeCatalog: string | null = null
let batchId = 0
let resumeWaiters: Array<() => void> = []
let lastImageSearchAt = 0
/** True while a login-state clear owns the 拍立淘 session. */
let loginClearing = false
/** Injectable for deterministic jitter tests. */
let randomFn: () => number = Math.random

export function setTaobaoQueueRandom(fn: () => number): void {
  randomFn = fn
}

/**
 * Reserve the 拍立淘 session for a login-state clear. Pending jobs stay queued
 * and run afterwards: clearing storage while a job creates the hidden view
 * would delete its cookies mid-search.
 */
export function beginTaobaoLoginClear(): boolean {
  if (loginClearing) return false
  loginClearing = true
  return true
}

export function endTaobaoLoginClear(): void {
  loginClearing = false
  pump()
}

export function isTaobaoLoginClearing(): boolean {
  return loginClearing
}

async function waitForPause(signal?: AbortSignal): Promise<void> {
  while (paused) {
    throwIfAborted(signal)
    await new Promise<void>(resolve => resumeWaiters.push(resolve))
  }
}

function pump(): void {
  if (active || paused || blocked || loginClearing || pending.length === 0) return
  active = true
  const job = pending.shift()!
  activeCatalog = job.catalogNumber ?? null
  void (async () => {
    try {
      throwIfAborted(job.signal)
      await waitForPause(job.signal)
      // The pause can be released by the same verification that tripped the
      // circuit: reject immediately instead of starting the job.
      if (blocked) throw new TaobaoChallengeError(blockedMessage)
      throwIfAborted(job.signal)
      job.resolve(await job.run(job.signal))
    } catch (err) {
      job.reject(err)
    } finally {
      activeCatalog = null
      active = false
      pump()
    }
  })()
}

export function enqueueTaobaoJob<T>(
  run: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  catalogNumber?: string | null
): Promise<T> {
  throwIfAborted(signal)
  if (blocked) return Promise.reject(new TaobaoChallengeError(blockedMessage))
  // The lock can outlive the clear's 30s reply (a stalled Chromium removal).
  // Fail fast with a readable, never-cached error instead of a bare 'Aborted'.
  if (loginClearing) return Promise.reject(new Error('正在清除淘宝搜索登录态，请稍后重试'))
  return new Promise<T>((resolve, reject) => {
    pending.push({
      run: run as QueueJob<unknown>['run'],
      signal,
      catalogNumber,
      resolve: resolve as (v: unknown) => void,
      reject
    })
    pump()
  })
}

/** Random 1.5–3.5s gap between two actual image searches (not before the first). */
export async function waitForImageSlot(signal?: AbortSignal): Promise<void> {
  if (lastImageSearchAt === 0) return
  const fraction = Math.min(1, Math.max(0, randomFn()))
  const gap = TAOBAO_LIMITS.jitterMinMs + fraction * (TAOBAO_LIMITS.jitterMaxMs - TAOBAO_LIMITS.jitterMinMs)
  const elapsed = Date.now() - lastImageSearchAt
  const wait = Math.max(0, gap - elapsed)
  if (wait > 0) await abortableDelay(wait, signal)
}

export function markImageSearchStarted(): void {
  lastImageSearchAt = Date.now()
}

export function pauseTaobaoQueue(): void {
  if (paused) return
  paused = true
  logger.info('taobao.queue', 'queue paused for manual verification')
}

export function resumeTaobaoQueue(): void {
  paused = false
  const waiters = resumeWaiters
  resumeWaiters = []
  for (const resolve of waiters) resolve()
  logger.info('taobao.queue', 'queue resumed')
  pump()
}

/** Drop waiting jobs (batch end / cancellation) so nothing hangs forever. */
export function drainTaobaoQueue(reason: string): void {
  const jobs = pending.splice(0)
  for (const job of jobs) job.reject(createAbortError())
  paused = false
  const waiters = resumeWaiters
  resumeWaiters = []
  for (const resolve of waiters) resolve()
  if (jobs.length > 0) logger.debug('taobao.queue', 'drained pending jobs', { reason, count: jobs.length })
}

/** Stop the rest of this batch after a verification was skipped or timed out.
 * Called from risk.finalize(), whose resumeTaobaoQueue() releases prologue waiters. */
export function blockTaobaoQueue(reason: string, message?: string): void {
  if (blocked) return
  if (message) blockedMessage = message
  blocked = true
  const jobs = pending.splice(0)
  for (const job of jobs) job.reject(new TaobaoChallengeError(blockedMessage))
  logger.info('taobao.queue', 'queue blocked for batch', { reason, count: jobs.length })
}

/** Late navigation/response signals must not reopen the dialog after a skip. */
export function isTaobaoQueueBlocked(): boolean {
  return blocked
}

/** Catalog whose job currently owns the hidden view (dialog label). */
export function currentTaobaoCatalog(): string | null {
  return activeCatalog
}

/** Generation of the last Taobao-enabled batch, used to ignore stale dialogs. */
export function taobaoBatchId(): number {
  return batchId
}

/** Only a fresh, Taobao-enabled batch may retry after a skipped verification. */
export function beginTaobaoBatch(): void {
  batchId++
  blocked = false
  blockedMessage = '淘宝搜索需要登录或滑动验证'
  // A stale dialog is retired by onTaobaoBatchStart(), so no old job may still
  // own the view when the next dialog opens.
  activeCatalog = null
}

export function taobaoQueueState(): { pending: number; active: boolean; paused: boolean } {
  return { pending: pending.length, active, paused }
}
