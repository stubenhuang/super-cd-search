import type { QueryResult } from '../../shared/types'
import { TAOBAO_CACHE_CONTEXT, TAOBAO_LIMITS } from '../../shared/taobao-search'
import { withTimeout } from '../browser/abort'
import { notFound } from '../queries/types'
import { itemsToQueryResult } from './clean'
import type { TaobaoSearchContext } from './context'
import { runImageStage } from './image'
import { createRiskGuard } from './risk'
import { getTaobaoSession } from './session-view'

export { TAOBAO_CACHE_CONTEXT }

/**
 * Full local 拍立淘 chain: hidden session -> cover injection -> CDP JSON ->
 * CD-specific cleaning -> USD price bounds. One wall-clock ceiling covers every
 * bounded step so the serial queue can never be blocked indefinitely.
 */
export async function runTaobaoSearch(
  ctx: TaobaoSearchContext,
  signal?: AbortSignal
): Promise<QueryResult> {
  return withTimeout(async (runSignal) => {
    // No cover means no upload and no paid/risky request: do not even create the
    // hidden view, so an empty run cannot trigger a login dialog.
    if (!ctx.preferredCoverUrl) {
      return { ...notFound('taobao'), error: '无可用封面图，无法执行拍立淘图搜' }
    }
    const session = getTaobaoSession()
    await session.ensureReady(runSignal)
    const guard = createRiskGuard()
    try {
      const items = await Promise.race([
        runImageStage(ctx, session, runSignal),
        guard.promise
      ])
      if (items === null) {
        return { ...notFound('taobao'), error: '无可用封面图，无法执行拍立淘图搜' }
      }
      return await itemsToQueryResult(items, ctx)
    } finally {
      guard.dispose()
    }
  }, TAOBAO_LIMITS.jobTimeoutMs, '淘宝拍立淘检索超时', signal)
}
