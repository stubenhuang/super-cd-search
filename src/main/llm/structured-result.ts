import type { SmartSearchSite } from '../../shared/types'
import { SMART_SEARCH_SITE_LABELS } from '../../shared/smart-search'
import { normalizeCoverUrl } from '../../shared/utils'
import type { SearchPageContent } from '../parser/search-html'
import type { JpPageResult, ProductItem } from '../jp-market/types'
import { normalizeSearchExtraction, type LlmSearchExtraction } from './search-result'

/**
 * Catalog numbers arrive in many shapes (`COCX-12345`, `ＣＯＣＸ－１２３４５`,
 * `COCX 12345`). NFKC + uppercase + alnum-only makes a card title and the
 * requested number comparable without loosening the match into a fuzzy guess.
 */
export function normalizeCatalogNumber(value: string): string {
  return value.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** 0.98 for an exact catalog-number hit inside the card title, otherwise 0. */
export function catalogMatchConfidence(title: string, catalogNumber: string): number {
  const needle = normalizeCatalogNumber(catalogNumber)
  if (needle.length < 4) return 0
  return normalizeCatalogNumber(title).includes(needle) ? 0.98 : 0
}

/** Exact catalog-number matches first; the rest keep the site's own order. */
export function rankStructuredItems(
  items: readonly ProductItem[],
  catalogNumber: string
): ProductItem[] {
  const matches: ProductItem[] = []
  const rest: ProductItem[] = []
  for (const item of items) {
    (catalogMatchConfidence(item.title, catalogNumber) > 0 ? matches : rest).push(item)
  }
  return [...matches, ...rest]
}

export interface StructuredExtractionOptions {
  site: SmartSearchSite
  result: JpPageResult
  content: SearchPageContent
  catalogNumber: string
  searchUrl: string
  productLinkPattern: RegExp
}

function noMatchExtraction(site: SmartSearchSite): LlmSearchExtraction {
  return {
    found: false,
    confidence: 0,
    name: null,
    artist: null,
    priceMin: null,
    priceMax: null,
    priceCurrency: 'JPY',
    priceText: null,
    coverUrl: null,
    link: null,
    releaseDate: null,
    format: null,
    released: null,
    label: null,
    country: null,
    storeName: SMART_SEARCH_SITE_LABELS[site],
    details: undefined
  }
}

/**
 * Deterministic replacement for the LLM search-extraction step on the four
 * structured jp-market sites. Their scrapers already produce normalized cards
 * (title, JPY price, product URL, cover), so asking a reasoning model to re-read
 * a 22k-character prompt only adds seconds and invites hallucinated `found`
 * answers. The synthetic answer still goes through the same whitelist/sanitize
 * function as a real LLM response, so URL safety rules stay identical.
 */
export function structuredSiteExtraction(options: StructuredExtractionOptions): LlmSearchExtraction {
  const { site, result, content, catalogNumber, searchUrl, productLinkPattern } = options
  const item = rankStructuredItems(result.items, catalogNumber)
    .find(candidate => catalogMatchConfidence(candidate.title, catalogNumber) > 0) ?? null

  const parsed: Record<string, unknown> = item
    ? {
      found: true,
      confidence: catalogMatchConfidence(item.title, catalogNumber),
      name: item.title,
      artist: null,
      priceMin: item.price,
      priceMax: item.price,
      priceCurrency: 'JPY',
      priceText: item.price !== null ? `¥${item.price}` : null,
      coverUrl: item.imageUrl ? normalizeCoverUrl(result.url, item.imageUrl) : null,
      link: item.url,
      storeName: SMART_SEARCH_SITE_LABELS[site]
    }
    : { found: false, confidence: 0 }

  const normalized = normalizeSearchExtraction(parsed, content, { searchUrl, productLinkPattern })
  // Whitelist rejection means this card cannot be shown as evidence; a card
  // without a verified product link must not become a half-invented candidate.
  return normalized && (normalized.link || !item) ? normalized : noMatchExtraction(site)
}
