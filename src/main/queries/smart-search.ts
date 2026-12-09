import type { LegacySmartSearchSite, QueryResult, SmartSearchSite, SmartSearchSettings } from '../../shared/types'
import {
  HIGH_CONFIDENCE_THRESHOLD,
  isHighConfidence,
  isSmartSearchApiConfigured,
  isSmartSearchSitesConfigured,
  SMART_SEARCH_SITE_KINDS
} from '../../shared/smart-search'
import { isJanCode } from '../../shared/catalog'
import { emptyCDDetails, fillMissingDetails, hasAllDetailFields } from '../../shared/details'
import { errorMessage } from '../../shared/utils'
import { getSetting } from '../settings'
import { logger } from '../logger'
import { LLMClient } from '../llm/client'
import { tryExtractSiteDetails } from '../llm/detail'
import { aggregateSmartSearchResults, type SmartSiteCandidate } from '../llm/smart-search'
import { toSiteCandidate, type LlmSearchExtraction } from '../llm/search-result'
import { createCatalogHintBus, type CatalogHintBus } from './catalog-hints'
import { runSiteResolver } from './smart-search-resolver'
import { DIRECT_PRODUCT_CONFIGS, type DeterministicSmartSearchSite } from './smart-search-sources'
import { resolveDirectProduct } from './resolvers/direct-product'
import { createAbortError, throwIfAborted, withTimeout } from '../browser/abort'
import { runPlatformQuery } from './runner'
import { invalidateQueryResult } from './cache'
import { notFound } from './types'
import { runLlmSiteSearch } from './llm-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from './llm-search-sources'
/**
 * Whole-channel deadline: every site starts at once and the channel returns
 * with whatever high-confidence cards have arrived. Sites still running are
 * cancelled through a derived AbortSignal, so a slow browser/WAF page can never
 * hold the batch (and the next catalog number) hostage.
 */
export const SMART_SEARCH_DEADLINE_MS = 20000
/** Kept as the public "hard ceiling" name used by the timeout tests/consumers. */
export const SMART_SEARCH_HARD_TIMEOUT_MS = SMART_SEARCH_DEADLINE_MS
/** Detail pages need a second fetch + LLM call; skip them without slack. */
const DETAIL_MIN_BUDGET_MS = 700
/** Card data is published first; enrichment never blocks the channel. */
const DETAIL_TIMEOUT_MS = 600

/** Cache namespace = the selected-site signature, in canonical order. */
export function smartSearchCacheContext(sites: readonly SmartSearchSite[]): string {
  return sites.join('+')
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
  const cacheContext = smartSearchCacheContext(sites)
  let partial = false

  const result = await runPlatformQuery(catalogNumber, signal, {
    platform: 'smartSearch',
    tag: 'queries.smartSearch',
    cacheContext,
    run: runSignal => runSmartSearchChain(
      catalogNumber,
      sites,
      client,
      runSignal,
      value => { partial = value }
    )
  })

  // A partial answer is still shown immediately, but must not be reused later.
  if (partial) invalidateQueryResult('smartSearch', catalogNumber, cacheContext)
  return result
}

/**
 * One web site's chain: dispatch by source kind → confidence gate → optional
 * detail fill. `onCandidate` publishes the card as soon as it is validated, so
 * a slow detail page can never hide an otherwise usable result from the
 * deadline aggregator.
 */
async function runSiteChain(
  catalogNumber: string,
  site: SmartSearchSite,
  client: LLMClient,
  signal: AbortSignal,
  deadlineAt: number,
  onCandidate: (candidate: SmartSiteCandidate) => void,
  hintBus: CatalogHintBus
): Promise<void> {
  const kind = SMART_SEARCH_SITE_KINDS[site]
  let extraction: LlmSearchExtraction | null = null
  let fromFastPath = false

  // CDJapan's search index omits out-of-print discs while their /product/ page
  // still exists. Try the plain-HTTP page first; a verified 404 falls back to
  // the Chrome-rendered search page, and a JAN never enters the search index.
  if (kind === 'hybrid') {
    try {
      const fast = await withTimeout(
        fastSignal => resolveDirectProduct({
          config: DIRECT_PRODUCT_CONFIGS.cdjapan,
          site,
          catalogNumber,
          signal: fastSignal,
          deadlineAt,
          hintBus
        }),
        Math.min(DIRECT_PRODUCT_CONFIGS.cdjapan.timeoutMs, Math.max(1, deadlineAt - Date.now())),
        'cdjapan direct fast path timed out',
        signal
      )
      if (fast.found && isHighConfidence(fast.confidence)) {
        extraction = fast
        fromFastPath = true
      } else if (isJanCode(catalogNumber)) {
        return
      }
    } catch (err) {
      logger.debug('queries.smartSearch', 'direct fast path failed', {
        catalogNumber, site, error: errorMessage(err)
      })
    }
  }

  if (!extraction) {
    extraction = kind === 'html' || kind === 'hybrid'
      ? await runLlmSiteSearch(catalogNumber, signal, LLM_SEARCH_SOURCE_CONFIGS[site as LegacySmartSearchSite], client)
      : await runSiteResolver({
        site: site as DeterministicSmartSearchSite,
        catalogNumber, signal, deadlineAt, hintBus
      })
  }
  throwIfAborted(signal)
  if (!extraction.found || !isHighConfidence(extraction.confidence)) {
    logger.debug('queries.smartSearch', 'site candidate discarded', {
      catalogNumber,
      site,
      found: extraction.found,
      confidence: extraction.confidence,
      threshold: HIGH_CONFIDENCE_THRESHOLD
    })
    return
  }

  const candidate = await toSiteCandidate(extraction, site)
  if (!candidate) return
  // Publish the verified card immediately; detail enrichment is a bonus.
  onCandidate(candidate)

  // Deterministic sources already parsed their spec/bibliographic fields;
  // never point the Chrome pool or LLM at an external search-result link.
  if (kind !== 'html' && !(kind === 'hybrid' && !fromFastPath)) return

  const known = emptyCDDetails()
  fillMissingDetails(known, candidate.details)
  const budget = deadlineAt - Date.now()
  const details = candidate.link && !hasAllDetailFields(known) && budget >= DETAIL_MIN_BUDGET_MS
    ? await withTimeout(
      detailSignal => tryExtractSiteDetails({
        site,
        catalogNumber,
        link: candidate.link!,
        knownDetails: known,
        client,
        signal: detailSignal
      }),
      Math.min(DETAIL_TIMEOUT_MS, budget),
      'site detail timed out',
      signal
    ).catch(() => known)
    : known
  if (details !== known) onCandidate({ ...candidate, details })
}

/**
 * Start every site chain at once, collect outcomes in input order, and stop at
 * the deadline. Unlike Promise.allSettled the channel does not wait for the
 * slowest site: `finish` resolves as soon as all sites settle, otherwise the
 * deadline wins and the derived signal cancels the rest.
 */
async function runSmartSearchChain(
  catalogNumber: string,
  sites: SmartSearchSite[],
  client: LLMClient,
  signal: AbortSignal | undefined,
  onPartial: (partial: boolean) => void
): Promise<QueryResult> {
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  signal?.addEventListener('abort', forwardAbort, { once: true })
  const chainSignal = controller.signal
  const deadlineAt = Date.now() + SMART_SEARCH_DEADLINE_MS
  // Yahoo snippets may map a 13-digit JAN back to a 品番 for A1, inside this
  // channel invocation only: no cache, settings or persistent state involved.
  const hintBus = createCatalogHintBus({ expectsPublisher: sites.includes('yahooJina') })

  const outcomes: Array<SmartSiteCandidate | null | undefined> = new Array(sites.length)
  const failures: string[] = []
  let pending = sites.length
  let completedOk = 0
  let finish!: () => void
  const allDone = new Promise<void>(resolve => { finish = resolve })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(resolve, SMART_SEARCH_DEADLINE_MS)
  })
  let onExternalAbort: (() => void) | undefined
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (signal?.aborted) { reject(createAbortError()); return }
    onExternalAbort = () => reject(createAbortError())
    signal?.addEventListener('abort', onExternalAbort, { once: true })
  })

  for (let index = 0; index < sites.length; index++) {
    const site = sites[index]
    // Never reject: a late site failure must not become an unhandled rejection
    // after the channel has already returned.
    void runSiteChain(
      catalogNumber, site, client, chainSignal, deadlineAt,
      candidate => { outcomes[index] = candidate },
      hintBus
    )
      .then(() => { completedOk++ }, err => {
        const message = errorMessage(err)
        failures.push(`${site}: ${message}`)
        logger.warn('queries.smartSearch', 'site search failed', { catalogNumber, site, error: message })
      })
      .finally(() => {
        pending--
        if (pending === 0) finish()
      })
  }

  try {
    // Whichever finishes first: all sites, the hard deadline, or an external cancellation.
    await Promise.race([
      allDone,
      deadline,
      cancelled
    ])
    // An external cancellation wins over a completed deadline.
    throwIfAborted(signal)
  } finally {
    if (timer) clearTimeout(timer)
    if (onExternalAbort) signal?.removeEventListener('abort', onExternalAbort)
    signal?.removeEventListener('abort', forwardAbort)
    controller.abort()
  }

  const timedOut = pending > 0
  onPartial(timedOut)
  const candidates = outcomes.filter((value): value is SmartSiteCandidate => !!value)
  if (timedOut) {
    logger.debug('queries.smartSearch', 'channel stopped with pending sites', {
      catalogNumber,
      completedSites: sites.length - pending,
      pendingSites: pending,
      candidateCount: candidates.length
    })
  }

  if (candidates.length === 0) {
    // At least one site actually checked the catalog: a verified no-match (and
    // a partial answer is never cached). A slow browser site's short LLM
    // timeout must not turn this into an error.
    if (completedOk > 0 && timedOut) return notFound('smartSearch')
    // Nothing finished at all: a deadline hit, not a verified no-match. A
    // late site failure message would only obscure that fact.
    if (timedOut && completedOk === 0) throw new Error('Smart search timed out')
    if (failures.length > 0) {
      throw new Error(`Smart search sites failed: ${failures.join('; ')}`)
    }
    return notFound('smartSearch')
  }

  logger.debug('queries.smartSearch', 'channel complete', {
    catalogNumber,
    sites,
    candidateCount: candidates.length,
    failedSites: failures.length,
    timedOut
  })
  return aggregateSmartSearchResults(candidates)
}
