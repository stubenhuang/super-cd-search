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
  it('flattens newlines and repeated whitespace into a single line', () => {
    expect(normalizeStockLocation('  A-1 \n\n B-2\r\n  ')).toBe('A-1 B-2')
    expect(normalizeStockLocation('  A-1  ')).toBe('A-1')
    expect(normalizeStockLocation('\n \n')).toBe('')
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
  const snapshot = {
    exists: true,
    fields: {
      name: 'Stored Album', label: 'Stored Label', priceUSD: 9.9,
      stockLocation: 'A-1\nB-2', condition: '九成新'
    }
  }

  it('prefers stored Feishu values and flattens a legacy multi-line location', () => {
    const form = buildInitialForm(results, null, snapshot)
    expect(form.name).toBe('Stored Album')
    expect(form.artist).toBe('Artist')
    expect(form.details.label).toBe('Stored Label')
    expect(form.priceCNY).toBe('')
    expect(form.priceUSD).toBe('9.9')
    expect(form.condition).toBe('九成新')
    expect(form.stockLocation).toBe('A-1 B-2')
    expect(form.stockLocationDirty).toBe(false)
    expect(form.imageUrl).toBe('https://img/main.jpg')
    expect(form.localImage).toBeNull()
  })

  it('lets the search default override the stored location and marks it dirty', () => {
    const form = buildInitialForm(results, null, snapshot, '  B-9  ')
    expect(form.stockLocation).toBe('B-9')
    expect(form.stockLocationDirty).toBe(true)
  })

  it('keeps an untouched stored location clean when no default was entered', () => {
    const form = buildInitialForm(results, null, snapshot, '   ')
    expect(form.stockLocation).toBe('A-1 B-2')
    expect(form.stockLocationDirty).toBe(false)
  })

  it('degrades to search-derived values on a failed/absent read', () => {
    const form = buildInitialForm(results, null, { exists: false })
    expect(form.name).toBe('Album')
    expect(form.priceUSD).toBe('15')
    expect(form.condition).toBe('')
    expect(form.stockLocation).toBe('')
    expect(form.stockLocationDirty).toBe(false)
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

  it('does not write an untouched stock location', () => {
    const manual = toManualFields({ ...base, stockLocation: 'A-1' })
    expect(manual).not.toHaveProperty('stockLocation')
  })

  it('writes prices, a single-line location, 品相 and local image bytes', () => {
    const manual = toManualFields({
      ...base,
      name: 'Edited',
      details: { ...base.details, label: '  Label  ' },
      condition: '  全新  ',
      priceCNY: '88.5',
      priceUSD: '',
      stockLocation: ' A-1 \n\n B-2 ',
      stockLocationDirty: true,
      imageUrl: 'https://img/main.jpg',
      localImage: {
        fileName: 'cover.png',
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,aGVsbG8='
      }
    })
    expect(manual.name).toBe('Edited')
    expect(manual.details.label).toBe('Label')
    expect(manual.condition).toBe('全新')
    expect(manual.priceCNY).toBe(88.5)
    expect(manual.priceUSD).toBeNull()
    expect(manual.stockLocation).toBe('A-1 B-2')
    expect(manual.coverUrl).toBeNull()
    expect(manual.localImage).toEqual({
      fileName: 'cover.png', mimeType: 'image/png', base64: 'aGVsbG8='
    })
  })

  it('omits 品相 and local image when they were not provided', () => {
    const manual = toManualFields(base)
    expect(manual).not.toHaveProperty('condition')
    expect(manual).not.toHaveProperty('localImage')
    expect(manual.coverUrl).toBeNull()
  })
})

describe('formatArchiveCopyText', () => {
  it('copies the detail text without prices or stock and appends 品相 at the end', () => {
    const base = buildInitialForm([], null, { exists: false })
    const form = {
      ...base,
      name: 'Album',
      artist: 'Artist',
      details: { ...base.details, label: 'Label' },
      condition: '九成新',
      priceCNY: '99',
      stockLocation: 'A-1'
    }
    const text = formatArchiveCopyText('X-1', form, { condition: '品相' })
    expect(text).toBe('目录号: X-1\n专辑: Album\n艺术家: Artist\n厂牌: Label\n品相: 九成新')
    expect(text).not.toContain('99')
    expect(text).not.toContain('A-1')
  })

  it('leaves the text unchanged when 品相 is empty', () => {
    const base = buildInitialForm([], null, { exists: false })
    expect(formatArchiveCopyText('X-1', { ...base, condition: '  ' }, {}))
      .toBe('目录号: X-1')
  })
})
