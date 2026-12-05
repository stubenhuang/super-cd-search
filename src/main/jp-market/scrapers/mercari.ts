import { failure, isCloudflareChallenge, searchUrl } from '../http'
import { parseMercariResponses } from '../parsers/mercari'
import { newContext, newPage, abortJpContext } from '../browser'
import { acquireJpBrowserSlot, getJpBrowser } from '../runtime'
import { abortableDelay, throwIfAborted } from '../../browser/abort'
import { JP_BROWSER_TIMEOUT_MS, JP_ITEM_LIMIT, JP_MERCARI_QUIET_MS, type JpPageResult, type JpScrapeOptions } from '../types'

const SEARCH_API = '/v2/entities:search'

/**
 * メルカリ: results come from a DPoP-signed `entities:search` POST and the HTML
 * is only a skeleton. Open the page in a real browser and capture those XHR
 * responses; `country_code=JP` (injected in cookies.ts) avoids the region gate.
 */
export async function scrapeMercari(options: JpScrapeOptions): Promise<JpPageResult> {
  const started = Date.now()
  const url = searchUrl('mercari', options.keyword)
  const timeout = JP_BROWSER_TIMEOUT_MS
  const limit = options.limit ?? JP_ITEM_LIMIT
  try {
    throwIfAborted(options.signal)
    const release = await acquireJpBrowserSlot(options.signal)
    try {
      const browser = await getJpBrowser()
      const context = await newContext(browser, { url, cookies: options.cookies })
      const detach = abortJpContext(options.signal, context)
      try {
        const page = await newPage(context)
        const payloads: unknown[] = []
        let firstResponse!: () => void
        const first = new Promise<void>((resolve) => { firstResponse = resolve })

        page.on('response', (response) => {
          if (response.request().method() !== 'POST' || !response.url().includes(SEARCH_API)) return
          void response.json().then((payload) => {
            payloads.push(payload)
            firstResponse()
          }).catch(() => {})
        })

        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout })
        if (isCloudflareChallenge(await page.content(), response?.status())) {
          return failure('mercari', url, started, `HTTP ${response?.status()}：遭遇 Cloudflare 验证`, {
            blocked: 'cloudflare', via: 'browser + entities:search',
            hint: '可在「设置 → 智能搜索配置 → 网站 Cookie」中提供通过验证后的 cf_clearance。'
          })
        }

        await Promise.race([first, abortableDelay(timeout, options.signal)])
        let seen = payloads.length
        let quiet = 0
        while (quiet < JP_MERCARI_QUIET_MS && quiet < timeout) {
          await abortableDelay(500, options.signal)
          if (payloads.length !== seen) {
            seen = payloads.length
            quiet = 0
          } else {
            quiet += 500
          }
        }

        if (payloads.length === 0) {
          return failure('mercari', url, started, '页面未发出 entities:search 请求，可能被地区限制或站点改版', {
            blocked: 'http', via: 'browser + entities:search',
            hint: '检查网络是否能访问 api.mercari.jp；country_code=JP 已自动设置。'
          })
        }
        const { items, totalResults } = parseMercariResponses(payloads, limit)
        return {
          source: 'mercari', url, ok: true, totalResults, items,
          elapsedMs: Date.now() - started,
          via: `browser + entities:search (${payloads.length} 个响应)`
        }
      } finally {
        detach()
        await context.close().catch(() => {})
      }
    } finally {
      release()
    }
  } catch (err) {
    return failure('mercari', url, started, err instanceof Error ? err.message : String(err), {
      via: 'browser + entities:search'
    })
  }
}
