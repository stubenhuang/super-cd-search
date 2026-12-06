import { describe, it, expect, vi, beforeEach } from 'vitest'

// Only the two network calls are stubbed; keep the real error class and
// normalization helpers so error mapping is exercised end to end.
vi.mock('../src/main/apify/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/apify/client')>()
  return {
    ...actual,
    searchXianyuByImage: vi.fn()
  }
})
vi.mock('../src/main/currency', () => ({
  convertToUSDWithFallback: vi.fn(async (amount: number) => amount / 7)
}))

import { queryXianyu } from '../src/main/queries/xianyu'
import { searchXianyuByImage, ApifyClientError } from '../src/main/apify/client'
import { clearAllCaches } from '../src/main/queries/cache'
import type { ApifyListing } from '../src/main/apify/client'

const listings: ApifyListing[] = [
  { title: 'Best', priceCNY: 70, url: 'https://example.com/best', coverUrl: 'https://example.com/best.jpg' },
  { title: 'Second', priceCNY: 140, url: 'https://example.com/2', coverUrl: null }
]

beforeEach(() => {
  vi.clearAllMocks()
  clearAllCaches()
  vi.mocked(searchXianyuByImage).mockResolvedValue(listings)
})

describe('queryXianyu', () => {
  it('returns a found result with a USD price range', async () => {
    const result = await queryXianyu('X-1', 'BASE64')

    expect(vi.mocked(searchXianyuByImage).mock.calls[0][0]).toBe('BASE64')
    expect(result).toMatchObject({ platform: 'xianyu', status: 'found', priceMin: 10, priceMax: 20 })
    expect(result.rawItems).toHaveLength(2)
    expect(result.rawItems?.[0]).toEqual({
      title: 'Best', priceCNY: 70, url: 'https://example.com/best', coverUrl: 'https://example.com/best.jpg'
    })
  })

  it('maps an ApifyClientError to an error result', async () => {
    vi.mocked(searchXianyuByImage).mockRejectedValue(new ApifyClientError('闲鱼查询运行失败', 'run_failed'))

    const result = await queryXianyu('X-1', 'BASE64')

    expect(result).toMatchObject({ platform: 'xianyu', status: 'error', error: '闲鱼查询运行失败' })
  })

  it('falls back to a generic error message', async () => {
    vi.mocked(searchXianyuByImage).mockRejectedValue(new Error('socket hang up'))

    const result = await queryXianyu('X-1', 'BASE64')

    expect(result).toMatchObject({ platform: 'xianyu', status: 'error', error: 'socket hang up' })
  })
})
