import type { QueryResult } from '../../shared/types'
import { notFound, queryError } from './types'
import { runPlatformQuery } from './runner'
import { isTimeoutError } from '../browser/abort'
import { logger } from '../logger'
import { buildTaobaoSearchContext } from '../taobao-search/context'
import { TaobaoChallengeError } from '../taobao-search/risk'
import { TAOBAO_CACHE_CONTEXT, runTaobaoSearch } from '../taobao-search/search'
import { TAOBAO_NO_COVER_ERROR } from '../../shared/taobao-search'
import { enqueueTaobaoJob, beginPhaseOne, endPhaseOne, waitForPhaseOneIdle } from '../taobao-search/queue'

export { beginPhaseOne, endPhaseOne, waitForPhaseOneIdle }

/**
 * Taobao source: local-session 拍立淘 image search. Text-platform results are
 * used only to pick the best official cover and to anchor the CNY price band;
 * actual listings come from the CDP-captured 拍立淘 JSON.
 */
export function queryTaobao(
  catalogNumber: string,
  textResults: readonly QueryResult[],
  signal?: AbortSignal
): Promise<QueryResult> {
  return runPlatformQuery(catalogNumber, signal, {
    platform: 'taobao',
    tag: 'queries.taobao',
    // Busts the retired Lens/keyword-era cache entries.
    cacheContext: TAOBAO_CACHE_CONTEXT,
    // A missing cover is a property of the current chain, not a durable answer:
    // caching it would hide a later 拍立淘 run once a chain cover appears.
    shouldCache: result => !(result.status === 'not_found' && result.error === TAOBAO_NO_COVER_ERROR),
    mapError: (err) => {
      if (err instanceof TaobaoChallengeError) {
        return { ...queryError('taobao', err.message), status: 'challenge' }
      }
      if (isTimeoutError(err)) return queryError('taobao', '淘宝拍立淘检索超时，请稍后重试')
      return queryError('taobao', err instanceof Error ? err.message : 'Unknown error')
    },
    run: async (runSignal) => {
      const ctx = buildTaobaoSearchContext(catalogNumber, textResults)
      // No cover needs no hidden view / queue slot. The runner's cache lookup
      // already ran, so a warm found result is still reused first.
      if (!ctx.preferredCoverUrl) {
        return { ...notFound('taobao'), error: TAOBAO_NO_COVER_ERROR }
      }
      // Cache hits never occupy the serial queue; the view itself is global.
      // Logging inside the job keeps a circuit-skipped catalog out of the logs.
      // The catalog number lets the risk dialog show which lookup is waiting.
      return enqueueTaobaoJob(() => {
        logger.debug('queries.taobao', 'pailitao chain start', {
          catalogNumber,
          hasCover: !!ctx.preferredCoverUrl,
          hasAnchor: ctx.internationalPriceUsd !== null,
          textResults: textResults.length
        })
        return runTaobaoSearch(ctx, runSignal)
      }, runSignal, catalogNumber)
    }
  })
}
