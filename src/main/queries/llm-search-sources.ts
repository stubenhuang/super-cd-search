import type { Page } from 'puppeteer'
import { JA_ACCEPT_LANGUAGE } from '../browser/headers'
import { abortableDelay, raceWithSignal } from '../browser/abort'
import type { LegacySmartSearchSite } from '../../shared/types'

/**
 * Legacy Chrome-rendered HTML retailers only. Deterministic HTTP sources have
 * their own config table in `smart-search-sources.ts`; keeping them out of this
 * one also keeps `scripts/verify-search-urls.mjs` probing with Puppeteer only.
 */
export interface LlmSearchSourceConfig {
  kind: 'html'
  site: LegacySmartSearchSite
  tag: string
  baseUrl: string
  searchUrl: (catalogNumber: string, page?: number) => string
  headers: Record<string, string>
  /** Only product-detail URLs may become a candidate link. */
  productLinkPattern: RegExp
  /** Settle step between domcontentloaded and page.content(). */
  wait?: (page: Page, signal?: AbortSignal) => Promise<void>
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
  await raceWithSignal(
    page.waitForNetworkIdle({ idleTime: 300, timeout: 1500 }),
    signal
  ).catch(() => undefined)
  await abortableDelay(30, signal)
}

const enc = (value: string) => encodeURIComponent(value)

export const LLM_SEARCH_SOURCE_CONFIGS: Record<LegacySmartSearchSite, LlmSearchSourceConfig> = {
  kojima: {
    kind: 'html',
    site: 'kojima',
    tag: 'queries.kojima',
    baseUrl: 'https://kojimarokuon.com',
    searchUrl: catalog => `https://kojimarokuon.com/search/?q=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    productLinkPattern: /^https:\/\/kojimarokuon\.com\/products\/[^/?#]+/,
    wait: settle
  },
  cdjapan: {
    kind: 'html',
    site: 'cdjapan',
    tag: 'queries.cdjapan',
    baseUrl: 'https://www.cdjapan.co.jp',
    searchUrl: (catalog, page) => `https://www.cdjapan.co.jp/searchuni?q=${enc(catalog)}${page && page > 1 ? `&page=${page}` : ''}`,
    headers: NO_HEADERS,
    productLinkPattern: /^https:\/\/www\.cdjapan\.co\.jp\/product\/[A-Za-z0-9_-]+$/,
    wait: cdjapanWait
  },
}
