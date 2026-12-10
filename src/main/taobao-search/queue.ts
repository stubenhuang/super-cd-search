import { TAOBAO_LIMITS } from '../../shared/taobao-search'
import { abortableDelay, createAbortError, throwIfAborted } from '../browser/abort'
import { logger } from '../logger'

/**
 * One global serial queue for the local Taobao session. A hidden
 * WebContentsView can only run one 拍立淘 search at a time, and Taobao's slider
 * risk grows with concurrency, so every catalog's job goes through here even
 * though the orchestrator runs three catalogs concurrently.
 */
const PHASE_ONE_MAX_WAIT_MS = 10_000

interface QueueJob<T> {
  run: (signal?: AbortSignal) => Promise<T>
  signal?: AbortSignal
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

const pending: Array<QueueJob<unknown>> = []
let active = false
let paused = false
let resumeWaiters: Array<() => void> = []
let phaseOneCount = 0
let lastImageSearchAt = 0
/** Injectable for deterministic jitter tests. */
let randomFn: () => number = Math.random

export function setTaobaoQueueRandom(fn: () => number): void {
  randomFn = fn
}

async function waitForPause(signal?: AbortSignal): Promise<void> {
  while (paused) {
    throwIfAborted(signal)
    await new Promise<void>(resolve => resumeWaiters.push(resolve))
  }
}

/** Overseas text sources must finish before the local session starts working. */
export async function waitForPhaseOneIdle(signal?: AbortSignal): Promise<void> {
  // A 50-catalog batch keeps three workers cycling through phase one, so an
  // unbounded wait could starve the serial queue forever. Wait for a quiet
  // moment, but fall through after a bounded grace period.
  const deadline = Date.now() + PHASE_ONE_MAX_WAIT_MS
  while (phaseOneCount > 0 && Date.now() < deadline) {
    await abortableDelay(100, signal)
  }
  if (phaseOneCount > 0) {
    logger.debug('taobao.queue', 'phase-one grace period elapsed', { phaseOne: phaseOneCount })
  }
}

function pump(): void {
  if (active || paused || pending.length === 0) return
  active = true
  const job = pending.shift()!
  void (async () => {
    try {
      throwIfAborted(job.signal)
      await waitForPause(job.signal)
      await waitForPhaseOneIdle(job.signal)
      throwIfAborted(job.signal)
      job.resolve(await job.run(job.signal))
    } catch (err) {
      job.reject(err)
    } finally {
      active = false
      pump()
    }
  })()
}

export function enqueueTaobaoJob<T>(run: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal)
  return new Promise<T>((resolve, reject) => {
    pending.push({ run: run as QueueJob<unknown>['run'], signal, resolve: resolve as (v: unknown) => void, reject })
    pump()
  })
}

/** Random 1.5–3.5s gap between two actual image searches (never before text work). */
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

export function beginPhaseOne(): void { phaseOneCount++ }
export function endPhaseOne(): void { phaseOneCount = Math.max(0, phaseOneCount - 1) }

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

export function taobaoQueueState(): { pending: number; active: boolean; paused: boolean; phaseOne: number } {
  return { pending: pending.length, active, paused, phaseOne: phaseOneCount }
}
