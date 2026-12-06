import type { Page } from 'puppeteer'
import { browserPool } from './pool'
import { gotoWithAbort, throwIfAborted } from './abort'
import { errorMessage } from '../../shared/utils'

export interface FetchPageHtmlOptions {
  url: string
  /** Extra HTTP headers; the pool resets them on release. */
  headers?: Record<string, string>
  signal?: AbortSignal
  /** Optional settle step between domcontentloaded and reading the DOM. */
  wait?: (page: Page, signal?: AbortSignal) => Promise<void>
  navigationTimeoutMs?: number
  /** Independent browser-slot group (e.g. the smart-search web site id). */
  poolKey?: string
}

export interface FetchedPageHtml {
  html: string
  pageUrl: string
}

/**
 * Render one page and hand back its serialized DOM for the LLM extractor.
 *
 * Takes the caller's signal and pool key into acquire() so a cancellation
 * frees the right Chrome slot promptly and one web site never competes with
 * another for browser instances.
 */
/** A cancelled/detached navigation leaves the page unsafe to reuse. */
function shouldDiscardPage(err: unknown): boolean {
  return /Attempted to use detached Frame|Target closed|Session closed|Protocol error/.test(errorMessage(err))
}

export async function fetchPageHtml(options: FetchPageHtmlOptions): Promise<FetchedPageHtml> {
  const { url, headers, signal, wait, navigationTimeoutMs, poolKey } = options
  throwIfAborted(signal)
  const { browser, page } = await browserPool.acquire(signal, poolKey)
  let discard = false

  try {
    await page.setExtraHTTPHeaders(headers ?? {})
    await gotoWithAbort(
      page,
      url,
      { waitUntil: 'domcontentloaded', timeout: navigationTimeoutMs ?? 30000 },
      signal
    )
    if (wait) await wait(page, signal)
    throwIfAborted(signal)
    const html = await page.content()
    return { html, pageUrl: url }
  } catch (err) {
    discard = signal?.aborted === true || shouldDiscardPage(err)
    throw err
  } finally {
    await browserPool.release(browser, page, { discard: discard || signal?.aborted === true })
  }
}
