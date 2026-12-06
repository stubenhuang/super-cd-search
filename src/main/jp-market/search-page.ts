import type { JpMarketSourceId, SmartSearchSite } from '../../shared/types'
import { normalizeCoverUrl } from '../../shared/utils'
import {
  collectUrls, numberedSection, MAX_BODY_CHARS, MAX_IMAGE_URLS, MAX_LINK_URLS,
  type SearchPageContent
} from '../parser/search-html'
import { abortableDelay, throwIfAborted } from '../browser/abort'
import { logger } from '../logger'
import { rankStructuredItems, structuredSiteExtraction } from '../llm/structured-result'
import type { LlmSearchExtraction } from '../llm/search-result'
import { runJpMarketScraper } from './scrape'
import { JP_ITEM_LIMIT, type JpPageResult, type ProductItem } from './types'

/** A fetch failure that the caller may retry once (challenge) or fail uncached. */
export class StructuredSourceError extends Error {
  readonly blocked: boolean
  constructor(message: string, blocked = false) {
    super(message)
    this.name = 'StructuredSourceError'
    this.blocked = blocked
  }
}

export interface StructuredContentOptions {
  result: JpPageResult
  pageUrl: string
  catalogNumber: string
  productLinkPattern: RegExp
}

/** Untrusted site text is single-line, short and cannot forge prompt sections. */
function cardText(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

function field(label: string, value: string | number | null | undefined): string {
  const text = cardText(value)
  return text === '' ? '' : ` | ${label}: ${text}`
}

function cardLine(item: ProductItem, index: number, linkIndex: number, imageIndex: number): string {
  const parts = [
    `${index + 1}. ${item.price !== null ? `¥${item.price}` : '价格未知'} | ${cardText(item.title)}`,
    field('condition', item.condition),
    field('seller', item.seller),
    field('status', item.status),
    field('bids', item.bidCount),
    field('buyNow', item.buyNowPrice),
    field('endTime', item.endTime),
    field('category', item.extra.category as string | null),
    field('brand', item.extra.brand as string | null),
    ` | link #${linkIndex + 1}`,
    imageIndex >= 0 ? ` | image #${imageIndex + 1}` : ''
  ]
  return parts.join('')
}

/**
 * Pure: turn normalized `ProductItem[]` into the same `SearchPageContent`
 * contract `prepareSearchHtml` produces, so `buildSearchResultPrompt` and
 * `normalizeSearchExtraction`'s numbered-URL whitelist work unchanged.
 * A zero-item page is valid content (the LLM answers `found:false`).
 */
export function structuredSearchPageContent(options: StructuredContentOptions): SearchPageContent {
  const { result, pageUrl, productLinkPattern } = options
  // Matching cards must survive the URL caps; rank them before collecting URLs.
  const ranked = rankStructuredItems(result.items, options.catalogNumber)
  const linkUrls = collectUrls(ranked.map(item => item.url), pageUrl, MAX_LINK_URLS, productLinkPattern)
  // Only render cards whose link survived the whitelist/cap, and only list
  // their covers, so cards, [LINK URLS] and [IMAGE URLS] stay aligned.
  const visibleItems = ranked.filter(item => linkUrls.includes(item.url))
  const coverUrls = visibleItems.map(item => normalizeCoverUrl(pageUrl, item.imageUrl))
  const imageUrls = collectUrls(coverUrls, pageUrl, MAX_IMAGE_URLS)

  const lines: string[] = ['[PRODUCT CARDS]', `Catalog Number: ${cardText(options.catalogNumber)}`]
  let cardIndex = 0
  visibleItems.forEach((item, itemIndex) => {
    const linkIndex = linkUrls.indexOf(item.url)
    const cover = coverUrls[itemIndex] ?? null
    lines.push(cardLine(item, cardIndex++, linkIndex, cover ? imageUrls.indexOf(cover) : -1))
  })
  if (result.totalResults !== null) lines.push(`Total results reported by site: ${result.totalResults}`)

  let text = lines.join('\n')
  if (text.length > MAX_BODY_CHARS) text = text.slice(0, MAX_BODY_CHARS) + '\n...[truncated]'
  text += numberedSection('IMAGE URLS', imageUrls)
  text += numberedSection('LINK URLS', linkUrls)
  return { text, pageUrl, imageUrls, linkUrls, structuredData: [] }
}

/** Failure text with the site's own hint; never includes cookie values. */
export function structuredFailureMessage(result: JpPageResult): string {
  return `${result.source} ${result.error ?? 'search page unavailable'}${result.hint ? ` (${result.hint})` : ''}`
}

export interface StructuredSearchOptions {
  source: JpMarketSourceId
  catalogNumber: string
  productLinkPattern: RegExp
  signal: AbortSignal
}

export interface StructuredSearchResult {
  content: SearchPageContent
  /** Deterministic card match; replaces the LLM call for structured sites. */
  extraction: LlmSearchExtraction
}

async function once(options: StructuredSearchOptions): Promise<StructuredSearchResult> {
  const result = await runJpMarketScraper(options.source, {
    keyword: options.catalogNumber,
    signal: options.signal,
    limit: JP_ITEM_LIMIT
  })
  if (!result.ok) throw new StructuredSourceError(structuredFailureMessage(result), result.blocked === 'cloudflare')
  const content = structuredSearchPageContent({
    result,
    pageUrl: result.url,
    catalogNumber: options.catalogNumber,
    productLinkPattern: options.productLinkPattern
  })
  logger.debug('jp-market.search', 'structured search content ready', {
    source: options.source,
    via: result.via,
    itemCount: result.items.length,
    imageUrls: content.imageUrls.length,
    linkUrls: content.linkUrls.length
  })
  return {
    content,
    extraction: structuredSiteExtraction({
      site: options.source as SmartSearchSite,
      result,
      content,
      catalogNumber: options.catalogNumber,
      searchUrl: result.url,
      productLinkPattern: options.productLinkPattern
    })
  }
}

/** Fetch one structured site's content + extraction, retrying a challenge once. */
export async function loadStructuredSearchResult(options: StructuredSearchOptions): Promise<StructuredSearchResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfAborted(options.signal)
    try {
      return await once(options)
    } catch (err) {
      if (attempt === 0 && err instanceof StructuredSourceError && err.blocked) {
        logger.warn('jp-market.search', 'search page blocked', { source: options.source, attempt: 1 })
        await abortableDelay(300, options.signal)
        continue
      }
      throw err
    }
  }
  throw new StructuredSourceError('structured search exhausted retries', true)
}

/** Legacy wrapper used by verification scripts and tests. */
export async function loadStructuredSearchContent(options: StructuredSearchOptions): Promise<SearchPageContent> {
  return (await loadStructuredSearchResult(options)).content
}
