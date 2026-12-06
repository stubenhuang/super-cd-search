import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nativeImage } from 'electron'
import {
  COVER_JPEG_QUALITY,
  COVER_MAX_SIDE,
  COVER_MIME_TYPE,
  MAX_PAD_SIDE,
  padBitmapToSquare,
  replaceImageExtension,
  squareCoverImage
} from '../src/main/feishu/cover-square'

type Pixel = [number, number, number, number]

function solidBitmap(width: number, height: number, pixel: Pixel = [10, 20, 30, 255]): Buffer {
  const bitmap = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    bitmap.set(pixel, i * 4)
  }
  return bitmap
}

function pixelAt(bitmap: Buffer, side: number, x: number, y: number): Pixel {
  const offset = (y * side + x) * 4
  return [bitmap[offset], bitmap[offset + 1], bitmap[offset + 2], bitmap[offset + 3]]
}

function fakeImage(width: number, height: number) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: vi.fn(() => solidBitmap(width, height)),
    resize: vi.fn((options: { width?: number; height?: number }) =>
      fakeImage(options.width ?? width, options.height ?? height))
  }
}

function stubSource(width: number, height: number) {
  const image = fakeImage(width, height)
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue(
    image as unknown as ReturnType<typeof nativeImage.createFromBuffer>
  )
  return image
}

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
let toJPEG: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.resetAllMocks()
  toJPEG = vi.fn(() => FAKE_JPEG)
  vi.mocked(nativeImage.createFromBitmap).mockReturnValue(
    { toJPEG } as unknown as ReturnType<typeof nativeImage.createFromBitmap>
  )
})

describe('padBitmapToSquare', () => {
  it('pads a landscape image like the 599×529 Pillow reference (35 white rows on each side)', () => {
    const input = solidBitmap(599, 529, [200, 100, 50, 255])
    const before = Buffer.from(input)
    const result = padBitmapToSquare(input, 599, 529)

    expect(result).not.toBeNull()
    const { bitmap, side, changed } = result!
    expect(side).toBe(599)
    expect(changed).toBe(true)
    expect(bitmap.length).toBe(599 * 599 * 4)
    for (let y = 0; y < 35; y++) {
      expect(pixelAt(bitmap, side, 0, y)).toEqual([255, 255, 255, 255])
      expect(pixelAt(bitmap, side, 598, y)).toEqual([255, 255, 255, 255])
    }
    for (let y = 35; y < 564; y++) {
      expect(pixelAt(bitmap, side, 0, y)).toEqual([200, 100, 50, 255])
      expect(pixelAt(bitmap, side, 598, y)).toEqual([200, 100, 50, 255])
    }
    for (let y = 564; y < 599; y++) {
      expect(pixelAt(bitmap, side, 299, y)).toEqual([255, 255, 255, 255])
    }
    expect(input.equals(before)).toBe(true)
  })

  it('leaves the extra odd pixel on the right / bottom', () => {
    const pixel: Pixel = [1, 2, 3, 255]
    const portrait = padBitmapToSquare(solidBitmap(3, 6, pixel), 3, 6)!
    expect(portrait.side).toBe(6)
    expect(pixelAt(portrait.bitmap, 6, 0, 0)).toEqual([255, 255, 255, 255])
    expect(pixelAt(portrait.bitmap, 6, 1, 0)).toEqual(pixel)
    expect(pixelAt(portrait.bitmap, 6, 3, 0)).toEqual(pixel)
    expect(pixelAt(portrait.bitmap, 6, 4, 0)).toEqual([255, 255, 255, 255])
    expect(pixelAt(portrait.bitmap, 6, 5, 0)).toEqual([255, 255, 255, 255])

    const landscape = padBitmapToSquare(solidBitmap(6, 3, pixel), 6, 3)!
    expect(landscape.side).toBe(6)
    expect(pixelAt(landscape.bitmap, 6, 0, 0)).toEqual([255, 255, 255, 255])
    expect(pixelAt(landscape.bitmap, 6, 0, 1)).toEqual(pixel)
    expect(pixelAt(landscape.bitmap, 6, 0, 3)).toEqual(pixel)
    expect(pixelAt(landscape.bitmap, 6, 0, 4)).toEqual([255, 255, 255, 255])
    expect(pixelAt(landscape.bitmap, 6, 0, 5)).toEqual([255, 255, 255, 255])
  })

  it('returns the same bitmap when it is already square', () => {
    const input = solidBitmap(4, 4)
    const result = padBitmapToSquare(input, 4, 4)
    expect(result).toEqual({ bitmap: input, side: 4, changed: false })
    expect(result!.bitmap).toBe(input)
  })

  it('composites transparent and half-transparent pixels onto white', () => {
    // 1×3 => side 3, dx=1: the source sits in column 1.
    const premultiplied = Buffer.alloc(1 * 3 * 4)
    premultiplied.set([200, 100, 50, 255], 0)
    premultiplied.set([0, 0, 0, 0], 4)
    premultiplied.set([64, 32, 16, 128], 8)

    const padded = padBitmapToSquare(premultiplied, 1, 3)!
    expect(pixelAt(padded.bitmap, 3, 0, 0)).toEqual([255, 255, 255, 255])
    expect(pixelAt(padded.bitmap, 3, 2, 0)).toEqual([255, 255, 255, 255])
    expect(pixelAt(padded.bitmap, 3, 1, 0)).toEqual([200, 100, 50, 255])
    expect(pixelAt(padded.bitmap, 3, 1, 1)).toEqual([255, 255, 255, 255])
    expect(pixelAt(padded.bitmap, 3, 1, 2)).toEqual([191, 159, 143, 255])

    const straight = Buffer.from(premultiplied)
    straight.set([200, 100, 50, 128], 8)
    const straightPadded = padBitmapToSquare(straight, 1, 3, false)!
    expect(pixelAt(straightPadded.bitmap, 3, 1, 2)).toEqual([227, 177, 152, 255])
  })

  it('is independent of the platform RGBA/BGRA channel order', () => {
    const rgba = padBitmapToSquare(solidBitmap(4, 2, [10, 20, 30, 255]), 4, 2)!
    const bgra = padBitmapToSquare(solidBitmap(4, 2, [30, 20, 10, 255]), 4, 2)!
    expect(rgba.bitmap.length).toBe(bgra.bitmap.length)
    for (let i = 0; i < rgba.bitmap.length; i += 4) {
      expect(rgba.bitmap[i]).toBe(bgra.bitmap[i + 2])
      expect(rgba.bitmap[i + 1]).toBe(bgra.bitmap[i + 1])
      expect(rgba.bitmap[i + 2]).toBe(bgra.bitmap[i])
      expect(rgba.bitmap[i + 3]).toBe(bgra.bitmap[i + 3])
    }
  })

  it('rejects malformed dimensions or bitmap lengths', () => {
    expect(padBitmapToSquare(Buffer.alloc(4), 0, 1)).toBeNull()
    expect(padBitmapToSquare(Buffer.alloc(4), -1, 1)).toBeNull()
    expect(padBitmapToSquare(Buffer.alloc(4), 1.5, 1)).toBeNull()
    expect(padBitmapToSquare(Buffer.alloc(4), 1, 0)).toBeNull()
    expect(padBitmapToSquare(Buffer.alloc(3), 1, 1)).toBeNull()
    expect(padBitmapToSquare(Buffer.alloc(8), 4, 2)).toBeNull()
    expect(padBitmapToSquare(solidBitmap(MAX_PAD_SIDE + 1, 1), MAX_PAD_SIDE + 1, 1)).toBeNull()
  })
})

describe('squareCoverImage', () => {
  const bytes = Buffer.from('image-bytes')

  it('caps the longest side of a landscape image and pads it into a square JPEG', () => {
    const image = stubSource(1600, 800)
    const result = squareCoverImage(bytes)

    expect(image.resize).toHaveBeenCalledWith({ width: 800, height: 400 })
    expect(nativeImage.createFromBitmap).toHaveBeenCalledWith(expect.any(Buffer), {
      width: 800, height: 800
    })
    expect(toJPEG).toHaveBeenCalledWith(COVER_JPEG_QUALITY)
    expect(result).toEqual({
      bytes: FAKE_JPEG,
      mimeType: COVER_MIME_TYPE,
      width: 800, height: 400, side: 800,
      resized: true, padded: true
    })
  })

  it('caps the longest side of a portrait image', () => {
    const image = stubSource(400, 1600)
    const result = squareCoverImage(bytes)
    expect(image.resize).toHaveBeenCalledWith({ width: 200, height: 800 })
    expect(result!.side).toBe(COVER_MAX_SIDE)
    expect(result!.resized).toBe(true)
  })

  it('never upscales a small image', () => {
    const image = stubSource(100, 50)
    const result = squareCoverImage(bytes)
    expect(image.resize).not.toHaveBeenCalled()
    expect(result).toMatchObject({ width: 100, height: 50, side: 100, resized: false, padded: true })
    expect(nativeImage.createFromBitmap).toHaveBeenCalledWith(expect.any(Buffer), {
      width: 100, height: 100
    })
  })

  it('does not pad or resize an already square image', () => {
    const image = stubSource(300, 300)
    const result = squareCoverImage(bytes)
    expect(image.resize).not.toHaveBeenCalled()
    expect(result).toMatchObject({ side: 300, padded: false, resized: false })
    expect(nativeImage.createFromBitmap).toHaveBeenCalledWith(expect.any(Buffer), {
      width: 300, height: 300
    })
  })

  it('returns null instead of throwing on every decode / pad / encode failure', () => {
    vi.mocked(nativeImage.createFromBuffer).mockImplementation(() => { throw new Error('decode failed') })
    expect(squareCoverImage(bytes)).toBeNull()

    vi.mocked(nativeImage.createFromBuffer).mockReturnValue(
      { isEmpty: () => true } as unknown as ReturnType<typeof nativeImage.createFromBuffer>
    )
    expect(squareCoverImage(bytes)).toBeNull()

    vi.mocked(nativeImage.createFromBuffer).mockReturnValue(
      { isEmpty: () => false, getSize: () => ({ width: 0, height: 0 }) } as unknown as ReturnType<typeof nativeImage.createFromBuffer>
    )
    expect(squareCoverImage(bytes)).toBeNull()

    const badBitmap = stubSource(4, 2)
    badBitmap.toBitmap.mockReturnValue(Buffer.alloc(3))
    expect(squareCoverImage(bytes)).toBeNull()

    // A padded side above MAX_PAD_SIDE is rejected before any allocation.
    stubSource(1600, 800)
    expect(squareCoverImage(bytes, MAX_PAD_SIDE + 100)).toBeNull()

    stubSource(4, 2)
    vi.mocked(nativeImage.createFromBitmap).mockImplementation(() => { throw new Error('bitmap failed') })
    expect(squareCoverImage(bytes)).toBeNull()

    stubSource(4, 2)
    toJPEG.mockReturnValue(Buffer.alloc(0))
    expect(squareCoverImage(bytes)).toBeNull()

    toJPEG.mockReturnValue(Buffer.alloc(8 * 1024 * 1024 + 1))
    expect(squareCoverImage(bytes)).toBeNull()
    expect(squareCoverImage(Buffer.alloc(0))).toBeNull()
  })
})

describe('replaceImageExtension', () => {
  it('keeps the stem and swaps the extension', () => {
    expect(replaceImageExtension('cover.png', 'jpg')).toBe('cover.jpg')
    expect(replaceImageExtension('cover.PNG', 'jpg')).toBe('cover.jpg')
    expect(replaceImageExtension('scan.tiff', 'jpg')).toBe('scan.jpg')
    expect(replaceImageExtension('a.b.c.webp', 'jpg')).toBe('a.b.c.jpg')
  })

  it('falls back to a generic stem for empty or extension-less names', () => {
    expect(replaceImageExtension('', 'jpg')).toBe('image.jpg')
    expect(replaceImageExtension('photo', 'jpg')).toBe('photo.jpg')
  })
})
