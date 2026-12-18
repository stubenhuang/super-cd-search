import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nativeImage } from 'electron'

/**
 * 拍立淘 upload payload: 1:1 center crop, JPEG quality ladder, bounded cover
 * download, and the page-side file-injection function used by Runtime.callFunctionOn.
 */

const { mockFetchImageBuffer, mockLogger } = vi.hoisted(() => ({
  mockFetchImageBuffer: vi.fn(),
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('../src/main/image', () => ({ fetchImageBuffer: mockFetchImageBuffer }))
vi.mock('../src/main/logger', () => ({ logger: mockLogger }))

import { cropToSquareJpeg, loadTaobaoCover } from '../src/main/taobao-search/image-payload'
import { INJECT_FILE_FUNCTION } from '../src/main/taobao-search/cdp'
import { COVER_MIME_TYPE } from '../src/main/feishu/cover-square'

interface FakeNativeImage {
  isEmpty: () => boolean
  getSize: () => { width: number; height: number }
  toJPEG: ReturnType<typeof vi.fn>
  toPNG: ReturnType<typeof vi.fn>
  crop: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
}

/** A chainable nativeImage fake: crop / resize return the same object. */
function fakeNativeImage(
  size: { width: number; height: number },
  jpeg: (quality: number) => Buffer = () => Buffer.from('jpeg-bytes'),
  empty = false
): FakeNativeImage {
  const image = {
    isEmpty: () => empty,
    getSize: () => size,
    toJPEG: vi.fn((quality: number) => jpeg(quality)),
    toPNG: vi.fn(() => Buffer.alloc(0)),
    crop: vi.fn(() => image),
    resize: vi.fn(() => image)
  }
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue(image as never)
  return image
}

beforeEach(() => {
  vi.clearAllMocks()
  mockFetchImageBuffer.mockResolvedValue({ buffer: Buffer.from('source'), mimeType: 'image/jpeg' })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('cropToSquareJpeg', () => {
  it('center-crops a landscape to 1:1 and does not resize an already-800 side', () => {
    const image = fakeNativeImage({ width: 1200, height: 800 })

    const result = cropToSquareJpeg(Buffer.from('source'))

    expect(image.crop).toHaveBeenCalledWith({ x: 200, y: 0, width: 800, height: 800 })
    expect(image.resize).not.toHaveBeenCalled()
    expect(image.toJPEG).toHaveBeenCalledWith(90)
    expect(result).toEqual({ buffer: Buffer.from('jpeg-bytes'), mimeType: COVER_MIME_TYPE })
  })

  it('center-crops a portrait and resizes to 800x800', () => {
    const image = fakeNativeImage({ width: 400, height: 600 })

    const result = cropToSquareJpeg(Buffer.from('source'))

    expect(image.crop).toHaveBeenCalledWith({ x: 0, y: 100, width: 400, height: 400 })
    expect(image.resize).toHaveBeenCalledWith({ width: 800, height: 800 })
    expect(result?.mimeType).toBe('image/jpeg')
  })

  it('leaves an already square source uncropped', () => {
    const image = fakeNativeImage({ width: 800, height: 800 })
    cropToSquareJpeg(Buffer.from('source'))
    expect(image.crop).not.toHaveBeenCalled()
    expect(image.resize).not.toHaveBeenCalled()
  })

  it('steps down the JPEG quality ladder until it fits under 500KB', () => {
    const small = Buffer.alloc(400_000, 1)
    const image = fakeNativeImage({ width: 1000, height: 800 }, quality =>
      quality >= 85 ? Buffer.alloc(600_000, 2) : small)

    const result = cropToSquareJpeg(Buffer.from('source'))

    expect(image.toJPEG.mock.calls.map(([quality]) => quality)).toEqual([90, 85, 80])
    expect(result).toEqual({ buffer: small, mimeType: COVER_MIME_TYPE })
  })

  it('returns null and warns when even quality 70 exceeds the size budget', () => {
    const image = fakeNativeImage({ width: 1000, height: 800 }, () => Buffer.alloc(600_000, 3))

    expect(cropToSquareJpeg(Buffer.from('source'))).toBeNull()
    expect(image.toJPEG.mock.calls.map(([quality]) => quality)).toEqual([90, 85, 80, 75, 70, 70])
    expect(mockLogger.warn).toHaveBeenCalledWith('taobao.image', 'squared cover exceeds size budget', { bytes: 600_000 })
  })

  it('honours custom maxSide / maxBytes budgets', () => {
    const tooBig = Buffer.alloc(1200, 4)
    const small = Buffer.alloc(900, 5)
    const image = fakeNativeImage({ width: 400, height: 400 }, quality => quality === 90 ? tooBig : small)

    const result = cropToSquareJpeg(Buffer.from('source'), 400, 1000)

    expect(image.crop).not.toHaveBeenCalled()
    expect(image.resize).not.toHaveBeenCalled()
    expect(image.toJPEG.mock.calls.map(([quality]) => quality)).toEqual([90, 85])
    expect(result?.buffer).toBe(small)
  })

  it('returns null for an empty or zero-sized decode', () => {
    fakeNativeImage({ width: 0, height: 0 }, undefined, true)
    expect(cropToSquareJpeg(Buffer.from('bad'))).toBeNull()

    fakeNativeImage({ width: 0, height: 0 })
    expect(cropToSquareJpeg(Buffer.from('bad'))).toBeNull()
  })

  it('logs and returns null when nativeImage throws', () => {
    vi.mocked(nativeImage.createFromBuffer).mockImplementation(() => { throw new Error('decode failed') })
    expect(cropToSquareJpeg(Buffer.from('bad'))).toBeNull()
    expect(mockLogger.warn).toHaveBeenCalledWith('taobao.image', 'cover preprocessing failed', {
      error: 'decode failed'
    })
  })
})

describe('loadTaobaoCover', () => {
  it('fetches with proxy disabled and returns a square JPEG payload', async () => {
    const image = fakeNativeImage({ width: 1200, height: 800 })
    mockFetchImageBuffer.mockResolvedValue({ buffer: Buffer.from('cover'), mimeType: 'image/png' })

    const result = await loadTaobaoCover('https://img.example/cover.jpg')

    expect(mockFetchImageBuffer).toHaveBeenCalledWith('https://img.example/cover.jpg', false)
    expect(nativeImage.createFromBuffer).toHaveBeenCalledWith(Buffer.from('cover'))
    expect(image.crop).toHaveBeenCalledWith({ x: 200, y: 0, width: 800, height: 800 })
    expect(result).toEqual({ buffer: Buffer.from('jpeg-bytes'), mimeType: 'image/jpeg' })
  })

  it('returns null with a diagnostic when the fetch or crop fails', async () => {
    fakeNativeImage({ width: 1200, height: 800 })
    mockFetchImageBuffer.mockResolvedValue(null)
    expect(await loadTaobaoCover('https://img.example/missing.jpg')).toBeNull()
    expect(mockLogger.warn).toHaveBeenCalledWith('taobao.image', 'no usable cover bytes')

    mockFetchImageBuffer.mockResolvedValue({ buffer: Buffer.from('cover'), mimeType: 'image/jpeg' })
    vi.mocked(nativeImage.createFromBuffer).mockImplementation(() => { throw new Error('decode failed') })
    expect(await loadTaobaoCover('https://img.example/bad.jpg')).toBeNull()
  })

  it('retries once when a transient fetch returns no bytes', async () => {
    fakeNativeImage({ width: 1200, height: 800 })
    mockFetchImageBuffer
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ buffer: Buffer.from('cover'), mimeType: 'image/png' })

    const result = await loadTaobaoCover('https://img.example/flaky.jpg')

    expect(mockFetchImageBuffer).toHaveBeenCalledTimes(2)
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'taobao.image', 'cover fetch produced no bytes, retrying', { attempt: 0 })
    expect(result).toEqual({ buffer: Buffer.from('jpeg-bytes'), mimeType: 'image/jpeg' })
  })

  it('enforces the 30s download/preprocess ceiling', async () => {
    vi.useFakeTimers()
    mockFetchImageBuffer.mockImplementation(() => new Promise(() => {}))
    const pending = loadTaobaoCover('https://img.example/slow.jpg')
    // Swallow the eventual rejection before advancing timers.
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'TimeoutError', message: '淘宝封面下载或预处理超时'
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  it('rejects an already-aborted batch before downloading anything', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(loadTaobaoCover('https://img.example/slow.jpg', controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(mockFetchImageBuffer).not.toHaveBeenCalled()
  })
})

describe('Runtime.callFunctionOn injection payload', () => {
  it('carries the change-event and input.files assignments in the page function', () => {
    expect(INJECT_FILE_FUNCTION).toContain('input.files = dt.files')
    expect(INJECT_FILE_FUNCTION).toContain("new Event('change'")
    expect(INJECT_FILE_FUNCTION).toContain("new Event('input'")
    expect(INJECT_FILE_FUNCTION).toContain('atob(payload.base64)')
    expect(INJECT_FILE_FUNCTION).toContain("payload.lastModifiedMs")
  })

  it('builds a base64 payload from the squared cover and dispatches change', async () => {
    fakeNativeImage({ width: 800, height: 800 })
    const cover = await loadTaobaoCover('https://img.example/cover.jpg')
    const payload = {
      base64: cover!.buffer.toString('base64'),
      name: 'taobao-cover.jpg',
      mimeType: cover!.mimeType,
      lastModifiedMs: Date.now()
    }
    expect(payload.base64).toBe(Buffer.from('jpeg-bytes').toString('base64'))
    expect(payload.mimeType).toBe('image/jpeg')

    const transfers: FakeDataTransfer[] = []
    class FakeFile {
      name: string
      type: string
      lastModified: number
      size: number
      constructor(parts: ArrayLike<number>, name: string, opts: { type: string; lastModified: number }) {
        this.name = name
        this.type = opts.type
        this.lastModified = opts.lastModified
        this.size = parts.length
      }
    }
    class FakeDataTransfer {
      files: unknown[] = []
      items = { add: (file: unknown) => { this.files.push(file) } }
      constructor() { transfers.push(this) }
    }
    vi.stubGlobal('atob', (value: string) => Buffer.from(value, 'base64').toString('binary'))
    vi.stubGlobal('File', FakeFile)
    vi.stubGlobal('DataTransfer', FakeDataTransfer)

    const fn = new Function(`return ${INJECT_FILE_FUNCTION}`)() as
      (value: { base64: string; name: string; mimeType: string; lastModifiedMs: number }) =>
        { ok: boolean; name: string; size: number }
    const input = { tagName: 'INPUT', files: null as unknown, dispatchEvent: vi.fn() }
    const value = fn.call(input, payload)

    expect(value).toMatchObject({ ok: true, name: 'taobao-cover.jpg' })
    expect(input.files).toBe(transfers[0].files)
    expect(transfers[0].files[0]).toMatchObject({ name: 'taobao-cover.jpg', type: 'image/jpeg' })
    const events = input.dispatchEvent.mock.calls.map(([event]) => event as Event)
    expect(events.map(event => event.type)).toEqual(['input', 'change'])
    expect(events[1].bubbles).toBe(true)
  })
})
