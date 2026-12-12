import { describe, it, expect } from 'vitest'
import type { CDDetails, QueryResult } from '../src/shared/types'
import { buildFeishuFields, buildPriceAll, toRecordSnapshot } from '../src/main/feishu/record'
import { FEISHU_FIELDS } from '../src/shared/feishu'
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

/** Expected shared detail text: only rows with values, one blank line between groups, fixed notice. */
function detailText(options: {
  catalog: string
  title?: string
  condition?: string
  stockLocation?: string
  label?: string
  format?: string
  genre?: string
  country?: string
  released?: string
}): string {
  const attributes = [
    ['目录号', options.catalog], ['厂牌', options.label], ['格式', options.format],
    ['类型', options.genre], ['国家', options.country], ['发行时间', options.released]
  ] as const
  const groups: string[][] = [
    options.title ? [options.title] : [],
    options.condition ? [`品相: ${options.condition}`] : [],
    attributes.flatMap(([name, value]) => (value ? [`${name}: ${value}`] : [])),
    [DETAIL_TEXT_STOCK_NOTE],
    options.stockLocation ? [`编号: ${options.stockLocation}`] : []
  ]
  return groups.filter(group => group.length > 0).map(group => group.join('\n')).join('\n\n')
}

describe('buildPriceAll', () => {
  it('records every platform in the batch, with nulls for missing prices', () => {
    const json = buildPriceAll([
      result({ platform: 'discogs', priceMin: 12.5, priceMax: 30 }),
      result({ platform: 'ebay', status: 'error', error: 'timeout' }),
      result({ platform: 'smartSearch', priceMin: 8, priceMax: null })
    ])
    expect(JSON.parse(json)).toEqual({
      discogs: { priceMin: 12.5, priceMax: 30 },
      ebay: { priceMin: null, priceMax: null },
      smartSearch: { priceMin: 8, priceMax: null }
    })
  })

  it('drops non-finite numbers and returns an empty object for no results', () => {
    expect(JSON.parse(buildPriceAll([
      result({ priceMin: Number.NaN, priceMax: Number.POSITIVE_INFINITY })
    ]))).toEqual({ discogs: { priceMin: null, priceMax: null } })
    expect(buildPriceAll([])).toBe('{}')
  })
})

describe('buildFeishuFields', () => {
  const found = result({
    platform: 'discogs',
    name: 'Animals',
    artist: 'Pink Floyd',
    coverUrl: 'https://img.example/a.jpg',
    status: 'found',
    priceMin: 10,
    priceMax: 20
  })

  it('writes the primary result fields and always writes 编号 + priceAll', () => {
    const fields = buildFeishuFields({ catalogNumber: 'SICP-6480', results: [found] })
    expect(fields['编号']).toBe('SICP-6480')
    expect(fields.name).toBe('Animals')
    expect(fields.artist).toBe('Pink Floyd')
    expect(fields.coverUrl).toBe('https://img.example/a.jpg')
    expect(fields.status).toBe('found')
    expect(fields.detail).toBe(detailText({ catalog: 'SICP-6480', title: 'Pink Floyd Animals' }))
    expect(JSON.parse(fields.priceAll)).toEqual({ discogs: { priceMin: 10, priceMax: 20 } })
  })

  it('stamps 最后更新时间 as a finite ms epoch on every 入库 row', () => {
    const before = Date.now()
    const fields = buildFeishuFields({ catalogNumber: 'X-1', results: [found] })
    const after = Date.now()
    const stamped = Number(fields['最后更新时间'])
    expect(Number.isFinite(stamped)).toBe(true)
    expect(stamped).toBeGreaterThanOrEqual(before)
    expect(stamped).toBeLessThanOrEqual(after)
    expect(FEISHU_FIELDS).toContain('最后更新时间')
  })

  it('omits null / empty fields instead of clearing an existing value', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-1',
      results: [result({ status: 'not_found', name: '   ' })]
    })
    expect(fields['编号']).toBe('X-1')
    expect(fields.priceAll).toBeDefined()
    expect(fields).not.toHaveProperty('name')
    expect(fields).not.toHaveProperty('error')
    expect(fields).not.toHaveProperty('label')
    expect(fields).not.toHaveProperty('detail')
    expect(fields.status).toBe('not_found')
  })

  it('takes status and error from the primary result', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-2',
      results: [
        result({ platform: 'ebay', status: 'error', error: 'rate limited' }),
        result({ platform: 'smartSearch', status: 'error', error: 'blocked' })
      ]
    })
    expect(fields.status).toBe('error')
    expect(fields.error).toBe('rate limited')
  })

  it('aggregates scraped details across channels (richest source wins, missing fields filled)', () => {
    const results = [
      result({ platform: 'discogs', status: 'found', name: 'A', details: details({ label: 'EMI', released: '1977', genre: 'Prog' }) }),
      result({ platform: 'smartSearch', details: details({ label: 'Wrong', format: 'CD', country: 'US' }) })
    ]
    const fields = buildFeishuFields({
      catalogNumber: 'X-3',
      results
    })
    // Equal scores keep input order: the richer scraped source wins on the
    // fields it defines, the 智能搜索 channel only fills what is still empty.
    expect(fields.label).toBe('EMI')
    expect(fields.released).toBe('1977')
    expect(fields.genre).toBe('Prog')
    expect(fields.format).toBe('CD')
    expect(fields.country).toBe('US')
    expect(fields.detail).toBe(detailText({
      catalog: 'X-3', title: 'A', label: 'EMI', format: 'CD',
      genre: 'Prog', country: 'US', released: '1977'
    }))
  })

  it('uses the only channel carrying detail fields', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-4',
      results: [result({ platform: 'smartSearch', details: details({ genre: 'Jazz' }) })]
    })
    expect(fields.genre).toBe('Jazz')
    expect(fields.detail).toBe(detailText({ catalog: 'X-4', genre: 'Jazz' }))
    // Literal anchor so the integration expectation does not only mirror the helper.
    expect(fields.detail).toBe(['目录号: X-4', '类型: Jazz', '', DETAIL_TEXT_STOCK_NOTE].join('\n'))
    expect(fields.detail).not.toContain('—')
    expect(fields).not.toHaveProperty('label')
  })

  it('omits detail only when no title / details / 品相 / 库存位置 exist', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-4B',
      results: [result({ status: 'found', name: 'X-4B' })]
    })
    expect(fields.name).toBe('X-4B')
    // The album name is used verbatim now, even when it equals 目录号.
    expect(fields.detail).toBe(detailText({ catalog: 'X-4B', title: 'X-4B' }))

    const empty = buildFeishuFields({
      catalogNumber: 'X-4C',
      results: [result({ status: 'not_found' })]
    })
    expect(empty).not.toHaveProperty('detail')
  })

  it('never emits a column outside the configured fields', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-5',
      results: [result({ status: 'error', error: 'oops', details: details({ label: 'L', format: 'CD' }) })],
    })
    expect(Object.keys(fields).every(key => (FEISHU_FIELDS as readonly string[]).includes(key))).toBe(true)
    expect(FEISHU_FIELDS).toContain('数量')
  })

  it('writes the full result array to resultsJson (link, status, rawItems)', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-6',
      results: [result({
        platform: 'ebay', status: 'found', link: 'https://ebay/1',
        rawItems: [{ title: 'A', priceValue: 12 }]
      })]
    })
    const parsed = JSON.parse(fields.resultsJson) as QueryResult[]
    expect(parsed[0]).toMatchObject({
      platform: 'ebay', link: 'https://ebay/1', status: 'found',
      rawItems: [{ title: 'A', priceValue: 12 }]
    })
  })

  it('derives every column from the merged archive so the row stays self-consistent', () => {
    const archived = result({
      platform: 'smartSearch', status: 'found', name: 'Archived 智能搜索',
      priceMin: 30, priceMax: 40, details: details({ label: 'Toshiba' })
    })
    const fields = buildFeishuFields({
      catalogNumber: 'X-7',
      results: [result({
        platform: 'discogs', status: 'found', name: 'Fresh Discogs',
        priceMin: 10, priceMax: 20
      })]
    }, [archived])

    const parsed = JSON.parse(fields.resultsJson) as QueryResult[]
    expect(parsed.map(r => r.platform)).toEqual(['discogs', 'smartSearch'])
    // priceAll must cover the same channel set as resultsJson, not just the
    // latest batch — otherwise narrowing the search sources desynchronises them.
    expect(JSON.parse(fields.priceAll)).toEqual({
      discogs: { priceMin: 10, priceMax: 20 },
      smartSearch: { priceMin: 30, priceMax: 40 }
    })
    // Details are aggregated across every channel too, not only the fresh batch.
    expect(fields.label).toBe('Toshiba')
    // The primary result comes from the merged set in canonical platform order.
    expect(fields.name).toBe('Fresh Discogs')
    expect(fields.status).toBe('found')
    expect(fields.detail).toBe(detailText({ catalog: 'X-7', title: 'Fresh Discogs', label: 'Toshiba' }))
  })

  it('does not downgrade an archived found channel with a not_found result, in any column', () => {
    const archived = result({ platform: 'discogs', status: 'found', name: 'Old', priceMin: 5, priceMax: 9 })
    const fields = buildFeishuFields({
      catalogNumber: 'X-8',
      results: [result({ platform: 'discogs', status: 'not_found' })]
    }, [archived])
    expect((JSON.parse(fields.resultsJson) as QueryResult[])[0].status).toBe('found')
    // The human columns must agree with the (not downgraded) archive.
    expect(fields.name).toBe('Old')
    expect(fields.status).toBe('found')
    expect(JSON.parse(fields.priceAll)).toEqual({ discogs: { priceMin: 5, priceMax: 9 } })
  })

  it('keeps a disabled / absent channel out of every column when the archive is empty', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-9',
      results: [result({ platform: 'discogs', status: 'found', name: 'Only Discogs', priceMin: 10 })]
    })
    expect(JSON.parse(fields.priceAll)).toEqual({ discogs: { priceMin: 10, priceMax: null } })
    expect((JSON.parse(fields.resultsJson) as QueryResult[]).map(r => r.platform)).toEqual(['discogs'])
  })
})

describe('manual 入库 fields', () => {
  const manual = {
    name: 'Edited Album',
    artist: 'Edited Artist',
    details: details({ label: 'Edited Label' }),
    coverUrl: 'https://img.example/chosen.jpg',
    priceCNY: 88.5,
    priceUSD: 12.25,
    quantity: 3,
    stockLocation: 'A-1',
    condition: '九成新'
  }

  it('overrides editable columns and writes price / 数量 cells as numbers', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-10',
      results: [result({
        platform: 'discogs', status: 'found', name: 'Original', artist: 'Orig',
        coverUrl: 'https://img.example/orig.jpg', details: details({ label: 'Original Label' })
      })],
      manual
    })
    expect(fields.name).toBe('Edited Album')
    expect(fields.artist).toBe('Edited Artist')
    expect(fields.coverUrl).toBe('https://img.example/chosen.jpg')
    expect(fields.label).toBe('Edited Label')
    expect(fields.priceCNY).toBe(88.5)
    expect(fields.priceUSD).toBe(12.25)
    expect(fields['数量']).toBe(3)
    expect(fields['库存位置']).toBe('A-1')
    expect(fields['品相']).toBe('九成新')
    expect(fields.detail).toContain('Edited Album')
    // The archive columns are still derived from the search result.
    expect(fields.resultsJson).toContain('Original')
  })

  it('omits empty editable values instead of clearing existing Feishu cells', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-11',
      results: [result({ platform: 'discogs', status: 'found', name: 'Original' })],
      manual: { ...manual, name: '', artist: '', coverUrl: null, priceCNY: null, priceUSD: null, quantity: null, stockLocation: '' }
    })
    expect(fields).not.toHaveProperty('name')
    expect(fields).not.toHaveProperty('coverUrl')
    expect(fields).not.toHaveProperty('priceCNY')
    expect(fields).not.toHaveProperty('数量')
    expect(fields).not.toHaveProperty('库存位置')
    expect(fields.resultsJson).toContain('Original')
  })

  it('writes no manual-only columns when the dialog payload is absent', () => {
    const fields = buildFeishuFields({ catalogNumber: 'X-12', results: [result()] })
    expect(fields).not.toHaveProperty('priceCNY')
    expect(fields).not.toHaveProperty('priceUSD')
    expect(fields).not.toHaveProperty('数量')
    expect(fields).not.toHaveProperty('库存位置')
  })

  it('ignores out-of-domain 数量 values arriving over IPC', () => {
    for (const quantity of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      const fields = buildFeishuFields({
        catalogNumber: 'X-14', results: [result()], manual: { ...manual, quantity }
      })
      expect(fields).not.toHaveProperty('数量')
    }
  })

  it('does not overwrite stored 库存位置 / 品相 when the dialog left them untouched', () => {
    const fields = buildFeishuFields({
      catalogNumber: 'X-13',
      results: [result({ platform: 'discogs', status: 'found', name: 'Original' })],
      manual: {
        name: 'Edited Album',
        artist: 'Edited Artist',
        details: details({ label: 'Edited Label' }),
        coverUrl: null,
        priceCNY: null,
        priceUSD: null,
        condition: ''
      }
    })
    expect(fields).not.toHaveProperty('库存位置')
    expect(fields).not.toHaveProperty('品相')
    expect(fields).not.toHaveProperty('数量')
    expect(FEISHU_FIELDS).toContain('品相')
  })
})

describe('stored 品相 / 库存位置 fallback for the detail column', () => {
  const baseManual = {
    name: 'Edited Album',
    artist: 'Edited Artist',
    details: details({ label: 'Edited Label' }),
    coverUrl: null,
    priceCNY: null,
    priceUSD: null
  }

  it('reads stored values into detail when the dialog left them untouched', () => {
    const fields = buildFeishuFields(
      { catalogNumber: 'X-20', results: [result()], manual: { ...baseManual, condition: '' } },
      [],
      { condition: '九成新', stockLocation: 'B-2' }
    )
    expect(fields.detail).toBe(detailText({
      catalog: 'X-20', title: 'Edited Artist Edited Album', label: 'Edited Label',
      condition: '九成新', stockLocation: 'B-2'
    }))
    // Only the detail text is rebuilt; the stored columns are not overwritten.
    expect(fields).not.toHaveProperty('品相')
    expect(fields).not.toHaveProperty('库存位置')
  })

  it('prefers dialog values over stored ones', () => {
    const fields = buildFeishuFields(
      {
        catalogNumber: 'X-21',
        results: [result()],
        manual: { ...baseManual, condition: '全新', stockLocation: 'C-3' }
      },
      [],
      { condition: '九成新', stockLocation: 'B-2' }
    )
    expect(fields.detail).toContain('品相: 全新')
    expect(fields.detail).toContain('编号: C-3')
    expect(fields.detail).not.toContain('九成新')
  })
})

describe('toRecordSnapshot', () => {
  it('flattens text segments, keeps numbers and ignores cover attachments', () => {
    const snapshot = toRecordSnapshot({
      name: [{ text: 'Stored Album', type: 'text' }],
      label: 'Stored Label',
      priceCNY: 120,
      priceUSD: '15.5',
      '数量': 4,
      '库存位置': [{ text: 'A-1', type: 'text' }],
      '品相': [{ text: '九成新', type: 'text' }],
      coverUrl: [{ file_token: 'tok' }]
    })
    expect(snapshot.exists).toBe(true)
    expect(snapshot.fields).toMatchObject({
      name: 'Stored Album',
      label: 'Stored Label',
      priceCNY: 120,
      priceUSD: 15.5,
      quantity: 4,
      stockLocation: 'A-1',
      condition: '九成新'
    })
    expect(snapshot.fields).not.toHaveProperty('coverUrl')
  })

  it('reads a legacy text 数量 cell and rejects malformed values', () => {
    const raw = (quantity: unknown) => toRecordSnapshot({ 数量: quantity }).fields?.quantity ?? null
    expect(raw([{ text: '6', type: 'text' }])).toBe(6)
    expect(raw([{ text: '1' }, { text: '2' }])).toBe(12)
    expect(raw('7')).toBe(7)
    expect(raw(0)).toBe(0)
    expect(raw('bad')).toBeNull()
    expect(raw(-1)).toBeNull()
    expect(raw(undefined)).toBeNull()
  })

  it('degrades to exists=false for a missing row', () => {
    expect(toRecordSnapshot(undefined)).toEqual({ exists: false })
  })
})
