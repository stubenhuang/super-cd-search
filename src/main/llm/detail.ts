import type { CDDetails, SmartSearchSite } from '../../shared/types'
import { DETAIL_KEYS, emptyCDDetails, fillMissingDetails, missingDetailKeys } from '../../shared/details'
import { JA_ACCEPT_LANGUAGE } from '../browser/headers'
import { fetchPageHtml } from '../browser/fetch-html'
import { compressHtml } from '../parser/readability'
import { getCachedProductData, cacheProductData } from '../queries/cache'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import { buildDetailFillPrompt } from './prompt'
import type { LLMClient } from './client'

/** Extract a JSON object even when the model wraps it in prose or fences. */
export function parseDetailFillResponse(content: string): CDDetails | null {
  try {
    let jsonText = content.trim()
    const fenced = jsonText.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (fenced) jsonText = fenced[1].trim()

    const start = jsonText.indexOf('{')
    const end = jsonText.lastIndexOf('}')
    if (start >= 0 && end > start) jsonText = jsonText.slice(start, end + 1)

    const parsed = JSON.parse(jsonText) as { details?: Record<string, unknown> } & Record<string, unknown>
    if (typeof parsed !== 'object' || parsed === null) return null

    // Accept either {"details": {...}} or a bare detail object.
    const source = (parsed.details && typeof parsed.details === 'object' ? parsed.details : parsed) as Record<string, unknown>
    const details = emptyCDDetails()
    for (const key of DETAIL_KEYS) {
      const value = source[key]
      if (typeof value === 'string' && value.trim()) details[key] = value.trim().slice(0, 300)
    }
    return details
  } catch {
    return null
  }
}

export interface ExtractSiteDetailsOptions {
  site: SmartSearchSite
  catalogNumber: string
  link: string
  knownDetails: CDDetails
  client: LLMClient
  signal?: AbortSignal
  /** Use the shared Playwright browser/cookies for cookie-bound/SPA sites. */
  detailFetch?: 'jpMarket'
}

/**
 * Fetch one high-confidence product detail page and ask the LLM only for the
 * detail fields still missing. Returns the merged details; a failure throws so
 * the caller can keep the other site's result (a detail is never required for
 * the channel to be `found`).
 */
export async function extractSiteDetails(options: ExtractSiteDetailsOptions): Promise<CDDetails> {
  const { site, catalogNumber, link, knownDetails, client, signal } = options
  const merged = { ...knownDetails }
  const missing = missingDetailKeys(merged)
  if (missing.length === 0) return merged

  // The same product URL can be selected by several catalogs in one batch;
  // reusing its extracted details avoids another page fetch + LLM call.
  const cached = getCachedProductData<CDDetails>(site, link)
  if (cached) {
    fillMissingDetails(merged, cached)
    logger.debug('llm.detail', 'product detail cache hit', { site, catalogNumber })
    return merged
  }

  const html = options.detailFetch === 'jpMarket'
    ? await (await import('../jp-market/detail')).fetchJpMarketDetailHtml({ site, link, signal })
    : (await fetchPageHtml({ url: link, headers: { ...JA_ACCEPT_LANGUAGE }, signal, poolKey: site })).html
  const content = compressHtml(html, link)
  const prompt = buildDetailFillPrompt(site, catalogNumber, content, missing, merged)
  const response = await client.chat([{ role: 'user', content: prompt }], { signal })
  const parsed = parseDetailFillResponse(response.content)
  logger.debug('llm.detail', 'detail response parsed', {
    site,
    catalogNumber,
    parsedFieldCount: Object.values(parsed ?? {}).filter(Boolean).length
  })
  fillMissingDetails(merged, parsed)

  if (!parsed) {
    throw new Error(`${site} LLM returned invalid detail JSON`)
  }
  cacheProductData(site, link, parsed)
  return merged
}

/** Log-and-ignore wrapper for a detail fetch that must not fail the channel. */
export async function tryExtractSiteDetails(options: ExtractSiteDetailsOptions): Promise<CDDetails> {
  try {
    return await extractSiteDetails(options)
  } catch (err) {
    logger.warn('llm.detail', 'detail extraction failed', {
      site: options.site,
      catalogNumber: options.catalogNumber,
      error: errorMessage(err)
    })
    return options.knownDetails
  }
}
