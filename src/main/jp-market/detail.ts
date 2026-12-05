import type { SmartSearchSite } from '../../shared/types'
import { isCloudflareChallenge } from './http'
import { resolveJpCookies } from './cookies'
import { newContext, newPage, abortJpContext } from './browser'
import { acquireJpBrowserSlot, getJpBrowser } from './runtime'
import { abortableDelay, throwIfAborted } from '../browser/abort'
import { JP_DETAIL_TIMEOUT_MS } from './types'

/** Detail pages of cookie-bound/SPA sites go through the shared browser. */
export async function fetchJpMarketDetailHtml(options: {
  site: SmartSearchSite
  link: string
  signal?: AbortSignal
}): Promise<string> {
  throwIfAborted(options.signal)
  const release = await acquireJpBrowserSlot(options.signal)
  try {
    const browser = await getJpBrowser()
    const context = await newContext(browser, {
      url: options.link,
      cookies: resolveJpCookies(options.link)
    })
    const detach = abortJpContext(options.signal, context)
    try {
      const page = await newPage(context)
      const response = await page.goto(options.link, {
        waitUntil: 'domcontentloaded',
        timeout: JP_DETAIL_TIMEOUT_MS
      })
      await abortableDelay(2500, options.signal)
      const html = await page.content()
      if (html.length < 1200 || isCloudflareChallenge(html, response?.status())) {
        throw new Error(`${options.site} detail page is unavailable`)
      }
      return html
    } finally {
      detach()
      await context.close().catch(() => {})
    }
  } finally {
    release()
  }
}
