import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockConvert } = vi.hoisted(() => ({ mockConvert: vi.fn() }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mockConvert }))

import {
  buildWsaEvidence,
  normalizeWsaExtraction,
  pickBestWsaHit,
  extractionToQueryResult,
  wsaHitsToRawItems,
  type WsaExtraction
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

const answer = (extra: Record<string, unknown> = {}) => ({
  found: true,
  name: 'Album',
  artist: 'Artist',
  details: { label: 'Label', format: 'CD, Album', country: 'Japan', released: '2025-01-01', genre: 'Jazz' },
  priceMin: 1000,
  priceMax: 3000,
  currency: 'JPY',
  link: 'https://shop.example.com/item/1',
  coverUrl: 'https://shop.example.com/cover.jpg',
  evidenceIndex: 0,
  ...extra
})

beforeEach(() => {
  vi.clearAllMocks()
  mockConvert.mockImplementation(async (amount: number, currency: string) =>
    currency === 'JPY' ? amount * 0.0067 : amount
  )
})

describe('buildWsaEvidence', () => {
  it('renders numbered evidence blocks whose indices match the hit list', () => {
    const evidence = buildWsaEvidence([hit(), hit({ url: 'https://other.example.com/item/2' })])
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
  const hits = [hit(), hit({ url: 'https://other.example.com/item/2', coverUrl: null })]

  it('accepts the structured agent output', () => {
    const result = normalizeWsaExtraction(answer(), hits)
    expect(result?.found).toBe(true)
    expect(result?.name).toBe('Album')
    expect(result?.details.label).toBe('Label')
  })

  it('rejects non-object outputs and gives an empty answer for found=false', () => {
    expect(normalizeWsaExtraction(null, hits)).toBeNull()
    expect(normalizeWsaExtraction('not an object', hits)).toBeNull()
    expect(normalizeWsaExtraction([], hits)).toBeNull()
    const none = normalizeWsaExtraction(answer({ found: false, name: 'Album' }), hits)
    expect(none).toMatchObject({ found: false, name: null, currency: null, priceMin: null })
  })

  it('whitelists fields, clips strings and rejects invalid prices/currencies', () => {
    const result = normalizeWsaExtraction(answer({
      name: 'x'.repeat(500),
      unexpected: 'ignored',
      priceMin: -10,
      priceMax: '3000',
      currency: 'HKD',
      details: { label: 'L', bogus: 'ignored', released: '2025' }
    }), hits)
    expect(result?.name).toHaveLength(300)
    expect(result?.details.label).toBe('L')
    expect(result?.details.released).toBe('2025')
    expect(Object.keys(result?.details ?? {})).toEqual([...DETAIL_KEYS])
    expect(result?.currency).toBeNull()
    expect(result?.priceMin).toBeNull()
    expect(result?.priceMax).toBeNull()
  })

  it('keeps only positive numeric prices for a supported currency', () => {
    const result = normalizeWsaExtraction(answer({ priceMin: 1000, priceMax: 3000, currency: 'jpy' }), hits)
    expect(result?.currency).toBe('JPY')
    expect(result?.priceMin).toBe(1000)
    expect(result?.priceMax).toBe(3000)
  })

  it('constrains link and coverUrl to safe evidence URLs', () => {
    const result = normalizeWsaExtraction(answer({
      link: 'https://attacker.example/phishing',
      coverUrl: 'http://127.0.0.1/private.png',
      evidenceIndex: 99
    }), hits)
    expect(result?.evidenceIndex).toBeNull()
    expect(result?.link).toBe(hits[0].url)
    expect(result?.coverUrl).toBe(hits[0].coverUrl)

    const upgraded = normalizeWsaExtraction(answer({ coverUrl: 'http://cdn.example.com/cover.jpg' }), hits)
    expect(upgraded?.coverUrl).toBe('https://cdn.example.com/cover.jpg')
  })

  it('falls back to the evidence page named by evidenceIndex', () => {
    const result = normalizeWsaExtraction(answer({ link: null, evidenceIndex: 1 }), hits)
    expect(result?.link).toBe('https://other.example.com/item/2')
  })

  it('accepts an evidenceIndex from a later agent search round', () => {
    const accumulated = [...hits, hit({ url: 'https://third.example.com/item/3' })]
    expect(normalizeWsaExtraction(answer({ evidenceIndex: 2, link: 'https://third.example.com/item/3' }), accumulated))
      .toMatchObject({ evidenceIndex: 2, link: 'https://third.example.com/item/3' })
  })
})

describe('pickBestWsaHit', () => {
  const hits = [hit(), hit({ url: 'https://other.example.com/item/2' }), hit({ url: 'https://third.example.com/item/3' })]

  it('returns exactly the evidence chosen by the agent', () => {
    expect(pickBestWsaHit(hits, normalizeWsaExtraction(answer({ evidenceIndex: 2, link: hits[2].url }), hits))).toBe(hits[2])
  })

  it('falls back to the final link and then the first hit', () => {
    expect(pickBestWsaHit(hits, normalizeWsaExtraction(answer({ evidenceIndex: 99 }), hits))).toBe(hits[0])
    expect(pickBestWsaHit(hits, normalizeWsaExtraction(answer({ evidenceIndex: null, link: hits[1].url }), hits))).toBe(hits[1])
    expect(pickBestWsaHit(hits, null)).toBe(hits[0])
  })

  it('returns null without evidence', () => {
    expect(pickBestWsaHit([], normalizeWsaExtraction(answer(), []))).toBeNull()
  })
})

describe('wsaHitsToRawItems', () => {
  it('produces flat scalar rows whose keys match the platform columns', () => {
    const rows = wsaHitsToRawItems([hit()])
    expect(Object.keys(rows[0])).toEqual([...PLATFORM_TABLE_FIELDS.yuanbao])
    for (const value of Object.values(rows[0])) {
      expect(['string', 'number', 'boolean']).toContain(typeof value)
    }
    expect(rows[0].url).toBe('https://shop.example.com/item/1')
    expect(rows[0]).not.toHaveProperty('content')
  })
})

describe('extractionToQueryResult', () => {
  const extraction: WsaExtraction = {
    found: true,
    name: 'Album',
    artist: 'Artist',
    details: { label: 'L', format: null, country: null, released: null, genre: null },
    priceMin: 1000,
    priceMax: 3000,
    currency: 'JPY',
    link: 'https://shop.example.com/item/1',
    coverUrl: 'https://shop.example.com/cover.jpg',
    evidenceIndex: 0
  }

  it('converts the original-currency price range into USD', async () => {
    const result = await extractionToQueryResult(extraction)
    expect(result).toMatchObject({
      platform: 'yuanbao',
      status: 'found',
      name: 'Album',
      artist: 'Artist',
      priceMin: 6.7,
      priceMax: 20.1
    })
    expect(result.details?.label).toBe('L')
    expect(mockConvert).toHaveBeenCalledTimes(2)
  })

  it('keeps a found result with text fields when no price can be converted', async () => {
    const result = await extractionToQueryResult({ ...extraction, currency: null, priceMin: null, priceMax: null })
    expect(result.status).toBe('found')
    expect(result.name).toBe('Album')
    expect(result.priceMin).toBeNull()
    expect(result.priceMax).toBeNull()
    expect(mockConvert).not.toHaveBeenCalled()
  })

  it('returns not_found for a missing or negative extraction', async () => {
    await expect(extractionToQueryResult(null)).resolves.toMatchObject({ platform: 'yuanbao', status: 'not_found' })
    await expect(extractionToQueryResult({ ...extraction, found: false })).resolves.toMatchObject({ status: 'not_found' })
  })
})
