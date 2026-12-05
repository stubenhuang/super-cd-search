import type { LLMSettings, QueryResult } from '../../shared/types'
import { isLlmConfigured } from '../../shared/llm'
import { errorMessage } from '../../shared/utils'
import { getSetting } from '../settings'
import { LLMClient } from '../llm/client'
import { buildSearchResultPrompt } from '../llm/prompt'
import {
  normalizeSearchExtraction,
  parseSearchResultResponse,
  toQueryResult
} from '../llm/search-result'
import { prepareSearchHtml, isBlockedPage } from '../parser/search-html'
import { fetchPageHtml } from '../browser/fetch-html'
import { abortableDelay, throwIfAborted, withTimeout } from '../browser/abort'
import { logger } from '../logger'
import type { LlmSearchSourceConfig } from './llm-search-sources'

/** Whole-chain ceiling: navigation (30s) + settle (6s) + LLM request (60s). */
const HARD_TIMEOUT_MS = 90000
/** A page shorter than this is a skeleton/error page, not a search result. */
const MIN_HTML_CHARS = 1200

/**
 * Shared pipeline for the five LLM-backed Japanese search sources:
 * render the search page → clean its HTML → ask the LLM for structured fields →
 * whitelist/validate → convert prices and attach the evidence row.
 *
 * Failures throw so runPlatformQuery turns them into an uncached `error`;
 * only an explicit `found:false` becomes a cacheable `not_found`.
 */
export async function runLlmSearchQuery(
  catalogNumber: string,
  signal: AbortSignal | undefined,
  config: LlmSearchSourceConfig
): Promise<QueryResult> {
  throwIfAborted(signal)
  const llm = getSetting('llm') as LLMSettings | undefined
  if (!llm || !isLlmConfigured(llm)) {
    throw new Error('LLM is not configured for search sources')
  }
  const client = new LLMClient(llm)
  const searchUrl = config.searchUrl(catalogNumber)
  const startedAt = Date.now()

  return withTimeout(async (runSignal) => {
    // A WAF/rate-limit page is not data: retry once, then fail as an uncached
    // error instead of letting the LLM report a bogus `found:false` (cached 1d).
    let html = ''
    let pageUrl = searchUrl
    for (let attempt = 0; attempt < 2; attempt++) {
      const fetched = await fetchPageHtml({
        url: searchUrl,
        headers: config.headers,
        signal: runSignal,
        wait: config.wait
      })
      html = fetched.html
      pageUrl = fetched.pageUrl
      if (html.length < MIN_HTML_CHARS) {
        throw new Error(`${config.platform} search page returned no content`)
      }
      if (!isBlockedPage(html)) break
      logger.warn(config.tag, 'search page blocked', {
        catalogNumber, attempt: attempt + 1, htmlChars: html.length
      })
      if (attempt === 0) await abortableDelay(1000, runSignal)
      else throw new Error(`${config.platform} search page is blocked by the retailer`)
    }

    const content = prepareSearchHtml(html, pageUrl, {
      productLinkPattern: config.productLinkPattern
    })
    const prompt = buildSearchResultPrompt(config.platform, catalogNumber, content)
    logger.debug(config.tag, 'LLM search prompt ready', {
      catalogNumber,
      htmlChars: html.length,
      textChars: content.text.length,
      imageUrls: content.imageUrls.length,
      linkUrls: content.linkUrls.length
    })

    const response = await client.chat([{ role: 'user', content: prompt }], { signal: runSignal })
    const parsed = parseSearchResultResponse(response.content)
    if (parsed === null) {
      throw new Error(`${config.platform} LLM returned invalid JSON`)
    }
    const extraction = normalizeSearchExtraction(parsed, content, {
      searchUrl,
      productLinkPattern: config.productLinkPattern
    })
    if (!extraction) {
      throw new Error(`${config.platform} LLM returned an unusable result`)
    }

    logger.debug(config.tag, 'LLM search extraction done', {
      catalogNumber,
      found: extraction.found,
      hasName: !!extraction.name,
      hasLink: !!extraction.link,
      durationMs: Date.now() - startedAt
    })
    return toQueryResult(extraction, config.platform)
  }, HARD_TIMEOUT_MS, 'LLM search timed out', signal)
    .catch((err: unknown) => {
      // Never log the page HTML or the API key; logger redacts the rest.
      logger.warn(config.tag, 'LLM search failed', {
        catalogNumber,
        error: errorMessage(err),
        durationMs: Date.now() - startedAt
      })
      throw err
    })
}
