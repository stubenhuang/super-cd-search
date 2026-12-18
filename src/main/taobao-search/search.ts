import type { QueryResult } from '../../shared/types'
import { TAOBAO_CACHE_CONTEXT, TAOBAO_LIMITS, TAOBAO_NO_COVER_ERROR } from '../../shared/taobao-search'
import { withTimeout } from '../browser/abort'
import { notFound } from '../queries/types'
import { itemsToQueryResult } from './clean'
import type { TaobaoSearchContext } from './context'
import { runImageStage } from './image'
import {
  createRiskGuard, isTaobaoVerificationActive, TaobaoChallengeError,
  waitForActiveTaobaoRisk, waitForRiskRecovery
} from './risk'
import { getTaobaoSession } from './session-view'

export { TAOBAO_CACHE_CONTEXT }

/**
 * Full local 拍立淘 chain: hidden session -> cover injection -> CDP JSON ->
 * CD-specific cleaning -> USD price bounds. One wall-clock ceiling covers every
 * bounded step so the serial queue can never be blocked indefinitely.
 *
 * A risk signal (login / slider) fails the in-flight stage. Once the user
 * completes the dialog, the same catalog is retried once: the batch should not
 * force a manual re-run just because Taobao asked for a QR scan. A login hop
 * during ensureReady() has no guard yet, so the wait happens before the stage
 * too; starting the upload under an open dialog would navigate its QR page
 * away and leave this catalog with zero rows.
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
    await waitForActiveTaobaoRisk(signal)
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
      session.disarmCapture()
      if (err instanceof TaobaoChallengeError && attempt === 0) {
        // Outside the job deadline: waiting for a human to scan a QR code must
        // not consume the 150s ceiling of the network stage.
        await waitForRiskRecovery(signal)
        continue
      }
      throw err
    }
    guard.dispose()
    // A stage that settled with a dialog still up ran on the login/challenge
    // page: those rows (or the lack of them) are not this catalog's answer.
    // Never turn them into a cached not_found; wait for recovery and retry.
    if (isTaobaoVerificationActive()) {
      session.disarmCapture()
      if (attempt === 0) {
        await waitForRiskRecovery(signal)
        continue
      }
      throw new TaobaoChallengeError()
    }
    if (rows === null) {
      session.disarmCapture()
      return { ...notFound('taobao'), error: TAOBAO_NO_COVER_ERROR }
    }
    // Snapshot the successful attempt's result page before the async price
    // conversion. The session records it from did-navigate / new-tab handling;
    // reading wc.getURL() at settle time can still be the entry page or the
    // previous job's results, since the hidden view is shared by the queue.
    // 拍立淘 may render results in place on the entry page, so mark the current
    // view before reading the URL that gets cached and shown in the list view.
    session.markResultPage(ctx.catalogNumber)
    session.disarmCapture()
    const listUrl = session.getResultPageUrl()
    return await itemsToQueryResult(rows, ctx, listUrl)
  }
  throw new TaobaoChallengeError()
}
