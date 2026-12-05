import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nativeImage } from 'electron'

const { mockLoadOriginalImage } = vi.hoisted(() => ({ mockLoadOriginalImage: vi.fn() }))
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('../src/main/image', () => ({
  loadOriginalImage: mockLoadOriginalImage,
  IMAGE_DISK_TTL_MS: 24 * 60 * 60 * 1000
}))
vi.mock('../src/main/logger', () => ({ logger: mockLogger }))

import { analyzeCoverClarity, getOriginalCover, resetClarityCache } from '../src/main/image/clarity'
import { CLARITY_MAX_SOURCE_PIXELS } from '../src/shared/image-clarity'

/** 4-channel bitmap built from luma values, mirroring nativeImage.toBitmap(). */
function bitmap(luma: Uint8Array): Buffer {
  const out = Buffer.alloc(luma.length * 4)
  for (let i = 0; i < luma.length; i++) {
    out[i * 4] = luma[i]
    out[i * 4 + 1] = luma[i]
    out[i * 4 + 2] = luma[i]
    out[i * 4 + 3] = 255
  }
  return out
}

function checker(size: number, period = 2): Uint8Array {
  const out = new Uint8Array(size * size)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      out[y * size + x] = (Math.floor(x / period) + Math.floor(y / period)) % 2 === 0 ? 25 : 230
    }
  }
  return out
}

/** Mock one decodable image; `resizeResult` controls the downscaled bitmap. */
function mockImage(width: number, height: number, pixels: Uint8Array = checker(32), analysisSize = { width: 32, height: 32 }) {
  const toBitmap = vi.fn(() => bitmap(pixels))
  const resize = vi.fn(() => ({ getSize: () => analysisSize, toBitmap }))
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap,
    resize
  } as never)
  return { resize, toBitmap }
}

const URL_A = 'https://img.example/a.jpg'
const URL_B = 'https://img.example/b.jpg'

beforeEach(() => {
  vi.clearAllMocks()
  resetClarityCache()
  mockLoadOriginalImage.mockResolvedValue({ buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg' })
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue({
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    toBitmap: () => Buffer.alloc(0),
    resize: vi.fn()
  } as never)
})

describe('analyzeCoverClarity', () => {
  it('grades a high-frequency cover as clear and logs only safe metadata', async () => {
    mockImage(32, 32)
    const result = await analyzeCoverClarity(URL_A)
    expect(result).toMatchObject({ status: 'ok', level: 'clear', width: 32, height: 32, reason: null })
    expect(result.blurScore).toBeGreaterThan(0)
    expect(mockLoadOriginalImage).toHaveBeenCalledWith(URL_A, false)
    const meta = mockLogger.debug.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(meta).toMatchObject({ host: 'img.example', width: 32, height: 32, level: 'clear' })
    expect(JSON.stringify(meta)).not.toContain(URL_A)
  })

  it('downscales a large source before taking pixels', async () => {
    const { resize } = mockImage(1000, 500, checker(128), { width: 256, height: 128 })
    // 256×128 needs a 256×128 luma array; checker(128) is too short -> unknown,
    // but the resize options are what this case asserts.
    const result = await analyzeCoverClarity(URL_A)
    expect(resize).toHaveBeenCalledWith({ width: 256, height: 128, quality: 'good' })
    expect(result).toMatchObject({ width: 1000, height: 500, resolutionTier: 'medium' })
  })

  it('returns unknown for an un-decodable buffer', async () => {
    expect(await analyzeCoverClarity(URL_A)).toMatchObject({
      status: 'error', level: 'unknown', reason: 'decodeFailed'
    })
  })

  it('guards oversized sources without allocating a bitmap', async () => {
    const side = Math.ceil(Math.sqrt(CLARITY_MAX_SOURCE_PIXELS)) + 10
    const { toBitmap } = mockImage(side, side)
    const result = await analyzeCoverClarity(URL_A)
    expect(result).toMatchObject({ status: 'error', reason: 'tooLarge' })
    expect(toBitmap).not.toHaveBeenCalled()
  })

  it('rejects a bitmap whose length does not match the analysis dimensions', async () => {
    mockImage(64, 64, checker(8), { width: 64, height: 64 })
    expect(await analyzeCoverClarity(URL_A)).toMatchObject({ reason: 'decodeFailed', width: 64, height: 64 })
  })

  it('reports a missing download as noImage and allows an early retry', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      mockLoadOriginalImage.mockResolvedValueOnce(null)
      expect(await analyzeCoverClarity(URL_A)).toMatchObject({ reason: 'noImage', level: 'unknown' })
      expect(await analyzeCoverClarity(URL_A)).toMatchObject({ reason: 'noImage' })
      expect(mockLoadOriginalImage).toHaveBeenCalledTimes(1) // cached within the short TTL
      clock.mockReturnValue(now + 61_000)
      expect(await analyzeCoverClarity(URL_A)).toMatchObject({ status: 'error' })
      expect(mockLoadOriginalImage).toHaveBeenCalledTimes(2) // retry after 60s
    } finally {
      clock.mockRestore()
    }
  })

  it('never throws when the byte loader rejects', async () => {
    mockLoadOriginalImage.mockRejectedValueOnce(new Error('bad'))
    expect(await analyzeCoverClarity(URL_A)).toMatchObject({ status: 'error', reason: 'decodeFailed' })
  })

  it('caches successful verdicts and dedupes concurrent requests', async () => {
    mockImage(32, 32)
    await analyzeCoverClarity(URL_A)
    await analyzeCoverClarity(URL_A)
    expect(mockLoadOriginalImage).toHaveBeenCalledTimes(1)

    let release: () => void = () => {}
    mockLoadOriginalImage.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ buffer: Buffer.from('x'), mimeType: 'image/png' }) }))
    const first = analyzeCoverClarity(URL_B)
    const second = analyzeCoverClarity(URL_B)
    release()
    expect(await first).toEqual(await second)
    expect(mockLoadOriginalImage).toHaveBeenCalledTimes(2)
  })

  it('exposes a test hook that drops cached verdicts', async () => {
    mockImage(32, 32)
    await analyzeCoverClarity(URL_A)
    resetClarityCache()
    await analyzeCoverClarity(URL_A)
    expect(mockLoadOriginalImage).toHaveBeenCalledTimes(2)
  })
})

describe('getOriginalCover', () => {
  it('returns lossless bytes as base64', async () => {
    mockLoadOriginalImage.mockResolvedValue({ buffer: Buffer.from([1, 2, 3]), mimeType: 'image/png' })
    expect(await getOriginalCover(URL_A)).toEqual({ base64: 'AQID', mimeType: 'image/png' })
    expect(mockLoadOriginalImage).toHaveBeenCalledWith(URL_A, false)
    expect(nativeImage.createFromBuffer).not.toHaveBeenCalled()
  })

  it('returns null when there are no bytes', async () => {
    mockLoadOriginalImage.mockResolvedValue(null)
    expect(await getOriginalCover(URL_A)).toBeNull()
  })
})
