import { failure, fetchHtml, isCloudflareChallenge, searchUrl } from '../http'
import { parseYahooHtml } from '../parsers/yahoo'
import { newContext, newPage, abortJpContext } from '../browser'
import { acquireJpBrowserSlot, getJpBrowser } from '../runtime'
import { throwIfAborted } from '../../browser/abort'
import { JP_BROWSER_TIMEOUT_MS, JP_ITEM_LIMIT, type JpPageResult, type JpScrapeOptions } from '../types'

/** Yahoo's two search pages: SSR `__NEXT_DATA__` via HTTP, Playwright fallback. */
export async function scrapeYahoo(
  source: 'yahoo' | 'yahoo_closed',
  options: JpScrapeOptions
): Promise<JpPageResult> {
  const started = Date.now()
  const url = searchUrl(source, options.keyword)
  const limit = options.limit ?? JP_ITEM_LIMIT
  try {
    // The two Yahoo pages are independent sources: give each its own throttle
    // queue so the second one never waits for the first one's 4-5s round trip.
    let res = await fetchHtml(url, {
      cookies: options.cookies,
      signal: options.signal,
      queueKey: `${new URL(url).hostname}/${source}`
    })
    let html = res.html
    let via = 'http + __NEXT_DATA__'

    if (res.status >= 400 || isCloudflareChallenge(html, res.status) || !html.includes('__NEXT_DATA__')) {
      throwIfAborted(options.signal)
      const release = await acquireJpBrowserSlot(options.signal)
      try {
        const browser = await getJpBrowser()
        const context = await newContext(browser, { url, cookies: options.cookies })
        const detach = abortJpContext(options.signal, context)
        try {
          const page = await newPage(context)
          const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: JP_BROWSER_TIMEOUT_MS })
          html = await page.content()
          res = { html, status: response?.status() ?? 0, finalUrl: page.url() }
          via = 'browser + __NEXT_DATA__'
        } finally {
          detach()
          await context.close().catch(() => {})
        }
      } finally {
        release()
      }
    }

    if (isCloudflareChallenge(html, res.status) || !html.includes('__NEXT_DATA__')) {
      return failure(source, url, started, `HTTP ${res.status}：未取得有效搜索页面`, {
        blocked: isCloudflareChallenge(html, res.status) ? 'cloudflare' : 'http',
        via
      })
    }
    const { items, totalResults } = parseYahooHtml(html, source, limit)
    return {
      source, url: res.finalUrl || url, ok: true, totalResults, items,
      elapsedMs: Date.now() - started, via
    }
  } catch (err) {
    return failure(source, url, started, err instanceof Error ? err.message : String(err))
  }
}
