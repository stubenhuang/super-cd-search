import type { Platform, QueryResult, RawItem, RawItemValue, SmartSearchSite } from '../../shared/types'
import { DISCOGS_WEB_ORIGIN, PLATFORMS, PLATFORM_LABELS } from '../../shared/platforms'
import { SMART_SEARCH_SITES, SMART_SEARCH_SITE_LIST_LABELS } from '../../shared/smart-search'
import { TAOBAO_IMAGE_SEARCH_URL } from '../../shared/taobao-search'
import {
  SMART_SEARCH_SITE_SEARCH_URLS,
  discogsSearchUrl,
  ebaySearchUrl,
  normalizeTaobaoListPageUrl
} from '../../shared/search-page-urls'
import { platformTableImageColumn } from '../../shared/feishu'
import { isOpenableExternalUrl, isSafeExternalUrl } from '../../shared/url-safety'
import type { TranslationKey } from './i18n'

/**
 * Renderer-side hard cap on raw detail rows. Taobao/Xianyu can return up to
 * 1000/1500 raw items per catalog; each cover cell owns a `useCoverImage`
 * hook, so an unbounded table would mount thousands of them at once. The table
 * starts at DEFAULT_DETAIL_ROWS and expands up to MAX_DETAIL_ROWS on user click.
 */
export const DEFAULT_DETAIL_ROWS = 8
export const MAX_DETAIL_ROWS = 50
export const DETAIL_ROWS_CHUNK = MAX_DETAIL_ROWS - DEFAULT_DETAIL_ROWS

const ISO_CURRENCY = /^[A-Za-z]{3}$/

/**
 * Platforms that actually carry raw detail items, in canonical PLATFORMS
 * order. Results without `rawItems` (not_found/error/old cache entries) are
 * skipped and duplicates collapse naturally.
 */
export function getPlatformTabs(results: readonly QueryResult[]): Platform[] {
  const withItems = new Set<Platform>()
  for (const result of results) {
    if (result.rawItems && result.rawItems.length > 0) {
      withItems.add(result.platform)
    }
  }
  return PLATFORMS.filter(platform => withItems.has(platform))
}

export interface PlatformListLink {
  readonly id: string
  readonly label: string
  /** Platform search page, kept as a secondary "view on platform" link. */
  readonly url: string
  /**
   * eBay's web search and the captured 拍立淘 page cannot be reproduced in the
   * system browser (region/login/session-token dependent), so these two open
   * the in-app list built from this channel's actual result rows instead.
   */
  readonly inApp?: boolean
}

/**
 * List-page jump links for the active platform tab. Discogs and 智能搜索 open
 * their keyword search pages; eBay and 淘宝 open an in-app list of the exact
 * items returned by that channel's search. Xianyu has no web list page.
 */
export function platformListLinks(
  platform: Platform,
  catalogNumber: string,
  results: readonly QueryResult[],
  sites: readonly SmartSearchSite[] = []
): readonly PlatformListLink[] {
  const links: PlatformListLink[] = []
  switch (platform) {
    case 'discogs':
      links.push({ id: 'discogs', label: PLATFORM_LABELS.discogs, url: discogsSearchUrl(catalogNumber) })
      break
    case 'ebay':
      links.push({ id: 'ebay', label: PLATFORM_LABELS.ebay, url: ebaySearchUrl(catalogNumber), inApp: true })
      break
    case 'smartSearch':
      for (const site of SMART_SEARCH_SITES) {
        const searchUrl = SMART_SEARCH_SITE_SEARCH_URLS[site]
        if (!sites.includes(site) || !searchUrl) continue
        links.push({ id: site, label: SMART_SEARCH_SITE_LIST_LABELS[site], url: searchUrl(catalogNumber) })
      }
      break
    case 'taobao': {
      let url = TAOBAO_IMAGE_SEARCH_URL
      // Merged results can hold an archived row before the live one.
      for (const row of results) {
        if (row.platform !== 'taobao') continue
        const captured = normalizeTaobaoListPageUrl(row.listUrl)
        if (captured) {
          url = captured
          break
        }
      }
      links.push({ id: 'taobao', label: PLATFORM_LABELS.taobao, url, inApp: true })
      break
    }
    case 'xianyu':
      break
  }
  return links.filter(link => isOpenableExternalUrl(link.url))
}

/** The four detail-table columns, in the order required by the UI. */
export type DetailColumnKind = 'title' | 'image' | 'price' | 'link'
export const DETAIL_COLUMN_KINDS: readonly DetailColumnKind[] = ['title', 'image', 'price', 'link']

export const DETAIL_COLUMN_LABEL_KEYS: Record<DetailColumnKind, TranslationKey> = {
  title: 'platformDetail.column.title',
  image: 'platformDetail.column.image',
  price: 'platformDetail.column.price',
  link: 'platformDetail.column.link'
}

interface DetailPriceKey {
  readonly key: string
  /** Show the scraped label verbatim (e.g. `￥24,200`), without a currency code. */
  readonly verbatim?: boolean
  /** Fixed ISO code for a numeric price. */
  readonly currency?: string
  /** Raw key holding the ISO code for a numeric price. */
  readonly currencyKey?: string
}

interface DetailColumnSpec {
  /** Candidate raw keys; the first non-empty value wins. */
  readonly keys?: readonly string[]
  readonly priceKeys?: readonly DetailPriceKey[]
  /** Fixed origin used to resolve a relative link path (Discogs only). */
  readonly origin?: string
}

export interface DetailColumn extends DetailColumnSpec {
  readonly kind: DetailColumnKind
  readonly labelKey: TranslationKey
}

/**
 * Display projection: which raw scraper keys feed each of the four columns.
 * The shared PLATFORM_TABLE_FIELDS contract keeps its full key set (the main
 * process builds smart-search raw items from it), so only the renderer view
 * model is trimmed. The image column always reuses platformTableImageColumn().
 */
const PLATFORM_DETAIL_FIELDS: Record<Platform, Record<Exclude<DetailColumnKind, 'image'>, DetailColumnSpec>> = {
  discogs: {
    title: { keys: ['title'] },
    price: {},
    link: { keys: ['uri'], origin: DISCOGS_WEB_ORIGIN }
  },
  ebay: {
    title: { keys: ['title'] },
    price: { priceKeys: [{ key: 'priceValue', currencyKey: 'priceCurrency' }] },
    link: { keys: ['itemWebUrl'] }
  },
  smartSearch: {
    title: { keys: ['name', 'title'] },
    price: { priceKeys: [{ key: 'priceText', verbatim: true }, { key: 'price', currency: 'USD' }] },
    link: { keys: ['link'] }
  },
  xianyu: {
    title: { keys: ['title'] },
    price: { priceKeys: [{ key: 'priceCNY', currency: 'CNY' }] },
    link: { keys: ['url'] }
  },
  taobao: {
    title: { keys: ['title'] },
    price: { priceKeys: [{ key: 'priceCNY', currency: 'CNY' }] },
    link: { keys: ['url'] }
  }
}

/** Column descriptors with a fixed order, identical for every platform. */
export function detailColumns(platform: Platform): readonly DetailColumn[] {
  const specs: Record<DetailColumnKind, DetailColumnSpec> = {
    ...PLATFORM_DETAIL_FIELDS[platform],
    image: { keys: [platformTableImageColumn(platform)] }
  }
  return DETAIL_COLUMN_KINDS.map(kind => ({
    kind,
    labelKey: DETAIL_COLUMN_LABEL_KEYS[kind],
    ...specs[kind]
  }))
}

/**
 * Whether a raw value is an absolute http(s) URL (shared with the main
 * process's external-link guard in src/shared/url-safety.ts). Relative paths
 * such as Discogs `uri` values are deliberately rejected.
 */
export function isSafeLink(value: unknown): value is string {
  return isSafeExternalUrl(value)
}

/** Human-readable cell text for a scalar raw value. */
export function formatRawValue(value: RawItemValue | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}

export function isBlankRawValue(value: RawItemValue | undefined): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  return typeof value === 'number' ? !Number.isFinite(value) : false
}

/** First non-empty candidate value, so old cache rows can still fill a column. */
export function firstRawValue(item: RawItem, keys?: readonly string[]): RawItemValue | null {
  for (const key of keys ?? []) {
    const value = item[key]
    if (!isBlankRawValue(value)) return value ?? null
  }
  return null
}

export function detailImageUrl(item: RawItem, col: DetailColumn): string | null {
  const value = firstRawValue(item, col.keys)
  return isOpenableExternalUrl(value) ? value : null
}

function numericPrice(value: RawItemValue | null): number | null {
  if (value === null) return null
  const amount = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

function priceCurrency(item: RawItem, key: DetailPriceKey): string | null {
  if (key.currency) return ISO_CURRENCY.test(key.currency) ? key.currency : null
  if (!key.currencyKey) return null
  const value = item[key.currencyKey]
  return typeof value === 'string' && ISO_CURRENCY.test(value) ? value : null
}

/** Verbatim scraped label first, otherwise a numeric price with its ISO code. */
export function detailPrice(item: RawItem, col: DetailColumn): string {
  for (const key of col.priceKeys ?? []) {
    const value = firstRawValue(item, [key.key])
    if (value === null) continue
    if (key.verbatim) {
      if (typeof value !== 'string') continue
      return value.trim()
    }
    const amount = numericPrice(value)
    if (amount === null) continue
    const currency = priceCurrency(item, key)
    return currency ? `${amount} ${currency}` : String(amount)
  }
  return formatRawValue(null)
}

/**
 * Only absolute http(s) links are clickable, except for columns with a fixed
 * origin (Discogs `uri`): a relative path is resolved against that origin and
 * re-validated. An absolute value in an origin-pinned column must belong to
 * that same origin. The strict `isSafeLink` protocol helper is kept for the
 * few callers that only need to know whether a value is an absolute URL.
 */
export function resolveDetailLink(value: unknown, origin?: string): string | null {
  if (isSafeLink(value)) {
    try {
      const url = new URL(value)
      if (url.username || url.password) return null
      if (origin) {
        // Discogs links always use https, even if an old cache row says http.
        if (url.protocol === 'http:') url.protocol = 'https:'
        if (url.origin !== new URL(origin).origin) return null
      }
      // Return the canonical href so the anchor and openExternal agree.
      return isOpenableExternalUrl(url.href) ? url.href : null
    } catch {
      return null
    }
  }
  if (!origin || typeof value !== 'string' || value.length > 4096) return null
  if (!value.startsWith('/') || value.startsWith('//') || /[\s\\\u0000-\u001f]/.test(value)) return null
  try {
    const resolved = new URL(value, origin)
    if (resolved.origin !== origin) return null
    return isOpenableExternalUrl(resolved.href) ? resolved.href : null
  } catch {
    return null
  }
}

export function detailLink(item: RawItem, col: DetailColumn): string | null {
  return resolveDetailLink(firstRawValue(item, col.keys), col.origin)
}

export interface PlatformListItem {
  readonly title: string
  readonly price: string
  readonly imageUrl: string | null
  /** Absolute product URL; null when the scraper did not provide one. */
  readonly link: string | null
}

/**
 * The exact products this channel's search returned, projected through the
 * same four-column rules as the detail table. Unlike a platform search page,
 * this list needs no login state, session token, region or second query, so it
 * always shows the items behind the result card. Duplicates from merged live /
 * archived rows collapse by link (or title when no link exists).
 */
export function platformListItems(
  platform: Platform,
  results: readonly QueryResult[]
): readonly PlatformListItem[] {
  const columns = detailColumns(platform)
  const titleCol = columns.find(col => col.kind === 'title')
  const priceCol = columns.find(col => col.kind === 'price')
  const imageCol = columns.find(col => col.kind === 'image')
  const linkCol = columns.find(col => col.kind === 'link')
  const seen = new Set<string>()
  const items: PlatformListItem[] = []
  for (const result of results) {
    if (result.platform !== platform) continue
    for (const row of result.rawItems ?? []) {
      const link = linkCol ? detailLink(row, linkCol) : null
      const title = titleCol ? formatRawValue(firstRawValue(row, titleCol.keys)) : '—'
      const key = link ?? title
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        title,
        price: priceCol ? detailPrice(row, priceCol) : '—',
        imageUrl: imageCol ? detailImageUrl(row, imageCol) : null,
        link
      })
      if (items.length >= MAX_DETAIL_ROWS) return items
    }
  }
  return items
}

/** Truncate a raw-item list to a bounded prefix and report the hidden count. */
export function capRows<T>(items: readonly T[], cap: number = DEFAULT_DETAIL_ROWS): { shown: readonly T[]; hidden: number } {
  const shown = items.slice(0, cap)
  return { shown, hidden: Math.max(0, items.length - shown.length) }
}

/** Bounded expansion step for the "show more" button, never past the hard cap. */
export function nextDetailRowLimit(current: number, total: number): number {
  return Math.min(MAX_DETAIL_ROWS, Math.max(0, total), Math.max(0, current) + DETAIL_ROWS_CHUNK)
}
