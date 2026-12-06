import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockSearchLens, mockLoadOriginalImage, mockFetchImageBuffer, mockDecodeBitmap, mockCompareBitmaps } = vi.hoisted(() => ({
  mockSearchLens: vi.fn(),
  mockLoadOriginalImage: vi.fn(),
  mockFetchImageBuffer: vi.fn(),
  mockDecodeBitmap: vi.fn(),
  mockCompareBitmaps: vi.fn()
}))

vi.mock('../src/main/apify/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/apify/client')>()
  return { ...actual, searchLensVisualMatches: mockSearchLens }
})
vi.mock('../src/main/image', () => ({
  loadOriginalImage: mockLoadOriginalImage,
  fetchImageBuffer: mockFetchImageBuffer
}))
vi.mock('../src/main/image/dhash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/image/dhash')>()
  return { ...actual, decodeBitmap: mockDecodeBitmap, compareBitmaps: mockCompareBitmaps }
})

import { queryTaobao } from '../src/main/queries/taobao'
import { clearAllCaches } from '../src/main/queries/cache'
import { normalizeLensRows, type LensRow } from '../src/main/apify/lens-rows'
import { ApifyClientError } from '../src/main/apify/client'

const COVER_URL = 'https://i.discogs.com/cover.jpg'
const MIRROR_ROW = {
  position: 21,
  title: 'Justin Bieber Justice The Complete Edition 27 songs',
  source: 'Taobao - RU.COM',
  url: 'https://t-b.ru.com/catalog/product/662037619770/',
  image: 'https://img.alicdn.com/bao/uploaded/i4/646138570/main.jpg',
  price: null
}

function lensRows(overrides: Record<string, unknown>[] = []): LensRow[] {
  return normalizeLensRows([
    { position: 1, title: 'Justice (The Complete Edition) (CD, Japan)', source: 'Discogs', url: 'https://www.discogs.com/sell/release/21363664', image: 'https://i.discogs.com/other.jpg' },
    MIRROR_ROW,
    ...overrides
  ])
}

const BITMAP = { data: Buffer.alloc(64 * 64 * 4, 128), width: 64, height: 64 }
const IMAGE_BYTES = { buffer: Buffer.from([0xff, 0xd8, 0xff]), mimeType: 'image/jpeg' }

function comparison(distance: number) {
  return { distance, confidence: 1 - distance / 64, matched: distance <= 10 }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearAllCaches()
  mockSearchLens.mockResolvedValue(lensRows())
  mockLoadOriginalImage.mockResolvedValue(IMAGE_BYTES)
  mockFetchImageBuffer.mockResolvedValue(IMAGE_BYTES)
  mockDecodeBitmap.mockReturnValue(BITMAP)
  mockCompareBitmaps.mockReturnValue(comparison(3))
})

describe('queryTaobao (Lens + dHash chain)', () => {
  it('returns identity-only found result for the same-edition mirror row', async () => {
    const result = await queryTaobao('UICD-6234', COVER_URL)

    expect(mockSearchLens).toHaveBeenCalledWith(COVER_URL, undefined)
    expect(result).toMatchObject({
      platform: 'taobao',
      status: 'found',
      name: MIRROR_ROW.title,
      priceMin: null,
      priceMax: null,
      coverUrl: MIRROR_ROW.image,
      link: 'https://item.taobao.com/item.htm?id=662037619770'
    })
    expect(result.rawItems).toHaveLength(1)
    expect(result.rawItems?.[0]).toMatchObject({
      itemId: '662037619770',
      source: 'Taobao - RU.COM',
      url: 'https://item.taobao.com/item.htm?id=662037619770',
      mirrorUrl: 'https://t-b.ru.com/catalog/product/662037619770/',
      dhashDistance: 3
    })
    expect(result.link).toBe(result.rawItems?.[0].url)
  })

  it('downloads the cover and the alicdn main image with private-network checks off', async () => {
    await queryTaobao('UICD-6234', COVER_URL)
    expect(mockLoadOriginalImage).toHaveBeenCalledWith(COVER_URL, false)
    expect(mockFetchImageBuffer).toHaveBeenCalledWith(MIRROR_ROW.image, false)
    expect(mockFetchImageBuffer).toHaveBeenCalledTimes(1)
  })

  it('picks the smallest dHash distance, not the first mirror row', async () => {
    const firstBitmap = { ...BITMAP }
    const secondBitmap = { ...BITMAP }
    const second = { ...MIRROR_ROW, position: 2, url: 'https://t-b.ru.com/catalog/product/111111111111/', image: 'https://img.alicdn.com/b.jpg' }
    mockSearchLens.mockResolvedValue(lensRows([second]))
    mockLoadOriginalImage.mockResolvedValue({ buffer: Buffer.from([1]), mimeType: 'image/jpeg' })
    mockFetchImageBuffer.mockImplementation(async (url: string) => ({
      buffer: Buffer.from([url === MIRROR_ROW.image ? 2 : 3]), mimeType: 'image/jpeg'
    }))
    mockDecodeBitmap.mockImplementation((bytes: Buffer) =>
      bytes[0] === 2 ? firstBitmap : bytes[0] === 3 ? secondBitmap : BITMAP)
    mockCompareBitmaps.mockImplementation((_a: unknown, b: unknown) =>
      b === firstBitmap ? comparison(20) : comparison(4))

    const result = await queryTaobao('UICD-6234', COVER_URL)
    expect(result.status).toBe('found')
    expect(result.link).toBe('https://item.taobao.com/item.htm?id=111111111111')
    expect(result.coverUrl).toBe('https://img.alicdn.com/b.jpg')
  })

  it('returns not_found with rawItems when no candidate matches the cover', async () => {
    mockCompareBitmaps.mockReturnValue(comparison(30))
    const result = await queryTaobao('UICD-6234', COVER_URL)
    expect(result.status).toBe('not_found')
    expect(result.priceMin).toBeNull()
    expect(result.rawItems?.[0]).toMatchObject({ dhashDistance: 30 })
  })

  it('does not download images when there is no Taobao mirror row', async () => {
    mockSearchLens.mockResolvedValue(lensRows().filter(row => row.source !== 'Taobao - RU.COM'))
    const result = await queryTaobao('UICD-6234', COVER_URL)
    expect(result.status).toBe('not_found')
    expect(mockFetchImageBuffer).not.toHaveBeenCalled()
    expect(mockLoadOriginalImage).not.toHaveBeenCalled()
  })

  it('handles a failed cover decode or a missing candidate image', async () => {
    mockDecodeBitmap.mockReturnValue(null)
    expect((await queryTaobao('A', COVER_URL)).status).toBe('not_found')
    clearAllCaches()
    mockDecodeBitmap.mockReturnValue(BITMAP)
    mockFetchImageBuffer.mockResolvedValue(null)
    expect((await queryTaobao('B', COVER_URL)).status).toBe('not_found')
  })

  it('maps Apify / timeout / generic errors to error results', async () => {
    mockSearchLens.mockRejectedValueOnce(new ApifyClientError('Token 无效或已过期', 'http'))
    expect(await queryTaobao('A', COVER_URL)).toMatchObject({ status: 'error', error: 'Token 无效或已过期' })

    const timeout = new Error('淘宝主图比对超时'); timeout.name = 'TimeoutError'
    clearAllCaches()
    mockSearchLens.mockRejectedValueOnce(timeout)
    expect(await queryTaobao('B', COVER_URL)).toMatchObject({ status: 'error', error: '淘宝主图比对超时' })

    clearAllCaches()
    mockSearchLens.mockRejectedValueOnce(new Error('socket hang up'))
    expect(await queryTaobao('C', COVER_URL)).toMatchObject({ status: 'error', error: 'socket hang up' })
  })

  it('reuses the cached result on a second call', async () => {
    await queryTaobao('UICD-6234', COVER_URL)
    await queryTaobao('UICD-6234', COVER_URL)
    expect(mockSearchLens).toHaveBeenCalledTimes(1)
  })

  it('does not issue a paid request for an already-cancelled batch', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(queryTaobao('UICD-6234', COVER_URL, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(mockSearchLens).not.toHaveBeenCalled()
  })
})
