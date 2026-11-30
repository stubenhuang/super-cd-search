/**
 * Normalizes every way a user can supply an 入库 image (file picker, paste,
 * clipboard button, drag & drop) into the single `LocalImageDraft` the dialog
 * already knows how to preview, draft-restore and upload.
 *
 * Pure helpers are kept free of DOM access so they can be unit tested under
 * Node; only `toLocalImageDraft` reaches for browser APIs.
 */
import { LOCAL_IMAGE_MAX_BYTES } from '../../shared/image'
import {
  isSupportedLocalImageType,
  readLocalImageFile,
  type LocalImageDraft,
  type LocalImageMimeType
} from './localImage'

export type ImageInputSource = 'file' | 'paste' | 'clipboard' | 'drop'

export type ImageInputError =
  | 'unsupported'
  | 'tooLarge'
  | 'empty'
  | 'readFailed'
  | 'convertFailed'

export interface ImageItemLike {
  kind?: string
  type?: string
  getAsFile?: () => File | null
}

/** Structural subset of `DataTransfer` / `ClipboardEvent.clipboardData`. */
export interface ImageTransferLike {
  items?: ArrayLike<ImageItemLike>
  files?: ArrayLike<File>
}

const EXTENSION_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  bmp: 'image/bmp',
  gif: 'image/gif',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif'
}

/** SVG is not a bitmap and may carry scripts, so it is never accepted. */
export function isBitmapMimeType(mimeType: string): boolean {
  return mimeType.startsWith('image/') &&
    mimeType !== 'image/svg+xml' &&
    mimeType !== 'image/svg'
}

/** Dropped files on some platforms arrive with an empty `type`. */
export function resolveImageMimeType(file: { type?: string; name?: string }): string {
  const type = (file.type ?? '').toLowerCase()
  if (type.startsWith('image/')) return type
  const extension = (file.name ?? '').split('.').pop()?.toLowerCase() ?? ''
  return EXTENSION_MIME[extension] ?? type
}

/**
 * First bitmap only. `text/html`, plain text, image URLs and any extra images
 * are ignored so a mixed clipboard never hijacks a normal text paste.
 */
export function pickFirstImageFile(transfer: ImageTransferLike | null | undefined): File | null {
  const items = transfer?.items
  if (items) {
    for (let index = 0; index < items.length; index++) {
      const item = items[index]
      if (!item || (item.kind && item.kind !== 'file')) continue
      if (!isBitmapMimeType((item.type ?? '').toLowerCase())) continue
      const file = item.getAsFile?.() ?? null
      if (file) return file
    }
  }
  const files = transfer?.files
  if (files) {
    for (let index = 0; index < files.length; index++) {
      const file = files[index]
      if (file && isBitmapMimeType(resolveImageMimeType(file))) return file
    }
  }
  return null
}

export interface ImageInputClassification {
  mimeType: string
  /** Non-whitelist bitmaps are re-encoded as PNG before they enter the draft. */
  convert: boolean
}

export function classifyImageInput(
  input: { type?: string; name?: string; size?: number }
): ImageInputClassification | ImageInputError {
  const mimeType = resolveImageMimeType(input)
  if (!isBitmapMimeType(mimeType)) return 'unsupported'
  const size = input.size
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return 'empty'
  if (size > LOCAL_IMAGE_MAX_BYTES) return 'tooLarge'
  return { mimeType, convert: !isSupportedLocalImageType(mimeType) }
}

/** Byte length of a base64 data URL payload; null when malformed. */
export function dataUrlByteLength(dataUrl: string): number | null {
  const comma = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || comma < 0) return null
  if (!dataUrl.slice(0, comma).endsWith(';base64')) return null
  const payload = dataUrl.slice(comma + 1).replace(/\s/g, '')
  if (!payload || !/^[A-Za-z0-9+/=]+$/.test(payload)) return null
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.floor(payload.length * 3 / 4) - padding
}

/** FileReader can emit a wrong/empty MIME header; the draft must carry ours. */
export function withMimeHeader(dataUrl: string, mimeType: string): string {
  const comma = dataUrl.indexOf(',')
  return comma < 0 ? dataUrl : `data:${mimeType};base64,${dataUrl.slice(comma + 1)}`
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** Paste / clipboard images have no filename, but Feishu upload_all needs one. */
export function imageInputFileName(
  source: ImageInputSource,
  mimeType: LocalImageMimeType,
  now: Date = new Date(),
  originalName = ''
): string {
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png'
  if (source === 'file') return originalName || `image.${extension}`
  if (source === 'drop') {
    const stem = originalName.replace(/\.[^.]+$/, '') || 'image'
    return `${stem}.${extension}`
  }
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${source === 'paste' ? 'pasted' : 'clipboard'}-${stamp}.${extension}`
}

export type ImageInputOutcome =
  | { ok: true; draft: LocalImageDraft }
  | { ok: false; error: ImageInputError }

/**
 * Validate an existing data URL (from FileReader, canvas or the clipboard IPC)
 * and wrap it as a draft. Re-checks the size because PNG conversion can inflate
 * a small JPEG well past the 8 MB cap.
 */
export function draftFromDataUrl(
  dataUrl: string,
  source: ImageInputSource,
  now: Date = new Date(),
  mimeType: LocalImageMimeType = 'image/png',
  originalName = ''
): ImageInputOutcome {
  const bytes = dataUrlByteLength(dataUrl)
  if (bytes === null) return { ok: false, error: 'readFailed' }
  if (bytes === 0) return { ok: false, error: 'empty' }
  if (bytes > LOCAL_IMAGE_MAX_BYTES) return { ok: false, error: 'tooLarge' }
  return {
    ok: true,
    draft: {
      fileName: imageInputFileName(source, mimeType, now, originalName),
      mimeType,
      dataUrl
    }
  }
}

/** Re-encode a decodable bitmap as PNG (first frame for animated formats). */
export async function convertToPngDataUrl(blob: Blob): Promise<string> {
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('2d canvas context unavailable')
    context.drawImage(bitmap, 0, 0)
    return canvas.toDataURL('image/png')
  } finally {
    bitmap.close()
  }
}

/** Single entry point for every image input path in the dialog. */
export async function toLocalImageDraft(
  file: File,
  source: ImageInputSource,
  now: Date = new Date()
): Promise<ImageInputOutcome> {
  const classification = classifyImageInput(file)
  if (typeof classification === 'string') return { ok: false, error: classification }

  let dataUrl: string
  let mimeType: LocalImageMimeType
  if (classification.convert) {
    try {
      dataUrl = await convertToPngDataUrl(file)
      mimeType = 'image/png'
    } catch {
      return { ok: false, error: 'convertFailed' }
    }
  } else {
    try {
      dataUrl = await readLocalImageFile(file)
      mimeType = classification.mimeType as LocalImageMimeType
      dataUrl = withMimeHeader(dataUrl, mimeType)
    } catch {
      return { ok: false, error: 'readFailed' }
    }
  }
  return draftFromDataUrl(dataUrl, source, now, mimeType, file.name)
}
