import { queryDiscogs } from '../queries/discogs'
import { queryEbay } from '../queries/ebay'
import { querySmartSearch } from '../queries/smart-search'
import { queryXianyu } from '../queries/xianyu'
import { queryTaobao } from '../queries/taobao'
import { notFound } from '../queries/types'
import { normalizeCatalogNumber } from '../../shared/utils'
import { PLATFORMS, IMAGE_PLATFORMS, DEFAULT_SEARCH_PLATFORMS } from '../../shared/platforms'
import { filterAllowedPlatforms, type GateSettings } from '../../shared/search-sources'
import { QueryEvents } from '../../shared/events'
import { MAX_SEARCH_INPUT_CATALOGS } from '../../shared/search'
import { logger } from '../logger'
import { downloadImage } from '../image'
import { broadcastToWindows } from '../window-broadcast'
import { loadArchivedFoundResults } from '../feishu/archived'
import { getSetting } from '../settings'
import { beginPhaseOne, drainTaobaoQueue, endPhaseOne } from '../taobao-search/queue'
import { onTaobaoBatchEnd } from '../taobao-search/risk'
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

export type { BatchQueryProgress, BatchQueryResult }

let abortController: AbortController | null = null
let batchQueryRunning = false

/** Whether a batch query is currently executing in the main process. */
export function isBatchQueryRunning(): boolean {
  return batchQueryRunning
}

function emitProgress(event: string, data: BatchQueryProgress): void {
  broadcastToWindows('query:progress', { event, ...data })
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
    const errorResult: QueryResult = { platform: name, name: null, artist: null, priceMin: null, priceMax: null, coverUrl: null, link: null, status: 'error', error: message }
    emitProgress(QueryEvents.RESULT, { catalogNumber, platform: name, status: 'error', results: [errorResult] })
    return errorResult
  }
}

/** First cover URL from the text platforms, used as the image-search input. */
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

/** Build the generic "unknown error" placeholder for one platform. */
function errorResult(platform: Platform, message: string): QueryResult {
  return { platform, name: null, artist: null, priceMin: null, priceMax: null, coverUrl: null, link: null, status: 'error', error: message }
}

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

  // Full text registry in canonical order; filter down to the user's selection.
  const registry: Array<{ name: Platform; query: () => Promise<QueryResult> }> = [
    { name: 'discogs', query: () => queryDiscogs(catalogNumber, signal) },
    { name: 'ebay', query: () => queryEbay(catalogNumber, signal) },
    { name: 'smartSearch', query: () => querySmartSearch(catalogNumber, signal) }
  ]

  const enabledText = registry.filter(p => enabledPlatforms.includes(p.name))
  const enabledImages = IMAGE_PLATFORMS.filter(p => enabledPlatforms.includes(p))

  // Phase one: run every text platform concurrently. The smart-search channel
  // internally uses one independent two-slot Chrome group per web site, while
  // the official-API channels are bounded by the per-domain throttles.
  beginPhaseOne()
  let settled: PromiseSettledResult<QueryResult>[]
  try {
    settled = await Promise.allSettled(
      enabledText.map(({ name, query }) =>
        runPlatformQuery(catalogNumber, signal, name, queryOrArchived(catalogNumber, name, archived, query))
      )
    )
  } finally {
    endPhaseOne()
  }

  if (signal.aborted) {
    logger.debug('orchestrator', 'query all platforms aborted', { catalogNumber, durationMs: Date.now() - catalogStartedAt })
    throw new Error('Aborted')
  }

  const textResults: QueryResult[] = enabledText.map((platform, index) => {
    const outcome = settled[index]
    if (outcome && outcome.status === 'fulfilled') {
      return outcome.value
    }
    const message = outcome && 'reason' in outcome
      ? (outcome.reason instanceof Error ? outcome.reason.message : 'Unknown error')
      : 'Unknown error'
    return errorResult(platform.name, message)
  })

  // Phase two: the remaining image-driven actor needs the cover from phase one
  // (which may itself be archived). It runs abort-aware. A channel already found
  // in Feishu skips its prerequisite entirely; a missing prerequisite produces
  // an uncached not_found so a transient gap never sticks.
  let phaseTwoResults: QueryResult[] = []
  if (enabledImages.length > 0 && !signal.aborted) {
    const pending = enabledImages.filter(name => !archived.has(name))
    const coverUrl = pending.length > 0 ? resolveImageSearchCover(textResults) : null
    const needBase64 = pending.some(name => NEEDS_COVER_BASE64.includes(name))
    const downloaded = needBase64 && coverUrl ? await downloadImage(coverUrl, 1000) : null
    if (signal.aborted) {
      logger.debug('orchestrator', 'query aborted while downloading cover', { catalogNumber, durationMs: Date.now() - catalogStartedAt })
      throw new Error('Aborted')
    }
    const imageBase64 = downloaded?.base64 ?? null

    const entries: Array<{ name: Platform; query: () => Promise<QueryResult> }> = []
    for (const name of enabledImages) {
      const hit = archived.get(name)
      if (hit) {
        // Still routed through runPlatformQuery so the UI gets progress events.
        entries.push({ name, query: () => Promise.resolve(hit) })
        continue
      }
      if (!coverUrl) {
        phaseTwoResults.push({ ...notFound(name), error: '无可用封面图，无法执行以图搜物' })
        continue
      }
      if (NEEDS_COVER_BASE64.includes(name) && !imageBase64) {
        phaseTwoResults.push({ ...notFound(name), error: '封面图下载失败，无法执行以图搜物' })
        continue
      }
      const query = PHASE_TWO_QUERIES[name]
      if (!query) {
        phaseTwoResults.push({ ...notFound(name), error: '未实现的图搜渠道' })
        continue
      }
      const url = coverUrl
      entries.push({ name, query: () => query(catalogNumber, url, imageBase64, signal, textResults) })
    }

    const settled = await Promise.allSettled(
      entries.map(({ name, query }) => runPlatformQuery(catalogNumber, signal, name, query))
    )
    phaseTwoResults.push(...entries.map(({ name }, index) => {
      const outcome = settled[index]
      if (outcome && outcome.status === 'fulfilled') return outcome.value
      const message = outcome && 'reason' in outcome
        ? (outcome.reason instanceof Error ? outcome.reason.message : 'Unknown error')
        : 'Unknown error'
      return errorResult(name, message)
    }))
  }

  // Taobao runs after the actor phase through its own global serial queue (see
  // main/taobao-search/queue.ts): one hidden WebContentsView, random pacing and
  // no overlap with the overseas text sources. Archived results still skip it.
  if (enabledPlatforms.includes('taobao') && !signal.aborted) {
    const taobao = await runPlatformQuery(
      catalogNumber,
      signal,
      'taobao',
      queryOrArchived(catalogNumber, 'taobao', archived,
        () => queryTaobao(catalogNumber, textResults, signal))
    )
    phaseTwoResults.push(taobao)
  }

  if (signal.aborted) {
    logger.debug('orchestrator', 'query all platforms aborted', { catalogNumber, durationMs: Date.now() - catalogStartedAt })
    throw new Error('Aborted')
  }

  // Keep results in the canonical platform order regardless of completion order.
  const byPlatform = new Map<Platform, QueryResult>()
  for (const result of [...textResults, ...phaseTwoResults]) byPlatform.set(result.platform, result)
  const results: QueryResult[] = PLATFORMS
    .filter(p => enabledPlatforms.includes(p))
    .map(p => byPlatform.get(p) ?? errorResult(p, 'Unknown error'))

  logger.debug('orchestrator', 'query all platforms complete', {
    catalogNumber,
    durationMs: Date.now() - catalogStartedAt,
    statuses: results.map(r => `${r.platform}:${r.status}`)
  })
  emitProgress(QueryEvents.COMPLETE, { catalogNumber, platform: 'all', status: 'complete' })

  return results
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
