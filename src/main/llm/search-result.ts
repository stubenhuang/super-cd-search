import type { CDDetails, RawItem, SmartSearchSite } from '../../shared/types'
import { PLATFORM_TABLE_FIELDS } from '../../shared/feishu'
import { SMART_SEARCH_SITE_LABELS } from '../../shared/smart-search'
import { DETAIL_KEYS, detailsOrUndefined, emptyCDDetails } from '../../shared/details'
import { normalizeCoverUrl, normalizeUrl } from '../../shared/utils'
import { convertToUSDWithFallback, type Currency } from '../currency'
import { isSafeExternalUrl, isPrivateNetworkUrl } from '../security/urls'
import type { SearchPageContent } from '../parser/search-html'
import type { SmartSiteCandidate } from './smart-search'

const CURRENCIES: Currency[] = ['JPY', 'USD', 'EUR', 'GBP', 'CNY']

export interface SearchResultConfig {
  /** Absolute URL of the search page; a link pointing back to it is not a product page. */
  searchUrl: string
  /** Only links matching the retailer's product-detail path are accepted. */
  productLinkPattern: RegExp
}

export interface LlmSearchExtraction {
  found: boolean
  /** LLM-judged 0..1 certainty that the card matches the catalog number. */
  confidence: number
  name: string | null
  artist: string | null
  /** Amount in the page's original currency, not USD. */
  priceMin: number | null
  priceMax: number | null
  priceCurrency: Currency
  priceText: string | null
  coverUrl: string | null
  link: string | null
  releaseDate: string | null
  format: string | null
  released: string | null
  label: string | null
  country: string | null
  storeName: string | null
  details: CDDetails | undefined
}

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().slice(0, 300)
  return trimmed.length > 0 ? trimmed : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** Clamp an LLM-reported confidence into 0..1; malformed values mean "no match". */
function confidence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** Same tolerant JSON extraction as the detail-fill response parser. */
export function parseSearchResultResponse(content: string): unknown | null {
  try {
    const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start === -1 || end <= start) return null
    return JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return null
  }
}

function safeMemberUrl(
  value: unknown,
  members: readonly string[],
  pageUrl: string,
  normalize: (base: string, url: string | null) => string | null | undefined
): string | null {
  const candidate = str(value)
  if (!candidate || !members.includes(candidate)) return null
  if (!isSafeExternalUrl(candidate) || isPrivateNetworkUrl(candidate)) return null
  return normalize(pageUrl, candidate) ?? null
}

/**
 * Whitelist and sanitize an LLM response. The HTML is untrusted input, so only
 * known keys survive, every URL must be one of the page's extracted URLs and
 * every value is length/type checked before it reaches a QueryResult or rawItems.
 * Returns null for structurally broken responses (caller maps that to error).
 */
export function normalizeSearchExtraction(
  parsed: unknown,
  content: SearchPageContent,
  config: SearchResultConfig
): LlmSearchExtraction | null {
  const record = asRecord(parsed)
  if (!record || typeof record.found !== 'boolean') return null

  const found = record.found
  const score = confidence(record.confidence)
  const name = str(record.name)
  const artist = str(record.artist)
  const priceCurrencyRaw = str(record.priceCurrency)?.toUpperCase() ?? ''
  const priceCurrency: Currency = CURRENCIES.includes(priceCurrencyRaw as Currency)
    ? priceCurrencyRaw as Currency
    : 'JPY' // Japanese retailers without an explicit code are JPY
  let priceMin = num(record.priceMin)
  let priceMax = num(record.priceMax)
  if (priceMin === null && priceMax !== null) priceMin = priceMax
  if (priceMax === null && priceMin !== null) priceMax = priceMin
  if (priceMin !== null && priceMax !== null && priceMin > priceMax) {
    ;[priceMin, priceMax] = [priceMax, priceMin]
  }

  const coverUrl = safeMemberUrl(record.coverUrl, content.imageUrls, content.pageUrl, normalizeCoverUrl)
  const linkCandidate = safeMemberUrl(record.link, content.linkUrls, content.pageUrl, normalizeUrl)
  let link = linkCandidate
  if (link) {
    let isSearchPage = false
    try {
      isSearchPage = new URL(link).pathname === new URL(config.searchUrl).pathname
    } catch {
      isSearchPage = true
    }
    if (isSearchPage || !config.productLinkPattern.test(link)) link = null
  }

  const detailsRaw = asRecord(record.details)
  const details = emptyCDDetails()
  for (const key of DETAIL_KEYS) {
    const value = str(detailsRaw?.[key])
    if (value) details[key] = value
  }
  if (!details.format) details.format = str(record.format)
  if (!details.released) details.released = str(record.released) || str(record.releaseDate)
  if (!details.label) details.label = str(record.label)
  if (!details.country) details.country = str(record.country)

  if (found && !name && !link && !coverUrl && priceMin === null) return null

  return {
    found,
    confidence: found ? score : 0,
    name,
    artist,
    priceMin,
    priceMax,
    priceCurrency,
    priceText: str(record.priceText),
    coverUrl,
    link,
    releaseDate: str(record.releaseDate),
    format: str(record.format),
    released: str(record.released),
    label: str(record.label),
    country: str(record.country),
    storeName: str(record.storeName),
    details: detailsOrUndefined(details)
  }
}

/**
 * Build the single evidence row for one web site. Column names come from the
 * shared table contract, never from the LLM output.
 */
export function rawItemForSite(
  extraction: LlmSearchExtraction,
  site: SmartSearchSite,
  usdPrice: number | null
): RawItem {
  const values: Record<string, string | number | null> = {
    site: SMART_SEARCH_SITE_LABELS[site],
    confidence: extraction.confidence,
    name: extraction.name,
    artist: extraction.artist,
    coverUrl: extraction.coverUrl,
    link: extraction.link,
    price: usdPrice,
    priceText: extraction.priceText,
    priceCurrency: extraction.priceCurrency,
    releaseDate: extraction.releaseDate || extraction.released,
    format: (extraction.format || extraction.details?.format) ?? null,
    released: extraction.released || extraction.releaseDate,
    label: (extraction.label || extraction.details?.label) ?? null,
    country: (extraction.country || extraction.details?.country) ?? null,
    storeName: extraction.storeName ?? SMART_SEARCH_SITE_LABELS[site]
  }
  const item: RawItem = {}
  for (const column of PLATFORM_TABLE_FIELDS.smartSearch) {
    item[column] = values[column] ?? null
  }
  return item
}

/** Convert a whitelisted extraction into one candidate of the smart-search channel. */
export async function toSiteCandidate(
  extraction: LlmSearchExtraction,
  site: SmartSearchSite
): Promise<SmartSiteCandidate | null> {
  if (!extraction.found) return null

  const usdMin = extraction.priceMin !== null
    ? await convertToUSDWithFallback(extraction.priceMin, extraction.priceCurrency)
    : null
  const usdMax = extraction.priceMax !== null
    ? await convertToUSDWithFallback(extraction.priceMax, extraction.priceCurrency)
    : null

  return {
    site,
    confidence: extraction.confidence,
    name: extraction.name,
    artist: extraction.artist,
    priceMin: usdMin,
    priceMax: usdMax,
    coverUrl: extraction.coverUrl,
    link: extraction.link,
    details: extraction.details,
    rawItem: rawItemForSite(extraction, site, usdMin ?? usdMax)
  }
}
