import { describe, it, expect } from 'vitest'
import {
  aggregateSmartSearchResults,
  keepOnePerSite,
  orderCandidates,
  type SmartSiteCandidate
} from '../src/main/llm/smart-search'
import { rawItemForSite, type LlmSearchExtraction } from '../src/main/llm/search-result'
import { PLATFORM_TABLE_FIELDS } from '../src/shared/feishu'
import { SMART_SEARCH_SITE_LABELS, SMART_SEARCH_SITES } from '../src/shared/smart-search'
import { emptyCDDetails } from '../src/shared/details'
import type { CDDetails, RawItem, SmartSearchSite } from '../src/shared/types'

function extraction(overrides: Partial<LlmSearchExtraction> = {}): LlmSearchExtraction {
  return {
    found: true,
    confidence: 0.9,
    name: 'Album',
    artist: 'Artist',
    priceMin: 3000,
    priceMax: 3000,
    priceCurrency: 'JPY',
    priceText: '3000yen',
    coverUrl: null,
    link: null,
    releaseDate: null,
    format: null,
    released: null,
    label: null,
    country: null,
    storeName: null,
    details: undefined,
    ...overrides
  }
}

function makeRawItem(site: SmartSearchSite, confidence: number): RawItem {
  return rawItemForSite(extraction({ confidence }), site, 20)
}

function candidate(
  site: SmartSearchSite,
  confidence: number,
  overrides: Partial<SmartSiteCandidate> = {}
): SmartSiteCandidate {
  const base: SmartSiteCandidate = {
    site,
    confidence,
    name: `${site} album`,
    artist: `${site} artist`,
    priceMin: 10,
    priceMax: 12,
    coverUrl: `https://cdn.example/${site}.jpg`,
    link: `https://shop.example/product/${site}`,
    rawItem: makeRawItem(site, confidence)
  }
  const merged = { ...base, ...overrides }
  if (!overrides.rawItem) merged.rawItem = makeRawItem(site, merged.confidence)
  return merged
}

function details(values: Partial<CDDetails>): CDDetails {
  return { ...emptyCDDetails(), ...values }
}

describe('aggregateSmartSearchResults single site', () => {
  it('produces one smartSearch found result with the candidate identity and one evidence row', () => {
    const one = candidate('kojima', 0.9, {
      priceMin: 20,
      priceMax: 30,
      details: details({ label: 'Victor', genre: 'Jazz' })
    })

    const result = aggregateSmartSearchResults([one])

    expect(result).toMatchObject({
      platform: 'smartSearch',
      status: 'found',
      name: 'kojima album',
      artist: 'kojima artist',
      priceMin: 20,
      priceMax: 30,
      coverUrl: 'https://cdn.example/kojima.jpg',
      link: 'https://shop.example/product/kojima'
    })
    expect(result.details).toEqual({ label: 'Victor', format: null, country: null, released: null, genre: 'Jazz' })
    expect(result.rawItems).toEqual([one.rawItem])
    expect(result.error).toBeUndefined()
  })

  it('skips blank identity strings and omits details when no detail field has data', () => {
    const one = candidate('cdjapan', 0.8, {
      name: '   ',
      artist: null,
      coverUrl: '',
      link: '  ',
      details: details({ label: '  ' })
    })

    const result = aggregateSmartSearchResults([one])

    expect(result.name).toBeNull()
    expect(result.artist).toBeNull()
    expect(result.coverUrl).toBeNull()
    expect(result.link).toBeNull()
    expect(result.details).toBeUndefined()
  })
})

describe('aggregateSmartSearchResults dual site', () => {
  it('takes identity from the most confident site, prices as bounds and details field-by-field', () => {
    const kojima = candidate('kojima', 0.8, {
      priceMin: 15,
      priceMax: 18,
      details: details({ label: 'Victor', format: 'CD, Album' })
    })
    const cdjapan = candidate('cdjapan', 0.95, {
      priceMin: 12,
      priceMax: 22,
      details: details({ country: 'Japan', released: '2015-06-17', genre: 'Pop' })
    })

    const result = aggregateSmartSearchResults([kojima, cdjapan])

    expect(result.name).toBe('cdjapan album')
    expect(result.artist).toBe('cdjapan artist')
    expect(result.coverUrl).toBe('https://cdn.example/cdjapan.jpg')
    expect(result.link).toBe('https://shop.example/product/cdjapan')
    expect(result.priceMin).toBe(12)
    expect(result.priceMax).toBe(22)
    // Both sources carry two valid fields; the higher-confidence one wins the tie.
    expect(result.details).toEqual({
      label: 'Victor',
      format: 'CD, Album',
      country: 'Japan',
      released: '2015-06-17',
      genre: 'Pop'
    })
    expect(result.rawItems).toEqual([cdjapan.rawItem, kojima.rawItem])
  })

  it('falls back to the next candidate for identity fields the first one left empty', () => {
    const kojima = candidate('kojima', 0.95, { name: null, coverUrl: '  ' })
    const cdjapan = candidate('cdjapan', 0.8)

    const result = aggregateSmartSearchResults([kojima, cdjapan])

    expect(result.name).toBe('cdjapan album')
    expect(result.artist).toBe('kojima artist')
    expect(result.coverUrl).toBe('https://cdn.example/cdjapan.jpg')
    expect(result.link).toBe('https://shop.example/product/kojima')
  })

  it('lets the richest detail source win over confidence and trims aggregated values', () => {
    const kojima = candidate('kojima', 0.99, { details: details({ label: '  Victor  ' }) })
    const cdjapan = candidate('cdjapan', 0.7, {
      details: details({ format: ' CD, Album ', label: 'Other', released: '2015' })
    })

    const result = aggregateSmartSearchResults([kojima, cdjapan])

    expect(result.details).toEqual({
      label: 'Other',
      format: 'CD, Album',
      country: null,
      released: '2015',
      genre: null
    })
  })
})

describe('aggregateSmartSearchResults price bounds', () => {
  it('uses the smallest min and the largest max across sites', () => {
    const result = aggregateSmartSearchResults([
      candidate('kojima', 0.9, { priceMin: 9, priceMax: 11 }),
      candidate('cdjapan', 0.8, { priceMin: 7, priceMax: 25 })
    ])

    expect([result.priceMin, result.priceMax]).toEqual([7, 25])
  })

  it('fills a missing bound with the other one', () => {
    const onlyMin = aggregateSmartSearchResults([
      candidate('kojima', 0.9, { priceMin: 14, priceMax: null })
    ])
    expect([onlyMin.priceMin, onlyMin.priceMax]).toEqual([14, 14])

    const onlyMax = aggregateSmartSearchResults([
      candidate('kojima', 0.9, { priceMin: null, priceMax: 30 }),
      candidate('cdjapan', 0.8, { priceMin: null, priceMax: null })
    ])
    expect([onlyMax.priceMin, onlyMax.priceMax]).toEqual([30, 30])
  })

  it('swaps inverted bounds', () => {
    const result = aggregateSmartSearchResults([
      candidate('kojima', 0.9, { priceMin: 40, priceMax: null }),
      candidate('cdjapan', 0.8, { priceMin: null, priceMax: 10 })
    ])

    expect([result.priceMin, result.priceMax]).toEqual([10, 40])
  })

  it('ignores non-finite prices', () => {
    const result = aggregateSmartSearchResults([
      candidate('kojima', 0.9, { priceMin: Infinity, priceMax: NaN }),
      candidate('cdjapan', 0.8, { priceMin: 5, priceMax: 6 })
    ])

    expect([result.priceMin, result.priceMax]).toEqual([5, 6])
  })

  it('returns null prices when no site has a price', () => {
    const result = aggregateSmartSearchResults([
      candidate('kojima', 0.9, { priceMin: null, priceMax: null })
    ])

    expect([result.priceMin, result.priceMax]).toEqual([null, null])
  })
})

describe('aggregateSmartSearchResults merged candidate details', () => {
  it('aggregates the card + product-page details already merged into each candidate', () => {
    const result = aggregateSmartSearchResults([
      candidate('kojima', 0.9, { details: details({ label: 'Victor', format: 'CD', country: 'Japan', released: '2015', genre: 'Jazz' }) })
    ])

    expect(result.details).toEqual({
      label: 'Victor',
      format: 'CD',
      country: 'Japan',
      released: '2015',
      genre: 'Jazz'
    })
  })

  it('fills fields from another site independently, without shared state', () => {
    const result = aggregateSmartSearchResults([
      candidate('kojima', 0.95, { details: details({ label: 'Victor', format: 'CD' }) }),
      candidate('cdjapan', 0.8, { details: details({ genre: 'Classical', country: 'Japan' }) })
    ])

    expect(result.details).toEqual({
      label: 'Victor',
      format: 'CD',
      country: 'Japan',
      released: null,
      genre: 'Classical'
    })
  })

  it('has no details when candidates carry none', () => {
    expect(aggregateSmartSearchResults([candidate('kojima', 0.9)]).details).toBeUndefined()
    expect(aggregateSmartSearchResults([candidate('kojima', 0.9, { details: emptyCDDetails() })]).details).toBeUndefined()
  })
})

describe('aggregateSmartSearchResults rawItems order and columns', () => {
  it('keeps one row per site ordered by confidence then canonical site order', () => {
    const cdjapan = candidate('cdjapan', 0.9)
    const kojima = candidate('kojima', 0.9)
    const duplicate = candidate('kojima', 0.99, { name: 'duplicate' })

    const result = aggregateSmartSearchResults([cdjapan, kojima, duplicate])

    expect(result.rawItems).toHaveLength(2)
    expect(result.rawItems?.map(row => row.site)).toEqual([
      SMART_SEARCH_SITE_LABELS.kojima,
      SMART_SEARCH_SITE_LABELS.cdjapan
    ])
    expect(result.rawItems?.map(row => row.confidence)).toEqual([0.9, 0.9])
    expect(SMART_SEARCH_SITES).toEqual([
      'kojima', 'cdjapan', 'surugaya', 'yahoo', 'yahoo_closed', 'mercari'
    ])
  })

  it('orders by descending confidence regardless of input order', () => {
    const result = aggregateSmartSearchResults([
      candidate('cdjapan', 0.7),
      candidate('kojima', 0.95)
    ])

    expect(result.rawItems?.map(row => row.confidence)).toEqual([0.95, 0.7])
  })

  it('uses the shared smartSearch columns for site and confidence', () => {
    const result = aggregateSmartSearchResults([candidate('cdjapan', 0.87)])
    const row = result.rawItems![0]

    expect(PLATFORM_TABLE_FIELDS.smartSearch).toContain('site')
    expect(PLATFORM_TABLE_FIELDS.smartSearch).toContain('confidence')
    expect(Object.keys(row)).toEqual([...PLATFORM_TABLE_FIELDS.smartSearch])
    expect(row.site).toBe('CDJapan')
    expect(row.confidence).toBe(0.87)
  })
})

describe('keepOnePerSite', () => {
  it('keeps the first candidate of each site without mutating the input', () => {
    const list = [
      candidate('cdjapan', 0.7, { name: 'first' }),
      candidate('kojima', 0.8),
      candidate('cdjapan', 0.99, { name: 'third' })
    ]

    const kept = keepOnePerSite(list)

    expect(kept.map(c => c.name)).toEqual(['first', 'kojima album'])
    expect(kept).not.toBe(list)
    expect(list).toHaveLength(3)
  })

  it('returns an empty array for no candidates', () => {
    expect(keepOnePerSite([])).toEqual([])
  })
})

describe('orderCandidates', () => {
  it('sorts by confidence descending, ties by canonical site order and de-dupes', () => {
    const list = [
      candidate('cdjapan', 0.8, { name: 'cdjapan-0.8' }),
      candidate('kojima', 0.8, { name: 'kojima-0.8' }),
      candidate('cdjapan', 0.99, { name: 'cdjapan-duplicate' }),
      candidate('kojima', 0.7, { name: 'kojima-duplicate' })
    ]

    expect(orderCandidates(list).map(c => c.name)).toEqual([
      'kojima-0.8',
      'cdjapan-0.8'
    ])
    expect(list.map(c => c.name)).toEqual([
      'cdjapan-0.8', 'kojima-0.8', 'cdjapan-duplicate', 'kojima-duplicate'
    ])
  })

  it('returns an empty array for no candidates', () => {
    expect(orderCandidates([])).toEqual([])
  })
})

describe('aggregateSmartSearchResults empty candidate list', () => {
  it('returns a found result with null fields and no details or rawItems', () => {
    const result = aggregateSmartSearchResults([])

    expect(result).toMatchObject({
      platform: 'smartSearch',
      name: null,
      artist: null,
      priceMin: null,
      priceMax: null,
      coverUrl: null,
      link: null,
      status: 'found'
    })
    expect(result.details).toBeUndefined()
    expect(result.rawItems).toBeUndefined()
    expect(result.error).toBeUndefined()
  })
})
