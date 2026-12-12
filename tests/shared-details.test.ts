import { describe, it, expect } from 'vitest'
import {
  aggregateDetails,
  buildCDTitleText,
  countValidDetailFields,
  DETAIL_TEXT_STOCK_NOTE,
  emptyCDDetails,
  formatCDDetailText,
  hasAllDetailFields,
  missingDetailKeys
} from '../src/shared/details'
import type { CDDetails } from '../src/shared/types'
import type { FormatCDDetailTextInput } from '../src/shared/details'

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
      { platform: 'kojima', details: rich }
    ])

    expect(best?.platform).toBe('kojima')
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
      { platform: 'cdjapan', details: first },
      { platform: 'kojima', details: second }
    ])

    expect(aggregation.best?.platform).toBe('cdjapan')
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

describe('buildCDTitleText', () => {
  it('joins artist and album with a space, skipping empty parts', () => {
    expect(buildCDTitleText('Animals', 'Pink Floyd')).toBe('Pink Floyd Animals')
    expect(buildCDTitleText('Animals', null)).toBe('Animals')
    expect(buildCDTitleText(null, 'Pink Floyd')).toBe('Pink Floyd')
    expect(buildCDTitleText('  ', '  ')).toBe('')
  })
})

describe('formatCDDetailText', () => {
  const full = {
    catalogNumber: ' TWSA-1137 ',
    artist: '河合奈保子',
    name: 'Brilliant Naoko Kawai in Concert 2【SACD】',
    condition: '良好',
    stockLocation: 'xy-1',
    details: all({
      label: 'TWSA-1137',
      format: 'SACD Hybrid',
      genre: 'J-Pop',
      country: 'Japan',
      released: '2023年01月25日'
    })
  }

  it('leads with the title and keeps the shared 上架/入库/飞书 grouping', () => {
    expect(formatCDDetailText(full)).toBe([
      '河合奈保子 Brilliant Naoko Kawai in Concert 2【SACD】',
      '',
      '品相: 良好',
      '',
      '目录号: TWSA-1137',
      '厂牌: TWSA-1137',
      '格式: SACD Hybrid',
      '类型: J-Pop',
      '国家: Japan',
      '发行时间: 2023年01月25日',
      '',
      DETAIL_TEXT_STOCK_NOTE,
      '',
      '编号: xy-1'
    ].join('\n'))
  })

  it('inserts the fixed 现货/图片 notice between 发行时间 and 编号 with one blank line each', () => {
    // Full-field contract: the one-blank-line rule around the notice only holds
    // while both neighbouring groups exist.
    const notice = '本店均为现货，因款式多未放细节图，具体图片请私聊获取'
    expect(DETAIL_TEXT_STOCK_NOTE).toBe(notice)
    const text = formatCDDetailText(full)
    expect(text).toContain(
      `发行时间: 2023年01月25日\n\n${notice}\n\n编号: xy-1`
    )
    const lines = text.split('\n')
    const index = lines.indexOf(notice)
    expect(index).toBeGreaterThan(-1)
    expect(lines[index - 2]).toBe('发行时间: 2023年01月25日')
    expect(lines[index - 1]).toBe('')
    expect(lines[index + 1]).toBe('')
    expect(lines[index + 2]).toBe('编号: xy-1')
    expect(lines[index + 3]).toBeUndefined()
    expect(lines.filter(line => line === '')).toHaveLength(4)
    expect(lines.filter(line => line === notice)).toHaveLength(1)
  })

  it('omits rows whose attributes are empty and keeps no stray blank lines', () => {
    const text = formatCDDetailText({
      catalogNumber: 'X-1', name: '  ', artist: null, details: all()
    })
    expect(text).toBe(['目录号: X-1', '', DETAIL_TEXT_STOCK_NOTE].join('\n'))
    expect(text).not.toContain('—')
    expect(text).not.toContain('品相')
    expect(text).not.toContain('编号:')
    expect(text.startsWith('\n')).toBe(false)
    expect(text.endsWith('\n')).toBe(false)
    expect(text).not.toContain('\n\n\n')
  })

  const omittedRows: Array<{ name: string; input: FormatCDDetailTextInput; expected: string; groups: number }> = [
    {
      name: 'keeps only the fixed notice when every group is empty',
      input: {
        catalogNumber: '  ', name: '  ', artist: null, details: all(),
        condition: ' ', stockLocation: ''
      },
      expected: DETAIL_TEXT_STOCK_NOTE,
      groups: 1
    },
    {
      name: 'keeps a lone title before the notice',
      input: { catalogNumber: '  ', artist: 'Pink Floyd' },
      expected: ['Pink Floyd', '', DETAIL_TEXT_STOCK_NOTE].join('\n'),
      groups: 2
    },
    {
      name: 'keeps a lone 品相 before the notice',
      input: { catalogNumber: '', condition: '良好' },
      expected: ['品相: 良好', '', DETAIL_TEXT_STOCK_NOTE].join('\n'),
      groups: 2
    },
    {
      name: 'keeps a lone 编号 after the notice',
      input: { catalogNumber: '', stockLocation: 'A-1' },
      expected: [DETAIL_TEXT_STOCK_NOTE, '', '编号: A-1'].join('\n'),
      groups: 2
    },
    {
      name: 'keeps the row order of surviving attributes',
      input: {
        ...full, condition: null, stockLocation: null,
        details: all({ format: 'CD', country: 'Japan' })
      },
      expected: [
        '河合奈保子 Brilliant Naoko Kawai in Concert 2【SACD】',
        '',
        '目录号: TWSA-1137',
        '格式: CD',
        '国家: Japan',
        '',
        DETAIL_TEXT_STOCK_NOTE
      ].join('\n'),
      groups: 3
    }
  ]

  it.each(omittedRows)('$name', ({ input, expected, groups }) => {
    const text = formatCDDetailText(input)
    expect(text).toBe(expected)
    expect(text).not.toContain('—')
    expect(text).not.toContain('\n\n\n')
    expect(text.startsWith('\n')).toBe(false)
    expect(text.endsWith('\n')).toBe(false)
    expect(text.split('\n\n')).toHaveLength(groups)
    expect(text.split(DETAIL_TEXT_STOCK_NOTE)).toHaveLength(2)
  })

  it('trims surviving values and treats whitespace-only values as empty', () => {
    const text = formatCDDetailText({
      catalogNumber: ' X-1 ', condition: '  良好  ', stockLocation: ' A-1 ',
      details: all({ label: '  EMI  ', format: ' \t ' })
    })
    expect(text).toContain('目录号: X-1')
    expect(text).toContain('品相: 良好')
    expect(text).toContain('厂牌: EMI')
    expect(text).toContain('编号: A-1')
    expect(text).not.toContain('格式:')
    expect(text).not.toContain('—')
  })

  it('returns null with requireContent only when every product attribute is empty', () => {
    expect(formatCDDetailText({
      catalogNumber: 'X-1', name: null, artist: '  ', details: all(), requireContent: true
    })).toBeNull()
    expect(formatCDDetailText({ catalogNumber: '  ', requireContent: true })).toBeNull()
    expect(formatCDDetailText({
      catalogNumber: 'X-1', condition: '良好', requireContent: true
    })).toContain('品相: 良好')
    expect(formatCDDetailText({
      catalogNumber: 'X-1', stockLocation: 'A-1', requireContent: true
    })).toContain('编号: A-1')
    expect(formatCDDetailText({ catalogNumber: 'X-1', requireContent: false }))
      .toBe(['目录号: X-1', '', DETAIL_TEXT_STOCK_NOTE].join('\n'))
  })

  it('supports custom labels while falling back to defaults for omitted keys', () => {
    const text = formatCDDetailText({
      catalogNumber: 'X-1',
      name: 'Album',
      details: all({ label: 'EMI' }),
      labels: { catalogNumber: 'Cat', title: 'Title', released: 'Release' }
    })
    expect(text).toContain('Cat: X-1')
    // The leading title carries no label, so a custom title label is ignored.
    expect(text.startsWith('Album\n')).toBe(true)
    expect(text).not.toContain('Title:')
    expect(text).toContain('厂牌: EMI')
    expect(text).not.toContain('Release:')
  })

  it('applies custom labels only to rows that survive', () => {
    const labels = {
      catalogNumber: 'Cat', condition: 'Cond', stockLocation: 'Code',
      title: 'Title', released: 'Release'
    }
    const text = formatCDDetailText({
      catalogNumber: 'X-1', condition: '良好', stockLocation: 'A-1', labels
    })
    expect(text).toBe([
      'Cond: 良好', '', 'Cat: X-1', '', DETAIL_TEXT_STOCK_NOTE, '', 'Code: A-1'
    ].join('\n'))
    expect(text).not.toContain('Title:')
    expect(text).not.toContain('Release:')
    const withRelease = formatCDDetailText({
      catalogNumber: 'X-1', details: all({ released: '1977' }), labels
    })
    expect(withRelease).toContain('Release: 1977')
    expect(withRelease).not.toContain('发行时间:')
  })
})
