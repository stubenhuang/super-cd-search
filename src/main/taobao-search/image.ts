import { TAOBAO_IMAGE_SEARCH_URL, TAOBAO_LIMITS } from '../../shared/taobao-search'
import { logger } from '../logger'
import { markImageSearchStarted, waitForImageSlot } from './queue'
import { loadTaobaoCover } from './image-payload'
import { parseTaobaoItems } from './items'
import type { TaobaoItem } from './items'
import type { TaobaoSession } from './session-view'
import type { TaobaoSearchContext } from './context'

/** Enough rows for a CD price band; otherwise wait for a short quiet window. */
const SETTLE_ITEMS = 8
const SETTLE_QUIET_MS = 12_000
/** A page with no 拍立淘 response must not hold the serial queue for 90s. */
const SETTLE_MAX_MS = 25_000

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
  markImageSearchStarted()
  const outcome = await session.capture({
    parse: parseTaobaoItems,
    settle: (items, elapsedMs) =>
      items.length >= SETTLE_ITEMS ||
      (items.length > 0 && elapsedMs >= SETTLE_QUIET_MS) ||
      elapsedMs >= SETTLE_MAX_MS,
    timeoutMs: TAOBAO_LIMITS.imageTimeoutMs
  }, async () => {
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
    else session.armCapture()
  }, signal)
  logger.debug('taobao.image', 'image stage finished', {
    catalogNumber: ctx.catalogNumber,
    matched: outcome.matched,
    responses: outcome.responses,
    diagnostics: outcome.diagnostics
  })
  return outcome.items
}
