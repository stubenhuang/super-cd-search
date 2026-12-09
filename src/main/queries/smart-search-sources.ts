import type { ThrottleOptions } from '../throttle'
import { READER_ALLOWED_HOSTS, READER_LINK_PATTERN } from '../parser/reader-hosts'
import type { SmartSearchSite } from '../../shared/types'

export type DirectSmartSearchSite = 'cdjapan' | 'neowing'
export type DeterministicSmartSearchSite = 'neowing' | 'yahooJina' | 'ndl'

/** Per-source queue delay and 429 backoff; the channel signal is the only deadline. */
export interface SourceThrottle {
  minDelay: number
  maxDelay: number
  backoffDelays: readonly number[]
  maxRetries: number
}

export function throttleOptions(config: { throttle: SourceThrottle }): ThrottleOptions {
  const { minDelay, maxDelay, backoffDelays, maxRetries } = config.throttle
  return { minDelay, maxDelay, backoffDelays, maxRetries }
}

interface BaseSourceConfig {
  site: SmartSearchSite
  tag: string
  baseUrl: string
  throttle: SourceThrottle
}

/** A1: direct `/product/<original catalog>` page, no search index involved. */
export interface DirectProductConfig extends BaseSourceConfig {
  kind: 'direct'
  site: DirectSmartSearchSite
  productUrl: (catalogNumber: string) => string
  productLinkPattern: RegExp
  catalogKeys: readonly string[]
}

/** A3: Yahoo! JAPAN quoted search forwarded by the public Jina Reader. */
export interface ReaderConfig extends BaseSourceConfig {
  kind: 'reader'
  site: 'yahooJina'
  searchUrl: (catalogNumber: string) => string
  productLinkPattern: RegExp
  allowedHosts: readonly string[]
}

/** A2: NDL Search OpenSearch RSS/XML. */
export interface NdlConfig extends BaseSourceConfig {
  kind: 'xml'
  site: 'ndl'
  searchUrl: (catalogNumber: string) => string
  productLinkPattern: RegExp
}

export type SmartSearchSourceConfig = DirectProductConfig | ReaderConfig | NdlConfig

const DIRECT_THROTTLE: SourceThrottle = {
  minDelay: 800, maxDelay: 1500,
  backoffDelays: [1000, 2000], maxRetries: 2
}

/**
 * NDL Search answers 429 「同時アクセス数の上限」 when the shared egress IP is
 * busy. Its cooldown is measured in seconds, not milliseconds: space requests
 * further apart and back off for longer than the three-site channel's other
 * sources. Four attempts still fit inside the default 30s channel deadline.
 */
const NDL_THROTTLE: SourceThrottle = {
  minDelay: 1500, maxDelay: 2000,
  backoffDelays: [3000, 6000, 9000], maxRetries: 3
}

const READER_THROTTLE: SourceThrottle = {
  minDelay: 2500, maxDelay: 3500,
  backoffDelays: [3000, 6000], maxRetries: 1
}

/** JAN -> 品番 hints only live inside one channel invocation. */
export const HINT_WAIT_MAX_MS = 4500
export const MAX_HINT_ATTEMPTS = 2
export const HINT_MIN_CONFIDENCE = 0.75

/**
 * Both hosts share one page structure. `cdjapan` is the fast path inside the
 * existing hybrid site; `neowing` is a selectable site of its own.
 */
export const DIRECT_PRODUCT_CONFIGS: Record<DirectSmartSearchSite, DirectProductConfig> = {
  cdjapan: {
    kind: 'direct',
    site: 'cdjapan',
    tag: 'queries.cdjapanDirect',
    baseUrl: 'https://www.cdjapan.co.jp',
    productUrl: catalog => `https://www.cdjapan.co.jp/product/${catalog}`,
    productLinkPattern: /^https:\/\/www\.cdjapan\.co\.jp\/product\/[A-Za-z0-9_-]+$/,
    catalogKeys: ['Catalog No.', 'カタログ番号'],
    throttle: DIRECT_THROTTLE
  },
  neowing: {
    kind: 'direct',
    site: 'neowing',
    tag: 'queries.neowing',
    baseUrl: 'https://www.neowing.co.jp',
    productUrl: catalog => `https://www.neowing.co.jp/product/${catalog}`,
    productLinkPattern: /^https:\/\/www\.neowing\.co\.jp\/product\/[A-Za-z0-9_-]+$/,
    catalogKeys: ['商品番号', '品番'],
    throttle: DIRECT_THROTTLE
  }
}

const enc = (value: string) => encodeURIComponent(value)

export const SMART_SEARCH_SOURCE_CONFIGS: Record<DeterministicSmartSearchSite, SmartSearchSourceConfig> = {
  neowing: DIRECT_PRODUCT_CONFIGS.neowing,
  yahooJina: {
    kind: 'reader',
    site: 'yahooJina',
    tag: 'queries.yahooJina',
    baseUrl: 'https://r.jina.ai',
    // The quote characters must be encoded; the Reader fetches Yahoo with its
    // own egress, so never point the app directly at search.yahoo.co.jp.
    searchUrl: catalog => `https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22${enc(catalog)}%22`,
    productLinkPattern: READER_LINK_PATTERN,
    allowedHosts: READER_ALLOWED_HOSTS,
    throttle: READER_THROTTLE
  },
  ndl: {
    kind: 'xml',
    site: 'ndl',
    tag: 'queries.ndl',
    baseUrl: 'https://ndlsearch.ndl.go.jp',
    searchUrl: catalog => `https://ndlsearch.ndl.go.jp/api/opensearch?any=${enc(catalog)}&cnt=10`,
    productLinkPattern: /^https:\/\/ndlsearch\.ndl\.go\.jp\/books\//,
    throttle: NDL_THROTTLE
  }
}
