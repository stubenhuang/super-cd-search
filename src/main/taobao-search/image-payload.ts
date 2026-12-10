import { nativeImage } from 'electron'
import { COVER_MIME_TYPE } from '../feishu/cover-square'
import { fetchImageBuffer } from '../image'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import { withTimeout } from '../browser/abort'
import type { InjectionImage } from './session-view'

const DEFAULT_MAX_SIDE = 800
const DEFAULT_MAX_BYTES = 500_000
const JPEG_QUALITIES = [90, 85, 80, 75, 70]

/**
 * Center-crop to 1:1 and resize to 800x800 so desk backgrounds / letterboxing
 * do not dominate the 拍立淘 feature vector. Unlike `squareCoverImage` (which
 * pads with white), this crops. All bytes stay in memory.
 */
export function cropToSquareJpeg(
  bytes: Buffer,
  maxSide = DEFAULT_MAX_SIDE,
  maxBytes = DEFAULT_MAX_BYTES
): InjectionImage | null {
  try {
    const source = nativeImage.createFromBuffer(bytes)
    if (source.isEmpty()) return null
    const { width, height } = source.getSize()
    if (width <= 0 || height <= 0) return null
    const side = Math.min(width, height)
    const cropped = width === height ? source : source.crop({
      x: Math.floor((width - side) / 2),
      y: Math.floor((height - side) / 2),
      width: side,
      height: side
    })
    const squared = side === maxSide ? cropped : cropped.resize({ width: maxSide, height: maxSide })
    for (const quality of JPEG_QUALITIES) {
      const buffer = squared.toJPEG(quality)
      if (buffer.length <= maxBytes) return { buffer, mimeType: COVER_MIME_TYPE }
    }
    logger.warn('taobao.image', 'squared cover exceeds size budget', { bytes: squared.toJPEG(70).length })
    return null
  } catch (err) {
    logger.warn('taobao.image', 'cover preprocessing failed', { error: errorMessage(err) })
    return null
  }
}

export async function loadTaobaoCover(url: string, signal?: AbortSignal): Promise<InjectionImage | null> {
  const fetched = await withTimeout(async () => {
    const image = await fetchImageBuffer(url, false)
    return image ? cropToSquareJpeg(image.buffer) : null
  }, 30_000, '淘宝封面下载或预处理超时', signal)
  if (!fetched) logger.warn('taobao.image', 'no usable cover bytes')
  return fetched
}
