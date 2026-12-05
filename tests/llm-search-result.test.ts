import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PLATFORM_TABLE_FIELDS } from '../src/shared/feishu'
import { LLM_SEARCH_PLATFORMS } from '../src/shared/search-sources'
import type { SearchPageContent } from '../src/main/parser/search-html'
import {
  parseSearchResultResponse,
  normalizeSearchExtraction,
  rawItemForPlatform,
  toQueryResult,
  type SearchResultConfig
} from '../src/main/llm/search-result'
import type { LlmSearchExtraction } from '../src/main/llm/search-result'

const { mockConvert } = vi.hoisted(() => ({ mockConvert: vi.fn(async (amount: number) => amount) }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mockConvert }))

const content: SearchPageContent = {
  text: 'search result markup',
  pageUrl: 'https://shop.example.com/search?q=X-1',
  imageUrls: ['https://st.example.com/cover.jpg'],
  linkUrls: [
    'https://shop.example.com/product/X-1',
    'https://shop.example.com/search?q=X-1',
    'https://shop.example.com/category/x'
  ],
  structuredData: []
}

const config: SearchResultConfig = {
  searchUrl: content.pageUrl,
  productLinkPattern: /^https:\/\/shop\.example\.com\/product\//
}

const foundJson = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  found: true,
  name: 'Album',
  artist: 'Artist',
  priceMin: 3000,
  priceMax: 4000,
  priceCurrency: 'JPY',
  priceText: '3000yen',
  coverUrl: 'https://st.example.com/cover.jpg',
  link: 'https://shop.example.com/product/X-1',
  format: 'CD',
  details: { label: 'Label', genre: 'Pop' },
  rawItems: [{ injected: true }],
  ...overrides
})

const extract = (json: string) => normalizeSearchExtraction(parseSearchResultResponse(json), content, config)

describe('parseSearchResultResponse', () => {
  it('tolerates markdown fences and surrounding prose', () => {
    expect(parseSearchResultResponse('```json\n{"found": false}\n```')).toEqual({ found: false })
    expect(parseSearchResultResponse('Here: {"found": true} thanks')).toEqual({ found: true })
  })

  it('returns null for invalid JSON or missing object', () => {
    expect(parseSearchResultResponse('not json')).toBeNull()
    expect(parseSearchResultResponse('[]')).toBeNull()
  })
})

describe('normalizeSearchExtraction', () => {
  it('keeps only whitelisted fields and truncates strings', () => {
    const result = extract(foundJson({ name: 'x'.repeat(500) }))!

    expect(result.name).toHaveLength(300)
    expect(result).not.toHaveProperty('rawItems')
    expect(result.details).toEqual({
      label: 'Label', format: 'CD', country: null, released: null, genre: 'Pop'
    })
    expect(result.link).toBe('https://shop.example.com/product/X-1')
    expect(result.coverUrl).toBe('https://st.example.com/cover.jpg')
  })

  it('validates currency, swaps a reversed price range and fills one-sided prices', () => {
    expect(extract(foundJson({ priceCurrency: 'BTC' }))!.priceCurrency).toBe('JPY')
    expect(extract(foundJson({ priceCurrency: 'usd' }))!.priceCurrency).toBe('USD')
    const swapped = extract(foundJson({ priceMin: 4000, priceMax: 3000 }))!
    expect([swapped.priceMin, swapped.priceMax]).toEqual([3000, 4000])
    const oneSided = extract(foundJson({ priceMax: null }))!
    expect(oneSided.priceMax).toBe(3000)
  })

  it('rejects URLs that are not exact members of the page', () => {
    const result = extract(foundJson({
      coverUrl: 'https://evil.example/cover.jpg',
      link: 'https://evil.example/product/X-1'
    }))!
    expect(result.coverUrl).toBeNull()
    expect(result.link).toBeNull()
  })

  it('rejects search-page and non-product links but keeps the result', () => {
    const search = extract(foundJson({ link: 'https://shop.example.com/search?q=X-1' }))!
    const category = extract(foundJson({ link: 'https://shop.example.com/category/x' }))!
    expect(search.found).toBe(true)
    expect(search.link).toBeNull()
    expect(category.link).toBeNull()
  })

  it('returns null for structurally broken responses', () => {
    expect(normalizeSearchExtraction(null, content, config)).toBeNull()
    expect(normalizeSearchExtraction({ name: 'Album' }, content, config)).toBeNull()
    expect(normalizeSearchExtraction({ found: true }, content, config)).toBeNull()
    expect(normalizeSearchExtraction('{}', content, config)).toBeNull()
  })

  it('accepts an explicit no-match result', () => {
    const result = extract('{"found": false}')!
    expect(result.found).toBe(false)
    expect(result.name).toBeNull()
  })
})

describe('rawItemForPlatform', () => {
  const base = extract(foundJson())! as LlmSearchExtraction

  it('produces exactly the shared column names with scalar values for all five platforms', () => {
    for (const platform of LLM_SEARCH_PLATFORMS) {
      const item = rawItemForPlatform(base, platform, 20)
      expect(Object.keys(item).sort()).toEqual([...PLATFORM_TABLE_FIELDS[platform]].sort())
      for (const value of Object.values(item)) {
        expect(['string', 'number', 'boolean'].includes(typeof value) || value === null).toBe(true)
      }
    }
    expect(rawItemForPlatform(base, 'kojima', 20).price).toBe(20)
  })
})

describe('toQueryResult', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('converts prices to USD and attaches one evidence row', async () => {
    const result = await toQueryResult(extract(foundJson())!, 'kojima')
    expect(result).toMatchObject({
      platform: 'kojima',
      status: 'found',
      priceMin: 3000,
      priceMax: 4000,
      link: 'https://shop.example.com/product/X-1'
    })
    expect(mockConvert).toHaveBeenCalledWith(3000, 'JPY')
    expect(result.rawItems).toHaveLength(1)
  })

  it('returns not_found without rawItems when the LLM found no card', async () => {
    const result = await toQueryResult(extract('{"found": false}')!, 'cdjapan')
    expect(result.status).toBe('not_found')
    expect(result.rawItems).toBeUndefined()
    expect(mockConvert).not.toHaveBeenCalled()
  })
})
