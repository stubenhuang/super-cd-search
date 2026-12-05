import { describe, it, expect, vi, beforeEach } from 'vitest'
import { okJson } from './helpers/ipc'

const { mockGetSetting, mockThrottledFetch, mockConvert } = vi.hoisted(() => ({
  mockGetSetting: vi.fn(),
  mockThrottledFetch: vi.fn(),
  mockConvert: vi.fn(async (amount: number) => amount),
}))

vi.mock('../src/main/settings', () => ({ getSetting: mockGetSetting }))
vi.mock('../src/main/throttle', () => ({ throttledFetch: mockThrottledFetch }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mockConvert }))

type EbayModule = typeof import('../src/main/queries/ebay')

async function loadEbay(): Promise<EbayModule> {
  vi.resetModules()
  return await import('../src/main/queries/ebay')
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetSetting.mockImplementation((key: string) => {
    if (key === 'ebayClientId') return 'client-id'
    if (key === 'ebayClientSecret') return 'client-secret'
    return undefined
  })
})

describe('queryEbay (official Browse API only)', () => {
  it('clears the item-details cache', async () => {
    const { clearItemDetailsCache } = await loadEbay()
    clearItemDetailsCache()
  })

  it('returns an error without API credentials and never fetches', async () => {
    mockGetSetting.mockReturnValue(undefined)
    const { queryEbay } = await loadEbay()

    const result = await queryEbay('NO-CREDENTIALS')

    expect(result).toMatchObject({
      platform: 'ebay',
      status: 'error',
      error: 'No eBay API credentials'
    })
    expect(mockThrottledFetch).not.toHaveBeenCalled()
  })

  it('queries the API and maps items, prices and details to USD', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) {
        return okJson({ access_token: 'access-token', expires_in: 3600 })
      }
      if (url.includes('/item_summary/search')) {
        return okJson({
          itemSummaries: [
            {
              title: 'Great CD',
              price: { value: '12.5', currency: 'USD' },
              image: { imageUrl: 'https://i.ebayimg.com/cover.jpg' },
              itemWebUrl: 'https://www.ebay.com/itm/123456'
            },
            {
              title: 'Cheaper CD',
              price: { value: '8', currency: 'USD' }
            }
          ]
        })
      }
      if (url.includes('/item/123456')) {
        return okJson({
          localizedAspects: [
            { name: 'Format', value: 'CD' },
            { name: 'Record Label', value: 'Label X' },
            { name: 'Release Year', value: '2023' },
            { name: 'Genre', value: 'Rock' },
            { name: 'Country', value: 'Japan' },
            { name: 'Artist', value: 'Someone' }
          ]
        })
      }
      return { ok: false, status: 404 }
    })

    const result = await queryEbay('ABC-123')

    expect(result).toMatchObject({
      platform: 'ebay',
      name: 'Great CD',
      priceMin: 8,
      priceMax: 12.5,
      coverUrl: 'https://i.ebayimg.com/cover.jpg',
      link: 'https://www.ebay.com/itm/123456',
      status: 'found',
      details: { format: 'CD', label: 'Label X', released: '2023', genre: 'Rock', country: 'Japan' }
    })
    expect(result.rawItems).toHaveLength(2)
    expect(mockThrottledFetch.mock.calls.every(([, url]: [string, string]) => url.startsWith('https://api.ebay.com'))).toBe(true)
  })

  it('returns not_found when the API has no items', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) return okJson({ access_token: 't', expires_in: 3600 })
      return okJson({ itemSummaries: [] })
    })

    const result = await queryEbay('ABC-123')
    expect(result.status).toBe('not_found')
  })

  it('leaves details empty when the API omits item details', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) return okJson({ access_token: 't', expires_in: 3600 })
      if (url.includes('/item_summary/search')) {
        return okJson({
          itemSummaries: [{ title: 'No Details', price: { value: '1', currency: 'USD' } }]
        })
      }
      return { ok: false, status: 404 }
    })

    const result = await queryEbay('ABC-123')
    expect(result.details).toBeUndefined()
  })

  it('returns empty details when the item URL has no /itm/ id', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) return okJson({ access_token: 't', expires_in: 3600 })
      if (url.includes('/item_summary/search')) {
        return okJson({
          itemSummaries: [{ title: 'X', itemWebUrl: 'https://www.ebay.com/other' }]
        })
      }
      return { ok: false, status: 404 }
    })

    const result = await queryEbay('ABC-123')
    expect(result.details).toEqual({ label: null, format: null, country: null, released: null, genre: null })
    // No item-details fetch happened
    expect(mockThrottledFetch.mock.calls.some(([, url]) => url.includes('/item/'))).toBe(false)
  })

  it('returns an error when the API fails instead of scraping the web', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) return okJson({ access_token: 't', expires_in: 3600 })
      throw new Error('api down')
    })

    const result = await queryEbay('API-DOWN')

    expect(result).toMatchObject({ platform: 'ebay', status: 'error', error: 'api down' })
    expect(mockThrottledFetch.mock.calls.every(([, url]: [string, string]) => url.startsWith('https://api.ebay.com'))).toBe(true)
  })

  it('uses cached access tokens when still valid', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) return okJson({ access_token: 't', expires_in: 3600 })
      if (url.includes('/item_summary/search')) return okJson({ itemSummaries: [{ title: 'X' }] })
      return { ok: false, status: 404 }
    })

    await queryEbay('ABC-123')
    // Drop the query-result cache (not the module state) so the second lookup
    // really re-runs the API path and only the access token is reused.
    const { clearAllCaches } = await import('../src/main/queries/cache')
    clearAllCaches()
    await queryEbay('ABC-123')

    const tokenCalls = mockThrottledFetch.mock.calls.filter(([, url]) =>
      url.includes('/identity/v1/oauth2/token')
    )
    expect(tokenCalls).toHaveLength(1)
  })

  it('serves a repeated lookup from the query cache without re-fetching', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) return okJson({ access_token: 't', expires_in: 3600 })
      if (url.includes('/item_summary/search')) return okJson({ itemSummaries: [{ title: 'Cached Item' }] })
      return { ok: false, status: 404 }
    })

    const first = await queryEbay('CACHED-2')
    expect(first.status).toBe('found')
    const callsAfterFirst = mockThrottledFetch.mock.calls.length

    const second = await queryEbay('CACHED-2')
    expect(second).toEqual(first)
    expect(mockThrottledFetch.mock.calls.length).toBe(callsAfterFirst)
  })

  it('caches results under the api context, never the removed web context', async () => {
    const { queryEbay } = await loadEbay()
    mockThrottledFetch.mockImplementation(async (_domain: string, url: string) => {
      if (url.includes('/identity/v1/oauth2/token')) return okJson({ access_token: 't', expires_in: 3600 })
      return okJson({ itemSummaries: [{ title: 'Cached Item' }] })
    })

    await queryEbay('API-CONTEXT')

    const { getCachedQueryResult } = await import('../src/main/queries/cache')
    expect(getCachedQueryResult('ebay', 'API-CONTEXT', 'api')?.status).toBe('found')
    expect(getCachedQueryResult('ebay', 'API-CONTEXT', 'web')).toBeNull()
  })
})
