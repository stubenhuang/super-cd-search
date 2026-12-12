import { describe, it, expect } from 'vitest'
import type { CDDetails, QueryResult } from '../src/shared/types'
import {
  buildInitialForm,
  collectImageCandidates,
  formatArchiveCopyText,
  isValidQuantityInput,
  normalizeStockLocation,
  suggestPrices,
  toManualFields,
  validateArchiveForm
} from '../src/renderer/src/archiveForm'
import { DETAIL_TEXT_STOCK_NOTE } from '../src/shared/details'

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

  it('collects the 智能搜索 coverUrl raw-item column and rejects relative URLs', () => {
    const results = [result({
      platform: 'smartSearch', status: 'found', name: 'Smart Album',
      coverUrl: 'https://img/smart.jpg',
      rawItems: [
        { coverUrl: 'https://img/smart.jpg' },
        { coverUrl: 'https://img/extra.jpg' },
        { coverUrl: '/relative.jpg' }
      ]
    })]
    expect(collectImageCandidates(results)).toEqual([
      'https://img/smart.jpg',
      'https://img/extra.jpg'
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
      result({ platform: 'smartSearch', priceMin: 9, priceMax: 18 }),
      result({ platform: 'ebay', priceMin: 8.5, priceMax: null })
    ])).toEqual({ priceCNY: 88.5, priceUSD: 8.5 })
  })

  it('treats 智能搜索 as an international (USD-normalized) source', () => {
    expect(suggestPrices([result({ platform: 'smartSearch', priceMin: 25, priceMax: 40 })])).toEqual({
      priceCNY: null, priceUSD: 25
    })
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
      name: 'Stored Album', label: 'Stored Label', priceUSD: 9.9, quantity: 3,
      stockLocation: 'A-1\nB-2', condition: '九成新'
    }
  }

  it('prefers stored Feishu values and flattens a legacy multi-line location', () => {
    const form = buildInitialForm(results, snapshot)
    expect(form.name).toBe('Stored Album')
    expect(form.artist).toBe('Artist')
    expect(form.details.label).toBe('Stored Label')
    expect(form.priceCNY).toBe('')
    expect(form.priceUSD).toBe('9.9')
    expect(form.quantity).toBe('3')
    expect(form.condition).toBe('九成新')
    expect(form.stockLocation).toBe('A-1 B-2')
    expect(form.stockLocationDirty).toBe(false)
    expect(form.imageUrl).toBe('https://img/main.jpg')
    expect(form.localImage).toBeNull()
  })

  it('ignores stored 数量 outside the positive-integer domain', () => {
    for (const quantity of [0, -1, 1.5, null]) {
      expect(buildInitialForm(results, {
        exists: true,
        fields: { ...snapshot.fields, quantity }
      }).quantity).toBe('')
    }
    expect(buildInitialForm(results, { exists: false }).quantity).toBe('')
  })

  it('lets the search default override the stored location and marks it dirty', () => {
    const form = buildInitialForm(results, snapshot, '  B-9  ')
    expect(form.stockLocation).toBe('B-9')
    expect(form.stockLocationDirty).toBe(true)
  })

  it('keeps an untouched stored location clean when no default was entered', () => {
    const form = buildInitialForm(results, snapshot, '   ')
    expect(form.stockLocation).toBe('A-1 B-2')
    expect(form.stockLocationDirty).toBe(false)
  })

  it('degrades to search-derived values on a failed/absent read', () => {
    const form = buildInitialForm(results, { exists: false })
    expect(form.name).toBe('Album')
    expect(form.priceUSD).toBe('15')
    expect(form.condition).toBe('')
    expect(form.stockLocation).toBe('')
    expect(form.stockLocationDirty).toBe(false)
    expect(form.imageUrl).toBe('https://img/main.jpg')
  })
})

describe('form validation and payload', () => {
  const base = buildInitialForm([], { exists: false })

  it('allows empty and non-negative prices, rejects junk', () => {
    expect(validateArchiveForm(base)).toBe(true)
    expect(validateArchiveForm({ ...base, priceCNY: '0' })).toBe(true)
    expect(validateArchiveForm({ ...base, priceUSD: '12.5' })).toBe(true)
    expect(validateArchiveForm({ ...base, priceCNY: 'abc' })).toBe(false)
    expect(validateArchiveForm({ ...base, priceUSD: '-1' })).toBe(false)
  })

  it('only allows an empty 数量 or a positive integer', () => {
    for (const text of ['', '  ', '1', '12']) expect(isValidQuantityInput(text)).toBe(true)
    for (const text of ['0', '1.5', '-1', 'abc', 'Infinity', '9007199254740993']) {
      expect(isValidQuantityInput(text)).toBe(false)
    }
    expect(validateArchiveForm({ ...base, quantity: '2' })).toBe(true)
    expect(validateArchiveForm({ ...base, quantity: '1.5' })).toBe(false)
    expect(validateArchiveForm({ ...base, quantity: '0' })).toBe(false)
  })

  it('writes 数量 as a number and omits the key when left empty', () => {
    expect(toManualFields({ ...base, quantity: ' 7 ' }).quantity).toBe(7)
    expect(toManualFields(base)).not.toHaveProperty('quantity')
    expect(toManualFields({ ...base, quantity: '  ' })).not.toHaveProperty('quantity')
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
  it('uses the same format as 上架页复制详情 / 飞书 detail 列', () => {
    const base = buildInitialForm([], { exists: false })
    const form = {
      ...base,
      name: 'Album',
      artist: 'Artist',
      details: { ...base.details, label: 'Label' },
      condition: '九成新',
      priceCNY: '99',
      quantity: '5',
      stockLocation: 'A-1'
    }
    const text = formatArchiveCopyText('X-1', form)
    expect(text).toBe([
      'Artist Album',
      '',
      '品相: 九成新',
      '',
      '目录号: X-1',
      '厂牌: Label',
      '',
      DETAIL_TEXT_STOCK_NOTE,
      '',
      '编号: A-1'
    ].join('\n'))
    expect(text).not.toContain('99')
    expect(text).not.toContain('5')
    expect(text).not.toContain('数量')
    expect(text).toContain('A-1')
  })

  it('omits empty 品相 / 库存位置 rows and supports custom labels', () => {
    const base = buildInitialForm([], { exists: false })
    const text = formatArchiveCopyText('X-1', {
      ...base,
      condition: '  ',
      stockLocation: ''
    }, { catalogNumber: 'Cat' })
    expect(text).toBe(['Cat: X-1', '', DETAIL_TEXT_STOCK_NOTE].join('\n'))
    expect(text).not.toContain('品相')
    expect(text).not.toContain('编号:')
    expect(text).not.toContain('—')
  })

  it('keeps only the fixed notice for an entirely empty form', () => {
    expect(formatArchiveCopyText('', buildInitialForm([], { exists: false })))
      .toBe(DETAIL_TEXT_STOCK_NOTE)
  })
})
