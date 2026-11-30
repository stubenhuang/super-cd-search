/**
 * Shared limits for user-supplied 入库 images. Both the renderer (validation)
 * and the main process (clipboard read) must enforce exactly the same cap so an
 * oversized image can never enter the IPC payload.
 */

/** Feishu attachments and the session cache both cap one image at 8 MB. */
export const LOCAL_IMAGE_MAX_BYTES = 8 * 1024 * 1024

/** Result of reading the OS clipboard as a PNG in the main process. */
export type ClipboardImageResult =
  | { available: true; base64: string; mimeType: 'image/png' }
  | { available: false; reason: 'empty' | 'tooLarge' | 'error' }
