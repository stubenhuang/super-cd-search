import { describe, it, expect } from 'vitest'
import type { CDDetails, QueryResult } from '../src/shared/types'
import {
  buildInitialForm,
  collectImageCandidates,
  formatArchiveCopyText,
  normalizeStockLocation,
  suggestPrices,
  toManualFields,
  validateArchiveForm
} from '../src/renderer/src/archiveForm'

function result(overrides: Partial<QueryResult> = {}): QueryResult {
  return {
    platform: 'discogs',
    name: null,
    artist: null,
    priceMin: null,
    priceMax: null,
    coverUrl: null,
    link: null,
    status: 'not_found',
    ...overrides
  }
}

function details(overrides: Partial<CDDetails> = {}): CDDetails {
  return { label: null, format: null, country: null, released: null, genre: null, ...overrides }
}

describe('collectImageCandidates', () => {
  it('puts the primary cover first, dedupes and includes raw-item image columns', () => {
    const results = [
      result({
        platform: 'discogs', status: 'found', name: 'Album',
        coverUrl: 'https://img/main.jpg',
        rawItems: [{ cover_image: 'https://img/raw1.jpg' }, { cover_image: 'https://img/main.jpg' }]
      }),
      result({
        platform: 'taobao',
        coverUrl: 'https://img/taobao.jpg',
        rawItems: [{ coverUrl: 'javascript:alert(1)' }, { coverUrl: 'https://img/raw2.jpg' }]
      })
    ]
    expect(collectImageCandidates(results)).toEqual([
      'https://img/main.jpg',
      'https://img/raw1.jpg',
      'https://img/taobao.jpg',
      'https://img/raw2.jpg'
    ])
  })

  it('returns an empty list when nothing usable was scraped', () => {
    expect(collectImageCandidates([result(), result({ platform: 'ebay' })])).toEqual([])
  })
})

describe('suggestPrices', () => {
  it('uses domestic raw CNY prices and USD-normalized minima elsewhere', () => {
    expect(suggestPrices([
      result({ platform: 'xianyu', rawItems: [{ priceCNY: 120 }, { priceCNY: '88.5' }] }),
      result({ platform: 'taobao', rawItems: [{ priceCNY: 200 }] }),
      result({ platform: 'discogs', priceMin: 12, priceMax: 30 }),
      result({ platform: 'ebay', priceMin: 8.5, priceMax: null })
    ])).toEqual({ priceCNY: 88.5, priceUSD: 8.5 })
  })

  it('leaves a field empty when its source has no price', () => {
    expect(suggestPrices([result({ platform: 'discogs' })])).toEqual({ priceCNY: null, priceUSD: null })
  })
})

describe('normalizeStockLocation', () => {
  it('trims every line and drops blank ones', () => {
    expect(normalizeStockLocation('  A-1 \n\n B-2\r\n  ')).toBe('A-1\nB-2')
  })
})

describe('buildInitialForm', () => {
  const results = [
    result({
      platform: 'discogs', status: 'found', name: 'Album', artist: 'Artist',
      coverUrl: 'https://img/main.jpg', priceMin: 15,
      details: details({ label: 'Label' })
    })
  ]

  it('prefers values already stored in Feishu, then fills the gaps from the search', () => {
    const form = buildInitialForm(results, null, {
      exists: true,
      fields: {
        name: 'Stored Album', label: 'Stored Label', priceUSD: 9.9,
        stockLocation: 'A-1\nB-2'
      }
    })
    expect(form.name).toBe('Stored Album')
    expect(form.artist).toBe('Artist')
    expect(form.details.label).toBe('Stored Label')
    expect(form.priceCNY).toBe('')
    expect(form.priceUSD).toBe('9.9')
    expect(form.stockLocation).toBe('A-1\nB-2')
    expect(form.imageUrl).toBe('https://img/main.jpg')
  })

  it('degrades to search-derived values on a failed/absent read', () => {
    const form = buildInitialForm(results, null, { exists: false })
    expect(form.name).toBe('Album')
    expect(form.priceUSD).toBe('15')
    expect(form.stockLocation).toBe('')
    expect(form.imageUrl).toBe('https://img/main.jpg')
  })
})

describe('form validation and payload', () => {
  const base = buildInitialForm([], null, { exists: false })

  it('allows empty and non-negative prices, rejects junk', () => {
    expect(validateArchiveForm(base)).toBe(true)
    expect(validateArchiveForm({ ...base, priceCNY: '0' })).toBe(true)
    expect(validateArchiveForm({ ...base, priceUSD: '12.5' })).toBe(true)
    expect(validateArchiveForm({ ...base, priceCNY: 'abc' })).toBe(false)
    expect(validateArchiveForm({ ...base, priceUSD: '-1' })).toBe(false)
  })

  it('converts inputs into numbers and nulls, and normalizes stock lines', () => {
    const form = {
      ...base,
      name: 'Edited',
      details: { ...base.details, label: '  Label  ' },
      priceCNY: '88.5',
      priceUSD: '',
      stockLocation: ' A-1 \n\n B-2 '
    }
    expect(toManualFields(form)).toEqual({
      name: 'Edited',
      artist: '',
      details: details({ label: 'Label' }),
      coverUrl: null,
      priceCNY: 88.5,
      priceUSD: null,
      stockLocation: 'A-1\nB-2'
    })
  })
})

describe('formatArchiveCopyText', () => {
  it('copies the original detail text without prices or stock', () => {
    const base = buildInitialForm([], null, { exists: false })
    const form = {
      ...base,
      name: 'Album',
      artist: 'Artist',
      details: { ...base.details, label: 'Label' },
      priceCNY: '99',
      stockLocation: 'A-1'
    }
    const text = formatArchiveCopyText('X-1', form, {})
    expect(text).toBe('目录号: X-1\n专辑: Album\n艺术家: Artist\n厂牌: Label')
    expect(text).not.toContain('99')
    expect(text).not.toContain('A-1')
  })
})
