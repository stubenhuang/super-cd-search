import { describe, it, expect, beforeEach } from 'vitest'
import type { FeishuSyncPayload } from '../src/shared/feishu'
import {
  LOCAL_IMAGE_MAX_BYTES,
  base64FromDataUrl,
  validateLocalImage
} from '../src/renderer/src/localImage'
import {
  detachLocalImages,
  getLocalImage,
  releaseLocalImages,
  resetLocalImageCache
} from '../src/main/feishu/local-image'

const DATA_URL = 'data:image/png;base64,aGVsbG8='

function payload(base64 = 'aGVsbG8='): FeishuSyncPayload {
  return {
    rows: [{
      catalogNumber: 'X-1',
      results: [],
      manual: {
        name: 'A',
        artist: 'B',
        details: { label: null, format: null, country: null, released: null, genre: null },
        coverUrl: null,
        priceCNY: null,
        priceUSD: null,
        localImage: { fileName: 'cover.png', mimeType: 'image/png', base64 }
      }
    }]
  }
}

describe('validateLocalImage', () => {
  it('accepts jpeg/png/webp within the 8MB cap', () => {
    for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
      expect(validateLocalImage({ type, size: 1024 })).toBeNull()
    }
  })

  it('rejects other formats, oversized and empty files', () => {
    expect(validateLocalImage({ type: 'image/gif', size: 10 })).toBe('unsupported')
    expect(validateLocalImage({ type: 'image/png', size: LOCAL_IMAGE_MAX_BYTES + 1 })).toBe('tooLarge')
    expect(validateLocalImage({ type: 'image/png', size: 0 })).toBe('empty')
    expect(validateLocalImage({ type: 'image/png' })).toBe('empty')
  })
})

describe('base64FromDataUrl', () => {
  it('extracts the payload and rejects malformed values', () => {
    expect(base64FromDataUrl(DATA_URL)).toBe('aGVsbG8=')
    expect(base64FromDataUrl('https://img/a.png')).toBeNull()
    expect(base64FromDataUrl('data:image/png,aGVsbG8=')).toBeNull()
    expect(base64FromDataUrl('data:image/png;base64,')).toBeNull()
  })
})

describe('session local-image cache', () => {
  beforeEach(() => resetLocalImageCache())

  it('detaches base64 bytes into a ref and keeps them in memory only', () => {
    const prepared = detachLocalImages(payload())
    const image = prepared.rows[0].manual?.localImage
    expect(image && 'ref' in image).toBe(true)
    expect(image && 'base64' in image).toBe(false)
    const stored = getLocalImage((image as { ref: string }).ref)
    expect(stored?.bytes.toString()).toBe('hello')
    expect(stored?.fileName).toBe('cover.png')
    // The original payload is left untouched (pure transform).
    expect(payload().rows[0].manual?.localImage).toHaveProperty('base64')
  })

  it('releases the bytes only for a finished payload', () => {
    const prepared = detachLocalImages(payload())
    const ref = (prepared.rows[0].manual?.localImage as { ref: string }).ref
    expect(getLocalImage(ref)).not.toBeNull()
    releaseLocalImages(prepared)
    expect(getLocalImage(ref)).toBeNull()
  })

  it('leaves malformed/empty uploads alone and is idempotent for refs', () => {
    const empty = detachLocalImages(payload(''))
    expect(empty.rows[0].manual?.localImage).toHaveProperty('base64')
    const prepared = detachLocalImages(payload())
    expect(detachLocalImages(prepared)).toEqual(prepared)
  })
})
