import type { Page } from 'puppeteer'
import { JA_ACCEPT_LANGUAGE } from '../browser/headers'
import { abortableDelay } from '../browser/abort'
import type { JpMarketSourceId, SmartSearchSite } from '../../shared/types'

export interface LlmSearchSourceConfig {
  site: SmartSearchSite
  tag: string
  baseUrl: string
  searchUrl: (catalogNumber: string, page?: number) => string
  headers: Record<string, string>
  /** Only product-detail URLs may become a candidate link. */
  productLinkPattern: RegExp
  /** Settle step between domcontentloaded and page.content(). */
  wait?: (page: Page, signal?: AbortSignal) => Promise<void>
  /** Fetch through the structured jp-market pipeline instead of Puppeteer HTML. */
  structuredSource?: JpMarketSourceId
  /** Detail pages of these sites need the shared Playwright browser/cookies. */
  detailFetch?: 'jpMarket'
  /** HTTP fast-lane: normally answers within the channel's 4.6s budget. */
  fastLane?: boolean
}

const NO_HEADERS: Record<string, string> = {}

const settle: LlmSearchSourceConfig['wait'] = async (_page, signal) => {
  // domcontentloaded is enough for the cleaned DOM; a fixed 300ms sleep used to
  // sit in the critical path of every legacy site.
  await abortableDelay(30, signal)
}

/**
 * CDJapan's unified search injects results through XHR, so wait briefly for the
 * network to go quiet before reading the DOM. Plain `a[href*="/product/"]` is
 * not a usable signal: navigation links such as /product/recent/ match
 * immediately. The channel deadline caps the whole wait.
 */
const cdjapanWait: LlmSearchSourceConfig['wait'] = async (page, signal) => {
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 1500 }).catch(() => undefined)
  await abortableDelay(30, signal)
}

const enc = (value: string) => encodeURIComponent(value)

export const LLM_SEARCH_SOURCE_CONFIGS: Record<SmartSearchSite, LlmSearchSourceConfig> = {
  kojima: {
    site: 'kojima',
    tag: 'queries.kojima',
    baseUrl: 'https://kojimarokuon.com',
    searchUrl: catalog => `https://kojimarokuon.com/search/?q=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    productLinkPattern: /^https:\/\/kojimarokuon\.com\/products\/[^/?#]+/,
    wait: settle
  },
  cdjapan: {
    site: 'cdjapan',
    tag: 'queries.cdjapan',
    baseUrl: 'https://www.cdjapan.co.jp',
    searchUrl: (catalog, page) => `https://www.cdjapan.co.jp/searchuni?q=${enc(catalog)}${page && page > 1 ? `&page=${page}` : ''}`,
    headers: NO_HEADERS,
    productLinkPattern: /^https:\/\/www\.cdjapan\.co\.jp\/product\/[A-Za-z0-9_-]+$/,
    wait: cdjapanWait
  },
  surugaya: {
    site: 'surugaya',
    tag: 'queries.surugaya',
    baseUrl: 'https://www.suruga-ya.jp',
    searchUrl: catalog => `https://www.suruga-ya.jp/search?category=&search_word=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    productLinkPattern: /^https:\/\/www\.suruga-ya\.jp\/product\/(detail|other)\/[^/?#]+/,
    structuredSource: 'surugaya',
    detailFetch: 'jpMarket'
  },
  yahoo: {
    site: 'yahoo',
    tag: 'queries.yahoo',
    baseUrl: 'https://auctions.yahoo.co.jp',
    searchUrl: catalog => `https://auctions.yahoo.co.jp/search/search?p=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    productLinkPattern: /^https:\/\/auctions\.yahoo\.co\.jp\/jp\/auction\/[A-Za-z0-9]+/,
    structuredSource: 'yahoo',
    detailFetch: 'jpMarket',
    fastLane: true
  },
  yahoo_closed: {
    site: 'yahoo_closed',
    tag: 'queries.yahoo_closed',
    baseUrl: 'https://auctions.yahoo.co.jp',
    searchUrl: catalog => `https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    productLinkPattern: /^https:\/\/auctions\.yahoo\.co\.jp\/jp\/auction\/[A-Za-z0-9]+/,
    structuredSource: 'yahoo_closed',
    detailFetch: 'jpMarket',
    fastLane: true
  },
  mercari: {
    site: 'mercari',
    tag: 'queries.mercari',
    baseUrl: 'https://jp.mercari.com',
    searchUrl: catalog => `https://jp.mercari.com/search?keyword=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    productLinkPattern: /^https:\/\/jp\.mercari\.com\/item\/[A-Za-z0-9]+/,
    structuredSource: 'mercari',
    detailFetch: 'jpMarket'
  }
}
