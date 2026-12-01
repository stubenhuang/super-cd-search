import { isValidFeishuFileToken } from '../../shared/listing'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import {
  downloadMedia,
  isFeishuConfigured,
  normalizeFeishuSettings,
  readFeishuSettings
} from './client'

/**
 * Covers uploaded from the 入库 dialog live in Feishu as attachments, not as
 * public URLs. This module is the single entry point for turning a file_token
 * into in-memory image bytes, shared by the renderer's cover loader and the
 * publish-page cover injector. Nothing is written to disk.
 */

const CACHE_TTL_MS = 30 * 60 * 1000
const CACHE_MAX = 200

export interface ListingAttachmentImage {
  buffer: Buffer
  mimeType: string
}

interface CachedImage extends ListingAttachmentImage {
  at: number
}

const cache = new Map<string, CachedImage>()
const inflight = new Map<string, Promise<ListingAttachmentImage | null>>()

/** Test hook: drop all module-level state between cases. */
export function resetAttachmentImageCache(): void {
  cache.clear()
  inflight.clear()
}

function remember(token: string, image: ListingAttachmentImage): void {
  cache.set(token, { ...image, at: Date.now() })
  const overflow = cache.size - CACHE_MAX
  if (overflow > 0) {
    for (const key of [...cache.keys()].slice(0, overflow)) cache.delete(key)
  }
}

/**
 * Never throws: a missing permission, an expired token or a non-image cell all
 * degrade to null so the listing page can still show its fallback placeholder.
 */
export async function loadAttachmentImage(token: string): Promise<ListingAttachmentImage | null> {
  if (!isValidFeishuFileToken(token)) return null
  const cached = cache.get(token)
  if (cached) {
    if (Date.now() - cached.at < CACHE_TTL_MS) return { buffer: cached.buffer, mimeType: cached.mimeType }
    cache.delete(token)
  }

  const existing = inflight.get(token)
  if (existing) return existing

  const raw = readFeishuSettings()
  if (!raw.enabled || !isFeishuConfigured(raw)) return null

  const promise = (async (): Promise<ListingAttachmentImage | null> => {
    try {
      const result = await downloadMedia(normalizeFeishuSettings(raw), token)
      const image = { buffer: result.bytes, mimeType: result.mimeType }
      remember(token, image)
      return image
    } catch (err) {
      logger.warn('listing.cover', 'failed to load Feishu cover attachment', {
        error: errorMessage(err)
      })
      return null
    }
  })()

  inflight.set(token, promise)
  void promise.then(() => inflight.delete(token), () => inflight.delete(token))
  return promise
}
