import { nativeImage } from 'electron'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import {
  CLARITY_ANALYSIS_EDGE,
  CLARITY_MAX_SOURCE_PIXELS,
  classifyClarity,
  fitAnalysisSize,
  measureSharpness,
  toLuma,
  unknownClarity,
  type CoverClarity
} from '../../shared/image-clarity'
import { IMAGE_DISK_TTL_MS, loadOriginalImage } from './index'

const MAX_CLARITY_CONCURRENCY = 2
const CLARITY_CACHE_LIMIT = 300
/** A failed download should be retried soon; a successful verdict can live as long as the disk bytes. */
const CLARITY_ERROR_TTL_MS = 60_000

interface CacheEntry {
  result: CoverClarity
  at: number
}

const clarityCache = new Map<string, CacheEntry>()
const clarityInflight = new Map<string, Promise<CoverClarity>>()
const analysisWaiters: Array<() => void> = []
let activeAnalyses = 0

/** Yield a tick before the synchronous nativeImage decode, with a small queue. */
async function withAnalysisSlot<T>(task: () => T): Promise<T> {
  if (activeAnalyses >= MAX_CLARITY_CONCURRENCY) {
    await new Promise<void>(resolve => analysisWaiters.push(resolve))
  }
  activeAnalyses++
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    return task()
  } finally {
    activeAnalyses = Math.max(0, activeAnalyses - 1)
    analysisWaiters.shift()?.()
  }
}

function cacheResult(url: string, result: CoverClarity): CoverClarity {
  clarityCache.delete(url)
  clarityCache.set(url, { result, at: Date.now() })
  if (clarityCache.size > CLARITY_CACHE_LIMIT) {
    const oldest = clarityCache.keys().next().value
    if (oldest !== undefined) clarityCache.delete(oldest)
  }
  return result
}

function cachedResult(url: string): CoverClarity | null {
  const entry = clarityCache.get(url)
  if (!entry) return null
  const failed = entry.result.status === 'error' || entry.result.reason === 'noImage'
  const ttl = failed ? CLARITY_ERROR_TTL_MS : IMAGE_DISK_TTL_MS
  if (Date.now() - entry.at >= ttl) {
    clarityCache.delete(url)
    return null
  }
  clarityCache.delete(url)
  clarityCache.set(url, entry)
  return entry.result
}

/** Only the host is logged: product image URLs can carry signed CDN tokens. */
function hostOf(url: string): string {
  try { return new URL(url).hostname } catch { return '' }
}

/**
 * Decode at most 256×256 pixels and compute the blur verdict. Never throws:
 * un-decodable bytes (SVG, HTML error bodies, ...), oversized sources and
 * flat/tiny images all degrade to an explicit `unknown` verdict.
 */
function decodeAndClassify(buffer: Buffer): CoverClarity {
  try {
    const image = nativeImage.createFromBuffer(buffer)
    if (image.isEmpty()) return unknownClarity('decodeFailed')
    const { width, height } = image.getSize()
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return unknownClarity('decodeFailed')
    }
    if (width * height > CLARITY_MAX_SOURCE_PIXELS) return unknownClarity('tooLarge', width, height)

    const target = fitAnalysisSize(width, height, CLARITY_ANALYSIS_EDGE)
    const resized = target.width !== width || target.height !== height
      ? image.resize({ width: target.width, height: target.height, quality: 'good' })
      : image
    const analysis = resized.getSize()
    const luma = toLuma(resized.toBitmap(), analysis.width, analysis.height)
    if (!luma) return unknownClarity('decodeFailed', width, height)
    const sharpness = measureSharpness(luma, analysis.width, analysis.height)
    if (!sharpness) return unknownClarity('tooSmall', width, height)
    return classifyClarity({ width, height, ...sharpness })
  } catch (err) {
    logger.warn('image.clarity', 'failed to decode cover', { reason: 'decodeFailed', error: errorMessage(err) })
    return unknownClarity('decodeFailed')
  }
}

/** Clarity verdict for one cover URL; shared by all open archive dialogs. */
export function analyzeCoverClarity(url: string, allowPrivateNetwork = false): Promise<CoverClarity> {
  const cached = cachedResult(url)
  if (cached) return Promise.resolve(cached)
  const existing = clarityInflight.get(url)
  if (existing) return existing

  const promise = (async () => {
    let result: CoverClarity
    try {
      const original = await loadOriginalImage(url, allowPrivateNetwork)
      if (!original) {
        result = unknownClarity('noImage')
      } else {
        result = await withAnalysisSlot(() => decodeAndClassify(original.buffer))
        logger.debug('image.clarity', 'analyzed cover', {
          host: hostOf(url),
          width: result.width,
          height: result.height,
          bytes: original.buffer.length,
          level: result.level,
          resolutionTier: result.resolutionTier,
          laplacianVariance: Math.round(result.laplacianVariance),
          blurScore: result.blurScore
        })
      }
    } catch (err) {
      logger.warn('image.clarity', 'failed to analyze cover', { host: hostOf(url), error: errorMessage(err) })
      result = unknownClarity('decodeFailed')
    }
    return cacheResult(url, result)
  })()

  clarityInflight.set(url, promise)
  const cleanup = () => { clarityInflight.delete(url) }
  void promise.then(cleanup, cleanup)
  return promise
}

/** Original (lossless) bytes for the zoomable big-image preview. */
export async function getOriginalCover(
  url: string,
  allowPrivateNetwork = false
): Promise<{ base64: string; mimeType: string } | null> {
  const original = await loadOriginalImage(url, allowPrivateNetwork)
  if (!original) return null
  return { base64: original.buffer.toString('base64'), mimeType: original.mimeType }
}

/** Test hook: drop every cached verdict and in-flight analysis. */
export function resetClarityCache(): void {
  clarityCache.clear()
  clarityInflight.clear()
  analysisWaiters.splice(0, analysisWaiters.length)
  activeAnalyses = 0
}
