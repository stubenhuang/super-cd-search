import type { Page } from 'playwright-core'
import { failure, fetchHtml, isCloudflareChallenge, searchUrl } from '../http'
import { parseSurugayaHtml } from '../parsers/surugaya'
import { newContext, newPage, abortJpContext } from '../browser'
import { acquireJpBrowserSlot, getJpBrowser } from '../runtime'
import { abortableDelay, throwIfAborted } from '../../browser/abort'
import { isBlockedPage } from '../../parser/search-html'
import { JP_TURNSTILE_WAIT_MS, JP_BROWSER_TIMEOUT_MS, JP_ITEM_LIMIT, type JpPageResult, type JpScrapeOptions } from '../types'

const HINT =
  '该站使用 Cloudflare Turnstile 验证，数据中心/代理 IP 常被持续挑战。' +
  '请在本机浏览器通过验证后，把 cf_clearance（及 __cf_bm）填入「设置 → 智能搜索配置 → 网站 Cookie」；' +
  'cookie 与固定 UA / 当前代理出口 IP 绑定。应用不会绕过验证。'

/**
 * 駿河屋: HTTP fast path; on challenge open a real browser with the configured
 * cookies and wait (with Turnstile checkbox clicks) for the site's own
 * verification to finish. A normal empty result arrives as HTTP 404, so content
 * rather than status decides success.
 */
export async function scrapeSurugaya(options: JpScrapeOptions): Promise<JpPageResult> {
  const started = Date.now()
  const url = searchUrl('surugaya', options.keyword)
  const limit = options.limit ?? JP_ITEM_LIMIT

  let html = ''
  let status = 0
  let via = 'http'
  try {
    const res = await fetchHtml(url, { cookies: options.cookies, signal: options.signal, retries: 0 })
    html = res.html
    status = res.status
    if (!isCloudflareChallenge(html, status) && !isBlockedPage(html)) return success(url, started, html, limit, via)
  } catch (err) {
    html = ''
    status = 0
    via = `http 失败 (${err instanceof Error ? err.message : String(err)}) → browser`
  }

  try {
    throwIfAborted(options.signal)
    // Without a pasted cf_clearance the Turnstile loop cannot clear, and its
    // browser page competes with the other sites for the 智能搜索 channel deadline.
    if (!options.cookies?.cf_clearance) {
      return failure('surugaya', url, started, `HTTP ${status}：Cloudflare 验证未通过`, {
        blocked: 'cloudflare', via, hint: HINT
      })
    }
    const release = await acquireJpBrowserSlot(options.signal)
    try {
      const browser = await getJpBrowser()
      const context = await newContext(browser, { url, cookies: options.cookies })
      const detach = abortJpContext(options.signal, context)
      try {
        const page = await newPage(context)
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: JP_BROWSER_TIMEOUT_MS })
        const challengeStatus = response?.status() ?? 0
        status = challengeStatus
        const deadline = Date.now() + JP_TURNSTILE_WAIT_MS
        let cleared = false
        let lastClick = 0
        while (Date.now() < deadline) {
          throwIfAborted(options.signal)
          try { html = await page.content() } catch { html = '' }
          // Status comes from the original challenge navigation; after the
          // site's own reload only the document content tells us it cleared.
          if (html && !isCloudflareChallenge(html) && !isBlockedPage(html)) { cleared = true; break }
          if (Date.now() - lastClick > 2500) {
            await clickTurnstile(page).catch(() => false)
            lastClick = Date.now()
          }
          await abortableDelay(1200, options.signal)
        }
        try { html = await page.content() } catch { html = '' }
        if (!html || !cleared || isCloudflareChallenge(html) || isBlockedPage(html)) {
          return failure('surugaya', url, started, `HTTP ${response?.status()}：Cloudflare 验证未通过（已等待 ${JP_TURNSTILE_WAIT_MS}ms）`, {
            blocked: 'cloudflare', via: 'browser + Cloudflare Turnstile', hint: HINT
          })
        }
        return success(url, started, html, limit, 'browser + Cloudflare Turnstile')
      } finally {
        detach()
        await context.close().catch(() => {})
      }
    } finally {
      release()
    }
  } catch (err) {
    return failure('surugaya', url, started, err instanceof Error ? err.message : String(err), {
      via, hint: HINT, blocked: 'http'
    })
  }
}

function success(url: string, started: number, html: string, limit: number, via: string): JpPageResult {
  const { items, totalResults } = parseSurugayaHtml(html, limit)
  return {
    source: 'surugaya', url, ok: true, totalResults, items,
    elapsedMs: Date.now() - started, via
  }
}

/** Click the site's own Turnstile checkbox (iframe or shadow-ish widget). */
async function clickTurnstile(page: Page): Promise<boolean> {
  try {
    const frameCheckbox = page
      .frameLocator('iframe[src*="challenges.cloudflare.com"]')
      .locator('input[type="checkbox"], .cb-lb, label')
      .first()
    if (await frameCheckbox.count()) {
      await frameCheckbox.click({ timeout: 2000 })
      return true
    }
  } catch {
    /* not rendered yet */
  }
  try {
    const box = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('div[id][style*="grid"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    })
    if (box && box.w > 0) {
      await page.mouse.click(box.x + 20, box.y + Math.min(34, box.h / 2))
      return true
    }
  } catch {
    /* ignore */
  }
  return false
}
