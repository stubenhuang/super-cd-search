import type { Browser } from 'playwright-core'
import { findChromeExecutable } from '../browser/chrome-path'
import { readSocksProxy } from '../settings/proxy'
import { logger } from '../logger'
import { launchBrowser } from './browser'
import { JP_MAX_CONTEXTS } from './types'

let instance: Promise<Browser> | null = null
let signature = ''
/** Serializes browser replacements so concurrent callers share one launch. */
let transition: Promise<void> | null = null

/** Reuse one Chromium per (executable, proxy) so a settings change takes effect. */
function currentSignature(): string {
  return `${findChromeExecutable() ?? 'puppeteer'}|${readSocksProxy()?.server ?? 'direct'}`
}

const waiters: Array<() => void> = []
const idleWaiters: Array<() => void> = []
let activeContexts = 0

/** Wait until every in-flight context has been closed before retiring a browser. */
function waitForIdle(): Promise<void> {
  if (activeContexts === 0) return Promise.resolve()
  return new Promise<void>((resolve) => { idleWaiters.push(resolve) })
}

async function replaceBrowser(next: string): Promise<void> {
  const current = instance
  instance = null
  if (current) {
    // Retire the old browser once its contexts drain (or after a bounded
    // wait), without blocking the caller that may already hold a slot.
    void current.catch(() => null).then(async (browser) => {
      await Promise.race([waitForIdle(), new Promise<void>((resolve) => setTimeout(resolve, 30000))])
      await browser?.close().catch(() => {})
    })
  }
  const pending = launchBrowser()
  signature = next
  instance = pending
  void pending.catch(() => { if (instance === pending) instance = null })
  logger.debug('jp-market.runtime', 'shared browser replaced', { signature: next })
}

export function getJpBrowser(): Promise<Browser> {
  const next = currentSignature()
  if (instance && signature === next) return instance
  if (!transition) {
    transition = replaceBrowser(next).finally(() => { transition = null })
  }
  return transition.then(() => {
    // Another signature may have arrived while the replacement was running.
    if (!instance || signature !== next) return getJpBrowser()
    return instance
  })
}

/** App shutdown / verification teardown: close immediately. */
export async function closeJpBrowser(): Promise<void> {
  const current = instance
  instance = null
  if (!current) return
  const browser = await current.catch(() => null)
  await browser?.close().catch(() => {})
  logger.debug('jp-market.runtime', 'shared browser closed', {})
}

/** Bound simultaneous contexts so a 6-site batch cannot exhaust Chromium. */
export async function acquireJpBrowserSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw new Error('Aborted')
  if (activeContexts >= JP_MAX_CONTEXTS) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = waiters.indexOf(ready)
        if (index >= 0) waiters.splice(index, 1)
        const error = new Error('Aborted')
        error.name = 'AbortError'
        reject(error)
      }
      const ready = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      waiters.push(ready)
    })
  }
  activeContexts++
  return () => {
    activeContexts--
    if (activeContexts === 0) idleWaiters.splice(0).forEach((ready) => ready())
    waiters.shift()?.()
  }
}
