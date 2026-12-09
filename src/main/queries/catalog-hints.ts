import { abortableDelay } from '../browser/abort'
import { comparableCatalogNumber, isDirectableCatalog, isJanCode } from '../../shared/catalog'
import { CATALOG_FIELD_KEYS } from '../parser/reader-hosts'
import type { ReaderMarkdownResult } from '../parser/reader-markdown'
import { HINT_MIN_CONFIDENCE } from './smart-search-sources'

/** A 品番 found in a Yahoo snippet for a 13-digit JAN input. */
export interface CatalogHint {
  /** Keep the original hyphenation: `/product/` only resolves with that form. */
  catalogNumber: string
  jan: string
  source: 'yahooJina'
  domain: string
  confidence: number
}

export interface CatalogHintBus {
  publish(hint: CatalogHint): void
  hints(): readonly CatalogHint[]
  expectsPublisher: boolean
  /** First hint, or null on timeout. A parent abort propagates as AbortError. */
  waitForHint(signal: AbortSignal, maxWaitMs: number): Promise<CatalogHint | null>
}

/** In-memory only: one channel invocation, never cached or persisted. */
export function createCatalogHintBus(options: { expectsPublisher: boolean }): CatalogHintBus {
  const hints: CatalogHint[] = []
  return {
    expectsPublisher: options.expectsPublisher,
    publish(hint) {
      if (!hints.some(existing => comparableCatalogNumber(existing.catalogNumber) === comparableCatalogNumber(hint.catalogNumber))) {
        hints.push(hint)
      }
    },
    hints: () => hints,
    async waitForHint(signal, maxWaitMs) {
      if (hints.length > 0) return hints[0]
      if (!options.expectsPublisher || maxWaitMs <= 0) return null
      const end = Date.now() + maxWaitMs
      while (Date.now() < end) {
        await abortableDelay(Math.min(100, Math.max(1, end - Date.now())), signal)
        if (hints.length > 0) return hints[0]
      }
      return null
    }
  }
}

/**
 * JAN -> 品番 mapping is second-hand data, so require: a whitelisted host,
 * the JAN itself in the same block, a catalog-label field plus at least one
 * other CD field, and a token that is not the JAN/query verbatim.
 */
export function hintsFromReaderBlocks(
  result: ReaderMarkdownResult,
  catalogNumber: string
): CatalogHint[] {
  if (!isJanCode(catalogNumber)) return []
  const scored = new Map<string, CatalogHint>()
  const domainsByToken = new Map<string, Set<string>>()
  const queryComparable = comparableCatalogNumber(catalogNumber)

  for (const block of result.blocks) {
    if (!block.host || !block.matchedCatalog || !block.suggestedCatalog) continue
    const token = block.suggestedCatalog
    if (!isDirectableCatalog(token)) continue
    const comparable = comparableCatalogNumber(token)
    if (!comparable || comparable === queryComparable) continue
    const catalogField = CATALOG_FIELD_KEYS.some(key => block.fieldHits.includes(key))
    if (!catalogField || block.fieldHits.length < 2) continue

    const domains = domainsByToken.get(comparable) ?? new Set<string>()
    domains.add(block.host)
    domainsByToken.set(comparable, domains)
    const confidence = Math.min(0.95,
      0.75 + 0.05 * Math.min(block.fieldHits.length, 4) + 0.02 * (domains.size - 1))
    const existing = scored.get(comparable)
    if (!existing || confidence > existing.confidence) {
      scored.set(comparable, {
        catalogNumber: token,
        jan: catalogNumber,
        source: 'yahooJina',
        domain: block.host,
        confidence
      })
    }
  }

  return [...scored.values()]
    .filter(hint => hint.confidence >= HINT_MIN_CONFIDENCE)
    .sort((a, b) => b.confidence - a.confidence)
}
