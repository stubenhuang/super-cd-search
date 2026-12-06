import type { SmartSearchSite } from '../../shared/types'
import { SMART_SEARCH_SITE_LABELS } from '../../shared/smart-search'
import type { SearchPageContent } from '../parser/search-html'
import { normalizeSearchExtraction, type LlmSearchExtraction } from './search-result'

/**
 * NFKC + uppercase + alnum-only makes a page title and the requested catalog
 * number comparable without loosening the match into a fuzzy guess.
 */
export function normalizeCatalogNumber(value: string): string {
  return value.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

export interface LegacyExtractionOptions {
  site: SmartSearchSite
  content: SearchPageContent
  catalogNumber: string
  searchUrl: string
  productLinkPattern: RegExp
}

/** NFKC keeps full-width catalog numbers comparable with ASCII page text. */
function normalizedWithIndex(text: string): { value: string; offsets: number[] } {
  const value: string[] = []
  const offsets: number[] = []
  for (let index = 0; index < text.length; index++) {
    const normalized = text[index].normalize('NFKC').toUpperCase()
    for (const char of normalized) {
      if (/[A-Z0-9]/.test(char)) {
        value.push(char)
        offsets.push(index)
      }
    }
  }
  return { value: value.join(''), offsets }
}

/** Strip markup/whitespace from a window of cleaned HTML for a card title. */
function nearbyText(text: string, index: number): string {
  const from = Math.max(0, index - 160)
  const to = Math.min(text.length, index + 160)
  return text.slice(from, to)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 250)
}

/** First JPY amount printed near the catalog-number hit. */
function nearbyPrice(text: string, index: number): number | null {
  const window = text.slice(Math.max(0, index - 400), index + 400)
  const match = window.match(/(?:¥|￥)\s*([\d,]+)|([\d,]+)\s*円/)
  const digits = (match?.[1] ?? match?.[2])?.replace(/,/g, '')
  if (!digits) return null
  const price = Number(digits)
  return Number.isFinite(price) && price > 0 ? price : null
}

function noMatch(site: SmartSearchSite): LlmSearchExtraction {
  return {
    found: false, confidence: 0, name: null, artist: null,
    priceMin: null, priceMax: null, priceCurrency: 'JPY', priceText: null,
    coverUrl: null, link: null, releaseDate: null, format: null, released: null,
    label: null, country: null, storeName: SMART_SEARCH_SITE_LABELS[site], details: undefined
  }
}

/**
 * Deterministic catalog-number extraction for the two legacy HTML retailers.
 * A reasoning LLM on a 9–25k-character prompt takes 6–27s on hy4-flash; an
 * exact catalog-number hit plus a whitelisted product link is both faster and
 * less prone to inventing a high-confidence card from a fuzzy result list.
 *
 * Returns `null` only when the catalog is present but no product link could be
 * resolved — the caller may then fall back to the bounded LLM extraction.
 */
export function legacySiteExtraction(options: LegacyExtractionOptions): LlmSearchExtraction | null {
  const { site, content, catalogNumber, searchUrl, productLinkPattern } = options
  const needle = normalizeCatalogNumber(catalogNumber)
  if (needle.length < 4) return noMatch(site)

  // URL-list sections are appended after the cleaned body; exclude them from
  // the text window used for the name/price but keep them for matching URLs.
  const body = content.text.split('\n[IMAGE URLS]')[0]
  const { value, offsets } = normalizedWithIndex(body)
  const hit = value.indexOf(needle)
  if (hit < 0) return noMatch(site)
  const index = offsets[hit] ?? 0

  const link = content.linkUrls.find(url => productLinkPattern.test(url)) ?? null
  if (!link) return null

  const price = nearbyPrice(body, index)
  const parsed: Record<string, unknown> = {
    found: true,
    confidence: 0.9,
    name: nearbyText(body, index),
    priceMin: price,
    priceMax: price,
    priceCurrency: 'JPY',
    priceText: price !== null ? `¥${price}` : null,
    // The first image is often a shop logo; prefer none over a wrong cover.
    coverUrl: null,
    link,
    storeName: SMART_SEARCH_SITE_LABELS[site]
  }
  const normalized = normalizeSearchExtraction(parsed, content, { searchUrl, productLinkPattern })
  return normalized && normalized.link ? normalized : null
}
