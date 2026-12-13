import {
  TAOBAO_IMAGE_SEARCH_URL,
  TAOBAO_CANDIDATE_ITEMS,
  TAOBAO_LIMITS,
  TAOBAO_LIST_CLOSE_CHANNEL,
  coverSourceRank
} from '../../shared/taobao-search'
import { logger } from '../logger'
import { broadcastToWindows } from '../window-broadcast'
import { markImageSearchStarted, waitForImageSlot } from './queue'
import { loadTaobaoCover } from './image-payload'
import { parseTaobaoItems } from './items'
import type { TaobaoItem } from './items'
import type { TaobaoSession } from './session-view'
import type { TaobaoSearchContext } from './context'

/** Stop once the candidate pool has arrived; otherwise a short quiet window. */
const SETTLE_ITEMS = TAOBAO_CANDIDATE_ITEMS
const SETTLE_QUIET_MS = 12_000
/** A page with no 拍立淘 response must not hold the serial queue for 90s. */
const SETTLE_MAX_MS = 25_000

/** Structure-only: never log the cover URL itself, only its host and size. */
function coverHost(url: string): string {
  try { return new URL(url).hostname } catch { return 'invalid' }
}

/** `null` means no usable cover: no upload, no paid/anti-risk request. */
export async function runImageStage(
  ctx: TaobaoSearchContext,
  session: TaobaoSession,
  signal?: AbortSignal
): Promise<TaobaoItem[] | null> {
  await waitForImageSlot(signal)
  if (!ctx.preferredCoverUrl) {
    logger.debug('taobao.image', 'no preferred cover', { catalogNumber: ctx.catalogNumber })
    return null
  }
  const image = await loadTaobaoCover(ctx.preferredCoverUrl, signal)
  if (!image) {
    logger.warn('taobao.image', 'cover preprocessing produced no payload', { catalogNumber: ctx.catalogNumber })
    return null
  }
  // A Discogs OBI photo is a much worse 拍立淘 query than an official cover;
  // log the chosen source's rank so a bad visual match can be traced later.
  logger.debug('taobao.image', 'cover ready for upload', {
    catalogNumber: ctx.catalogNumber,
    coverHost: coverHost(ctx.preferredCoverUrl),
    coverRank: coverSourceRank(ctx.preferredCoverUrl),
    bytes: image.buffer.length,
    mimeType: image.mimeType
  })
  markImageSearchStarted()
  const outcome = await session.capture({
    parse: parseTaobaoItems,
    maxItems: TAOBAO_CANDIDATE_ITEMS,
    settle: (items, elapsedMs) =>
      items.length >= SETTLE_ITEMS ||
      (items.length > 0 && elapsedMs >= SETTLE_QUIET_MS) ||
      elapsedMs >= SETTLE_MAX_MS,
    timeoutMs: TAOBAO_LIMITS.imageTimeoutMs
  }, async () => {
    // Only now does the shared hidden view get reused: close any open in-app
    // list-page dialog so it cannot keep showing the previous catalog's page.
    broadcastToWindows(TAOBAO_LIST_CLOSE_CHANNEL)
    await session.navigate(TAOBAO_IMAGE_SEARCH_URL, signal)
    // Navigation replaces the page target: re-enable CDP agents before the
    // upload control is clicked, otherwise no Network events are emitted.
    if (!await session.refreshCapture()) {
      logger.warn('taobao.image', 'CDP agents unavailable after navigation', {
        catalogNumber: ctx.catalogNumber
      })
      return
    }
    const injected = await session.injectFile(image, signal)
    if (!injected) {
      logger.warn('taobao.image', 'upload control injection did not succeed', {
        catalogNumber: ctx.catalogNumber
      })
      return
    }
    // The page shows an image preview with a "按图片搜索" confirm button. The
    // result request only happens after clicking it.
    const confirmed = await session.confirmImageSearch()
    if (!confirmed) logger.warn('taobao.image', 'image search confirm button not found', {
      catalogNumber: ctx.catalogNumber
    })
    else session.armCapture(ctx.catalogNumber)
  }, signal)
  logger.debug('taobao.image', 'image stage finished', {
    catalogNumber: ctx.catalogNumber,
    matched: outcome.matched,
    responses: outcome.responses,
    diagnostics: outcome.diagnostics
  })
  return outcome.items
}
