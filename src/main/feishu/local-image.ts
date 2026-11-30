import { randomUUID } from 'crypto'
import type {
  FeishuLocalImage,
  FeishuLocalImageRef,
  FeishuSyncPayload
} from '../../shared/feishu'
import { logger } from '../logger'

/**
 * Session-only cache for locally uploaded 入库 images.
 *
 * The renderer sends base64 bytes once; the main process detaches them into
 * this bounded in-memory map and the sync payload then carries only a `ref`.
 * Nothing is written to disk. Failed tasks keep their bytes so 重试 can reuse
 * them; successful tasks release theirs.
 */

interface CachedLocalImage {
  fileName: string
  mimeType: string
  bytes: Buffer
  at: number
}

const LOCAL_IMAGE_CACHE_MAX = 10
const LOCAL_IMAGE_TTL_MS = 30 * 60 * 1000

const cache = new Map<string, CachedLocalImage>()

export interface StoredLocalImage {
  fileName: string
  mimeType: string
  bytes: Buffer
}

/** Test hook: drop all session state between cases. */
export function resetLocalImageCache(): void {
  cache.clear()
}

function purge(now: number = Date.now()): void {
  for (const [ref, entry] of cache) {
    if (now - entry.at > LOCAL_IMAGE_TTL_MS) cache.delete(ref)
  }
  const overflow = cache.size - LOCAL_IMAGE_CACHE_MAX
  if (overflow > 0) {
    for (const ref of [...cache.keys()].slice(0, overflow)) cache.delete(ref)
  }
}

function isUpload(value: unknown): value is FeishuLocalImage {
  if (!value || typeof value !== 'object') return false
  const image = value as Partial<FeishuLocalImage>
  return typeof image.base64 === 'string' && image.base64.length > 0 &&
    typeof image.fileName === 'string' && typeof image.mimeType === 'string'
}

function isRef(value: unknown): value is FeishuLocalImageRef {
  return !!value && typeof value === 'object' && typeof (value as FeishuLocalImageRef).ref === 'string'
}

/**
 * Replace every base64 image in the payload with an in-memory reference.
 * Malformed/empty payloads are left as-is so a bad image never breaks a sync.
 */
export function detachLocalImages(payload: FeishuSyncPayload): FeishuSyncPayload {
  purge()
  const rows = payload.rows.map(row => {
    const manual = row.manual
    if (!manual || !isUpload(manual.localImage)) return row
    let bytes: Buffer
    try {
      bytes = Buffer.from(manual.localImage.base64, 'base64')
    } catch {
      return row
    }
    if (bytes.length === 0) return row
    const ref = randomUUID()
    cache.set(ref, {
      fileName: manual.localImage.fileName,
      mimeType: manual.localImage.mimeType,
      bytes,
      at: Date.now()
    })
    return {
      ...row,
      manual: {
        ...manual,
        localImage: {
          ref,
          fileName: manual.localImage.fileName,
          mimeType: manual.localImage.mimeType
        } satisfies FeishuLocalImageRef
      }
    }
  })
  return { ...payload, rows }
}

export function getLocalImage(ref: string): StoredLocalImage | null {
  const entry = cache.get(ref)
  return entry ? { fileName: entry.fileName, mimeType: entry.mimeType, bytes: entry.bytes } : null
}

/** Release images belonging to one finished payload (only called on success). */
export function releaseLocalImages(payload: FeishuSyncPayload): void {
  for (const row of payload.rows) {
    const image = row.manual?.localImage
    if (isRef(image)) {
      cache.delete(image.ref)
      logger.debug('feishu.localImage', 'released session image', { ref: image.ref })
    }
  }
}
