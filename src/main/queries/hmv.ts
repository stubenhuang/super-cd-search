import { runPlatformQuery } from './runner'
import { runLlmSearchQuery } from './llm-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from './llm-search-sources'
import type { QueryResult } from './types'

/**
 * hmv search: the page HTML is cleaned and handed to the LLM extractor;
 * no site-specific CSS selectors are used. Caching, aborts and error wrapping
 * stay in runPlatformQuery.
 */
export function queryHmv(catalogNumber: string, signal?: AbortSignal): Promise<QueryResult> {
  const config = LLM_SEARCH_SOURCE_CONFIGS.hmv
  return runPlatformQuery(catalogNumber, signal, {
    platform: config.platform,
    tag: config.tag,
    cacheContext: config.cacheContext,
    run: (runSignal) => runLlmSearchQuery(catalogNumber, runSignal, config)
  })
}
