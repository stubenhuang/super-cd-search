import { nativeImage } from 'electron'
import { LOCAL_IMAGE_MAX_BYTES } from '../../shared/image'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'

/**
 * Port of `image_test/square_image.py` make_square() for 1:1 covers:
 * no crop, no stretch — pad the shorter side with pure white, centered.
 * Both upload-like exits share it: 入库 bytes before they enter Feishu
 * (media.ts) and 上架 file-chooser injection (listing/cover-injector.ts).
 * UI thumbnails keep the original aspect ratio.
 */

/** Longest side before padding; the squared cover is at most 800 × 800. */
export const COVER_MAX_SIDE = 800
export const COVER_JPEG_QUALITY = 90
export const COVER_MIME_TYPE = 'image/jpeg'
/** Guard against an accidental huge Buffer.alloc from malformed dimensions. */
export const MAX_PAD_SIDE = 1000

export interface PaddedBitmap {
  bitmap: Buffer
  side: number
  changed: boolean
}

function validDimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

/**
 * Pure pixel algorithm: `bitmap` is raw 4-channel data as returned by
 * `nativeImage.toBitmap()`. White is 0xff on every channel, so the
 * platform-dependent RGBA/BGRA order does not matter; alpha is the 4th byte
 * in both. Half-transparent pixels are composited onto white; the output is
 * fully opaque. Never mutates the input.
 */
export function padBitmapToSquare(
  bitmap: Buffer,
  width: number,
  height: number,
  premultiplied = true
): PaddedBitmap | null {
  if (!validDimension(width) || !validDimension(height)) return null
  const side = Math.max(width, height)
  if (side > MAX_PAD_SIDE) return null
  if (bitmap.length !== width * height * 4) return null
  if (width === height) return { bitmap, side, changed: false }

  const out = Buffer.alloc(side * side * 4, 0xff)
  // Integer division by 2: an odd difference leaves one extra pixel on the
  // right / bottom, exactly like the Pillow reference.
  const dx = Math.floor((side - width) / 2)
  const dy = Math.floor((side - height) / 2)

  for (let y = 0; y < height; y++) {
    const srcRow = y * width * 4
    const dstRow = ((y + dy) * side + dx) * 4
    for (let x = 0; x < width; x++) {
      const src = srcRow + x * 4
      const dst = dstRow + x * 4
      const alpha = bitmap[src + 3]
      if (alpha === 0) continue // already pure white and opaque
      if (alpha === 255) {
        out[dst] = bitmap[src]
        out[dst + 1] = bitmap[src + 1]
        out[dst + 2] = bitmap[src + 2]
        out[dst + 3] = 255
        continue
      }
      for (let channel = 0; channel < 3; channel++) {
        const value = premultiplied
          ? Math.min(255, bitmap[src + channel] + (255 - alpha))
          : Math.round((bitmap[src + channel] * alpha + 255 * (255 - alpha)) / 255)
        out[dst + channel] = value
      }
      out[dst + 3] = 255
    }
  }

  return { bitmap: out, side, changed: true }
}

export interface SquaredCover {
  bytes: Buffer
  mimeType: 'image/jpeg'
  width: number
  height: number
  side: number
  resized: boolean
  padded: boolean
}

/**
 * Decode, cap the longest side, pad to 1:1 and encode as one JPEG. Never
 * throws: any decode/pad/encode failure returns null so the caller can fall
 * back to the original bytes and a failed cover never blocks 入库.
 */
export function squareCoverImage(bytes: Buffer, maxSide = COVER_MAX_SIDE): SquaredCover | null {
  try {
    if (!bytes || bytes.length === 0) return null
    let image = nativeImage.createFromBuffer(bytes)
    if (!image || image.isEmpty()) return null
    const size = image.getSize()
    if (!validDimension(size.width) || !validDimension(size.height)) return null

    const scale = Math.min(1, maxSide / Math.max(size.width, size.height))
    let resized = false
    if (scale < 1) {
      // Pass both dimensions: asking for one side lets Electron round on its own.
      image = image.resize({
        width: Math.max(1, Math.round(size.width * scale)),
        height: Math.max(1, Math.round(size.height * scale))
      })
      resized = true
    }

    const finalSize = image.getSize()
    const width = finalSize.width
    const height = finalSize.height
    if (!validDimension(width) || !validDimension(height)) return null
    const padded = padBitmapToSquare(image.toBitmap(), width, height)
    if (!padded || padded.side > maxSide) return null

    const squared = nativeImage.createFromBitmap(padded.bitmap, {
      width: padded.side,
      height: padded.side
    })
    const jpeg = squared.toJPEG(COVER_JPEG_QUALITY)
    if (!jpeg || jpeg.length === 0 || jpeg.length > LOCAL_IMAGE_MAX_BYTES) return null

    logger.debug('feishu.coverSquare', 'squared cover', {
      width, height, side: padded.side, resized, padded: padded.changed, bytes: jpeg.length
    })
    return {
      bytes: jpeg,
      mimeType: COVER_MIME_TYPE,
      width,
      height,
      side: padded.side,
      resized,
      padded: padded.changed
    }
  } catch (err) {
    logger.warn('feishu.coverSquare', 'failed to square cover, using original bytes', {
      error: errorMessage(err)
    })
    return null
  }
}

/** Keep file names consistent with the (always JPEG) upload bytes. */
export function replaceImageExtension(fileName: string, ext: string): string {
  const stem = fileName.replace(/\.[^./\\]+$/, '') || 'image'
  return `${stem}.${ext}`
}
