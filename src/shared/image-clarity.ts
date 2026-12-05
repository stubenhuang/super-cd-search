/**
 * Pure helpers for judging whether a cover image is blurry. Both the main
 * process (Electron `nativeImage.toBitmap`) and the renderer (Canvas
 * `getImageData` for locally pasted images) feed 4-channel pixel buffers into
 * the same helpers, so their thresholds stay comparable without any IPC or
 * third-party image library.
 */

export type ClarityLevel = 'clear' | 'fair' | 'blurry' | 'unknown'
export type ResolutionTier = 'high' | 'medium' | 'low' | 'unknown'
export type ClarityReason = 'tooSmall' | 'flat' | 'decodeFailed' | 'tooLarge' | 'noImage' | null

export interface CoverClarity {
  status: 'ok' | 'unknown' | 'error'
  /** Original pixel dimensions (never the downscaled analysis bitmap). */
  width: number
  height: number
  level: ClarityLevel
  resolutionTier: ResolutionTier
  /** 0..100, higher means sharper (Variance of Laplacian, saturated). */
  blurScore: number
  laplacianVariance: number
  lumaStdDev: number
  reason: ClarityReason
}

/** Longest edge of the bitmap used for analysis; never upscale a small image. */
export const CLARITY_ANALYSIS_EDGE = 256
export const CLARITY_MIN_SIDE = 16
export const CLARITY_MAX_SOURCE_PIXELS = 24_000_000
/** Pure-colour / smooth-gradient covers cannot be judged by edge energy. */
export const CLARITY_FLAT_STDDEV = 6
export const CLARITY_FLAT_GRADIENT = 1.5
export const CLARITY_BLUR_VAR = 60
export const CLARITY_CLEAR_VAR = 300
export const CLARITY_SCORE_HALF = 300
export const CLARITY_MIN_SIDE_MEDIUM = 300
export const CLARITY_MIN_SIDE_HIGH = 600

export interface Sharpness {
  variance: number
  stdDev: number
  meanGradient: number
}

export interface ClarityInput extends Sharpness {
  width: number
  height: number
}

/** Scale a source image down to at most `edge` px on its longest side. */
export function fitAnalysisSize(width: number, height: number, edge: number = CLARITY_ANALYSIS_EDGE): { width: number; height: number } {
  const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1
  const h = Number.isFinite(height) ? Math.max(1, Math.floor(height)) : 1
  const limit = Number.isFinite(edge) ? Math.max(1, Math.floor(edge)) : CLARITY_ANALYSIS_EDGE
  const longest = Math.max(w, h)
  if (longest <= limit) return { width: w, height: h }
  const ratio = limit / longest
  return {
    width: Math.max(1, Math.round(w * ratio)),
    height: Math.max(1, Math.round(h * ratio))
  }
}

/**
 * Convert 4-channel pixel data to 8-bit luma. `toBitmap()` channel order is
 * platform-dependent (BGRA/RGBA/possibly premultiplied), so use symmetric
 * weights: swapping the first and last channels cannot change the result.
 * Semi-transparent pixels are composited over white to avoid fake edges.
 */
export function toLuma(bitmap: ArrayLike<number>, width: number, height: number): Uint8Array | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null
  const count = width * height
  if (bitmap.length < count * 4) return null

  const out = new Uint8Array(count)
  for (let i = 0; i < count; i++) {
    const offset = i * 4
    const alpha = bitmap[offset + 3]
    const blend = alpha < 255 ? 255 - alpha : 0
    const c0 = Math.min(255, bitmap[offset] + blend)
    const c1 = Math.min(255, bitmap[offset + 1] + blend)
    const c2 = Math.min(255, bitmap[offset + 2] + blend)
    out[i] = (c0 + 2 * c1 + c2 + 2) >> 2
  }
  return out
}

/** Variance of Laplacian (blur) plus two contrast/flatness signals, one pass. */
export function measureSharpness(luma: ArrayLike<number>, width: number, height: number): Sharpness | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 3 || height < 3) return null
  const count = width * height
  if (luma.length < count) return null

  let sum = 0
  let sumSq = 0
  for (let i = 0; i < count; i++) {
    const value = luma[i]
    sum += value
    sumSq += value * value
  }
  const mean = sum / count
  const stdDev = Math.sqrt(Math.max(0, sumSq / count - mean * mean))

  let lapSum = 0
  let lapSqSum = 0
  let gradientSum = 0
  let interior = 0
  for (let y = 1; y < height - 1; y++) {
    const row = y * width
    for (let x = 1; x < width - 1; x++) {
      const i = row + x
      const center = luma[i]
      const lap = 4 * center - luma[i - width] - luma[i + width] - luma[i - 1] - luma[i + 1]
      lapSum += lap
      lapSqSum += lap * lap
      gradientSum += (Math.abs(center - luma[i + 1]) + Math.abs(center - luma[i + width])) / 2
      interior++
    }
  }
  if (interior === 0) return null
  const lapMean = lapSum / interior
  return {
    variance: Math.max(0, lapSqSum / interior - lapMean * lapMean),
    stdDev,
    meanGradient: gradientSum / interior
  }
}

function resolutionTierFor(width: number, height: number): ResolutionTier {
  if (width <= 0 || height <= 0) return 'unknown'
  const minSide = Math.min(width, height)
  if (minSide < CLARITY_MIN_SIDE_MEDIUM) return 'low'
  if (minSide < CLARITY_MIN_SIDE_HIGH) return 'medium'
  return 'high'
}

/** `level` describes blur only; resolution is reported separately as a tier. */
export function classifyClarity(input: ClarityInput): CoverClarity {
  const { width, height, variance, stdDev, meanGradient } = input
  const base = {
    width,
    height,
    resolutionTier: resolutionTierFor(width, height),
    blurScore: Math.max(0, Math.min(100, Math.round(100 * variance / (variance + CLARITY_SCORE_HALF)) || 0)),
    laplacianVariance: variance,
    lumaStdDev: stdDev
  }
  const reason: ClarityReason = Math.min(width, height) < CLARITY_MIN_SIDE
    ? 'tooSmall'
    : stdDev < CLARITY_FLAT_STDDEV || meanGradient < CLARITY_FLAT_GRADIENT ? 'flat' : null
  if (reason) return { ...base, status: 'unknown', level: 'unknown', reason }
  const level: ClarityLevel = variance < CLARITY_BLUR_VAR
    ? 'blurry'
    : variance < CLARITY_CLEAR_VAR ? 'fair' : 'clear'
  return { ...base, status: 'ok', level, reason: null }
}

/** Never misreport a decode failure or a flat image as "blurry". */
export function unknownClarity(reason: ClarityReason, width = 0, height = 0): CoverClarity {
  return {
    status: reason === 'decodeFailed' || reason === 'tooLarge' ? 'error' : 'unknown',
    width,
    height,
    level: 'unknown',
    resolutionTier: resolutionTierFor(width, height),
    blurScore: 0,
    laplacianVariance: 0,
    lumaStdDev: 0,
    reason
  }
}
