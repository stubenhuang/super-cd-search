import { throttledFetch } from '../throttle'
import { abortableDelay } from '../browser/abort'
import { logger } from '../logger'
import type { JpMarketSourceId } from '../../shared/types'
import { JP_HTTP_TIMEOUT_MS, type JpPageResult } from './types'

// cf_clearance is bound to the browser User-Agent; keep HTTP and Playwright on
// the same UA so a pasted clearance cookie works on both code paths.
export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'

/** Construct one of the four search URLs (keyword is URL-encoded). */
export function searchUrl(source: JpMarketSourceId, keyword: string): string {
  const k = encodeURIComponent(keyword)
  switch (source) {
    case 'surugaya': return `https://www.suruga-ya.jp/search?category=&search_word=${k}`
    case 'yahoo': return `https://auctions.yahoo.co.jp/search/search?p=${k}`
    case 'yahoo_closed': return `https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=${k}`
    case 'mercari': return `https://jp.mercari.com/search?keyword=${k}`
  }
}

/** UA / language / cookie headers shared by HTTP fast paths. */
export function browserHeaders(cookies?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': BROWSER_UA,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': 'ja,en-US;q=0.9,en;q=0.8',
    'upgrade-insecure-requests': '1'
  }
  const entries = Object.entries(cookies ?? {}).filter(([, value]) => !!value)
  if (entries.length > 0) headers.cookie = entries.map(([k, v]) => `${k}=${v}`).join('; ')
  return headers
}

export interface FetchHtmlResult {
  html: string
  status: number
  finalUrl: string
}

export interface FetchHtmlOptions {
  signal: AbortSignal
  timeout?: number
  cookies?: Record<string, string>
  retries?: number
  queueKey?: string
}

/**
 * HTTP fast path through the app's own per-domain throttle (SOCKS proxy
 * agent + 429 backoff + abortable timeout). Only thrown errors are retried;
 * HTTP statuses are returned so callers can judge the content, e.g. Surugaya's
 * normal empty result is a 404.
 */
export async function fetchHtml(
  url: string,
  opts: FetchHtmlOptions
): Promise<FetchHtmlResult> {
  const { timeout = JP_HTTP_TIMEOUT_MS, cookies, signal, retries = 1, queueKey } = opts
  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await throttledFetch(new URL(url).hostname, url, {
        headers: browserHeaders(cookies),
        redirect: 'follow',
        signal
      }, { minDelay: 100, maxDelay: 250, timeoutMs: timeout, queueKey })
      return { html: await res.text(), status: res.status, finalUrl: res.url }
    } catch (err) {
      lastError = err
      if (attempt < retries) await abortableDelay(800 * (attempt + 1), signal)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** Cloudflare JS challenge / Turnstile page features (English and Japanese). */
export function isCloudflareChallenge(html: string, status?: number): boolean {
  return (
    /Just a moment\.\.\.|しばらくお待ちください|セキュリティ検証の実行|Attention Required!|Cloudflare|challenges\.cloudflare\.com|__cf_chl|_cf_chl_opt/i.test(
      html.slice(0, 20_000)
    ) || (status === 403 && html.length > 0)
  )
}

/** Parse "￥1,280" / "1,280円" / full-width digits into a number. */
export function parseYen(text: string | null | undefined): number | null {
  if (!text) return null
  const m = text.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).match(/[\d,]+/)
  if (!m) return null
  const n = Number(m[0].replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** Uniform failure shape; never logs or includes cookie values. */
export function failure(
  source: JpMarketSourceId,
  url: string,
  startedAt: number,
  error: string,
  extra: Partial<JpPageResult> = {}
): JpPageResult {
  logger.debug('jp-market.http', 'page failed', { source, url, error, blocked: extra.blocked ?? null })
  return {
    source,
    url,
    ok: false,
    totalResults: null,
    items: [],
    elapsedMs: Date.now() - startedAt,
    error,
    via: 'http',
    ...extra
  }
}
