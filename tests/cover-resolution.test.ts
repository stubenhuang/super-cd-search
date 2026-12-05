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

import { getCoverResolution, getOriginalCover, resetResolutionCache } from '../src/main/image/resolution'

function mockDecodable(width: number, height: number) {
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue({
    isEmpty: () => false,
    getSize: () => ({ width, height })
  } as never)
}

const URL_A = 'https://img.example/a.jpg'
const URL_B = 'https://img.example/b.jpg'

beforeEach(() => {
  vi.clearAllMocks()
  resetResolutionCache()
  mockLoadOriginalImage.mockResolvedValue({ buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg' })
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue({
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 })
  } as never)
})

describe('getCoverResolution', () => {
  it('reads the original dimensions and logs only safe metadata', async () => {
    mockDecodable(599, 558)
    expect(await getCoverResolution(URL_A)).toEqual({ width: 599, height: 558 })
    expect(mockLoadOriginalImage).toHaveBeenCalledWith(URL_A, false)
    const meta = mockLogger.debug.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(meta).toMatchObject({ host: 'img.example', width: 599, height: 558 })
    expect(JSON.stringify(meta)).not.toContain(URL_A)
  })

  it('returns null for un-decodable bytes and invalid dimensions', async () => {
    expect(await getCoverResolution(URL_A)).toBeNull()
    resetResolutionCache()
    mockDecodable(0, 10)
    expect(await getCoverResolution(URL_A)).toBeNull()
  })

  it('returns null when a decode throws', async () => {
    vi.mocked(nativeImage.createFromBuffer).mockImplementation(() => { throw new Error('bad png') })
    expect(await getCoverResolution(URL_A)).toBeNull()
    expect(mockLogger.warn).toHaveBeenCalled()
  })

  it('returns null when there are no bytes', async () => {
    mockLoadOriginalImage.mockResolvedValue(null)
    expect(await getCoverResolution(URL_A)).toBeNull()
    expect(nativeImage.createFromBuffer).not.toHaveBeenCalled()
  })

  it('never throws when the byte loader rejects', async () => {
    mockLoadOriginalImage.mockRejectedValueOnce(new Error('bad'))
    expect(await getCoverResolution(URL_A)).toBeNull()
  })

  it('caches valid sizes and dedupes concurrent requests', async () => {
    mockDecodable(800, 800)
    await getCoverResolution(URL_A)
    await getCoverResolution(URL_A)
    expect(mockLoadOriginalImage).toHaveBeenCalledTimes(1)

    let release: () => void = () => {}
    mockLoadOriginalImage.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ buffer: Buffer.from('x'), mimeType: 'image/png' }) }))
    const first = getCoverResolution(URL_B)
    const second = getCoverResolution(URL_B)
    release()
    expect(await first).toEqual(await second)
    expect(mockLoadOriginalImage).toHaveBeenCalledTimes(2)
  })

  it('retries a failed read after the short TTL', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      expect(await getCoverResolution(URL_A)).toBeNull()
      expect(await getCoverResolution(URL_A)).toBeNull()
      expect(mockLoadOriginalImage).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(now + 61_000)
      mockDecodable(400, 400)
      expect(await getCoverResolution(URL_A)).toEqual({ width: 400, height: 400 })
      expect(mockLoadOriginalImage).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('exposes a test hook that drops cached sizes', async () => {
    mockDecodable(32, 32)
    await getCoverResolution(URL_A)
    resetResolutionCache()
    await getCoverResolution(URL_A)
    expect(mockLoadOriginalImage).toHaveBeenCalledTimes(2)
  })
})

describe('getOriginalCover', () => {
  it('returns lossless bytes as base64 without decoding', async () => {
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
