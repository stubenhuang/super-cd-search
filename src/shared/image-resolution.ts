/**
 * Shared contract for the original pixel dimensions of a cover image. Both the
 * main process (Electron `nativeImage.getSize`) and the renderer (`<img>`
 * naturalWidth/height for locally pasted images) produce this shape, so the
 * archive dialog can show one resolution line per candidate.
 */
export interface ImageResolution {
  width: number
  height: number
}

/** Guard IPC / nativeImage / decoded-image dimensions before rendering them. */
export function isValidResolution(value: unknown): value is ImageResolution {
  if (!value || typeof value !== 'object') return false
  const { width, height } = value as Partial<ImageResolution>
  return Number.isInteger(width) && Number.isInteger(height) &&
    (width as number) > 0 && (height as number) > 0
}
