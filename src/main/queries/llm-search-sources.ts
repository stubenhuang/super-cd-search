import type { Page } from 'puppeteer'
import { JA_ACCEPT_LANGUAGE, EN_ACCEPT_LANGUAGE } from '../browser/headers'
import { abortableDelay } from '../browser/abort'
import type { LlmSearchPlatform } from '../../shared/search-sources'

export interface LlmSearchSourceConfig {
  platform: LlmSearchPlatform
  tag: string
  baseUrl: string
  searchUrl: (catalogNumber: string, page?: number) => string
  headers: Record<string, string>
  /** Keeps the existing cache namespaces for the three sites that used 'full'. */
  cacheContext?: string
  /** Only product-detail URLs may become QueryResult.link. */
  productLinkPattern: RegExp
  /** Settle step between domcontentloaded and page.content(). */
  wait?: (page: Page, signal?: AbortSignal) => Promise<void>
}

const NO_HEADERS: Record<string, string> = {}

const settle: LlmSearchSourceConfig['wait'] = async (_page, signal) => {
  await abortableDelay(300, signal)
}

/**
 * CDJapan's unified search injects results through XHR, so wait for the network
 * to go quiet before reading the DOM. Plain `a[href*="/product/"]` is not a
 * usable signal: navigation links such as /product/recent/ match immediately.
 */
const cdjapanWait: LlmSearchSourceConfig['wait'] = async (page, signal) => {
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 6000 }).catch(() => undefined)
  await abortableDelay(300, signal)
}

const enc = (value: string) => encodeURIComponent(value)

export const LLM_SEARCH_SOURCE_CONFIGS: Record<LlmSearchPlatform, LlmSearchSourceConfig> = {
  kojima: {
    platform: 'kojima',
    tag: 'queries.kojima',
    baseUrl: 'https://kojimarokuon.com',
    searchUrl: catalog => `https://kojimarokuon.com/search/?q=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    cacheContext: 'full',
    productLinkPattern: /^https:\/\/kojimarokuon\.com\/products\/[^/?#]+/,
    wait: settle
  },
  hmv: {
    platform: 'hmv',
    tag: 'queries.hmv',
    baseUrl: 'https://www.hmv.co.jp',
    searchUrl: catalog => `https://www.hmv.co.jp/en/search/keyword_${enc(catalog)}/target_ALL/type_sr/`,
    headers: { ...EN_ACCEPT_LANGUAGE },
    cacheContext: 'full',
    productLinkPattern: /^https:\/\/www\.hmv\.co\.jp\/(en\/)?(product|item)\//,
    wait: settle
  },
  yahoo: {
    platform: 'yahoo',
    tag: 'queries.yahoo',
    baseUrl: 'https://shopping.yahoo.co.jp',
    searchUrl: catalog => `https://shopping.yahoo.co.jp/search?p=${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    cacheContext: 'full',
    // Yahoo product cards link to store.shopping.yahoo.co.jp/<shop>/<id>.html
    // (or a /products/<id> path), not to the /search path itself.
    productLinkPattern: /^https?:\/\/[^/]*shopping\.yahoo\.co\.jp\/(?:products?\/|item\/|[^/]+\/[^/?#]+\.html)/,
    wait: settle
  },
  cdjapan: {
    platform: 'cdjapan',
    tag: 'queries.cdjapan',
    baseUrl: 'https://www.cdjapan.co.jp',
    searchUrl: (catalog, page) => `https://www.cdjapan.co.jp/searchuni?q=${enc(catalog)}${page && page > 1 ? `&page=${page}` : ''}`,
    headers: NO_HEADERS,
    productLinkPattern: /^https:\/\/www\.cdjapan\.co\.jp\/product\/[A-Za-z0-9_-]+$/,
    wait: cdjapanWait
  },
  tower: {
    platform: 'tower',
    tag: 'queries.tower',
    baseUrl: 'https://tower.jp',
    searchUrl: catalog => `https://tower.jp/search/item/${enc(catalog)}`,
    headers: { ...JA_ACCEPT_LANGUAGE },
    productLinkPattern: /^https:\/\/tower\.jp\/(item|product)\//,
    wait: settle
  }
}
