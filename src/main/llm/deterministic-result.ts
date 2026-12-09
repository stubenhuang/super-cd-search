import { SMART_SEARCH_SITE_LABELS } from '../../shared/smart-search'
import type { SmartSearchSite } from '../../shared/types'
import { normalizeSearchExtraction, type LlmSearchExtraction, type SearchResultConfig } from './search-result'
import type { SearchPageContent } from '../parser/search-html'

/** A verified no-match: the site checked the catalog and found nothing. */
export function emptyExtraction(site: SmartSearchSite): LlmSearchExtraction {
  return {
    found: false, confidence: 0, name: null, artist: null,
    priceMin: null, priceMax: null, priceCurrency: 'JPY', priceText: null,
    coverUrl: null, link: null, releaseDate: null, format: null, released: null,
    label: null, country: null, storeName: SMART_SEARCH_SITE_LABELS[site], details: undefined
  }
}

/** Build the member-URL lists that `normalizeSearchExtraction` validates against. */
export function contentForCard(
  pageUrl: string,
  input: { text?: string; imageUrls?: string[]; linkUrls?: string[] } = {}
): SearchPageContent {
  return {
    text: input.text ?? '',
    pageUrl,
    imageUrls: input.imageUrls ?? [],
    linkUrls: input.linkUrls ?? [],
    structuredData: []
  }
}

/**
 * Deterministic sources still go through the LLM-response whitelist: it caps
 * lengths/types, requires every URL to be a member of the extracted page and
 * applies the site's `productLinkPattern` before any QueryResult is built.
 */
export function normalizeDeterministicExtraction(
  payload: Record<string, unknown>,
  content: SearchPageContent,
  config: SearchResultConfig
): LlmSearchExtraction | null {
  return normalizeSearchExtraction(payload, content, config)
}
