import { errorMessage } from '../../shared/utils'
import { ipcMain } from 'electron'
import { proxyFetch } from '../network/proxy-session'
import { logger } from '../logger'
import type { ThrottleStatus } from '../../shared/types'

interface DomainState {
  /** Real hostname, even when `queueKey` splits one host into several queues. */
  domain: string
  lastRequestTime: number
  pending: Array<{
    run: () => void
    minDelay: number
    maxDelay: number
  }>
  active: boolean
  timer: ReturnType<typeof setTimeout> | null
}

interface BackoffState {
  attempt: number
  nextDelay: number
  /** Wall clock until which every queue of this domain must stay quiet. */
  cooldownUntil: number
}

const domainStates = new Map<string, DomainState>()
/** Keyed by real hostname: a 429 cools down the host, not just one queue. */
const backoffStates = new Map<string, BackoffState>()

const MIN_DELAY = 2000
const MAX_DELAY = 6000
const BACKOFF_DELAYS = [2000, 4000, 8000]
const MAX_RETRIES = 3
const DEFAULT_FETCH_TIMEOUT_MS = 30_000
/** Retry-After can be long; the channel deadline is the real upper bound. */
const MAX_BACKOFF_MS = 10_000
/** A Retry-After of 0 must not turn retries into a tight loop. */
const MIN_BACKOFF_MS = 250

export interface ThrottleOptions {
  minDelay?: number
  maxDelay?: number
  /** Abort the request if it does not settle within this many milliseconds. */
  timeoutMs?: number
  /**
   * Queue identity. Two 智能搜索 pages on the same host may opt into separate
   * queues so they race each other instead of serializing; the real hostname
   * still drives logging, proxy agents and 429 backoff.
   */
  queueKey?: string
  /** Per-source 429 backoff schedule; defaults to BACKOFF_DELAYS. */
  backoffDelays?: readonly number[]
  /** Maximum 429 retries before giving up; defaults to MAX_RETRIES. */
  maxRetries?: number
}

/** A 429 is a transient, source-specific failure — never a "manual intervention" bug. */
export class RateLimitError extends Error {
  readonly code = 'ERR_RATE_LIMITED'

  constructor(message: string) {
    super(message)
    this.name = 'RateLimitError'
  }
}

export function isRateLimitError(err: unknown): err is RateLimitError {
  return err instanceof Error && (err as RateLimitError).code === 'ERR_RATE_LIMITED'
}

function getDomainState(key: string, domain: string): DomainState {
  let state = domainStates.get(key)
  if (!state) {
    state = { domain, lastRequestTime: 0, pending: [], active: false, timer: null }
    domainStates.set(key, state)
  }
  return state
}

function getRandomDelay(minDelay: number, maxDelay: number): number {
  return minDelay + Math.random() * (maxDelay - minDelay)
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function cooldownRemaining(domain: string): number {
  const until = backoffStates.get(domain)?.cooldownUntil ?? 0
  return Math.max(0, until - Date.now())
}

function processQueue(key: string): void {
  const state = domainStates.get(key)
  if (!state || state.active || state.timer || state.pending.length === 0) return

  // An expired cooldown is no longer a backoff; keep the status panel honest.
  const backoff = backoffStates.get(state.domain)
  if (backoff && backoff.cooldownUntil <= Date.now()) backoffStates.delete(state.domain)

  const next = state.pending[0]
  const now = Date.now()
  const elapsed = now - state.lastRequestTime
  const requiredDelay = getRandomDelay(next.minDelay, next.maxDelay)
  // A 429 on any queue of this host must hold *all* of its queues.
  const remaining = Math.max(0, requiredDelay - elapsed, cooldownRemaining(state.domain))

  state.timer = setTimeout(() => {
    state.timer = null
    // A request may have become active through another completion path while
    // this timer was pending, or another queue may have extended the cooldown.
    // Never release two requests for the same domain, nor during a cooldown.
    if (state.active || cooldownRemaining(state.domain) > 0) {
      processQueue(key)
      return
    }
    const entry = state.pending.shift()
    if (entry) {
      state.active = true
      entry.run()
    }
  }, remaining)
}

/** Honor Retry-After when present, clamped so one header cannot stall or spin the channel. */
function retryDelay(response: Response, delays: readonly number[], attempt: number): number {
  const raw = response.headers.get('retry-after')
  if (raw) {
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.max(seconds * 1000, MIN_BACKOFF_MS), MAX_BACKOFF_MS)
    }
    const date = Date.parse(raw)
    if (!Number.isNaN(date)) {
      return Math.min(Math.max(date - Date.now(), MIN_BACKOFF_MS), MAX_BACKOFF_MS)
    }
  }
  return delays[Math.min(attempt, delays.length - 1)]
}

/** Wait out a 429 backoff without leaving the queue, so siblings cannot hammer it. */
function waitForBackoff(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function throttledFetch(
  domain: string,
  url: string,
  options?: RequestInit,
  throttle?: ThrottleOptions
): Promise<Response> {
  const minDelay = throttle?.minDelay ?? MIN_DELAY
  const maxDelay = throttle?.maxDelay ?? MAX_DELAY
  const queueKey = throttle?.queueKey ?? domain

  return new Promise<Response>((resolve, reject) => {
    const state = getDomainState(queueKey, domain)
    const externalSignal = options?.signal ?? undefined
    if (externalSignal?.aborted) {
      reject(abortError())
      return
    }
    logger.debug('throttle', 'request queued', { domain, url, pending: state.pending.length + 1, active: state.active })

    const fetchOnce = async (): Promise<Response> => {
      const timeoutMs = throttle?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
      logger.debug('throttle', 'request executing', { domain, url })
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), timeoutMs)
      const abortFromCaller = () => controller.abort()
      externalSignal?.addEventListener('abort', abortFromCaller, { once: true })
      try {
        return await proxyFetch(url, { ...options, signal: controller.signal })
      } finally {
        clearTimeout(timeout)
        externalSignal?.removeEventListener('abort', abortFromCaller)
      }
    }

    const executeRequest = async () => {
      const delays = throttle?.backoffDelays ?? BACKOFF_DELAYS
      const maxRetries = throttle?.maxRetries ?? MAX_RETRIES
      // Per-request: concurrent callers of one host must not consume each
      // other's retry budget (the previous shared counter exhausted instantly).
      let attempt = 0
      try {
        while (true) {
          const response = await fetchOnce()
          // A 429 is still a request: spacing must start from it as well.
          state.lastRequestTime = Date.now()

          if (response.status !== 429) {
            backoffStates.delete(domain)
            state.active = false
            logger.debug('throttle', 'request complete', { domain, url, status: response.status })
            resolve(response)
            processQueue(queueKey)
            return
          }

          const delay = retryDelay(response, delays, attempt)
          logger.warn('throttle', 'rate limited, applying backoff', { domain, url, attempt, nextDelay: delay })
          backoffStates.set(domain, { attempt, nextDelay: delay, cooldownUntil: Date.now() + delay })

          if (attempt >= maxRetries) {
            logger.warn('throttle', 'rate limit retries exhausted', { domain, url, maxRetries })
            state.active = false
            reject(new RateLimitError(`Rate limited by ${domain} after ${maxRetries} retries`))
            processQueue(queueKey)
            return
          }

          attempt++
          await waitForBackoff(delay, externalSignal)
        }
      } catch (err) {
        state.active = false
        state.lastRequestTime = Date.now()
        logger.warn('throttle', 'request failed', { domain, url, error: errorMessage(err) })
        reject(err)
        processQueue(queueKey)
      }
    }

    const queued: DomainState['pending'][number] = { run: executeRequest, minDelay, maxDelay }
    const abortWhileQueued = () => {
      const index = state.pending.indexOf(queued)
      if (index >= 0) {
        state.pending.splice(index, 1)
        reject(abortError())
        processQueue(queueKey)
      }
    }
    externalSignal?.addEventListener('abort', abortWhileQueued, { once: true })
    const run = queued.run
    queued.run = () => {
      externalSignal?.removeEventListener('abort', abortWhileQueued)
      run()
    }
    state.pending.push(queued)
    processQueue(queueKey)
  })
}

export function getThrottleStatus(): ThrottleStatus {
  const domains: ThrottleStatus['domains'] = {}

  for (const [key, state] of domainStates) {
    const backoff = backoffStates.get(state.domain)
    domains[key] = {
      pendingRequests: state.pending.length,
      active: state.active,
      backoffAttempt: backoff?.attempt ?? null,
      nextBackoffDelay: backoff?.nextDelay ?? null
    }
  }

  return { domains }
}

export function registerThrottleIpc(): void {
  ipcMain.handle('getThrottleStatus', () => {
    return getThrottleStatus()
  })
}
