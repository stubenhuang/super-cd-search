import { nativeImage } from 'electron'

/**
 * Local perceptual-hash comparison for CD covers. The project has no image
 * similarity library; Electron's `nativeImage` is the only decoder available in
 * the main process. The pure helpers below work on a 4-channel bitmap so they
 * can be unit-tested with synthetic buffers.
 */
export interface Bitmap {
  data: Buffer
  width: number
  height: number
}

export const DHASH_BITS = 64
/**
 * Acceptance bound on the best windowed dHash distance. Calibrated on real
 * covers (tests/image-dhash.test.ts uses those PNGs): the same release photo at
 * different crops scores 16, other colour editions of the same album 14-17,
 * and unrelated merchandise 20-21. This is a "visually similar" filter, not an
 * exact edition classifier — low-dimensional hashes cannot tell a greyscale
 * Japanese pressing from a green/red edition. The distance is exposed in
 * rawItems so the detail panel can show the basis of the decision.
 */
export const DHASH_MATCH_THRESHOLD = 18
/** Stricter bound used only for log/detail ranking. */
export const DHASH_STRONG_THRESHOLD = 10

const HASH_COLS = 9
const HASH_ROWS = 8
/** Center crops compensate for Discogs thumbnails being cropped/resized from seller photos. */
const CROP_RATIOS = [1, 0.85, 0.7] as const
const CROP_OFFSETS = [-0.12, 0, 0.12] as const
const MAX_DECODE_SIDE = 128

/** Decode and downscale to a bounded RGBA bitmap. Never throws. */
export function decodeBitmap(bytes: Buffer, maxSide = MAX_DECODE_SIDE): Bitmap | null {
  try {
    const image = nativeImage.createFromBuffer(bytes)
    if (image.isEmpty()) return null
    const { width, height } = image.getSize()
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null
    const scale = Math.min(1, maxSide / Math.max(width, height))
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))
    const decoded = scale < 1 ? image.resize({ width: targetWidth, height: targetHeight }) : image
    const data = decoded.toBitmap()
    const size = decoded.getSize()
    if (data.length !== size.width * size.height * 4) return null
    return { data, width: size.width, height: size.height }
  } catch {
    return null
  }
}

function validDimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

/** Mean grayscale of each cell, using channel average (RGBA/BGRA order is platform-specific). */
export function grayscaleCells(bitmap: Bitmap, cols: number, rows: number, cropRatio = 1): number[] {
  if (!validDimension(cols) || !validDimension(rows) || bitmap.data.length !== bitmap.width * bitmap.height * 4) {
    return []
  }
  const ratio = Math.min(1, Math.max(0.1, cropRatio))
  const cropWidth = Math.max(1, Math.floor(bitmap.width * ratio))
  const cropHeight = Math.max(1, Math.floor(bitmap.height * ratio))
  const offsetX = Math.floor((bitmap.width - cropWidth) / 2)
  const offsetY = Math.floor((bitmap.height - cropHeight) / 2)
  const cells = new Array<number>(cols * rows).fill(0)

  for (let row = 0; row < rows; row++) {
    const y0 = offsetY + Math.floor((row * cropHeight) / rows)
    const y1 = Math.max(y0 + 1, offsetY + Math.floor(((row + 1) * cropHeight) / rows))
    for (let col = 0; col < cols; col++) {
      const x0 = offsetX + Math.floor((col * cropWidth) / cols)
      const x1 = Math.max(x0 + 1, offsetX + Math.floor(((col + 1) * cropWidth) / cols))
      let sum = 0
      let count = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * bitmap.width + x) * 4
          if (i + 3 >= bitmap.data.length) continue
          // Composite semi-transparent pixels onto white, like cover-square.ts.
          const alpha = bitmap.data[i + 3] / 255
          const toWhite = (channel: number) => channel * alpha + 255 * (1 - alpha)
          sum += (toWhite(bitmap.data[i]) + toWhite(bitmap.data[i + 1]) + toWhite(bitmap.data[i + 2])) / 3
          count++
        }
      }
      cells[row * cols + col] = count > 0 ? sum / count : 0
    }
  }
  return cells
}

/** 64-bit difference hash: compare each cell with its right-hand neighbour. */
export function dHash(cells: number[], cols = HASH_COLS, rows = HASH_ROWS): bigint {
  if (cells.length !== cols * rows) return 0n
  let hash = 0n
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols - 1; col++) {
      const left = cells[row * cols + col]
      const right = cells[row * cols + col + 1]
      hash = (hash << 1n) | (right > left ? 1n : 0n)
    }
  }
  return hash
}

export function hammingDistance(a: bigint, b: bigint): number {
  let diff = (a ^ b) & ((1n << BigInt(DHASH_BITS)) - 1n)
  let distance = 0
  while (diff !== 0n) {
    diff &= diff - 1n
    distance++
  }
  return distance
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/**
 * Extract a shifted crop window. Seller photos often show the same CD at a
 * different scale with more background than the Discogs thumbnail, so a single
 * center crop is not enough to align them.
 */
function windowBitmap(bitmap: Bitmap, ratio: number, offsetX: number, offsetY: number): Bitmap {
  const width = Math.max(1, Math.floor(bitmap.width * ratio))
  const height = Math.max(1, Math.floor(bitmap.height * ratio))
  const x0 = Math.max(0, Math.min(bitmap.width - width,
    Math.floor((bitmap.width - width) / 2 + offsetX * bitmap.width)))
  const y0 = Math.max(0, Math.min(bitmap.height - height,
    Math.floor((bitmap.height - height) / 2 + offsetY * bitmap.height)))
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const from = ((y0 + y) * bitmap.width + x0) * 4
    bitmap.data.copy(data, y * width * 4, from, from + width * 4)
  }
  return { data, width, height }
}

function windowHashes(bitmap: Bitmap): bigint[] {
  const hashes: bigint[] = []
  for (const ratio of CROP_RATIOS) {
    for (const offsetX of CROP_OFFSETS) {
      for (const offsetY of CROP_OFFSETS) {
        hashes.push(dHash(grayscaleCells(windowBitmap(bitmap, ratio, offsetX, offsetY), HASH_COLS, HASH_ROWS)))
      }
    }
  }
  return hashes
}

export interface BitmapComparison {
  distance: number
  confidence: number
  matched: boolean
}

/** Best distance over shifted multi-scale windows of both images. */
export function compareBitmaps(a: Bitmap, b: Bitmap): BitmapComparison {
  const hashesA = windowHashes(a)
  const hashesB = windowHashes(b)
  let distance = DHASH_BITS
  for (const hashA of hashesA) {
    for (const hashB of hashesB) {
      distance = Math.min(distance, hammingDistance(hashA, hashB))
    }
  }
  return {
    distance,
    confidence: clamp01(1 - distance / DHASH_BITS),
    matched: distance <= DHASH_MATCH_THRESHOLD
  }
}
