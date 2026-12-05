import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockConvert } = vi.hoisted(() => ({ mockConvert: vi.fn() }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mockConvert }))

import {
  buildWsaEvidence,
  normalizeWsaExtraction,
  selectWsaItems,
  extractionToQueryResult,
  wsaItemsToRawItems,
  WSA_MIN_CONFIDENCE,
  type WsaExtraction,
  type WsaItem
} from '../src/main/wsa/extract'
import type { WsaHit } from '../src/main/wsa/client'
import { PLATFORM_TABLE_FIELDS } from '../src/shared/feishu'
import { DETAIL_KEYS } from '../src/shared/details'

const hit = (overrides: Partial<WsaHit> = {}): WsaHit => ({
  title: 'Album page',
  url: 'https://shop.example.com/item/1',
  passage: 'a passage',
  content: 'long content',
  site: 'Shop',
  date: '2025/01/01',
  score: 0.9,
  coverUrl: 'https://shop.example.com/cover.jpg',
  ...overrides
})

const hits = [
  hit(),
  hit({ url: 'https://other.example.com/item/2', coverUrl: null }),
  hit({ url: 'https://third.example.com/item/3' })
]

const item = (overrides: Record<string, unknown> = {}) => ({
  name: 'Album',
  artist: 'Artist',
  details: { label: 'Label', format: 'CD, Album', country: 'Japan', released: '2025-01-01', genre: 'Jazz' },
  priceMin: 1000,
  priceMax: 3000,
  currency: 'JPY',
  link: hits[0].url,
  coverUrl: 'https://shop.example.com/cover.jpg',
  evidenceIndex: 0,
  confidence: 0.9,
  ...overrides
})

const answer = (items: unknown[] = [item()], extra: Record<string, unknown> = {}) => ({
  found: true,
  items,
  ...extra
})

const normalized = (items: unknown[] = [item()], extra: Record<string, unknown> = {}) =>
  normalizeWsaExtraction(answer(items, extra), hits)

beforeEach(() => {
  vi.clearAllMocks()
  mockConvert.mockImplementation(async (amount: number, currency: string) =>
    currency === 'JPY' ? amount * 0.0067 : amount
  )
})

describe('buildWsaEvidence', () => {
  it('renders numbered evidence blocks whose indices match the hit list', () => {
    const evidence = buildWsaEvidence(hits.slice(0, 2))
    expect(evidence).toContain('[0] title: Album page')
    expect(evidence).toContain('[1] title: Album page')
    expect(evidence).toContain('https://other.example.com/item/2')
    expect(evidence).toContain('long content')
    expect(evidence).not.toContain('Bearer')
  })

  it('keeps global indices stable when rendering only newly added hits', () => {
    const fresh = [hit({ url: 'https://other.example.com/item/2' })]
    const evidence = buildWsaEvidence(fresh, 2000, 10)
    expect(evidence).toContain('[10] title: Album page')
    expect(evidence).not.toContain('[0] title')
  })

  it('clips content without dropping the other fields', () => {
    const evidence = buildWsaEvidence([hit({ content: 'x'.repeat(50) })], 10)
    expect(evidence).toContain('content: xxxxxxxxxx')
    expect(evidence).not.toContain('x'.repeat(11))
    expect(evidence).toContain('passage: a passage')
  })
})

describe('normalizeWsaExtraction', () => {
  it('accepts several high-confidence items', () => {
    const result = normalized([
      item({ confidence: 0.8, evidenceIndex: 1, link: hits[1].url }),
      item({ confidence: 0.95 })
    ])
    expect(result?.found).toBe(true)
    expect(result?.items).toHaveLength(2)
    expect(result?.items.map(entry => entry.confidence)).toEqual([0.95, 0.8])
    expect(result?.items[0].name).toBe('Album')
    expect(result?.items[0].details.label).toBe('Label')
  })

  it('rejects non-object outputs and gives an empty answer for found=false', () => {
    expect(normalizeWsaExtraction(null, hits)).toBeNull()
    expect(normalizeWsaExtraction('not an object', hits)).toBeNull()
    expect(normalizeWsaExtraction([], hits)).toBeNull()
    const none = normalizeWsaExtraction(answer([item()], { found: false }), hits)
    expect(none).toEqual({ found: false, items: [] })
  })

  it('treats found=true without a valid items array as a structural error', () => {
    expect(normalizeWsaExtraction({ found: true }, hits)).toBeNull()
    expect(normalizeWsaExtraction({ found: true, items: {} }, hits)).toBeNull()
    expect(normalizeWsaExtraction({ found: true, items: [item()] }, hits)?.found).toBe(true)
  })

  it('applies the fixed confidence threshold using the raw number', () => {
    expect(normalized([item({ confidence: WSA_MIN_CONFIDENCE })])?.found).toBe(true)
    expect(normalized([item({ confidence: 1 })])?.items[0].confidence).toBe(1)
    const below = normalized([item({ confidence: 0.69 })])
    expect(below).toEqual({ found: false, items: [] })
  })

  it.each([1.2, -0.1, 70, '0.9', NaN, null, undefined])(
    'drops a malformed confidence %s', confidence => {
      expect(normalized([item({ confidence })])).toEqual({ found: false, items: [] })
    }
  )

  it('whitelists fields, clips strings and rejects invalid prices/currencies', () => {
    const result = normalized([item({
      name: 'x'.repeat(500),
      unexpected: 'ignored',
      priceMin: -10,
      priceMax: '3000',
      currency: 'HKD',
      details: { label: 'L', bogus: 'ignored', released: '2025' }
    })])
    const entry = result?.items[0]
    expect(entry?.name).toHaveLength(300)
    expect(entry?.details.label).toBe('L')
    expect(entry?.details.released).toBe('2025')
    expect(Object.keys(entry?.details ?? {})).toEqual([...DETAIL_KEYS])
    expect(entry?.currency).toBeNull()
    expect(entry?.priceMin).toBeNull()
    expect(entry?.priceMax).toBeNull()
  })

  it('keeps positive numeric prices for a supported currency and fixes inverted ranges', () => {
    const supported = normalized([item({ priceMin: 1000, priceMax: 3000, currency: 'jpy' })])?.items[0]
    expect(supported?.currency).toBe('JPY')
    expect(supported?.priceMin).toBe(1000)
    expect(supported?.priceMax).toBe(3000)
    const inverted = normalized([item({ priceMin: 3000, priceMax: 1000 })])?.items[0]
    expect(inverted?.priceMin).toBe(1000)
    expect(inverted?.priceMax).toBe(3000)
    const single = normalized([item({ priceMin: null, priceMax: 1000 })])?.items[0]
    expect(single?.priceMin).toBe(1000)
    expect(single?.priceMax).toBe(1000)
  })

  it.each([99, -1, 1.5, '1', null])('drops an invalid evidenceIndex %s', evidenceIndex => {
    expect(normalized([item({ evidenceIndex })])).toEqual({ found: false, items: [] })
  })

  it('requires link to be verbatim evidence, or null to use the indexed hit', () => {
    expect(normalized([item({ link: 'https://attacker.example/phishing' })])).toEqual({ found: false, items: [] })
    expect(normalized([item({ link: 'http://127.0.0.1/admin' })])).toEqual({ found: false, items: [] })
    expect(normalized([item({ link: '' })])).toEqual({ found: false, items: [] })
    expect(normalized([item({ link: hits[1].url })])).toEqual({ found: false, items: [] })
    expect(normalized([item({ link: null, evidenceIndex: 1 })])?.items[0].link).toBe(hits[1].url)
    expect(normalized([item({ link: undefined, evidenceIndex: 1 })])?.items[0].link).toBe(hits[1].url)
    expect(normalized([item({ evidenceIndex: 1, link: hits[1].url })])?.items[0].link).toBe(hits[1].url)
  })

  it('drops an item whose evidence has no safe URL', () => {
    expect(normalized([item({ evidenceIndex: 1, link: null })], {})).toBeTruthy()
    const noUrl = normalizeWsaExtraction(answer([item({ evidenceIndex: 1, link: null })]), [hit(), hit({ url: null })])
    expect(noUrl).toEqual({ found: false, items: [] })
  })

  it('normalizes and falls back for coverUrl', () => {
    expect(normalized([item({ coverUrl: 'http://cdn.example.com/cover.jpg' })])?.items[0].coverUrl)
      .toBe('https://cdn.example.com/cover.jpg')
    expect(normalized([item({ coverUrl: 'http://127.0.0.1/private.png' })])?.items[0].coverUrl)
      .toBe(hits[0].coverUrl)
    expect(normalized([item({ coverUrl: null, evidenceIndex: 1, link: hits[1].url })])?.items[0].coverUrl)
      .toBeNull()
  })

  it('accepts an evidenceIndex from a later agent search round', () => {
    expect(normalized([item({ evidenceIndex: 2, link: hits[2].url })])?.items[0])
      .toMatchObject({ evidenceIndex: 2, link: hits[2].url })
  })

  it('deduplicates by evidence URL, keeping the higher confidence, and sorts deterministically', () => {
    const result = normalized([
      item({ confidence: 0.75 }),
      item({ confidence: 0.95, name: 'Better' }),
      item({ confidence: 0.9, evidenceIndex: 1, link: hits[1].url }),
      item({ confidence: 0.8, evidenceIndex: 2, link: hits[2].url })
    ])
    expect(result?.items.map(entry => [entry.confidence, entry.name])).toEqual([
      [0.95, 'Better'], [0.9, 'Album'], [0.8, 'Album']
    ])
  })

  it('breaks confidence ties by evidenceIndex', () => {
    const result = normalized([
      item({ confidence: 0.8, evidenceIndex: 2, link: hits[2].url }),
      item({ confidence: 0.8, evidenceIndex: 1, link: hits[1].url })
    ])
    expect(result?.items.map(entry => entry.evidenceIndex)).toEqual([1, 2])
  })
})

describe('selectWsaItems', () => {
  it('returns [] without a found extraction', () => {
    expect(selectWsaItems(hits, null)).toEqual([])
    expect(selectWsaItems(hits, { found: false, items: [] })).toEqual([])
    expect(selectWsaItems(hits, { found: true, items: [] })).toEqual([])
  })

  it('pairs each item with its own evidence in confidence order', () => {
    const extraction = normalized([
      item({ confidence: 0.8, evidenceIndex: 2, link: hits[2].url }),
      item({ confidence: 0.95 })
    ])
    const selected = selectWsaItems(hits, extraction)
    expect(selected.map(row => row.hit)).toEqual([hits[0], hits[2]])
    expect(selected.map(row => row.item.confidence)).toEqual([0.95, 0.8])
  })

  it('skips an item whose evidence has disappeared', () => {
    const extraction: WsaExtraction = {
      found: true,
      items: [normalizeWsaExtraction(answer([item()]), hits)!.items[0]]
    }
    expect(selectWsaItems([hit({ url: 'https://different.example.com' })], extraction)).toEqual([])
  })
})

describe('wsaItemsToRawItems', () => {
  it('produces flat scalar rows whose keys match the platform columns', () => {
    const extraction = normalized([item({ confidence: 0.83 })])
    const rows = wsaItemsToRawItems(selectWsaItems(hits, extraction))
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0])).toEqual([...PLATFORM_TABLE_FIELDS.yuanbao])
    for (const value of Object.values(rows[0])) {
      expect(['string', 'number', 'boolean']).toContain(typeof value)
    }
    expect(rows[0].url).toBe('https://shop.example.com/item/1')
    expect(rows[0].confidence).toBe(0.83)
    expect(rows[0].priceMin).toBe(1000)
    expect(rows[0].priceMax).toBe(3000)
    expect(rows[0].currency).toBe('JPY')
    expect(rows[0]).not.toHaveProperty('content')
    expect(rows[0]).not.toHaveProperty('details')
  })

  it('leaves price columns empty when the agent reports no believable price', () => {
    const extraction = normalized([item({ currency: null, priceMin: null, priceMax: null })])
    const rows = wsaItemsToRawItems(selectWsaItems(hits, extraction))
    expect(rows[0].priceMin).toBeNull()
    expect(rows[0].priceMax).toBeNull()
    expect(rows[0].currency).toBeNull()
  })

  it('uses the item cover so the detail row matches the summary row', () => {
    const extraction = normalized([item({ coverUrl: 'https://cdn.example.com/best.jpg' })])
    expect(wsaItemsToRawItems(selectWsaItems(hits, extraction))[0].coverUrl)
      .toBe('https://cdn.example.com/best.jpg')
  })
})

describe('extractionToQueryResult', () => {
  const asItem = (overrides: Record<string, unknown> = {}): WsaItem =>
    normalizeWsaExtraction(answer([item(overrides)]), hits)!.items[0]

  const extraction = (items: WsaItem[]): WsaExtraction => ({ found: items.length > 0, items })

  it('converts the original-currency price range into USD', async () => {
    const result = await extractionToQueryResult(extraction([asItem()]))
    expect(result).toMatchObject({
      platform: 'yuanbao',
      status: 'found',
      name: 'Album',
      artist: 'Artist',
      priceMin: 6.7,
      priceMax: 20.1
    })
    expect(result.details?.label).toBe('Label')
    expect(mockConvert).toHaveBeenCalledTimes(2)
  })

  it('aggregates prices across several products and different currencies', async () => {
    const first = asItem()
    const second = asItem({
      confidence: 0.8,
      evidenceIndex: 1,
      link: hits[1].url,
      priceMin: 5,
      priceMax: 9,
      currency: 'USD',
      name: 'Second'
    })
    const result = await extractionToQueryResult(extraction([first, second]))
    expect(mockConvert).toHaveBeenCalledTimes(4)
    expect(result.priceMin).toBe(5)
    expect(result.priceMax).toBe(20.1)
    expect(result.name).toBe('Album')
    expect(result.link).toBe(hits[0].url)
  })

  it('keeps a found result with text fields when no price can be converted', async () => {
    const withoutPrice = asItem({ currency: null, priceMin: null, priceMax: null })
    const result = await extractionToQueryResult(extraction([withoutPrice]))
    expect(result.status).toBe('found')
    expect(result.name).toBe('Album')
    expect(result.priceMin).toBeNull()
    expect(result.priceMax).toBeNull()
    expect(mockConvert).not.toHaveBeenCalled()
  })

  it('returns not_found for a missing, negative or empty extraction', async () => {
    await expect(extractionToQueryResult(null)).resolves.toMatchObject({ platform: 'yuanbao', status: 'not_found' })
    await expect(extractionToQueryResult({ found: false, items: [] })).resolves.toMatchObject({ status: 'not_found' })
    await expect(extractionToQueryResult(extraction([]))).resolves.toMatchObject({ status: 'not_found' })
  })
})
