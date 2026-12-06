import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nativeImage } from 'electron'
import { readFileSync } from 'node:fs'
import { PNG } from 'pngjs'
import {
  compareBitmaps,
  dHash,
  decodeBitmap,
  DHASH_MATCH_THRESHOLD,
  DHASH_MATCH_THRESHOLD,
  grayscaleCells,
  hammingDistance,
  type Bitmap
} from '../src/main/image/dhash'

type Shape = (x: number, y: number, width: number, height: number) => number

function bitmap(width: number, height: number, shape: Shape): Bitmap {
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = Math.max(0, Math.min(255, Math.round(shape(x, y, width, height))))
      const i = (y * width + x) * 4
      data[i] = value; data[i + 1] = value; data[i + 2] = value; data[i + 3] = 255
    }
  }
  return { data, width, height }
}

/** Bitmap-shaped stub for decodeBitmap (tests/setup.ts stubs nativeImage as undecodable). */
function stubSource(width: number, height: number, shape: Shape = (x, _y, w) => (x / w) * 255) {
  const bmp = bitmap(width, height, shape)
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => bmp.data,
    resize: (options: { width?: number; height?: number }) => {
      const w = options.width ?? width
      const h = options.height ?? height
      return {
        isEmpty: () => false,
        getSize: () => ({ width: w, height: h }),
        toBitmap: () => bitmap(w, h, shape).data
      }
    }
  }
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue(image as never)
  return image
}

beforeEach(() => {
  vi.resetAllMocks()
})

const horizontal: Shape = (x, _y, w) => (x / w) * 255
const vertical: Shape = (_x, y, _w, h) => (y / h) * 255
const checker: Shape = (x, y) => ((x + y) % 2 ? 240 : 15)

describe('grayscaleCells / dHash / hammingDistance', () => {
  it('produces a stable 64-bit hash and clamps cell values', () => {
    const bmp = bitmap(64, 64, horizontal)
    const cells = grayscaleCells(bmp, 9, 8)
    expect(cells).toHaveLength(72)
    expect(cells.every(value => value >= 0 && value <= 255)).toBe(true)
    const hash = dHash(cells)
    expect(hash).toBe(dHash(grayscaleCells(bitmap(64, 64, horizontal), 9, 8)))
    expect(hammingDistance(hash, hash)).toBe(0)
    // A horizontal gradient increases within every row: all 64 bits set.
    expect(hash).toBe((1n << 64n) - 1n)
  })

  it('returns [] for invalid dimensions or a truncated bitmap', () => {
    expect(grayscaleCells(bitmap(8, 8, horizontal), 0, 8)).toEqual([])
    expect(grayscaleCells({ data: Buffer.alloc(3), width: 8, height: 8 }, 9, 8)).toEqual([])
    expect(dHash([])).toBe(0n)
  })

  it('counts differing bits only within 64 bits', () => {
    expect(hammingDistance(0n, (1n << 64n) - 1n)).toBe(64)
    expect(hammingDistance(1n, 3n)).toBe(1)
    expect(hammingDistance(1n << 70n, 0n)).toBe(0)
  })
})

describe('compareBitmaps', () => {
  it('matches identical bitmaps with distance 0 and confidence 1', () => {
    const bmp = bitmap(64, 48, horizontal)
    expect(compareBitmaps(bmp, bmp)).toEqual({ distance: 0, confidence: 1, matched: true })
  })

  it('separates clearly different covers', () => {
    for (const other of [vertical, checker, (x: number, _y: number, w: number) => 255 - (x / w) * 255]) {
      const comparison = compareBitmaps(bitmap(64, 48, horizontal), bitmap(64, 48, other))
      expect(comparison.distance).toBeGreaterThan(DHASH_MATCH_THRESHOLD + 10)
      expect(comparison.matched).toBe(false)
      expect(comparison.confidence).toBeLessThan(1)
    }
  })

  it('tolerates a brightness shift and a center crop', () => {
    const shifted: Shape = (x, _y, w) => Math.min(255, (x / w) * 255 + 20)
    expect(compareBitmaps(bitmap(64, 48, horizontal), bitmap(64, 48, shifted)).matched).toBe(true)
    // A cropped copy keeps the same horizontal gradient direction.
    expect(compareBitmaps(bitmap(64, 48, horizontal), bitmap(48, 36, horizontal)).matched).toBe(true)
  })
})

describe('decodeBitmap', () => {
  it('decodes and downscales to a bounded RGBA bitmap', () => {
    stubSource(3024, 3024)
    const result = decodeBitmap(Buffer.from([0xff, 0xd8, 0xff]))
    expect(result).not.toBeNull()
    expect(result!.width).toBeLessThanOrEqual(128)
    expect(result!.height).toBeLessThanOrEqual(128)
    expect(result!.data.length).toBe(result!.width * result!.height * 4)
  })

  it('returns null for empty / throwing images without leaking exceptions', () => {
    vi.mocked(nativeImage.createFromBuffer).mockReturnValue({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) } as never)
    expect(decodeBitmap(Buffer.from([1]))).toBeNull()
    vi.mocked(nativeImage.createFromBuffer).mockImplementation(() => { throw new Error('bad png') })
    expect(decodeBitmap(Buffer.from([1]))).toBeNull()
  })
})

/** Real covers from the Justice (The Complete Edition) investigation. */
function fixtureBitmap(name: string): Bitmap {
  const png = PNG.sync.read(readFileSync(`tests/fixtures/lens-covers/${name}.png`))
  return { data: Buffer.from(png.data), width: png.width, height: png.height }
}

describe('real-cover calibration', () => {
  const cover = () => fixtureBitmap('discogs-cover')

  it('accepts a different crop of the same release photo', () => {
    const { distance, matched } = compareBitmaps(cover(), fixtureBitmap('same-edition'))
    expect(matched).toBe(true)
    expect(distance).toBeLessThanOrEqual(DHASH_MATCH_THRESHOLD)
  })

  it('rejects unrelated merchandise', () => {
    const { distance, matched } = compareBitmaps(cover(), fixtureBitmap('merchandise'))
    expect(matched).toBe(false)
    expect(distance).toBeGreaterThan(DHASH_MATCH_THRESHOLD)
  })

  it('documents the known limit: colour editions of the same album stay close', () => {
    // A perceptual hash cannot tell a greyscale Japanese pressing from a green
    // standard edition; the detail panel exposes dhashDistance for human review.
    const { distance } = compareBitmaps(cover(), fixtureBitmap('green-edition'))
    expect(distance).toBeLessThan(DHASH_MATCH_THRESHOLD)
  })
})
