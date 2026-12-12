import { describe, it, expect, vi, beforeEach } from 'vitest'

// Fixed USD/CNY rate: no network, no Electron, deterministic USD assertions.
vi.mock('../src/main/currency', () => ({
  getUsdToDisplayRate: vi.fn(async () => 7),
  convertToUSDWithFallback: vi.fn(async (amount: number) => Math.round((amount / 7) * 100) / 100)
}))

import {
  isBlacklisted,
  editionScore,
  rankAndFilter,
  rejectOutlierPrices,
  priceStatsCNY,
  itemsToRawItems,
  itemsToQueryResult
} from '../src/main/taobao-search/clean'
import { getUsdToDisplayRate, convertToUSDWithFallback } from '../src/main/currency'
import type { TaobaoSearchContext } from '../src/main/taobao-search/context'
import type { TaobaoItem } from '../src/main/taobao-search/items'
import type { PriceStats } from '../src/main/taobao-search/clean'
import { TAOBAO_MAX_RESULT_ITEMS } from '../src/shared/taobao-search'

beforeEach(() => {
  vi.clearAllMocks()
})

function item(id: string, title: string, priceCNY: number | null, extra: Partial<TaobaoItem> = {}): TaobaoItem {
  return {
    title,
    itemId: id,
    priceCNY,
    picUrl: null,
    shopName: 'shop',
    paidCount: 10,
    url: `https://item.taobao.com/item.htm?id=${id}`,
    stage: 'image:pailitao',
    editionScore: 0,
    priceMedianCNY: null,
    priceAvgCNY: null,
    anchorCNY: null,
    ...extra
  }
}

const ctx = (internationalPriceUsd: number | null, catalogNumber = 'TWSA-1137'): TaobaoSearchContext => ({
  catalogNumber,
  preferredCoverUrl: null,
  internationalPriceUsd,
  identityTokens: []
})

describe('isBlacklisted', () => {
  it('drops carrier / 引流 words', () => {
    for (const word of ['黑胶', 'LP', 'lp', '12寸', '12 寸', '7 寸', '唱片机', '磁带', '卡带',
      '海报', '空盒', '亚克力', '周边', '数字版', '无损', '百度云', 'MP3', 'mp3', '定金',
      '补差价', '网盘']) {
      expect(isBlacklisted(`日版 CD ${word} 现货`)).toBe(true)
    }
  })

  it('keeps ordinary CD titles', () => {
    expect(isBlacklisted('日版 TWSA-1137 OBI 侧标 首版 全新 未拆 正版 现货')).toBe(false)
    expect(isBlacklisted('')).toBe(false)
    expect(isBlacklisted('12cm CD single')).toBe(false)
  })
})

describe('editionScore', () => {
  it('adds the configured weights for each title keyword', () => {
    expect(editionScore(item('1', '普通 CD', 100), { catalogNumber: '' })).toBe(0)
    expect(editionScore(item('1', '日版', 100), { catalogNumber: '' })).toBe(4)
    expect(editionScore(item('1', '日盤', 100), { catalogNumber: '' })).toBe(3)
    expect(editionScore(item('1', '首版 侧标 帯', 100), { catalogNumber: '' })).toBe(8)
    expect(editionScore(item('1', '全新 未拆 正版 现货', 100), { catalogNumber: '' })).toBe(6)
    expect(editionScore(item('1', 'obi 侧标', 100), { catalogNumber: '' })).toBe(7)
    expect(editionScore(item('1', '日版 首版 OBI 侧标 全新 未拆 正版 现货', 100),
      { catalogNumber: '' })).toBe(20)
  })

  it('adds +6 for a catalog token and +4 for the collapsed catalog form', () => {
    expect(editionScore(item('1', '日版 TWSA-1137 OBI', 100), { catalogNumber: 'TWSA-1137' }))
      .toBe(18)
    expect(editionScore(item('1', 'xTWSA1137y', 100), { catalogNumber: 'TWSA-1137' })).toBe(4)
    expect(editionScore(item('1', 'TWSA-11370 日版', 100), { catalogNumber: 'TWSA-1137' }))
      .toBe(8)
  })

  it('adds +6 for an exact 13-digit JAN and never doubles it with the compact bonus', () => {
    const jan = '4988001234567'
    expect(editionScore(item('1', `日版 ${jan} OBI`, 100), { catalogNumber: jan })).toBe(14)
    expect(editionScore(item('1', `日版 ${jan} OBI`, 100), { catalogNumber: 'TWSA-1137' })).toBe(8)
    expect(editionScore(item('1', '日版 498800123456', 100), { catalogNumber: jan })).toBe(4)
  })

  it('does not throw on an empty or unusual catalog number', () => {
    expect(editionScore(item('1', 'TWSA-1137', 100), { catalogNumber: '   ' })).toBe(0)
    expect(editionScore(item('1', 'CD', 100), { catalogNumber: undefined as never })).toBe(0)
  })
})

describe('rankAndFilter', () => {
  it('removes blacklisted rows and duplicate ids before ranking', () => {
    const items = [
      item('111111', '普通 CD', 100),
      item('222222', '日版 TWSA-1137 OBI', 200),
      item('111111', '日版 TWSA-1137 OBI', 1),
      item('333333', '黑胶 LP', 5),
      item('444444', '百度云 无损', 2)
    ]
    const snapshot = items.map(row => ({ ...row }))
    const ranked = rankAndFilter(items, { catalogNumber: 'TWSA-1137' })
    expect(ranked.map(row => row.itemId)).toEqual(['222222', '111111'])
    expect(ranked[0].editionScore).toBe(18)
    expect(ranked[1].editionScore).toBe(0)
    expect(items).toEqual(snapshot)
  })

  it('sorts by score desc then price asc, with unknown prices last', () => {
    const ranked = rankAndFilter([
      item('111111', '普通 CD', 90),
      item('222222', '日版', 300),
      item('333333', '日版', 100),
      item('444444', '日版', null),
      item('555555', '普通 CD', 10)
    ], { catalogNumber: '' })
    expect(ranked.map(row => [row.itemId, row.priceCNY])).toEqual([
      ['333333', 100], ['222222', 300], ['444444', null], ['555555', 10], ['111111', 90]
    ])
  })

  it('returns copies so caller rows cannot be mutated through the result', () => {
    const source = item('111111', '日版', 100)
    const ranked = rankAndFilter([source], { catalogNumber: '' })
    ranked[0].title = 'changed'
    expect(source.title).toBe('日版')
    expect(source.editionScore).toBe(0)
  })
})

describe('rejectOutlierPrices', () => {
  const rows = [
    item('111111', '引流价', 5),
    item('222222', '下边界', 25),
    item('333333', '正常', 100),
    item('444444', '上边界', 350),
    item('555555', '太贵', 351),
    item('666666', '未知价', null)
  ]

  it('uses the international CNY anchor band [anchor*0.25, anchor*3.5] and keeps unknown prices', () => {
    const snapshot = rows.slice()
    const kept = rejectOutlierPrices(rows, 100)
    expect(kept.map(row => row.itemId)).toEqual(['222222', '333333', '444444', '666666'])
    expect(rows).toEqual(snapshot)
    expect(kept).not.toBe(rows)
    expect(rejectOutlierPrices([rows[0], rows[1]], 100).map(row => row.itemId)).toEqual(['222222'])
  })

  it('falls back to the IQR band when there is no usable anchor', () => {
    const prices = [
      item('111111', '引流价', 5),
      item('222222', 'A', 80),
      item('333333', 'B', 90),
      item('444444', 'C', 100),
      item('555555', 'D', 110),
      item('666666', '未知价', null)
    ]
    // q1=80, q3=100, IQR=20 -> [50,130]
    expect(rejectOutlierPrices(prices, null).map(row => row.itemId)).toEqual(
      ['222222', '333333', '444444', '555555', '666666']
    )
    expect(rejectOutlierPrices(prices, 0).map(row => row.itemId)).toEqual(
      ['222222', '333333', '444444', '555555', '666666']
    )
    expect(rejectOutlierPrices(prices, -10).map(row => row.itemId)).toEqual(
      ['222222', '333333', '444444', '555555', '666666']
    )
  })

  it('does not filter fewer than 4 prices or a zero IQR', () => {
    const few = [item('111111', 'A', 5), item('222222', 'B', 100), item('333333', 'C', null)]
    expect(rejectOutlierPrices(few, null)).toEqual(few)
    const flat = [80, 80, 80, 80].map((price, i) => item(String(100000 + i), 'CD', price))
    expect(rejectOutlierPrices(flat, null)).toEqual(flat)
    expect(rejectOutlierPrices([], null)).toEqual([])
  })
})

describe('priceStatsCNY', () => {
  const empty: PriceStats = { min: null, max: null, median: null, avg: null, count: 0 }

  it('returns null stats for no usable prices', () => {
    expect(priceStatsCNY([])).toEqual(empty)
    expect(priceStatsCNY([item('111111', 'A', null), item('222222', 'B', 0), item('333333', 'C', -5)]))
      .toEqual(empty)
  })

  it('computes min/max/median/avg for odd and even counts without mutating input', () => {
    const odd = [300, 100, 200].map((price, i) => item(String(100000 + i), 'CD', price))
    expect(priceStatsCNY(odd)).toEqual({ min: 100, max: 300, median: 200, avg: 200, count: 3 })
    expect(odd.map(row => row.priceCNY)).toEqual([300, 100, 200])
    const even = [40, 10, 30, 20, null].map((price, i) => item(String(200000 + i), 'CD', price))
    expect(priceStatsCNY(even)).toEqual({ min: 10, max: 40, median: 25, avg: 25, count: 4 })
  })
})

describe('itemsToRawItems', () => {
  it('flattens rows with CNY/USD prices, stats, anchor and edition metadata', () => {
    const items = [
      item('111111', '日版 TWSA-1137', 70, { picUrl: 'https://img.example.com/1.jpg', editionScore: 18 }),
      item('222222', '未知价', null)
    ]
    const stats: PriceStats = { min: 70, max: 70, median: 70, avg: 70.333, count: 1 }
    const raw = itemsToRawItems(items, stats, 140, 1 / 7)
    expect(raw).toHaveLength(2)
    expect(raw[0]).toEqual({
      title: '日版 TWSA-1137',
      itemId: '111111',
      priceCNY: 70,
      priceUSD: 10,
      url: 'https://item.taobao.com/item.htm?id=111111',
      coverUrl: 'https://img.example.com/1.jpg',
      shopName: 'shop',
      paidCount: 10,
      stage: 'image:pailitao',
      source: '拍立淘',
      editionScore: 18,
      anchorCNY: 140,
      priceMedianCNY: 70,
      priceAvgCNY: 70.33
    })
    expect(raw[1]).toMatchObject({ priceCNY: null, priceUSD: null, coverUrl: null, anchorCNY: 140 })
    expect(Object.values(raw[0]).every(value => value === null || ['string', 'number', 'boolean'].includes(typeof value)))
      .toBe(true)
    expect(items).toEqual([
      item('111111', '日版 TWSA-1137', 70, { picUrl: 'https://img.example.com/1.jpg', editionScore: 18 }),
      item('222222', '未知价', null)
    ])
  })

  it('rounds priceUSD and handles null stats/anchor', () => {
    const stats: PriceStats = { min: null, max: null, median: null, avg: null, count: 0 }
    const raw = itemsToRawItems([item('111111', 'CD', 100)], stats, null, 1 / 7)
    expect(raw[0]).toMatchObject({ priceUSD: 14.29, priceMedianCNY: null, priceAvgCNY: null, anchorCNY: null })
  })
})

describe('itemsToQueryResult', () => {
  const rows = [
    item('111111', '日版 TWSA-1137 OBI', 70, { picUrl: 'https://img.example.com/1.jpg' }),
    item('222222', '普通 CD', 140),
    item('333333', '普通 CD', 280),
    item('444444', '定金 补差价', 5)
  ]

  it('returns a found USD QueryResult with annotated rawItems and a CNY anchor', async () => {
    const snapshot = rows.map(row => ({ ...row }))
    const result = await itemsToQueryResult(rows, ctx(20))
    expect(getUsdToDisplayRate).toHaveBeenCalledWith('CNY')
    expect(convertToUSDWithFallback).toHaveBeenCalledWith(70, 'CNY')
    expect(convertToUSDWithFallback).toHaveBeenCalledWith(280, 'CNY')
    expect(result).toMatchObject({
      platform: 'taobao',
      name: '日版 TWSA-1137 OBI',
      artist: null,
      priceMin: 10,
      priceMax: 40,
      coverUrl: 'https://img.example.com/1.jpg',
      link: 'https://item.taobao.com/item.htm?id=111111',
      status: 'found'
    })
    expect(result.rawItems).toHaveLength(3)
    expect(result.rawItems?.[0]).toMatchObject({
      itemId: '111111', priceCNY: 70, anchorCNY: 140, priceMedianCNY: 140, editionScore: 18
    })
    expect(result.rawItems?.[0].priceAvgCNY).toBeCloseTo(163.33, 1)
    expect(rows).toEqual(snapshot)
  })

  it('carries a normalized 拍立淘 result page URL only on the success path', async () => {
    const result = await itemsToQueryResult(rows, ctx(20), 'https://s.taobao.com/search?q=cover')
    expect(result.listUrl).toBe('https://s.taobao.com/search?q=cover')
    expect(result.rawItems).toHaveLength(3)
    for (const listUrl of [null, '', 'https://login.taobao.com/x', 'http://127.0.0.1/x']) {
      expect((await itemsToQueryResult(rows, ctx(20), listUrl)).listUrl).toBeUndefined()
    }
    const empty = await itemsToQueryResult([], ctx(20), 'https://s.taobao.com/search?q=cover')
    expect(empty.status).toBe('not_found')
    expect(empty.listUrl).toBeUndefined()
  })

  it('uses the IQR fallback when no international anchor exists', async () => {
    const result = await itemsToQueryResult([
      item('111111', '引流价', 5),
      item('222222', 'A', 80),
      item('333333', 'B', 90),
      item('444444', 'C', 100),
      item('555555', 'D', 110)
    ], ctx(null))
    expect(result.status).toBe('found')
    expect(result.priceMin).toBeCloseTo(80 / 7, 2)
    expect(result.priceMax).toBeCloseTo(110 / 7, 2)
    expect(result.rawItems).toHaveLength(4)
    expect(result.rawItems?.[0].anchorCNY).toBeNull()
  })

  it('keeps unknown-price rows with null USD bounds', async () => {
    const result = await itemsToQueryResult([item('111111', '普通 CD', null)], ctx(null))
    expect(result.status).toBe('found')
    expect(result.priceMin).toBeNull()
    expect(result.priceMax).toBeNull()
    expect(convertToUSDWithFallback).not.toHaveBeenCalled()
    expect(result.rawItems?.[0]).toMatchObject({ priceCNY: null, priceUSD: null })
  })

  it('returns not_found with an error when nothing survives cleaning', async () => {
    for (const items of [[], [item('444444', '定金 补差价', 5)], [item('444444', '百度云 无损', 100)]]) {
      const result = await itemsToQueryResult(items, ctx(20))
      expect(result).toEqual({
        platform: 'taobao',
        name: null,
        artist: null,
        priceMin: null,
        priceMax: null,
        coverUrl: null,
        link: null,
        status: 'not_found',
        error: '拍立淘未返回有效的 CD 商品'
      })
      expect(result.rawItems).toBeUndefined()
    }
    expect(convertToUSDWithFallback).not.toHaveBeenCalled()
  })
})

describe('search-list prefix cap', () => {
  it('rankAndFilter preserves order only when asked, still scoring and deduping', () => {
    const rows = [
      item('111111', '日版 CD', 120),
      item('222222', '首版 OBI CD', 80),
      item('111111', '磁带', 5)
    ]
    expect(rankAndFilter(rows, { catalogNumber: 'A-1' }).map(r => r.itemId)).toEqual(['222222', '111111'])
    const ordered = rankAndFilter(rows, { catalogNumber: 'A-1' }, true)
    expect(ordered.map(r => r.itemId)).toEqual(['111111', '222222'])
    expect(ordered[1].editionScore).toBeGreaterThan(ordered[0].editionScore)
    expect(rows[0].editionScore).toBe(0)
  })

  it('itemsToQueryResult keeps only the first 5 rows in page order', async () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      item(String(10000000000 + i), `日版 CD ${i}`, 100 + i,
        { picUrl: `https://img.alicdn.com/${i}.jpg` }))
    const result = await itemsToQueryResult(rows, ctx(20))
    expect(result.rawItems?.map(row => row.itemId)).toEqual(rows.slice(0, TAOBAO_MAX_RESULT_ITEMS).map(r => r.itemId))
    expect(result.rawItems?.map(row => row.coverUrl)).toEqual(
      rows.slice(0, TAOBAO_MAX_RESULT_ITEMS).map(r => r.picUrl)
    )
    expect(result.name).toBe(rows[0].title)
    expect(result.link).toBe(rows[0].url)
    expect(result.coverUrl).toBe(rows[0].picUrl)
    // Price band comes from the capped prefix only: 100..104 CNY, never 107.
    expect(result.priceMin).toBe(Math.round((100 / 7) * 100) / 100)
    expect(result.priceMax).toBe(Math.round((104 / 7) * 100) / 100)
    expect(getUsdToDisplayRate).toHaveBeenCalledWith('CNY')
    expect(convertToUSDWithFallback).toHaveBeenCalledWith(104, 'CNY')
  })
})

describe('identity mismatch guard', () => {
  // Real SICP-6480 cache rows: 拍立淘 matched the Battersea Power Station
  // photo on the Discogs OBI cover to books about the same building.
  const lookalikeBooks = [
    item('111111', '【预售】伦敦密装饰派艺术 London Art Deco英文设计原版图书进口外版书籍Arnold Schwartzman', 143),
    item('222222', '【预售】伦敦密装饰派艺术 London Art Deco 原版英文建筑设计', 143),
    item('333333', '【预售】战时：英国建筑1919-39 Interwar: British architecture 1919-39 英文原版建筑设计 善本图书', 250)
  ]

  it('does not report unrelated visually similar products as a found CD', async () => {
    const context = { ...ctx(20, 'SICP-6480'), identityTokens: ['animals', '2018', 'remix'] }
    const result = await itemsToQueryResult(lookalikeBooks, context)
    expect(result.status).toBe('not_found')
    expect(result.rawItems).toBeUndefined()
    expect(result.error).toContain('不匹配')
  })

  it('keeps the existing fallback when no text source provides identity words', async () => {
    const plainRows = [
      item('111111', '日版 CD', 143),
      item('222222', '首版 OBI CD', 143),
      item('333333', '现货 CD', 250)
    ]
    const result = await itemsToQueryResult(plainRows, ctx(20, 'SICP-6480'))
    expect(result.status).toBe('found')
    expect(result.rawItems).toHaveLength(3)
  })

  it('finds the real album behind visually similar listings', async () => {
    const context = { ...ctx(20, 'SICP-6480'), identityTokens: ['animals', '2018', 'remix'] }
    const lookalikes = Array.from({ length: 6 }, (_, i) =>
      item(String(10000000000 + i), `火力发电厂建筑影像 ${i}`, 140 + i))
    const real = item('77777777', 'Pink Floyd ANIMALS 2018 REMIX 日版 CD 新未拆', 168)
    const result = await itemsToQueryResult([...lookalikes, real], context)
    expect(result.status).toBe('found')
    expect(result.name).toContain('ANIMALS 2018 REMIX')
    expect(result.link).toContain('77777777')
    expect(result.rawItems?.map(row => row.itemId)).toEqual(['77777777'])
  })

  it('rejects book listings even when one shares a generic identity word', async () => {
    const context = { ...ctx(20, 'SICP-6480'), identityTokens: ['animals', '2018', 'remix'] }
    const rows = [
      item('111111', '【预售】2018 伦敦装饰派艺术 London Art Deco 英文原版图书', 143),
      item('222222', 'Pink Floyd 动物农场 建筑摄影画册', 150)
    ]
    const result = await itemsToQueryResult(rows, context)
    expect(result.status).toBe('not_found')
  })
})

describe('identity-weighted ranking', () => {
  it('lifts the real album above visually similar "日版首版全新" listings', async () => {
    const context = { ...ctx(20, 'SICP-6480'), identityTokens: ['animals', '2018', 'remix'] }
    const rows = [
      item('111111', 'Opeth - The Last Will And Testament 日版首版全新不拆封', 168),
      item('222222', 'Pink Floyd ANIMALS 2018 REMIX 平克弗洛伊德CD音乐专辑 新未拆', 108),
      item('333333', '重庆老照片装饰画挂画', 63.6)
    ]
    const result = await itemsToQueryResult(rows, context)
    expect(result.status).toBe('found')
    expect(result.name).toContain('ANIMALS 2018 REMIX')
    expect(result.link).toContain('222222')
    // Only identity-relevant rows feed the price band.
    expect(result.priceMin).toBe(Math.round((108 / 7) * 100) / 100)
    expect(result.priceMax).toBe(Math.round((108 / 7) * 100) / 100)
    expect(result.rawItems).toHaveLength(1)
    // Identity weighting now also gates the detail rows: only listings that
    // share an album-name word reach the app, so no lookalike pollutes the
    // price band, the archive form or the detail table.
    expect(result.rawItems?.map(row => row.itemId)).toEqual(['222222'])
    expect(result.rawItems?.[0]).toMatchObject({ itemId: '222222' })
  })
})
