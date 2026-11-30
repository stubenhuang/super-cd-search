import { clipboard, ipcMain } from 'electron'
import { LOCAL_IMAGE_MAX_BYTES, type ClipboardImageResult } from '../../shared/image'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'

/**
 * Clipboard images are read in the main process because the renderer is
 * sandboxed and `navigator.clipboard.read()` needs permissions a file://
 * origin does not reliably have. `clipboard.readImage()` normalizes TIFF, DIB
 * and other native formats into a PNG, so the renderer only ever receives
 * bytes it can already preview and upload.
 *
 * Nothing is written to disk, and the same 8 MB cap the file picker enforces
 * is applied before the bytes cross the IPC boundary.
 */

export interface ClipboardImageReader {
  isEmpty(): boolean
  toPNG(): Buffer
}

export interface ClipboardImageSource {
  readImage(): ClipboardImageReader
}

/** Pure, injectable conversion so the IPC boundary can be unit tested. */
export function readClipboardPng(source: ClipboardImageSource | null | undefined): ClipboardImageResult {
  try {
    const image = source?.readImage()
    if (!image || image.isEmpty()) return { available: false, reason: 'empty' }
    const png = image.toPNG()
    if (!png || png.length === 0) return { available: false, reason: 'empty' }
    if (png.length > LOCAL_IMAGE_MAX_BYTES) return { available: false, reason: 'tooLarge' }
    return { available: true, base64: png.toString('base64'), mimeType: 'image/png' }
  } catch (err) {
    logger.warn('clipboard.image', 'failed to read clipboard image', { error: errorMessage(err) })
    return { available: false, reason: 'error' }
  }
}

export function registerClipboardIpc(source?: ClipboardImageSource): void {
  ipcMain.handle('clipboard:read-image', (): ClipboardImageResult =>
    readClipboardPng(source ?? clipboard)
  )
}
