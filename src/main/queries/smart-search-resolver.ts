import { errorMessage } from '../../shared/utils'
import type { SmartSearchSite } from '../../shared/types'
import { logger } from '../logger'
import { withTimeout } from '../browser/abort'
import type { LlmSearchExtraction } from '../llm/search-result'
import type { CatalogHintBus } from './catalog-hints'
import {
  SMART_SEARCH_SOURCE_CONFIGS, type DeterministicSmartSearchSite
} from './smart-search-sources'
import { resolveDirectProduct } from './resolvers/direct-product'
import { resolveReaderMarkdown } from './resolvers/reader-markdown'
import { resolveNdlOpenSearch } from './resolvers/ndl-opensearch'

export interface SiteResolverOptions {
  site: DeterministicSmartSearchSite
  catalogNumber: string
  signal: AbortSignal
  deadlineAt: number
  hintBus: CatalogHintBus
}

/** Shared entry point for the three deterministic plain-HTTP source kinds. */
export async function runSiteResolver(options: SiteResolverOptions): Promise<LlmSearchExtraction> {
  const config = SMART_SEARCH_SOURCE_CONFIGS[options.site]
  const budget = Math.min(config.timeoutMs, Math.max(1, options.deadlineAt - Date.now()))
  const startedAt = Date.now()
  const site: SmartSearchSite = options.site

  return withTimeout(
    runSignal => {
      switch (config.kind) {
        case 'direct':
          return resolveDirectProduct({
            config, site, catalogNumber: options.catalogNumber,
            signal: runSignal, deadlineAt: options.deadlineAt, hintBus: options.hintBus
          })
        case 'reader':
          return resolveReaderMarkdown({
            config, catalogNumber: options.catalogNumber,
            signal: runSignal, deadlineAt: options.deadlineAt, hintBus: options.hintBus
          })
        case 'xml':
          return resolveNdlOpenSearch({
            config, catalogNumber: options.catalogNumber,
            signal: runSignal, deadlineAt: options.deadlineAt
          })
      }
    },
    budget,
    `${options.site} resolver timed out`,
    options.signal
  ).catch((err: unknown) => {
    // Never log page bodies or credentials; logger redacts the rest.
    logger.warn(config.tag, 'deterministic site search failed', {
      catalogNumber: options.catalogNumber,
      kind: config.kind,
      error: errorMessage(err),
      durationMs: Date.now() - startedAt
    })
    throw err
  })
}
