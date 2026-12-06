import type { QueryResult, RawItem } from '../../shared/types'
import { notFound, queryError, withRawItems } from './types'
import { runPlatformQuery } from './runner'
import { searchLensVisualMatches, ApifyClientError } from '../apify/client'
import { selectTaobaoCandidates, type TaobaoCandidate } from '../apify/lens-rows'
import { fetchImageBuffer, loadOriginalImage } from '../image'
import { compareBitmaps, decodeBitmap, DHASH_MATCH_THRESHOLD } from '../image/dhash'
import { withDecodeSlot } from '../image/resolution'
import { isTimeoutError, throwIfAborted, withTimeout } from '../browser/abort'
import { getSetting } from '../settings'
import { resolveApifySettings } from '../../shared/apify'
import { logger } from '../logger'

/** Bound the number of alicdn main images we download for one cover. */
const MAX_DHASH_CANDIDATES = 8
const COMPARE_TIMEOUT_MS = 60_000

interface ComparedCandidate {
  candidate: TaobaoCandidate
  distance: number
  confidence: number
}

function hostOf(url: string): string {
  try { return new URL(url).hostname } catch { return '' }
}

function candidateRows(compared: readonly ComparedCandidate[]): RawItem[] {
  return compared.map(({ candidate, distance, confidence }) => ({
    title: candidate.title,
    itemId: candidate.itemId,
    source: candidate.source,
    url: candidate.link,
    mirrorUrl: candidate.mirrorUrl,
    coverUrl: candidate.imageUrl,
    position: candidate.position,
    dhashDistance: distance,
    confidence: Number(confidence.toFixed(4))
  }))
}

/**
 * Compare the phase-one cover with the alicdn main image of every Taobao mirror
 * candidate. Returns the comparison rows so the detail panel can explain why a
 * listing was (or was not) accepted. All network paths are abort-aware and
 * bounded by one wall-clock ceiling.
 */
async function compareCoverWithCandidates(
  coverUrl: string,
  candidates: readonly TaobaoCandidate[],
  signal?: AbortSignal
): Promise<ComparedCandidate[]> {
  return withTimeout(async (runSignal) => {
    throwIfAborted(runSignal)
    const cover = await loadOriginalImage(coverUrl, false)
    const coverBitmap = cover ? await withDecodeSlot(() => decodeBitmap(cover.buffer)) : null
    if (!coverBitmap) {
      logger.warn('queries.taobao', 'cover decode failed', { host: hostOf(coverUrl) })
      return []
    }

    const compared = await Promise.all(candidates.map(async (candidate): Promise<ComparedCandidate | null> => {
      try {
        const image = await fetchImageBuffer(candidate.imageUrl, false)
        if (!image) return null
        const bitmap = await withDecodeSlot(() => decodeBitmap(image.buffer))
        if (!bitmap) {
          logger.debug('queries.taobao', 'candidate decode failed', { host: hostOf(candidate.imageUrl), itemId: candidate.itemId })
          return null
        }
        const { distance, confidence } = compareBitmaps(coverBitmap, bitmap)
        logger.debug('queries.taobao', 'dhash compare', {
          host: hostOf(candidate.imageUrl), itemId: candidate.itemId, distance, confidence: Number(confidence.toFixed(4))
        })
        return { candidate, distance, confidence }
      } catch (err) {
        logger.warn('queries.taobao', 'candidate image fetch failed', { host: hostOf(candidate.imageUrl), itemId: candidate.itemId, error: err instanceof Error ? err.message : 'unknown' })
        return null
      }
    }))
    throwIfAborted(runSignal)
    return compared.filter((row): row is ComparedCandidate => row !== null)
  }, COMPARE_TIMEOUT_MS, '淘宝主图比对超时', signal)
}

/**
 * Taobao source: cover image -> Lens visual_matches -> Taobao/Tmall mirror rows
 * -> item id -> alicdn main image -> local perceptual-hash edition match.
 * The result carries identity only (no price): the chain cannot reliably read a
 * CNY price, and returning a wrong price range was the reason for the change.
 */
export function queryTaobao(
  catalogNumber: string,
  coverUrl: string,
  signal?: AbortSignal
): Promise<QueryResult> {
  return runPlatformQuery(catalogNumber, signal, {
    platform: 'taobao',
    tag: 'queries.taobao',
    // Lens visual_matches + dHash identity, no price. Busts keyword-era cache.
    cacheContext: 'apify-taobao-v6',
    mapError: (err) => {
      if (isTimeoutError(err) || err instanceof ApifyClientError) {
        return queryError('taobao', err instanceof Error ? err.message : '淘宝图搜失败，请稍后重试')
      }
      return queryError('taobao', err instanceof Error ? err.message : 'Unknown error')
    },
    run: async (runSignal) => {
      const settings = resolveApifySettings(getSetting('apify'))
      const rows = await searchLensVisualMatches(coverUrl, runSignal)
      const candidates = selectTaobaoCandidates(rows, MAX_DHASH_CANDIDATES)
      logger.debug('queries.taobao', 'lens candidates', {
        catalogNumber,
        coverHost: hostOf(coverUrl),
        rows: rows.length,
        candidates: candidates.length,
        maxResults: settings.num
      })
      if (candidates.length === 0) {
        return { ...notFound('taobao'), error: '未找到淘宝/天猫镜像站的 Lens 视觉匹配结果' }
      }

      const compared = await compareCoverWithCandidates(coverUrl, candidates, runSignal)
      if (compared.length === 0) {
        return { ...notFound('taobao'), error: '封面或商品主图无法下载，无法定版' }
      }
      const best = compared.reduce((winner, row) =>
        row.distance < winner.distance ||
        (row.distance === winner.distance && (row.candidate.position ?? Infinity) < (winner.candidate.position ?? Infinity))
          ? row : winner)
      const rawItems = candidateRows(compared)
      if (best.distance > DHASH_MATCH_THRESHOLD) {
        logger.debug('queries.taobao', 'no same-edition match', { catalogNumber, bestDistance: best.distance })
        return withRawItems({ ...notFound('taobao'), error: '未找到与封面同版的淘宝商品主图' }, rawItems)
      }

      logger.debug('queries.taobao', 'taobao edition resolved', { catalogNumber, itemId: best.candidate.itemId, distance: best.distance })
      const result: QueryResult = {
        platform: 'taobao',
        name: best.candidate.title?.slice(0, 200) ?? null,
        artist: null,
        priceMin: null,
        priceMax: null,
        coverUrl: best.candidate.imageUrl,
        link: best.candidate.link,
        status: 'found'
      }
      return withRawItems(result, rawItems)
    }
  })
}
