import { createHash } from 'crypto'
import type { QueryResult, SmartSearchSite, SmartSearchSettings } from '../../shared/types'
import {
  HIGH_CONFIDENCE_THRESHOLD,
  isHighConfidence,
  isSmartSearchApiConfigured,
  isSmartSearchSitesConfigured
} from '../../shared/smart-search'
import { emptyCDDetails, fillMissingDetails, hasAllDetailFields } from '../../shared/details'
import { errorMessage } from '../../shared/utils'
import { normalizeSmartSearchCookies } from '../../shared/smart-search-cookies'
import { readSocksProxyAddress } from '../settings/proxy'
import { getSetting } from '../settings'
import { logger } from '../logger'
import { LLMClient } from '../llm/client'
import { tryExtractSiteDetails } from '../llm/detail'
import { aggregateSmartSearchResults, type SmartSiteCandidate } from '../llm/smart-search'
import { toSiteCandidate } from '../llm/search-result'
import { withTimeout, throwIfAborted } from '../browser/abort'
import { runPlatformQuery } from './runner'
import { notFound } from './types'
import { runLlmSiteSearch } from './llm-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from './llm-search-sources'

/** Whole-channel ceiling: one independent search+detail chain per web site. */
export const SMART_SEARCH_HARD_TIMEOUT_MS = 240000

/**
 * Cache namespace = selected-site signature, plus a hash of the egress/cookie
 * state when a structured site is involved. Changing the proxy or pasting a
 * cf_clearance must invalidate results fetched under the old network identity;
 * hashing keeps credentials out of cache keys and logs.
 */
export function smartSearchCacheContext(sites: readonly SmartSearchSite[]): string {
  const base = sites.join('+')
  if (!sites.some(site => LLM_SEARCH_SOURCE_CONFIGS[site].structuredSource)) return base
  const proxy = readSocksProxyAddress()
  const cookies = normalizeSmartSearchCookies(getSetting('smartSearchCookies'))
  const digest = createHash('sha256')
    .update(`${proxy?.host ?? ''}:${proxy?.port ?? ''}|${JSON.stringify(cookies)}`)
    .digest('hex')
    .slice(0, 10)
  return `${base}|jp:${digest}`
}

/**
 * Run the smart-search channel as ONE platform query so the cache, progress
 * events and result ordering keep their single-QueryResult assumptions.
 */
export async function querySmartSearch(
  catalogNumber: string,
  signal?: AbortSignal
): Promise<QueryResult> {
  throwIfAborted(signal)
  const settings = getSetting('llm')
  if (!isSmartSearchApiConfigured(settings) || !isSmartSearchSitesConfigured(settings)) {
    throw new Error('Smart search is not configured')
  }
  const sites = settings!.sites
  const client = new LLMClient(settings as SmartSearchSettings)

  return runPlatformQuery(catalogNumber, signal, {
    platform: 'smartSearch',
    tag: 'queries.smartSearch',
    cacheContext: smartSearchCacheContext(sites),
    run: runSignal => withTimeout(
      innerSignal => runSmartSearchChain(catalogNumber, sites, client, innerSignal),
      SMART_SEARCH_HARD_TIMEOUT_MS,
      'Smart search timed out',
      runSignal
    )
  })
}

/**
 * One web site's complete chain: search page → confidence gate → product detail
 * page. Each site runs independently and carries only its own card details, so
 * no site ever waits for another or shares accumulated state.
 */
async function runSiteChain(
  catalogNumber: string,
  site: SmartSearchSite,
  client: LLMClient,
  signal: AbortSignal
): Promise<SmartSiteCandidate | null> {
  const config = LLM_SEARCH_SOURCE_CONFIGS[site]
  const extraction = await runLlmSiteSearch(catalogNumber, signal, config, client)
  throwIfAborted(signal)
  if (!extraction.found || !isHighConfidence(extraction.confidence)) {
    logger.debug('queries.smartSearch', 'site candidate discarded', {
      catalogNumber,
      site,
      found: extraction.found,
      confidence: extraction.confidence,
      threshold: HIGH_CONFIDENCE_THRESHOLD
    })
    return null
  }

  const candidate = await toSiteCandidate(extraction, site)
  if (!candidate) return null

  const known = emptyCDDetails()
  fillMissingDetails(known, candidate.details)
  const details = candidate.link && !hasAllDetailFields(known)
    ? await tryExtractSiteDetails({
      site,
      catalogNumber,
      link: candidate.link,
      knownDetails: known,
      client,
      signal,
      detailFetch: config.detailFetch
    })
    : known
  // tryExtractSiteDetails swallows errors (including AbortError), so a cancel
  // must not be mistaken for a completed site chain.
  throwIfAborted(signal)
  return { ...candidate, details }
}

async function runSmartSearchChain(
  catalogNumber: string,
  sites: SmartSearchSite[],
  client: LLMClient,
  signal: AbortSignal
): Promise<QueryResult> {
  const settled = await Promise.allSettled(sites.map(site =>
    runSiteChain(catalogNumber, site, client, signal)
  ))
  throwIfAborted(signal)

  // allSettled preserves input order; collect by index so the aggregator's
  // canonical/confidence ordering never depends on completion order.
  const failures: string[] = []
  const candidates: SmartSiteCandidate[] = []
  for (let index = 0; index < settled.length; index++) {
    const outcome = settled[index]
    const site = sites[index]
    if (!outcome || outcome.status === 'rejected') {
      const message = outcome && 'reason' in outcome ? errorMessage(outcome.reason) : 'Unknown error'
      failures.push(`${site}: ${message}`)
      logger.warn('queries.smartSearch', 'site search failed', { catalogNumber, site, error: message })
      continue
    }
    if (outcome.value) candidates.push(outcome.value)
  }

  if (candidates.length === 0) {
    // A transient site failure must not be cached as `not_found` for a day.
    if (failures.length > 0) {
      throw new Error(`Smart search sites failed: ${failures.join('; ')}`)
    }
    return notFound('smartSearch')
  }

  logger.debug('queries.smartSearch', 'channel complete', {
    catalogNumber,
    sites,
    candidateCount: candidates.length,
    failedSites: failures.length
  })
  return aggregateSmartSearchResults(candidates)
}
