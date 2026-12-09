import { catalogEquivalent, isDirectableCatalog, isJanCode } from '../../../shared/catalog'
import { SMART_SEARCH_SITE_LABELS } from '../../../shared/smart-search'
import type { SmartSearchSite } from '../../../shared/types'
import { logger } from '../../logger'
import { isBlockedText } from '../../parser/search-html'
import { fetchHttpText } from '../../network/http-text'
import { parseDirectProductHtml, type DirectProductRecord } from '../../parser/product-meta'
import { contentForCard, emptyExtraction, normalizeDeterministicExtraction } from '../../llm/deterministic-result'
import type { LlmSearchExtraction } from '../../llm/search-result'
import type { CatalogHint, CatalogHintBus } from '../catalog-hints'
import {
  HINT_MIN_CONFIDENCE, HINT_WAIT_MAX_MS, MAX_HINT_ATTEMPTS,
  throttleOptions, type DirectProductConfig
} from '../smart-search-sources'

export interface DirectLookup {
  record: DirectProductRecord
  catalogNumber: string
}

/** One verified product page: 200 + whitelisted URL + catalog number on the page. */
export async function fetchDirectProduct(
  config: DirectProductConfig,
  catalogNumber: string,
  signal: AbortSignal
): Promise<DirectLookup | null> {
  if (!isDirectableCatalog(catalogNumber)) return null
  const url = config.productUrl(catalogNumber)
  const response = await fetchHttpText(url, { signal, throttle: throttleOptions(config) })
  if (response.status === 404) return null
  if (response.status >= 400 || isBlockedText(response.text)) {
    throw new Error(`${config.site} product page returned ${response.status}`)
  }
  if (!config.productLinkPattern.test(response.finalUrl)) return null
  const record = parseDirectProductHtml(response.text, response.finalUrl)
  if (!catalogEquivalent(record.catalogNumber, catalogNumber)) return null
  return { record, catalogNumber }
}

function baseConfidence(record: DirectProductRecord): number {
  const extras = [record.jan, record.released, record.priceYen].filter(Boolean).length
  return extras >= 2 ? 0.95 : 0.92
}

function extractionForDirect(
  config: DirectProductConfig,
  site: SmartSearchSite,
  lookup: DirectLookup,
  confidence: number,
  hint?: CatalogHint
): LlmSearchExtraction | null {
  const { record, catalogNumber } = lookup
  const link = record.link
  const imageUrls = record.coverUrl ? [record.coverUrl] : []
  const linkUrls = link ? [link] : []
  const payload: Record<string, unknown> = {
    found: true,
    confidence,
    name: record.title,
    artist: record.artist,
    priceMin: record.priceYen,
    priceMax: record.priceYen,
    priceCurrency: 'JPY',
    priceText: record.priceText,
    coverUrl: record.coverUrl,
    link,
    released: record.released,
    format: record.format,
    label: record.label,
    storeName: SMART_SEARCH_SITE_LABELS[site],
    details: {
      label: record.label,
      format: record.format,
      released: record.released,
      country: null,
      genre: null
    }
  }
  // `searchUrl` is only used to reject a link pointing back at a search page;
  // the base URL keeps its pathname different from any /product/ link.
  const extraction = normalizeDeterministicExtraction(
    payload,
    contentForCard(config.productUrl(catalogNumber), { text: record.description ?? '', imageUrls, linkUrls }),
    { searchUrl: config.baseUrl, productLinkPattern: config.productLinkPattern }
  )
  if (hint) {
    logger.debug(config.tag, 'JAN mapped to product page', {
      jan: hint.jan,
      catalogNumber,
      hintDomain: hint.domain
    })
  }
  return extraction
}

export interface DirectResolverOptions {
  config: DirectProductConfig
  /** Evidence label: `cdjapan` for the hybrid fast path, `neowing` for the site. */
  site: SmartSearchSite
  catalogNumber: string
  signal: AbortSignal
  deadlineAt: number
  hintBus: CatalogHintBus
}

/**
 * Try the original catalog first; for a 13-digit JAN with a Yahoo snippet
 * publisher selected, feed at most two 品番 hints back into A1.
 */
export async function resolveDirectProduct(options: DirectResolverOptions): Promise<LlmSearchExtraction> {
  const { config, site, catalogNumber, signal, deadlineAt, hintBus } = options
  const direct = await fetchDirectProduct(config, catalogNumber, signal)
  if (direct) return extractionForDirect(config, site, direct, baseConfidence(direct.record)) ?? emptyExtraction(site)
  // Hints are only produced for a 13-digit JAN: waiting on an ordinary catalog
  // number would needlessly delay cdjapan's browser fallback after a 404.
  if (!isJanCode(catalogNumber) || !hintBus.expectsPublisher) return emptyExtraction(site)

  const waitMs = Math.min(HINT_WAIT_MAX_MS, Math.max(0, deadlineAt - Date.now() - 1000))
  if (!await hintBus.waitForHint(signal, waitMs)) return emptyExtraction(site)
  for (const hint of hintBus.hints().slice(0, MAX_HINT_ATTEMPTS)) {
    if (hint.confidence < HINT_MIN_CONFIDENCE) continue
    const mapped = await fetchDirectProduct(config, hint.catalogNumber, signal)
    if (mapped) {
      const confidence = Math.min(0.88, 0.78 + 0.1 * hint.confidence)
      return extractionForDirect(config, site, mapped, confidence, hint) ?? emptyExtraction(site)
    }
  }
  return emptyExtraction(site)
}
