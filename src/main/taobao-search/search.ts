import type { QueryResult } from '../../shared/types'
import { TAOBAO_CACHE_CONTEXT, TAOBAO_LIMITS } from '../../shared/taobao-search'
import { withTimeout } from '../browser/abort'
import { notFound } from '../queries/types'
import { itemsToQueryResult } from './clean'
import type { TaobaoSearchContext } from './context'
import { runImageStage } from './image'
import { createRiskGuard, TaobaoChallengeError, waitForRiskRecovery } from './risk'
import { getTaobaoSession } from './session-view'

export { TAOBAO_CACHE_CONTEXT }

/** Context-dependent no-match: never cache, because a later chain may supply a cover. */
export const TAOBAO_NO_COVER_ERROR = '无可用封面图，无法执行拍立淘图搜'

/**
 * Full local 拍立淘 chain: hidden session -> cover injection -> CDP JSON ->
 * CD-specific cleaning -> USD price bounds. One wall-clock ceiling covers every
 * bounded step so the serial queue can never be blocked indefinitely.
 *
 * A risk signal (login / slider) fails the in-flight stage. Once the user
 * completes the dialog, the same catalog is retried once: the batch should not
 * force a manual re-run just because Taobao asked for a QR scan.
 */
export async function runTaobaoSearch(
  ctx: TaobaoSearchContext,
  signal?: AbortSignal
): Promise<QueryResult> {
  // No cover means no upload and no paid/risky request: do not even create the
  // hidden view, so an empty run cannot trigger a login dialog.
  if (!ctx.preferredCoverUrl) {
    return { ...notFound('taobao'), error: TAOBAO_NO_COVER_ERROR }
  }
  const session = getTaobaoSession()
  await session.ensureReady(signal)
  for (let attempt = 0; attempt < 2; attempt++) {
    const guard = createRiskGuard()
    let rows
    try {
      rows = await withTimeout(
        (runSignal) => Promise.race([runImageStage(ctx, session, runSignal), guard.promise]),
        TAOBAO_LIMITS.jobTimeoutMs,
        '淘宝拍立淘检索超时',
        signal
      )
    } catch (err) {
      guard.dispose()
      if (err instanceof TaobaoChallengeError && attempt === 0) {
        // Outside the job deadline: waiting for a human to scan a QR code must
        // not consume the 150s ceiling of the network stage.
        await waitForRiskRecovery(signal)
        continue
      }
      throw err
    }
    guard.dispose()
    if (rows === null) {
      return { ...notFound('taobao'), error: TAOBAO_NO_COVER_ERROR }
    }
    // Snapshot the successful attempt's result page before the async price
    // conversion. The session records it from did-navigate / new-tab handling;
    // reading wc.getURL() at settle time can still be the entry page or the
    // previous job's results, since the hidden view is shared by the queue.
    // 拍立淘 may render results in place on the entry page, so mark the current
    // view before reading the URL that gets cached and shown in the list view.
    session.markResultPage()
    const listUrl = session.getResultPageUrl()
    return await itemsToQueryResult(rows, ctx, listUrl)
  }
  throw new TaobaoChallengeError()
}
