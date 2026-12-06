import { nativeImage } from 'electron'
import { errorMessage } from '../../shared/utils'
import { isValidResolution, type ImageResolution } from '../../shared/image-resolution'
import { logger } from '../logger'
import { IMAGE_DISK_TTL_MS, loadOriginalImage } from './index'

const MAX_DECODE_CONCURRENCY = 2
const CACHE_LIMIT = 300
/** A failed download / decode should be retried soon; a valid size can live as long as the disk bytes. */
const ERROR_TTL_MS = 60_000

interface CacheEntry {
  result: ImageResolution | null
  at: number
}

const resolutionCache = new Map<string, CacheEntry>()
const resolutionInflight = new Map<string, Promise<ImageResolution | null>>()
const decodeWaiters: Array<() => void> = []
let activeDecodes = 0

/** Yield a tick before the synchronous nativeImage decode, with a small queue. */
export async function withDecodeSlot<T>(task: () => T): Promise<T> {
  if (activeDecodes >= MAX_DECODE_CONCURRENCY) {
    await new Promise<void>(resolve => decodeWaiters.push(resolve))
  }
  activeDecodes++
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    return task()
  } finally {
    activeDecodes = Math.max(0, activeDecodes - 1)
    decodeWaiters.shift()?.()
  }
}

function cacheResult(url: string, result: ImageResolution | null): ImageResolution | null {
  resolutionCache.delete(url)
  resolutionCache.set(url, { result, at: Date.now() })
  if (resolutionCache.size > CACHE_LIMIT) {
    const oldest = resolutionCache.keys().next().value
    if (oldest !== undefined) resolutionCache.delete(oldest)
  }
  return result
}

function cachedResult(url: string): ImageResolution | null | undefined {
  const entry = resolutionCache.get(url)
  if (!entry) return undefined
  const ttl = entry.result ? IMAGE_DISK_TTL_MS : ERROR_TTL_MS
  if (Date.now() - entry.at >= ttl) {
    resolutionCache.delete(url)
    return undefined
  }
  resolutionCache.delete(url)
  resolutionCache.set(url, entry)
  return entry.result
}

/** Only the host is logged: product image URLs can carry signed CDN tokens. */
function hostOf(url: string): string {
  try { return new URL(url).hostname } catch { return '' }
}

/** Decode just the header dimensions; never throws on un-decodable bytes. */
function decodeSize(buffer: Buffer): ImageResolution | null {
  try {
    const image = nativeImage.createFromBuffer(buffer)
    if (image.isEmpty()) return null
    const size = image.getSize()
    return isValidResolution(size) ? { width: size.width, height: size.height } : null
  } catch (err) {
    logger.warn('image.resolution', 'failed to decode cover', { error: errorMessage(err) })
    return null
  }
}

/** Original resolution for one cover URL; shared by all open archive dialogs. */
export function getCoverResolution(url: string, allowPrivateNetwork = false): Promise<ImageResolution | null> {
  const cached = cachedResult(url)
  if (cached !== undefined) return Promise.resolve(cached)
  const existing = resolutionInflight.get(url)
  if (existing) return existing

  const promise = (async () => {
    let result: ImageResolution | null = null
    try {
      const original = await loadOriginalImage(url, allowPrivateNetwork)
      if (original) {
        result = await withDecodeSlot(() => decodeSize(original.buffer))
        logger.debug('image.resolution', 'read cover size', {
          host: hostOf(url),
          width: result?.width ?? 0,
          height: result?.height ?? 0,
          bytes: original.buffer.length
        })
      }
    } catch (err) {
      logger.warn('image.resolution', 'failed to read cover size', { host: hostOf(url), error: errorMessage(err) })
    }
    return cacheResult(url, result)
  })()

  resolutionInflight.set(url, promise)
  const cleanup = () => { resolutionInflight.delete(url) }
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

/** Test hook: drop every cached size and in-flight read. */
export function resetResolutionCache(): void {
  resolutionCache.clear()
  resolutionInflight.clear()
  decodeWaiters.splice(0, decodeWaiters.length)
  activeDecodes = 0
}
