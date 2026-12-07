import { isValidFeishuFileToken } from '../../shared/listing'
import {
  IMAGE_DISK_TTL_MS,
  processImageForSize,
  readImageDiskCache,
  writeImageDiskCache,
  type DownloadImageResult
} from '../image'
import { logger } from '../logger'
import { errorMessage } from '../../shared/utils'
import { loadAttachmentImage } from './attachment-image'

/**
 * Small JPEG thumbnails of Feishu attachment covers for the 上架 list/drawer.
 *
 * `loadAttachmentImage` stays untouched: the cover injector still gets the
 * attachment bytes from Feishu and writes nothing to disk (it squares them
 * in memory before injection, see listing/cover-injector.ts). Here the ORIGINAL
 * bytes are stored under a namespaced key in the shared image-cache (one file
 * per token, shared across sizes), while resized results live in a bounded
 * memory LRU.
 */
const CACHE_MAX = 200
const DEFAULT_SIZE = 160
const MIN_SIZE = 32
const MAX_SIZE = 1000
const MAX_CONCURRENT_RESIZE = 2

interface CachedThumbnail {
  result: DownloadImageResult
  at: number
}

const memory = new Map<string, CachedThumbnail>()
const inflight = new Map<string, Promise<DownloadImageResult | null>>()
const resizeWaiters: Array<() => void> = []
let activeResizes = 0

/** Distinct from `sha1(url)` so attachment and URL files share a dir, not a key. */
export function attachmentDiskKey(token: string): string {
  return `feishu-attachment:${token}`
}

/** Never let a malformed IPC payload request a huge resize. */
export function normalizeAttachmentSize(size: unknown): number {
  const parsed = typeof size === 'number' && Number.isFinite(size) ? size : DEFAULT_SIZE
  return Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(parsed)))
}

function memoryKey(token: string, size: number): string {
  return `${size}:${token}`
}

function remember(key: string, result: DownloadImageResult): void {
  memory.delete(key)
  memory.set(key, { result, at: Date.now() })
  const overflow = memory.size - CACHE_MAX
  if (overflow > 0) {
    for (const key of [...memory.keys()].slice(0, overflow)) memory.delete(key)
  }
}

/** `readDiskCache` maps old `.bin` files to application/octet-stream; fix that. */
function sniffMimeType(buffer: Buffer, declared: string): string {
  if (declared.startsWith('image/')) return declared
  const head = (start: number, text: string): boolean =>
    buffer.length >= start + text.length && buffer.toString('ascii', start, start + text.length) === text
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  // 0x89 has the high bit set, so compare bytes instead of an ASCII string.
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (head(0, 'GIF')) return 'image/gif'
  if (head(0, 'RIFF') && head(8, 'WEBP')) return 'image/webp'
  if (head(0, 'BM')) return 'image/bmp'
  return declared
}

/** Yield a tick before the synchronous nativeImage.resize, with a small queue. */
async function withResizeSlot<T>(task: () => T): Promise<T> {
  if (activeResizes >= MAX_CONCURRENT_RESIZE) {
    await new Promise<void>(resolve => resizeWaiters.push(resolve))
  }
  activeResizes++
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    return task()
  } finally {
    activeResizes = Math.max(0, activeResizes - 1)
    resizeWaiters.shift()?.()
  }
}

/**
 * Never throws: a missing token, no disk cache and a failed download all
 * degrade to null so `useCoverImage` can still fall back to a cover URL.
 */
export async function loadAttachmentThumbnail(
  token: string,
  size: number
): Promise<DownloadImageResult | null> {
  if (!isValidFeishuFileToken(token)) return null
  const normalized = normalizeAttachmentSize(size)
  const key = memoryKey(token, normalized)
  const cached = memory.get(key)
  if (cached) {
    if (Date.now() - cached.at < IMAGE_DISK_TTL_MS) {
      memory.delete(key)
      memory.set(key, cached)
      return cached.result
    }
    memory.delete(key)
  }
  const existing = inflight.get(key)
  if (existing) return existing

  const promise = (async (): Promise<DownloadImageResult | null> => {
    const storageKey = attachmentDiskKey(token)
    let image: { buffer: Buffer; mimeType: string } | null = null
    try {
      image = await readImageDiskCache(storageKey)
    } catch (err) {
      logger.warn('listing.cover', 'attachment thumbnail disk read failed', { error: errorMessage(err) })
    }
    if (!image) {
      const loaded = await loadAttachmentImage(token)
      if (!loaded) return null
      image = { buffer: loaded.buffer, mimeType: loaded.mimeType }
      // Best-effort: a failed write only costs a future re-download.
      await writeImageDiskCache(storageKey, image.buffer, image.mimeType)
    }
    const mimeType = sniffMimeType(image.buffer, image.mimeType)
    const result = await withResizeSlot(() => processImageForSize(image.buffer, mimeType, normalized))
    remember(key, result)
    return result
  })().catch(err => {
    logger.warn('listing.cover', 'attachment thumbnail failed', { error: errorMessage(err), size: normalized })
    return null
  })

  inflight.set(key, promise)
  void promise.then(() => inflight.delete(key), () => inflight.delete(key))
  return promise
}

/** Test hook: drop all module-level state between cases. */
export function resetAttachmentThumbnailCache(): void {
  memory.clear()
  inflight.clear()
  resizeWaiters.length = 0
  activeResizes = 0
}
