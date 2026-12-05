import type { JpMarketSourceId } from '../../shared/types'

/** One normalized listing from any of the four jp-market search pages. */
export interface ProductItem {
  source: JpMarketSourceId
  id: string
  title: string
  /** JPY price; null when the site does not show one. */
  price: number | null
  currency: 'JPY'
  url: string
  imageUrl: string | null
  /** Site's own condition/status text, unmodified. */
  condition: string | null
  seller: string | null
  bidCount: number | null
  buyNowPrice: number | null
  endTime: string | null
  status: string | null
  /** Site-specific extras; never sent to the LLM wholesale. */
  extra: Record<string, unknown>
}

export interface JpPageResult {
  source: JpMarketSourceId
  /** Actually requested URL (or the final URL after a redirect). */
  url: string
  /** Successfully fetched and parsed, even when there are zero items. */
  ok: boolean
  totalResults: number | null
  items: ProductItem[]
  elapsedMs: number
  error?: string
  blocked?: 'cloudflare' | 'http' | 'captcha'
  hint?: string
  via: string
}

export interface JpScrapeOptions {
  keyword: string
  cookies: Record<string, string>
  signal: AbortSignal
  timeout?: number
  limit?: number
}

export const JP_HTTP_TIMEOUT_MS = 20000
export const JP_BROWSER_TIMEOUT_MS = 25000
export const JP_TURNSTILE_WAIT_MS = 8000
export const JP_MERCARI_QUIET_MS = 2500
export const JP_DETAIL_TIMEOUT_MS = 20000
export const JP_ITEM_LIMIT = 50
export const JP_MAX_CONTEXTS = 2
