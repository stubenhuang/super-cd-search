import { SMART_SEARCH_SITE_LABELS } from '../../../shared/smart-search'
import { isBlockedText } from '../../parser/search-html'
import { parseNdlOpenSearch, type NdlRecord } from '../../parser/ndl-xml'
import { fetchHttpText } from '../../network/http-text'
import { contentForCard, emptyExtraction, normalizeDeterministicExtraction } from '../../llm/deterministic-result'
import type { LlmSearchExtraction } from '../../llm/search-result'
import { throttleOptions, type NdlConfig } from '../smart-search-sources'

export interface NdlResolverOptions {
  config: NdlConfig
  catalogNumber: string
  signal: AbortSignal
  deadlineAt: number
}

const SAFE_QUERY_TOKEN = /^[A-Za-z0-9_-]{3,32}$/

function extractionForRecord(config: NdlConfig, record: NdlRecord, searchUrl: string): LlmSearchExtraction | null {
  const link = record.link && config.productLinkPattern.test(record.link) ? record.link : null
  const confidence = record.title && record.creator ? 0.92 : 0.9
  const payload: Record<string, unknown> = {
    found: true,
    confidence,
    name: record.title,
    artist: record.creator,
    // `dcndl:price` is a list price, never a live offer: keep it as text only
    // so it cannot pollute the cross-site min/max price bounds.
    priceCurrency: 'JPY',
    priceText: record.price ? `${record.price} (定価)` : null,
    link,
    released: record.date,
    label: record.publisher,
    storeName: SMART_SEARCH_SITE_LABELS[config.site],
    details: {
      label: record.publisher,
      format: null,
      country: null,
      released: record.date,
      genre: null
    }
  }
  return normalizeDeterministicExtraction(
    payload,
    contentForCard(searchUrl, { text: record.description ?? '', linkUrls: link ? [link] : [] }),
    { searchUrl, productLinkPattern: config.productLinkPattern }
  )
}

/** A2: authoritative bibliographic fallback, ~1 req/s with 429 backoff. */
export async function resolveNdlOpenSearch(options: NdlResolverOptions): Promise<LlmSearchExtraction> {
  const { config, catalogNumber } = options
  const site = config.site
  if (!SAFE_QUERY_TOKEN.test(catalogNumber)) return emptyExtraction(site)

  const searchUrl = config.searchUrl(catalogNumber)
  const response = await fetchHttpText(searchUrl, {
    signal: options.signal,
    throttle: throttleOptions(config),
    headers: { Accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8' }
  })
  if (response.status >= 400 || isBlockedText(response.text)) {
    throw new Error(`${site} opensearch returned ${response.status}`)
  }
  const result = parseNdlOpenSearch(response.text, searchUrl, catalogNumber)
  if (result.blocked) throw new Error(`${site} opensearch is rate limited`)
  if (result.malformed) throw new Error(`${site} opensearch returned an invalid RSS body`)

  const matched = result.items.find(item => !!item.matchedIdentifier)
  if (!matched) return emptyExtraction(site)
  return extractionForRecord(config, matched, searchUrl) ?? emptyExtraction(site)
}
