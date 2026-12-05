import { describe, it, expect } from 'vitest'
import {
  CLARITY_BLUR_VAR,
  CLARITY_CLEAR_VAR,
  CLARITY_FLAT_GRADIENT,
  CLARITY_FLAT_STDDEV,
  classifyClarity,
  fitAnalysisSize,
  measureSharpness,
  toLuma,
  unknownClarity
} from '../src/shared/image-clarity'

function flat(size: number, value = 128): Uint8Array {
  return new Uint8Array(size * size).fill(value)
}

function checker(size: number, period = 2, a = 25, b = 230): Uint8Array {
  const out = new Uint8Array(size * size)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      out[y * size + x] = (Math.floor(x / period) + Math.floor(y / period)) % 2 === 0 ? a : b
    }
  }
  return out
}

function gradient(size: number): Uint8Array {
  const out = new Uint8Array(size * size)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) out[y * size + x] = 40 + Math.round(30 * (x + y) / (2 * (size - 1)))
  }
  return out
}

/** Naive box blur, used only to prove the sharpness metric falls with blur. */
function blur(luma: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(luma.length)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0
      let count = 0
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const ny = y + dy
          const nx = x + dx
          if (ny < 0 || ny >= size || nx < 0 || nx >= size) continue
          sum += luma[ny * size + nx]
          count++
        }
      }
      out[y * size + x] = Math.round(sum / count)
    }
  }
  return out
}

describe('fitAnalysisSize', () => {
  it('caps the longest edge without upscaling small images', () => {
    expect(fitAnalysisSize(1000, 500)).toEqual({ width: 256, height: 128 })
    expect(fitAnalysisSize(500, 1000, 100)).toEqual({ width: 50, height: 100 })
    expect(fitAnalysisSize(32, 32)).toEqual({ width: 32, height: 32 })
  })

  it('never returns a zero or invalid dimension', () => {
    expect(fitAnalysisSize(0, 0)).toEqual({ width: 1, height: 1 })
    expect(fitAnalysisSize(Number.NaN, 100, Number.NaN)).toEqual({ width: 1, height: 100 })
    expect(fitAnalysisSize(10000, 1, 2)).toEqual({ width: 2, height: 1 })
  })
})

describe('toLuma', () => {
  it('uses symmetric weights so channel order does not matter', () => {
    const bgra = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255])
    const rgba = new Uint8Array([30, 20, 10, 255, 60, 50, 40, 255])
    expect(Array.from(toLuma(bgra, 2, 1)!)).toEqual([20, 50])
    expect(Array.from(toLuma(rgba, 2, 1)!)).toEqual([20, 50])
  })

  it('composites semi-transparent pixels over white', () => {
    expect(Array.from(toLuma(new Uint8Array([0, 0, 0, 0]), 1, 1)!)).toEqual([255])
    expect(Array.from(toLuma(new Uint8Array([0, 0, 0, 128]), 1, 1)!)).toEqual([127])
  })

  it('rejects short buffers and invalid dimensions', () => {
    expect(toLuma(new Uint8Array([1, 2, 3]), 1, 1)).toBeNull()
    expect(toLuma(new Uint8Array(16), 0, 4)).toBeNull()
    expect(toLuma(new Uint8Array(16), 2.5, 2)).toBeNull()
    expect(toLuma(new Uint8Array(16), -1, 2)).toBeNull()
  })
})

describe('measureSharpness', () => {
  it('reports zero energy for a flat image', () => {
    expect(measureSharpness(flat(32), 32, 32)).toEqual({ variance: 0, stdDev: 0, meanGradient: 0 })
  })

  it('separates a high-frequency checkerboard from its blurred version', () => {
    const sharp = measureSharpness(checker(32), 32, 32)!
    const blurred = measureSharpness(blur(checker(32), 32), 32, 32)!
    expect(sharp.variance).toBeGreaterThan(blurred.variance * 5)
    expect(sharp.meanGradient).toBeGreaterThan(blurred.meanGradient)
    expect(sharp.stdDev).toBeGreaterThan(CLARITY_FLAT_STDDEV)
  })

  it('sees a smooth gradient as flat despite non-zero contrast', () => {
    const result = measureSharpness(gradient(32), 32, 32)!
    expect(result.variance).toBeLessThan(CLARITY_BLUR_VAR)
    expect(result.stdDev).toBeGreaterThan(CLARITY_FLAT_STDDEV)
    expect(result.meanGradient).toBeLessThan(CLARITY_FLAT_GRADIENT)
  })

  it('rejects dimensions that cannot produce interior pixels', () => {
    expect(measureSharpness(flat(2), 2, 2)).toBeNull()
    expect(measureSharpness(new Uint8Array(4), 4, 4)).toBeNull()
  })
})

describe('classifyClarity', () => {
  const input = (overrides: Partial<Parameters<typeof classifyClarity>[0]> = {}) => ({
    width: 800,
    height: 800,
    variance: 1200,
    stdDev: 48,
    meanGradient: 10,
    ...overrides
  })

  it('reports clear / fair / blurry by Laplacian variance only', () => {
    expect(classifyClarity(input()).level).toBe('clear')
    expect(classifyClarity(input({ variance: CLARITY_CLEAR_VAR })).level).toBe('clear')
    expect(classifyClarity(input({ variance: CLARITY_CLEAR_VAR - 1 })).level).toBe('fair')
    expect(classifyClarity(input({ variance: CLARITY_BLUR_VAR })).level).toBe('fair')
    expect(classifyClarity(input({ variance: CLARITY_BLUR_VAR - 1 })).level).toBe('blurry')
    expect(classifyClarity(input())).toMatchObject({ status: 'ok', reason: null })
  })

  it('uses the original resolution for a separate tier', () => {
    expect(classifyClarity(input()).resolutionTier).toBe('high')
    expect(classifyClarity(input({ width: 400, height: 400 })).resolutionTier).toBe('medium')
    expect(classifyClarity(input({ width: 599, height: 800 })).resolutionTier).toBe('medium')
    expect(classifyClarity(input({ width: 200, height: 200 })).resolutionTier).toBe('low')
    expect(classifyClarity(input({ width: 299, height: 900 })).resolutionTier).toBe('low')
    expect(classifyClarity(input({ width: 300, height: 900 })).resolutionTier).toBe('medium')
    // A small but sharp image is still "clear": resolution is not a blur score.
    expect(classifyClarity(input({ width: 200, height: 200 })).level).toBe('clear')
  })

  it('marks flat and tiny images as unknown instead of blurry', () => {
    expect(classifyClarity(input({ stdDev: 2 }))).toMatchObject({ status: 'unknown', level: 'unknown', reason: 'flat' })
    expect(classifyClarity(input({ meanGradient: 0.5 }))).toMatchObject({ reason: 'flat' })
    expect(classifyClarity(input({ width: 8, height: 8 }))).toMatchObject({ status: 'unknown', reason: 'tooSmall' })
  })

  it('keeps the score monotone and clamped', () => {
    const low = classifyClarity(input({ variance: 0 })).blurScore
    const mid = classifyClarity(input({ variance: 300 })).blurScore
    const high = classifyClarity(input({ variance: 100000 })).blurScore
    expect(low).toBe(0)
    expect(mid).toBe(50)
    expect(high).toBeGreaterThan(mid)
    expect(high).toBeLessThanOrEqual(100)
    expect(classifyClarity(input({ variance: Number.POSITIVE_INFINITY })).blurScore).toBeLessThanOrEqual(100)
  })

  it('preserves measured metrics even when the verdict is unknown', () => {
    const result = classifyClarity(input({ stdDev: 1 }))
    expect(result.laplacianVariance).toBe(1200)
    expect(result.blurScore).toBeGreaterThan(0)
    expect(result.resolutionTier).toBe('high')
  })
})

describe('unknownClarity', () => {
  it('distinguishes error reasons from unjudgeable ones', () => {
    expect(unknownClarity('decodeFailed')).toMatchObject({
      status: 'error', level: 'unknown', reason: 'decodeFailed', width: 0, height: 0, resolutionTier: 'unknown'
    })
    expect(unknownClarity('tooLarge', 800, 800).status).toBe('error')
    expect(unknownClarity('noImage').status).toBe('unknown')
    expect(unknownClarity('flat', 800, 800).resolutionTier).toBe('high')
  })
})
