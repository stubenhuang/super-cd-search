import { LOCAL_IMAGE_MAX_BYTES } from '../../shared/image'

/**
 * Helpers for a locally uploaded 入库 image. The chosen file is held in the
 * renderer as a data URL for the whole session (draft restore included) and is
 * never written to disk by the app. Paste / drop / clipboard-button images are
 * normalized by `imageInput.ts` into the same `LocalImageDraft`.
 */

export { LOCAL_IMAGE_MAX_BYTES }
export const LOCAL_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const
export type LocalImageMimeType = (typeof LOCAL_IMAGE_MIME_TYPES)[number]

export interface LocalImageDraft {
  fileName: string
  mimeType: LocalImageMimeType
  /** `data:<mime>;base64,...`, used both for the thumbnail and for the upload. */
  dataUrl: string
}

export type LocalImageValidationError = 'unsupported' | 'tooLarge' | 'empty'

export function isSupportedLocalImageType(type: string): type is LocalImageMimeType {
  return (LOCAL_IMAGE_MIME_TYPES as readonly string[]).includes(type)
}

/** Pure validation so the file-picker rules can be unit tested. */
export function validateLocalImage(input: { type?: string; size?: number }): LocalImageValidationError | null {
  if (!isSupportedLocalImageType(input.type ?? '')) return 'unsupported'
  const size = input.size
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return 'empty'
  if (size > LOCAL_IMAGE_MAX_BYTES) return 'tooLarge'
  return null
}

/** Extract the base64 payload of a data URL; rejects anything malformed. */
export function base64FromDataUrl(dataUrl: string): string | null {
  const comma = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || comma < 0) return null
  const header = dataUrl.slice(0, comma)
  if (!header.endsWith(';base64')) return null
  const payload = dataUrl.slice(comma + 1)
  return payload.length > 0 ? payload : null
}

/** Turn a File into the session-only data URL; never throws silently. */
export function readLocalImageFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result === 'string' && result.startsWith('data:')) resolve(result)
      else reject(new Error('local image could not be read'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('local image read failed'))
    reader.readAsDataURL(file)
  })
}
