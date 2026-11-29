import { describe, it, expect } from 'vitest'
import {
  aggregateDetails,
  countValidDetailFields,
  emptyCDDetails,
  formatCDDetailText,
  hasAllDetailFields,
  missingDetailKeys
} from '../src/shared/details'
import type { CDDetails } from '../src/shared/types'

const all = (overrides: Partial<CDDetails> = {}): CDDetails => ({
  label: null,
  format: null,
  country: null,
  released: null,
  genre: null,
  ...overrides
})

describe('countValidDetailFields', () => {
  it('counts only non-empty, trimmed values', () => {
    expect(countValidDetailFields(undefined)).toBe(0)
    expect(countValidDetailFields(null)).toBe(0)
    expect(countValidDetailFields(all())).toBe(0)
    expect(countValidDetailFields(all({ label: ' ', format: 'CD', country: 'Japan' }))).toBe(2)
  })

  it('exposes missing keys and completion state', () => {
    expect(missingDetailKeys(all({ label: 'L' }))).toEqual(['format', 'country', 'released', 'genre'])
    expect(hasAllDetailFields(all({ label: 'L' }))).toBe(false)
    expect(hasAllDetailFields(all({ label: 'L', format: 'CD', country: 'JP', released: '2024', genre: 'Jazz' }))).toBe(true)
  })
})

describe('aggregateDetails', () => {
  it('lets the source with more valid fields dominate and fills gaps from poorer sources', () => {
    const rich = all({ label: 'Rich Label', format: 'CD', country: 'Japan', released: '2024-01-01' })
    const poor = all({ label: 'Poor Label', genre: 'Jazz' })

    const { details, best } = aggregateDetails([
      { platform: 'discogs', details: poor },
      { platform: 'tower', details: rich }
    ])

    expect(best?.platform).toBe('tower')
    expect(details).toEqual({
      label: 'Rich Label', // poor source's label must NOT override the richer source
      format: 'CD',
      country: 'Japan', // gap filled by the poorer source
      released: '2024-01-01',
      genre: 'Jazz'
    })
  })

  it('preserves input order as the tie-breaker for equal field counts', () => {
    const first = all({ label: 'First', format: 'CD' })
    const second = all({ country: 'Japan', genre: 'Jazz' })

    const aggregation = aggregateDetails([
      { platform: 'hmv', details: first },
      { platform: 'yahoo', details: second }
    ])

    expect(aggregation.best?.platform).toBe('hmv')
    expect(aggregation.details.label).toBe('First')
  })

  it('trims values and ignores empty sources', () => {
    const aggregation = aggregateDetails([
      { platform: 'discogs', details: undefined },
      { platform: 'ebay', details: all({ format: '  SACD  ' }) }
    ])

    expect(aggregation.details).toEqual(all({ format: 'SACD' }))
    expect(aggregation.best?.platform).toBe('ebay')
  })

  it('returns an empty detail object when every source is empty', () => {
    expect(aggregateDetails([])).toEqual({ details: emptyCDDetails(), best: null })
  })
})

describe('formatCDDetailText', () => {
  it('formats non-empty summary and detail fields in the 入库 dialog copy order', () => {
    const text = formatCDDetailText({
      catalogNumber: ' SICP-6480 ',
      name: ' Animals ',
      artist: ' Pink Floyd ',
      details: all({
        label: 'Sony Music',
        format: 'CD',
        country: 'Japan',
        released: '2022',
        genre: 'Rock'
      })
    })
    expect(text).toBe([
      '目录号: SICP-6480',
      '专辑: Animals',
      '艺术家: Pink Floyd',
      '厂牌: Sony Music',
      '格式: CD',
      '国家: Japan',
      '发行: 2022',
      '类型: Rock'
    ].join('\n'))
  })

  it('skips album when name equals catalogNumber or is whitespace-only', () => {
    expect(formatCDDetailText({
      catalogNumber: 'X-1',
      name: 'X-1',
      artist: 'Artist'
    })).toBe('目录号: X-1\n艺术家: Artist')

    expect(formatCDDetailText({
      catalogNumber: 'X-1',
      name: '   ',
      details: all({ format: 'CD' })
    })).toBe('目录号: X-1\n格式: CD')
  })

  it('returns null when requireContent is true and no content beyond catalogNumber exists', () => {
    expect(formatCDDetailText({
      catalogNumber: 'X-1',
      name: null,
      artist: '  ',
      details: all(),
      requireContent: true
    })).toBeNull()

    expect(formatCDDetailText({
      catalogNumber: 'X-1',
      name: 'X-1',
      requireContent: true
    })).toBeNull()

    expect(formatCDDetailText({
      catalogNumber: 'X-1',
      requireContent: false
    })).toBe('目录号: X-1')
  })

  it('supports custom labels while falling back to defaults for omitted keys', () => {
    expect(formatCDDetailText({
      catalogNumber: 'X-1',
      name: 'Album',
      details: all({ label: 'EMI' }),
      labels: { catalogNumber: 'Cat', album: 'Title' }
    })).toBe('Cat: X-1\nTitle: Album\n厂牌: EMI')
  })
})
