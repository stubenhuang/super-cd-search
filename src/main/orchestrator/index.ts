import { queryDiscogs } from '../queries/discogs'
import { queryEbay } from '../queries/ebay'
import { querySmartSearch } from '../queries/smart-search'
import { queryXianyu } from '../queries/xianyu'
import { queryTaobao } from '../queries/taobao'
import { resolveTaobaoCover } from '../taobao-search/context'
import { notFound, queryError } from '../queries/types'
import { errorMessage, normalizeCatalogNumber } from '../../shared/utils'
import { PLATFORMS, IMAGE_PLATFORMS, DEFAULT_SEARCH_PLATFORMS } from '../../shared/platforms'
import { filterAllowedPlatforms, type GateSettings } from '../../shared/search-sources'
import { QueryEvents } from '../../shared/events'
import { MAX_SEARCH_INPUT_CATALOGS } from '../../shared/search'
import { logger } from '../logger'
import { downloadImage } from '../image'
import { broadcastToWindows } from '../window-broadcast'
import { loadArchivedFoundResults } from '../feishu/archived'
import { getSetting } from '../settings'
import { beginTaobaoBatch, drainTaobaoQueue } from '../taobao-search/queue'
import { onTaobaoBatchEnd, onTaobaoBatchStart } from '../taobao-search/risk'
import { isPrivateNetworkUrl, isSafeExternalUrl } from '../security/urls'
import type { QueryResult, BatchQueryProgress, BatchQueryResult, Platform } from '../../shared/types'

const MAX_CONCURRENT_CATALOGS = 3

/** Read the gate inputs the same way the browser pool / throttle / image do. */
function readGateSettings(): GateSettings {
  return {
    llm: getSetting('llm'),
    proxyEnabled: getSetting('proxyEnabled'),
    proxyHost: getSetting('proxyHost'),
    proxyPort: getSetting('proxyPort'),
    discogsToken: getSetting('discogsToken'),
    ebayClientId: getSetting('ebayClientId'),
    ebayClientSecret: getSetting('ebayClientSecret')
  }
}

export type { BatchQueryResult }

let abortController: AbortController | null = null
let batchQueryRunning = false

/** Whether a batch query is currently executing in the main process. */
export function isBatchQueryRunning(): boolean {
  return batchQueryRunning
}

function emitProgress(event: string, data: BatchQueryProgress): void {
  broadcastToWindows(QueryEvents.PROGRESS, { event, ...data })
}

/**
 * Shared per-platform wrapper: progress events, abort checks and error
 * containment so one platform's failure never takes down the batch.
 */
async function runPlatformQuery(
  catalogNumber: string,
  signal: AbortSignal,
  name: Platform,
  query: () => Promise<QueryResult>
): Promise<QueryResult> {
  const platformStartedAt = Date.now()
  if (signal.aborted) {
    logger.debug('orchestrator', 'platform query aborted', { catalogNumber, platform: name })
    emitProgress(QueryEvents.CANCELLED, { catalogNumber, platform: name, status: 'error' })
    throw new Error('Aborted')
  }

  logger.debug('orchestrator', 'platform query start', { catalogNumber, platform: name })
  emitProgress(QueryEvents.PROGRESS, { catalogNumber, platform: name, status: 'loading' })
  try {
    const result = await query()
    if (signal.aborted) {
      logger.debug('orchestrator', 'platform query aborted after completion', { catalogNumber, platform: name })
      emitProgress(QueryEvents.CANCELLED, { catalogNumber, platform: name, status: 'error' })
      throw new Error('Aborted')
    }
    logger.debug('orchestrator', 'platform query done', {
      catalogNumber,
      platform: name,
      status: result.status,
      durationMs: Date.now() - platformStartedAt,
      hasName: !!result.name,
      hasPrice: result.priceMin !== null
    })
    emitProgress(QueryEvents.PROGRESS, { catalogNumber, platform: name, status: result.status === 'found' ? 'complete' : result.status })
    emitProgress(QueryEvents.RESULT, { catalogNumber, platform: name, status: result.status, results: [result] })
    return result
  } catch (err) {
    if (signal.aborted) {
      emitProgress(QueryEvents.CANCELLED, { catalogNumber, platform: name, status: 'error' })
      throw new Error('Aborted')
    }
    const message = err instanceof Error ? err.message : 'Unknown error'
    logger.warn('orchestrator', 'platform query threw', { catalogNumber, platform: name, error: message, durationMs: Date.now() - platformStartedAt })
    emitProgress(QueryEvents.ERROR, { catalogNumber, platform: name, status: 'error' })
    const errorResult: QueryResult = queryError(name, message)
    emitProgress(QueryEvents.RESULT, { catalogNumber, platform: name, status: 'error', results: [errorResult] })
    return errorResult
  }
}

/** First cover URL from the chain's phase-one platforms, used as the image-search input. */
function resolveImageSearchCover(results: QueryResult[]): string | null {
  for (const result of results) {
    // Each source already produces an absolute URL via normalizeCoverUrl; this
    // is a final guard so a relative/placeholder/private URL never reaches Apify.
    if (result.coverUrl && isSafeExternalUrl(result.coverUrl) && !isPrivateNetworkUrl(result.coverUrl)) {
      return result.coverUrl
    }
  }
  return null
}

/** Phase-two dispatch: image actor needs a base64 payload; Taobao runs its own serial queue. */
type PhaseTwoQuery = (
  catalogNumber: string,
  coverUrl: string,
  imageBase64: string | null,
  signal: AbortSignal,
  textResults: readonly QueryResult[]
) => Promise<QueryResult>

const PHASE_TWO_QUERIES: Partial<Record<Platform, PhaseTwoQuery>> = {
  xianyu: (catalogNumber, _coverUrl, imageBase64, signal) => queryXianyu(catalogNumber, imageBase64 ?? '', signal)
}

/** Only Xianyu's actor takes a base64 payload. */
const NEEDS_COVER_BASE64: Platform[] = ['xianyu']

/**
 * When Feishu already has a `found` result for this (catalog, platform), return
 * it instead of running the live query. The orchestrator's runPlatformQuery
 * wrapper still emits the usual progress/result events, so a skipped channel is
 * indistinguishable from a freshly completed one in the UI.
 */
function queryOrArchived(
  catalogNumber: string,
  platform: Platform,
  archived: Map<Platform, QueryResult>,
  query: () => Promise<QueryResult>
): () => Promise<QueryResult> {
  const hit = archived.get(platform)
  if (!hit) return query
  logger.debug('orchestrator', 'reusing archived result', { catalogNumber, platform })
  return () => Promise.resolve(hit)
}

/**
 * Map allSettled outcomes back to results: a rejection (including 'Aborted')
 * becomes a per-platform error so one channel's failure never escapes this step.
 */
function settledResults(
  entries: ReadonlyArray<{ name: Platform }>,
  settled: PromiseSettledResult<QueryResult>[]
): QueryResult[] {
  return entries.map(({ name }, index) => {
    const outcome = settled[index]
    if (outcome && outcome.status === 'fulfilled') return outcome.value
    const message = outcome && 'reason' in outcome
      ? (outcome.reason instanceof Error ? outcome.reason.message : 'Unknown error')
      : 'Unknown error'
    return queryError(name, message)
  })
}

/**
 * Independent search pass: launched alongside the chain's phase one. Its
 * results never enter textResults (so cover resolution / phase two / Taobao
 * context never consume them); only catalog completion and cancellation await
 * the pass. It deliberately holds no phase-one barrier window: the smart-search
 * Chrome pool and the local 拍立淘 WebContentsView are separate instances, so
 * Taobao can start while this pass is still running. Never rejects: allSettled
 * contains the wrapper's 'Aborted' throws.
 */
async function runIndependentPass(
  catalogNumber: string,
  signal: AbortSignal,
  entries: ReadonlyArray<{ name: Platform; query: () => Promise<QueryResult> }>,
  archived: Map<Platform, QueryResult>
): Promise<QueryResult[]> {
  const startedAt = Date.now()
  logger.debug('orchestrator', 'independent search pass start', {
    catalogNumber, platforms: entries.map(p => p.name)
  })
  const settled = await Promise.allSettled(
    entries.map(({ name, query }) =>
      runPlatformQuery(catalogNumber, signal, name, queryOrArchived(catalogNumber, name, archived, query))
    )
  )
  const results = settledResults(entries, settled)
  if (!signal.aborted) {
    logger.debug('orchestrator', 'independent search pass complete', {
      catalogNumber,
      durationMs: Date.now() - startedAt,
      statuses: results.map(r => `${r.platform}:${r.status}`)
    })
  }
  return results
}

async function queryAllPlatforms(
  catalogNumber: string,
  signal: AbortSignal,
  enabledPlatforms: Platform[],
  archived: Map<Platform, QueryResult> = new Map()
): Promise<QueryResult[]> {
  const catalogStartedAt = Date.now()
  if (signal.aborted) {
    logger.debug('orchestrator', 'query aborted before start', { catalogNumber })
    throw new Error('Aborted')
  }

  logger.debug('orchestrator', 'query all platforms start', { catalogNumber, platforms: enabledPlatforms })
  emitProgress(QueryEvents.START, { catalogNumber, platform: 'all', status: 'loading' })

  // Chain text registry in canonical order. ONLY these phase-one results feed
  // phase two (cover resolution / Taobao context); filter down to the selection.
  const chainRegistry: Array<{ name: Platform; query: () => Promise<QueryResult> }> = [
    { name: 'discogs', query: () => queryDiscogs(catalogNumber, signal) },
    { name: 'ebay', query: () => queryEbay(catalogNumber, signal) }
  ]
  // Independent channels: a separate search type, outside the phase-one →
  // phase-two chain. Orchestration-only; the UI/gating still see one Platform.
  const independentRegistry: typeof chainRegistry = [
    { name: 'smartSearch', query: () => querySmartSearch(catalogNumber, signal) }
  ]

  const enabledText = chainRegistry.filter(p => enabledPlatforms.includes(p.name))
  const enabledIndependent = independentRegistry.filter(p => enabledPlatforms.includes(p.name))
  const enabledImages = IMAGE_PLATFORMS.filter(p => enabledPlatforms.includes(p))

  // The independent pass starts alongside phase one (single batch, same abort
  // signal); its results are only consumed at the final merge, so phase two
  // never depends on them. Taobao's local session is a separate WebContentsView,
  // so it no longer waits for this pass's Chrome-pool work.
  const independentPromise = enabledIndependent.length > 0
    ? runIndependentPass(catalogNumber, signal, enabledIndependent, archived).catch(err => {
      logger.warn('orchestrator', 'independent search pass failed', {
        catalogNumber, error: errorMessage(err)
      })
      return enabledIndependent.map(({ name }) =>
        queryError(name, err instanceof Error ? err.message : 'Unknown error'))
    })
    : Promise.resolve([])

  // Declared outside the try so an early exit (abort / unexpected failure) can
  // still settle cover-triggered passes and avoid unobserved rejections.
  const passes: { image?: Promise<QueryResult[]>; taobao?: Promise<QueryResult> } = {}

  // Any early exit must still settle every launched pass: otherwise an
  // orphaned smart search / 拍立淘 job keeps its pool busy after this catalog
  // has already been discarded.
  try {
    // Phase one: the chain's official-API channels run concurrently, bounded by
    // the per-domain throttles. Each result is recorded as it lands so the
    // image-driven channels can start on the FIRST usable cover instead of
    // waiting for every text source. Smart search is not a phase-one channel.
    const textByPlatform = new Map<Platform, QueryResult>()
    const availableText = (): QueryResult[] =>
      enabledText.map(({ name }) => textByPlatform.get(name))
        .filter((result): result is QueryResult => result !== undefined)

    /**
     * Phase two: the remaining image-driven actor needs the cover from the
     * chain's text results (which may themselves be archived). A channel
     * already found in Feishu skips its prerequisite entirely; a missing
     * prerequisite produces an uncached not_found so a transient gap never
     * sticks. Every placeholder still goes through runPlatformQuery.
     */
    const runImagePass = async (available: QueryResult[]): Promise<QueryResult[]> => {
      const pending = enabledImages.filter(name => !archived.has(name))
      const coverUrl = pending.length > 0 ? resolveImageSearchCover(available) : null
      const needBase64 = pending.some(name => NEEDS_COVER_BASE64.includes(name))
      // A failed download is equivalent to the documented null return: the
      // short-circuit path runs and this catalog still completes.
      const downloaded = needBase64 && coverUrl
        ? await downloadImage(coverUrl, 1000).catch(err => {
          logger.warn('orchestrator', 'cover download failed', { catalogNumber, error: errorMessage(err) })
          return null
        })
        : null
      if (signal.aborted) {
        logger.debug('orchestrator', 'query aborted while downloading cover', { catalogNumber, durationMs: Date.now() - catalogStartedAt })
        throw new Error('Aborted')
      }
      const imageBase64 = downloaded?.base64 ?? null

      const entries: Array<{ name: Platform; query: () => Promise<QueryResult> }> = []
      for (const name of enabledImages) {
        const hit = archived.get(name)
        if (hit) {
          entries.push({ name, query: () => Promise.resolve(hit) })
          continue
        }
        const shortCircuit = (error: string) => {
          entries.push({ name, query: () => Promise.resolve({ ...notFound(name), error }) })
        }
        if (!coverUrl) {
          shortCircuit('无可用封面图，无法执行以图搜物')
          continue
        }
        if (NEEDS_COVER_BASE64.includes(name) && !imageBase64) {
          shortCircuit('封面图下载失败，无法执行以图搜物')
          continue
        }
        const query = PHASE_TWO_QUERIES[name]
        if (!query) {
          shortCircuit('未实现的图搜渠道')
          continue
        }
        const url = coverUrl
        entries.push({ name, query: () => query(catalogNumber, url, imageBase64, signal, available) })
      }

      const imageSettled = await Promise.allSettled(
        entries.map(({ name, query }) => runPlatformQuery(catalogNumber, signal, name, query))
      )
      return settledResults(entries, imageSettled)
    }

    const startImagePass = (available: QueryResult[]): void => {
      if (passes.image) return
      passes.image = runImagePass(available)
      // Attach a handler at creation: a cancelled pass can reject long before
      // the text phase settles and the later allSettled/finally handlers run.
      void passes.image.catch(() => {})
    }
    const startTaobao = (available: QueryResult[]): void => {
      if (passes.taobao) return
      // A missing cover is handled inside queryTaobao (uncached placeholder),
      // so a warm cache hit is still reused and one malformed raw item cannot
      // drop the whole catalog. The context is the snapshot of text results
      // available at trigger time; later sources are not awaited.
      passes.taobao = runPlatformQuery(
        catalogNumber, signal, 'taobao',
        queryOrArchived(catalogNumber, 'taobao', archived,
          () => queryTaobao(catalogNumber, available, signal))
      )
      void passes.taobao.catch(() => {})
    }
    /** Each channel starts as soon as its own cover resolver accepts a cover. */
    const startOnAvailableCover = (): void => {
      if (signal.aborted) return
      const available = availableText()
      try {
        if (enabledImages.length > 0 && resolveImageSearchCover(available)) startImagePass(available)
        if (enabledPlatforms.includes('taobao') && resolveTaobaoCover(available)) startTaobao(available)
      } catch (err) {
        // A malformed cached row must not turn a successful text result into an
        // error placeholder; the fallback starts both passes at phase-one end.
        logger.warn('orchestrator', 'early cover trigger failed', {
          catalogNumber, error: errorMessage(err)
        })
      }
    }

    const settled = await Promise.allSettled(
      enabledText.map(({ name, query }) =>
        runPlatformQuery(catalogNumber, signal, name, queryOrArchived(catalogNumber, name, archived, query))
          .then(result => {
            textByPlatform.set(name, result)
            startOnAvailableCover()
            return result
          })
      )
    )

    if (signal.aborted) {
      logger.debug('orchestrator', 'query all platforms aborted', { catalogNumber, durationMs: Date.now() - catalogStartedAt })
      throw new Error('Aborted')
    }

    const textResults = settledResults(enabledText, settled)

    // Guarded starters fill in channels that never got an early cover with
    // their short-circuit or placeholder result (and archived hits).
    if (enabledImages.length > 0 && !signal.aborted) startImagePass(textResults)
    if (enabledPlatforms.includes('taobao') && !signal.aborted) startTaobao(textResults)

    // Taobao goes through its own global serial queue (one hidden
    // WebContentsView, random pacing). The smart-search Chrome pool is a
    // separate instance, so that independent pass runs alongside everything
    // here; all passes settle before COMPLETE and the canonical merge.
    const phaseTwoResults: QueryResult[] = []
    const [imageOutcome, taobaoOutcome] = await Promise.allSettled([
      passes.image ?? Promise.resolve([]),
      passes.taobao ?? Promise.resolve(null)
    ])
    if (imageOutcome.status === 'fulfilled') phaseTwoResults.push(...imageOutcome.value)
    else if (!signal.aborted) {
      // runImagePass contains every channel's error; a rejection here means an
      // unexpected failure before its entries existed, so keep the grid honest.
      phaseTwoResults.push(...enabledImages.map(name => queryError(name, errorMessage(imageOutcome.reason))))
    }
    if (taobaoOutcome.status === 'fulfilled') {
      if (taobaoOutcome.value) phaseTwoResults.push(taobaoOutcome.value)
    } else if (!signal.aborted) {
      phaseTwoResults.push(queryError('taobao', errorMessage(taobaoOutcome.reason)))
    }

    const independentResults = await independentPromise
    if (signal.aborted) {
      logger.debug('orchestrator', 'query all platforms aborted', { catalogNumber, durationMs: Date.now() - catalogStartedAt })
      throw new Error('Aborted')
    }

    // Keep results in the canonical platform order regardless of completion
    // order. Independent results join the same display/archive/cache output.
    const byPlatform = new Map<Platform, QueryResult>()
    for (const result of [...textResults, ...phaseTwoResults, ...independentResults]) {
      byPlatform.set(result.platform, result)
    }
    const results: QueryResult[] = PLATFORMS
      .filter(p => enabledPlatforms.includes(p))
      .map(p => byPlatform.get(p) ?? queryError(p, 'Unknown error'))

    logger.debug('orchestrator', 'query all platforms complete', {
      catalogNumber,
      durationMs: Date.now() - catalogStartedAt,
      statuses: results.map(r => `${r.platform}:${r.status}`)
    })
    emitProgress(QueryEvents.COMPLETE, { catalogNumber, platform: 'all', status: 'complete' })

    return results
  } finally {
    // Settle every launched pass on abort/early exit too: cover-triggered
    // passes reject with 'Aborted' and must never surface unobserved.
    await Promise.allSettled([independentPromise, passes.image, passes.taobao])
  }
}

export function cancelBatchQuery(): void {
  if (abortController) {
    logger.debug('orchestrator', 'cancel batch query requested')
    abortController.abort()
    abortController = null
    onTaobaoBatchEnd()
  }
}

// Default to the free text platforms. Taobao (local 拍立淘 session) and Xianyu
// (paid Apify actor) stay opt-in.
export async function executeBatchQuery(catalogNumbers: string[], platforms: Platform[] = DEFAULT_SEARCH_PLATFORMS): Promise<BatchQueryResult[]> {
  const batchStartedAt = Date.now()
  logger.debug('orchestrator', 'execute batch query start', { requestedCatalogNumbers: catalogNumbers, platforms })
  if (abortController) {
    logger.debug('orchestrator', 'aborting previous batch query before starting a new one')
    abortController.abort()
  }
  abortController = new AbortController()
  const signal = abortController.signal

  batchQueryRunning = true
  try {
    // The main process counts normalized, deduplicated numbers while the
    // renderer counts raw input lines; this difference is intentional.
    const trimmed = [...new Set(
      catalogNumbers.map(c => normalizeCatalogNumber(c)).filter(c => c.length > 0)
    )]

    if (trimmed.length === 0) {
      throw new Error('No catalog numbers provided')
    }

    if (trimmed.length > MAX_SEARCH_INPUT_CATALOGS) {
      throw new Error(`Maximum ${MAX_SEARCH_INPUT_CATALOGS} catalog numbers allowed`)
    }

    // Gated sources (LLM/proxy for the Japanese sites, API credentials for
    // Discogs/eBay) never reach a query. This is a read-only projection: the
    // persisted searchPlatforms selection stays untouched, so filling the
    // credentials or turning the switches back on restores the channels.
    const eligible = filterAllowedPlatforms(platforms, readGateSettings())
    if (eligible.length !== platforms.length) {
      logger.debug('orchestrator', 'search sources gated', {
        platforms,
        eligible,
        dropped: platforms.filter(p => !eligible.includes(p))
      })
    }
    if (eligible.length === 0) {
      throw new Error('No platforms selected')
    }
    // Only a fresh, Taobao-enabled batch may retry after a skipped verification.
    // A search without Taobao keeps the circuit so late signals stay ignored.
    if (eligible.includes('taobao')) {
      beginTaobaoBatch()
      onTaobaoBatchStart()
    }

    // One batch-level Feishu read before any network query starts. Only `found`
    // channels come back; a disabled/failed/offline Feishu returns an empty map
    // and the batch falls back to the ordinary live-query path.
    const archivedFound = await loadArchivedFoundResults(trimmed, signal)
    logger.debug('orchestrator', 'archived lookup done', {
      catalogsWithArchive: archivedFound.size,
      durationMs: Date.now() - batchStartedAt
    })

    const results: BatchQueryResult[] = new Array(trimmed.length)
    let currentIndex = 0

    async function processNext(): Promise<void> {
      while (currentIndex < trimmed.length) {
        if (signal.aborted) {
          return
        }
        const idx = currentIndex++
        const catalogNumber = trimmed[idx]!
        try {
          const queryResults = await queryAllPlatforms(
            catalogNumber,
            signal,
            eligible,
            archivedFound.get(catalogNumber)
          )
          results[idx] = { catalogNumber, results: queryResults }
        } catch {
          // Continue processing next catalog even if this one failed
          if (signal.aborted) {
            return
          }
        }
      }
    }

    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_CATALOGS, trimmed.length) },
      () => processNext()
    )

    await Promise.all(workers)

    if (signal.aborted) {
      logger.debug('orchestrator', 'batch query cancelled', { durationMs: Date.now() - batchStartedAt })
      emitProgress(QueryEvents.BATCH_CANCELLED, { catalogNumber: '', platform: 'all', status: 'error' })
    }

    const completed = results.filter(r => r !== undefined)
    logger.debug('orchestrator', 'execute batch query complete', {
      catalogCount: completed.length,
      durationMs: Date.now() - batchStartedAt,
      cancelled: signal.aborted
    })
    // A cancelled batch writes nothing. Feishu archiving is now manual: the
    // user confirms one catalog number at a time in the 入库 dialog.
    return completed
  } finally {
    batchQueryRunning = false
    if (abortController?.signal === signal) {
      abortController = null
    }
    // Drop waiting Taobao jobs so a cancelled/finished batch cannot leave the
    // serial queue paused or blocked behind a stale signal.
    drainTaobaoQueue('batch-end')
    onTaobaoBatchEnd()
  }
}
