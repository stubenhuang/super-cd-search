import {
  classifyClarity,
  fitAnalysisSize,
  measureSharpness,
  toLuma,
  unknownClarity,
  type CoverClarity
} from '../../shared/image-clarity'

/**
 * Judge a locally pasted / dropped image without any IPC or network. Drawing a
 * `data:` image into a canvas is same-origin (CSP allows `img-src data:`), so
 * `getImageData` is available and the exact same thresholds as the main-process
 * cover analysis apply.
 */
export async function measureLocalImageClarity(dataUrl: string): Promise<CoverClarity> {
  try {
    const image = new Image()
    image.src = dataUrl
    await image.decode()
    const width = image.naturalWidth
    const height = image.naturalHeight
    if (width <= 0 || height <= 0) return unknownClarity('decodeFailed')

    const target = fitAnalysisSize(width, height)
    const canvas = document.createElement('canvas')
    canvas.width = target.width
    canvas.height = target.height
    const context = canvas.getContext('2d')
    if (!context) return unknownClarity('decodeFailed', width, height)
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, target.width, target.height)

    const pixels = context.getImageData(0, 0, target.width, target.height).data
    const luma = toLuma(pixels, target.width, target.height)
    if (!luma) return unknownClarity('decodeFailed', width, height)
    const sharpness = measureSharpness(luma, target.width, target.height)
    if (!sharpness) return unknownClarity('tooSmall', width, height)
    return classifyClarity({ width, height, ...sharpness })
  } catch {
    return unknownClarity('decodeFailed')
  }
}
