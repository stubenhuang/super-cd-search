import { errorMessage } from '../../shared/utils'
import type { SmartSearchSite } from '../../shared/types'
import { logger } from '../logger'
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

/**
 * Shared entry point for the three deterministic plain-HTTP source kinds.
 * The channel's AbortSignal is the only deadline: no per-site timer here.
 */
export async function runSiteResolver(options: SiteResolverOptions): Promise<LlmSearchExtraction> {
  const config = SMART_SEARCH_SOURCE_CONFIGS[options.site]
  const startedAt = Date.now()
  const site: SmartSearchSite = options.site

  try {
    switch (config.kind) {
      case 'direct':
        return await resolveDirectProduct({
          config, site, catalogNumber: options.catalogNumber,
          signal: options.signal, deadlineAt: options.deadlineAt, hintBus: options.hintBus
        })
      case 'reader':
        return await resolveReaderMarkdown({
          config, catalogNumber: options.catalogNumber,
          signal: options.signal, hintBus: options.hintBus
        })
      case 'xml':
        return await resolveNdlOpenSearch({
          config, catalogNumber: options.catalogNumber,
          signal: options.signal
        })
    }
  } catch (err: unknown) {
    // Never log page bodies or credentials; logger redacts the rest.
    logger.warn(config.tag, 'deterministic site search failed', {
      catalogNumber: options.catalogNumber,
      kind: config.kind,
      error: errorMessage(err),
      durationMs: Date.now() - startedAt
    })
    throw err
  }
}
