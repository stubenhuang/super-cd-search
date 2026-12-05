import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PLATFORM_TABLE_FIELDS } from '../src/shared/feishu'
import { SMART_SEARCH_SITES, SMART_SEARCH_SITE_LABELS, HIGH_CONFIDENCE_THRESHOLD, isHighConfidence } from '../src/shared/smart-search'
import type { SearchPageContent } from '../src/main/parser/search-html'
import {
  parseSearchResultResponse,
  normalizeSearchExtraction,
  rawItemForSite,
  toSiteCandidate,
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
  confidence: 0.95,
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
    expect(result.confidence).toBe(0.95)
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

describe('normalizeSearchExtraction confidence', () => {
  it('clamps out-of-range and malformed scores into 0..1', () => {
    expect(extract(foundJson({ confidence: 2.5 }))!.confidence).toBe(1)
    expect(extract(foundJson({ confidence: -3 }))!.confidence).toBe(0)
    expect(extract(foundJson({ confidence: 'high' }))!.confidence).toBe(0)
    expect(extract(foundJson({ confidence: null }))!.confidence).toBe(0)
    expect(extract('{"found": false, "confidence": 1}')!.confidence).toBe(0)
  })

  it('marks exactly the high-confidence threshold as acceptable', () => {
    expect(HIGH_CONFIDENCE_THRESHOLD).toBe(0.7)
    expect(isHighConfidence(extract(foundJson({ confidence: 0.7 }))!.confidence)).toBe(true)
    expect(isHighConfidence(extract(foundJson({ confidence: 0.69 }))!.confidence)).toBe(false)
    expect(isHighConfidence(1.2)).toBe(false)
    expect(isHighConfidence(Number.NaN)).toBe(false)
    expect(isHighConfidence('0.9')).toBe(false)
    expect(extract(foundJson({ confidence: 1.2 }))!.confidence).toBe(1)
  })
})

describe('rawItemForSite', () => {
  const base = extract(foundJson())! as LlmSearchExtraction

  it('produces exactly the smart-search column names with scalar values for both sites', () => {
    for (const site of SMART_SEARCH_SITES) {
      const item = rawItemForSite(base, site, 20)
      expect(Object.keys(item).sort()).toEqual([...PLATFORM_TABLE_FIELDS.smartSearch].sort())
      for (const value of Object.values(item)) {
        expect(['string', 'number', 'boolean'].includes(typeof value) || value === null).toBe(true)
      }
      expect(item.site).toBe(SMART_SEARCH_SITE_LABELS[site])
      expect(item.storeName).toBe(SMART_SEARCH_SITE_LABELS[site])
      expect(item.confidence).toBe(0.95)
      expect(item.price).toBe(20)
    }
  })

  it('uses an explicit storeName and falls back to a null USD price', () => {
    const named = rawItemForSite(extract(foundJson({ storeName: 'Shop' }))!, 'kojima', null)
    expect(named.storeName).toBe('Shop')
    expect(named.price).toBeNull()
  })
})

describe('toSiteCandidate', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('converts prices to USD and attaches one evidence row', async () => {
    const candidate = await toSiteCandidate(extract(foundJson())!, 'kojima')

    expect(candidate).toMatchObject({
      site: 'kojima',
      confidence: 0.95,
      name: 'Album',
      priceMin: 3000,
      priceMax: 4000,
      link: 'https://shop.example.com/product/X-1'
    })
    expect(mockConvert).toHaveBeenCalledWith(3000, 'JPY')
    expect(mockConvert).toHaveBeenCalledWith(4000, 'JPY')
    expect(candidate!.rawItem).toEqual(rawItemForSite(extract(foundJson())!, 'kojima', 3000))
  })

  it('returns null without converting when the LLM found no card', async () => {
    expect(await toSiteCandidate(extract('{"found": false}')!, 'cdjapan')).toBeNull()
    expect(mockConvert).not.toHaveBeenCalled()
  })

  it('survives a failed currency conversion with null prices', async () => {
    mockConvert.mockResolvedValueOnce(null as unknown as number)
      .mockResolvedValueOnce(null as unknown as number)

    const candidate = await toSiteCandidate(extract(foundJson())!, 'cdjapan')
    expect(candidate!.priceMin).toBeNull()
    expect(candidate!.priceMax).toBeNull()
    expect(candidate!.rawItem.price).toBeNull()
  })
})
