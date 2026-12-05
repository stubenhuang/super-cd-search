import type { LLMSettings } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { throwIfAborted } from '../browser/abort'
import { logger } from '../logger'
import { runYuanbaoAgent } from './agent'
import { searchWsa, type WsaHit } from './client'
import { WSA_MIN_CONFIDENCE, type WsaExtraction } from './extract'

/** One domain (or the full-web fallback): distinguish "no high-confidence hit" from "stop the loop". */
export type WsaSiteProbeResult =
  | { status: 'found'; site?: string; hits: WsaHit[]; extraction: WsaExtraction; pageCount: number }
  | { status: 'empty'; site?: string; pageCount: number; items: number }
  | { status: 'abort-error'; site?: string; error: Error }

export interface WsaProbeMatch {
  site?: string
  /** Probe agent's seed hits; a probe run never refines, so these are the seed. */
  hits: WsaHit[]
  /** found === true and every item passed WSA_MIN_CONFIDENCE. */
  extraction: WsaExtraction
  attempts: number
}

export type WsaProbeOutcome =
  | { status: 'found'; match: WsaProbeMatch }
  | { status: 'empty'; attempts: number }

export interface WsaProbeOptions {
  catalogNumber: string
  /** SearchPro query text; in the phase-one flow this is the catalog number verbatim. */
  keyword: string
  /** parseWsaSites() output: ordered, deduplicated single hostnames; empty means full web. */
  sites: readonly string[]
  apiKey: string
  llm: LLMSettings
  signal?: AbortSignal
}

async function probeOneSite(opts: WsaProbeOptions, site: string | undefined): Promise<WsaSiteProbeResult> {
  try {
    throwIfAborted(opts.signal)
    const hits = await searchWsa(opts.keyword, opts.apiKey, site, opts.signal)
    if (hits.length === 0) return { status: 'empty', site, pageCount: 0, items: 0 }
    throwIfAborted(opts.signal)
    const { extraction, hits: agentHits } = await runYuanbaoAgent(
      opts.catalogNumber, opts.keyword, hits, opts.llm, opts.apiKey, site, opts.signal,
      { allowRefinements: false }
    )
    const qualified = extraction.found && extraction.items.length > 0 &&
      extraction.items.every(item => item.confidence >= WSA_MIN_CONFIDENCE)
    return qualified
      ? { status: 'found', site, hits: agentHits, extraction, pageCount: hits.length }
      : { status: 'empty', site, pageCount: hits.length, items: extraction.items.length }
  } catch (err) {
    // Cancellation wins over any error wrapping.
    throwIfAborted(opts.signal)
    logger.warn('wsa.probe', 'site attempt error', { site: site ?? null, error: errorMessage(err) })
    return {
      status: 'abort-error',
      site,
      error: err instanceof Error ? err : new Error(errorMessage(err))
    }
  }
}

/**
 * Walk the configured hostnames in order. Each attempt costs exactly one
 * SearchPro call plus (when there is evidence) one probe agent judgement with
 * search_web disabled; the first high-confidence domain stops the loop.
 */
export async function probeWsaSites(opts: WsaProbeOptions): Promise<WsaProbeOutcome> {
  const candidates: ReadonlyArray<string | undefined> = opts.sites.length > 0 ? opts.sites : [undefined]
  let attempt = 0
  for (const site of candidates) {
    throwIfAborted(opts.signal)
    attempt++
    logger.debug('wsa.probe', 'site attempt start', {
      catalogNumber: opts.catalogNumber,
      site: site ?? null,
      attempt,
      total: candidates.length
    })
    const outcome = await probeOneSite(opts, site)
    logger.debug('wsa.probe', 'site attempt complete', {
      catalogNumber: opts.catalogNumber,
      site: site ?? null,
      attempt,
      total: candidates.length,
      status: outcome.status,
      pageCount: outcome.status === 'abort-error' ? 0 : outcome.pageCount,
      items: outcome.status === 'found' ? outcome.extraction.items.length
        : outcome.status === 'empty' ? outcome.items : 0
    })
    if (outcome.status === 'abort-error') {
      logger.debug('wsa.probe', 'classified error stops the site loop', {
        site: site ?? null, attempt, total: candidates.length
      })
      throw outcome.error
    }
    if (outcome.status === 'found') {
      logger.debug('wsa.probe', 'high-confidence hit, stopping site loop', {
        site: site ?? null, attempt, total: candidates.length
      })
      return {
        status: 'found',
        match: { site, hits: outcome.hits, extraction: outcome.extraction, attempts: attempt }
      }
    }
    logger.debug('wsa.probe', 'empty site, continuing', {
      site: site ?? null, attempt, total: candidates.length
    })
  }
  logger.debug('wsa.probe', 'all sites exhausted', { catalogNumber: opts.catalogNumber, attempts: attempt })
  return { status: 'empty', attempts: attempt }
}
