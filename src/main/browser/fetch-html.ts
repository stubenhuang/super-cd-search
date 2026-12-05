import type { Page } from 'puppeteer'
import { browserPool } from './pool'
import { gotoWithAbort, throwIfAborted } from './abort'

export interface FetchPageHtmlOptions {
  url: string
  /** Extra HTTP headers; the pool resets them on release. */
  headers?: Record<string, string>
  signal?: AbortSignal
  /** Optional settle step between domcontentloaded and reading the DOM. */
  wait?: (page: Page, signal?: AbortSignal) => Promise<void>
  navigationTimeoutMs?: number
}

export interface FetchedPageHtml {
  html: string
  pageUrl: string
}

/**
 * Render one page and hand back its serialized DOM for the LLM extractor.
 *
 * Mirrors enrich.ts's private fetchProductHtml, but takes the caller's signal
 * into acquire() so a cancellation frees the shared Chrome slot promptly.
 */
export async function fetchPageHtml(options: FetchPageHtmlOptions): Promise<FetchedPageHtml> {
  const { url, headers, signal, wait, navigationTimeoutMs } = options
  throwIfAborted(signal)
  const { browser, page } = await browserPool.acquire(signal)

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
  } finally {
    await browserPool.release(browser, page)
  }
}
