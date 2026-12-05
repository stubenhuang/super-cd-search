import { existsSync } from 'fs'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { findChromeExecutable } from '../browser/chrome-path'
import { puppeteer } from '../browser/puppeteer'
import { readSocksProxy } from '../settings/proxy'
import { logger } from '../logger'
import { BROWSER_UA } from './http'

/** No Chromium is shipped: use system Chrome/Edge, then the Puppeteer cache. */
export function jpChromeExecutable(): string {
  const system = findChromeExecutable()
  if (system) return system
  const fallback = puppeteer.executablePath()
  if (fallback && existsSync(fallback)) return fallback
  throw new Error('No Chrome found for jp-market scraping; set CHROME_PATH to a Chrome/Chromium executable')
}

export async function launchBrowser(): Promise<Browser> {
  const executablePath = jpChromeExecutable()
  const proxy = readSocksProxy()
  logger.debug('jp-market.browser', 'launching shared browser', { executablePath, proxy: proxy?.server ?? 'direct' })
  return chromium.launch({
    headless: true,
    executablePath,
    ...(proxy ? { proxy } : {}),
    args: ['--disable-blink-features=AutomationControlled']
  })
}

/** One context per site/URL, so cookies and page state never mix. */
export async function newContext(
  browser: Browser,
  opts: { url: string; cookies?: Record<string, string> }
): Promise<BrowserContext> {
  const context = await browser.newContext({
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    viewport: { width: 1440, height: 900 },
    // cf_clearance is UA-bound; the HTTP fast path uses the same UA.
    userAgent: BROWSER_UA
  })
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
    Object.defineProperty(navigator, 'languages', { get: () => ['ja-JP', 'ja', 'en-US', 'en'] })
  })
  const cookies = Object.entries(opts.cookies ?? {})
  if (cookies.length > 0) {
    await context.addCookies(cookies.map(([name, value]) => ({ name, value, url: opts.url })))
  }
  return context
}

/** Abort ad/tracker domains; the verified fetch_test setup. */
export async function newPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage()
  await page.route(
    /doubleclick|googletagmanager|google-analytics|googleadservices|bing\.com|criteo|tiktok|accesstrade|a8\.net|adtrafficquality|syndicatedsearch|forter\.com|h\.accesstrade|b99\.yahoo\.co\.jp|sentry\.io/,
    (route) => route.abort()
  )
  return page
}

/** Close a context as soon as the whole site chain is cancelled. */
export function abortJpContext(signal: AbortSignal | undefined, context: BrowserContext): () => void {
  if (!signal) return () => {}
  const onAbort = () => { void context.close().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => { signal.removeEventListener('abort', onAbort) }
}
