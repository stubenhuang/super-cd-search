import type { CDDetails, QueryResult, RawItem } from '../../shared/types'
import type { LlmSearchPlatform } from '../../shared/search-sources'
import { PLATFORM_TABLE_FIELDS } from '../../shared/feishu'
import { DETAIL_KEYS, detailsOrUndefined, emptyCDDetails } from '../../shared/details'
import { normalizeCoverUrl, normalizeUrl } from '../../shared/utils'
import { convertToUSDWithFallback, type Currency } from '../currency'
import { isSafeExternalUrl, isPrivateNetworkUrl } from '../security/urls'
import { withRawItems, notFound } from '../queries/types'
import type { SearchPageContent } from '../parser/search-html'

const CURRENCIES: Currency[] = ['JPY', 'USD', 'EUR', 'GBP', 'CNY']

export interface SearchResultConfig {
  /** Absolute URL of the search page; a link pointing back to it is not a product page. */
  searchUrl: string
  /** Only links matching the retailer's product-detail path are accepted. */
  productLinkPattern: RegExp
}

export interface LlmSearchExtraction {
  found: boolean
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** Same tolerant JSON extraction as enrich.ts's parseLLMDetailResponse. */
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
 * every value is length/type checked before it reaches QueryResult or rawItems.
 * Returns null for structurally broken responses (caller maps that to error).
 */
export function normalizeSearchExtraction(
  parsed: unknown,
  content: SearchPageContent,
  config: SearchResultConfig
): LlmSearchExtraction | null {
  const record = asRecord(parsed)
  if (!record || typeof record.found !== 'boolean') return null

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

  if (record.found && !name && !link && !coverUrl && priceMin === null) return null

  return {
    found: record.found,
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
 * Build the single evidence row for the platform detail panel / Feishu archive.
 * Column names come from the shared table contract, never from the LLM output.
 */
export function rawItemForPlatform(
  extraction: LlmSearchExtraction,
  platform: LlmSearchPlatform,
  usdPrice: number | null
): RawItem {
  const values: Record<string, string | number | null> = {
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
    storeName: extraction.storeName
  }
  const item: RawItem = {}
  for (const column of PLATFORM_TABLE_FIELDS[platform]) {
    item[column] = values[column] ?? null
  }
  return item
}

/** Convert the whitelisted extraction into the standard QueryResult shape. */
export async function toQueryResult(
  extraction: LlmSearchExtraction,
  platform: LlmSearchPlatform
): Promise<QueryResult> {
  if (!extraction.found) return notFound(platform)

  const usdMin = extraction.priceMin !== null
    ? await convertToUSDWithFallback(extraction.priceMin, extraction.priceCurrency)
    : null
  const usdMax = extraction.priceMax !== null
    ? await convertToUSDWithFallback(extraction.priceMax, extraction.priceCurrency)
    : null

  return withRawItems({
    platform,
    name: extraction.name,
    artist: extraction.artist,
    priceMin: usdMin,
    priceMax: usdMax,
    coverUrl: extraction.coverUrl,
    link: extraction.link,
    status: 'found',
    details: extraction.details
  }, [rawItemForPlatform(extraction, platform, usdMin ?? usdMax)])
}
