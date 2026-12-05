import { isValidResolution, type ImageResolution } from '../../shared/image-resolution'

/**
 * Read the original dimensions of a locally pasted / dropped image without any
 * IPC, network or canvas work: the browser already decoded the data URL.
 */
export async function measureLocalImageResolution(dataUrl: string): Promise<ImageResolution | null> {
  try {
    const image = new Image()
    image.src = dataUrl
    await image.decode()
    const size = { width: image.naturalWidth, height: image.naturalHeight }
    return isValidResolution(size) ? size : null
  } catch {
    return null
  }
}
