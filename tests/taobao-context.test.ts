import { describe, it, expect } from 'vitest'
import {
  resolveTaobaoCover,
  internationalPriceAnchor,
  buildTaobaoSearchContext,
  buildIdentityTokens
} from '../src/main/taobao-search/context'
import type { QueryResult, Platform, RawItem } from '../src/shared/types'

const CDJAPAN = 'https://img.cdjapan.co.jp/cover/cdjapan.jpg'
const NEOWING = 'https://www.neowing.co.jp/cover/neowing.jpg'
const HMV = 'https://cdn.hmv.co.jp/cover/hmv.jpg'
const TOWER = 'https://tower.jp/cover/tower.jpg'
const YAHOO = 'https://auctions.c.yimg.jp/images/yahoo.jpg'
const DISCOGS = 'https://img.discogs.com/cover/discogs.jpg'
const OTHER = 'https://example.com/cover/other.jpg'

function result(coverUrl: string | null, overrides: Partial<QueryResult> = {}): QueryResult {
  return {
    platform: 'discogs',
    name: null,
    artist: null,
    priceMin: null,
    priceMax: null,
    coverUrl,
    link: null,
    status: 'found',
    ...overrides
  }
}

function withRawImages(rawItems: RawItem[]): QueryResult {
  return result(null, { rawItems })
}

describe('resolveTaobaoCover', () => {
  it('returns null when there are no results or no images', () => {
    expect(resolveTaobaoCover([])).toBeNull()
    expect(resolveTaobaoCover([result(null)])).toBeNull()
    expect(resolveTaobaoCover([withRawImages([{ title: 'no image' }])])).toBeNull()
  })

  it('ranks CDJapan/Neowing > HMV > Tower > Yahoo > Discogs > other regardless of input order', () => {
    const urls = [OTHER, DISCOGS, YAHOO, TOWER, HMV, CDJAPAN]
    const reversed = urls.map(url => result(url)).reverse()
    expect(resolveTaobaoCover(reversed)).toBe(CDJAPAN)
    expect(resolveTaobaoCover(urls.slice(0, 5).reverse().map(url => result(url)))).toBe(HMV)
    expect(resolveTaobaoCover(urls.slice(0, 4).reverse().map(url => result(url)))).toBe(TOWER)
    expect(resolveTaobaoCover(urls.slice(0, 3).reverse().map(url => result(url)))).toBe(YAHOO)
    expect(resolveTaobaoCover(urls.slice(0, 2).reverse().map(url => result(url)))).toBe(DISCOGS)
    expect(resolveTaobaoCover([result(OTHER)])).toBe(OTHER)
  })

  it('keeps the first candidate on a rank tie (stable order)', () => {
    expect(resolveTaobaoCover([result(NEOWING), result(CDJAPAN)])).toBe(NEOWING)
    expect(resolveTaobaoCover([result(CDJAPAN), result(NEOWING)])).toBe(CDJAPAN)
    expect(resolveTaobaoCover([result(HMV), result(CDJAPAN), result(NEOWING)])).toBe(CDJAPAN)
  })

  it('reads rawItems image keys and prefers result.coverUrl on a tie', () => {
    for (const key of ['coverUrl', 'imageUrl', 'cover_image', 'image', 'pic_url', 'img']) {
      expect(resolveTaobaoCover([withRawImages([{ [key]: HMV }])])).toBe(HMV)
    }
    const rows: RawItem[] = [
      { imageUrl: OTHER, img: DISCOGS },
      { pic_url: TOWER, coverUrl: YAHOO }
    ]
    expect(resolveTaobaoCover([withRawImages(rows)])).toBe(TOWER)
    expect(resolveTaobaoCover([result(OTHER), withRawImages([{ imageUrl: HMV }])])).toBe(HMV)
  })

  it('normalizes protocol-relative and http URLs', () => {
    expect(resolveTaobaoCover([result('//img.cdjapan.co.jp/a.jpg')])).toBe('https://img.cdjapan.co.jp/a.jpg')
    expect(resolveTaobaoCover([result('http://cdn.hmv.co.jp/a.jpg')])).toBe('https://cdn.hmv.co.jp/a.jpg')
  })

  it('skips unsafe schemes, private-network hosts and non-string values', () => {
    const unsafe = [
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'ftp://example.com/a.jpg',
      'not a url',
      '',
      'http://127.0.0.1/a.jpg',
      'https://192.168.1.10/a.jpg',
      'http://localhost/a.jpg',
      'https://10.0.0.5/a.jpg',
      'https://[::1]/a.jpg'
    ]
    expect(resolveTaobaoCover([result(unsafe[0]), withRawImages(unsafe.map(url => ({ imageUrl: url })))])).toBeNull()
    expect(resolveTaobaoCover([withRawImages([{ imageUrl: 42, coverUrl: null, img: false },
      { pic_url: unsafe[6] }]), result(CDJAPAN)])).toBe(CDJAPAN)
  })

  it('ignores malformed raw rows / non-array rawItems without throwing', () => {
    expect(resolveTaobaoCover([
      withRawImages([null as never, 42 as never, 'bad' as never, { imageUrl: HMV }])
    ])).toBe(HMV)
    expect(resolveTaobaoCover([
      result(CDJAPAN, { rawItems: { pic_url: HMV } as never })
    ])).toBe(CDJAPAN)
  })

  it('never mutates the text results', () => {
    const results: QueryResult[] = [result(DISCOGS), withRawImages([{ imageUrl: CDJAPAN }])]
    const snapshot = JSON.parse(JSON.stringify(results)) as QueryResult[]
    expect(resolveTaobaoCover(results)).toBe(CDJAPAN)
    expect(results).toEqual(snapshot)
  })
})

describe('internationalPriceAnchor', () => {
  it('returns null when no found result has a usable minimum price', () => {
    expect(internationalPriceAnchor([])).toBeNull()
    expect(internationalPriceAnchor([result(null), result(null, { priceMin: 0 }),
      result(null, { priceMin: -5, status: 'not_found' })])).toBeNull()
  })

  it('uses only found results with finite positive priceMin values', () => {
    const results: QueryResult[] = [
      result(null, { priceMin: 30 }),
      result(null, { priceMin: 10, status: 'not_found' }),
      result(null, { priceMin: 20, status: 'error' }),
      result(null, { priceMin: 40, status: 'challenge' }),
      result(null, { priceMin: NaN }),
      result(null, { priceMin: Infinity }),
      result(null, { priceMin: null }),
      result(null, { priceMin: 20 })
    ]
    expect(internationalPriceAnchor(results)).toBe(25)
    expect(results[0].priceMin).toBe(30)
  })

  it('computes the median for odd and even counts', () => {
    expect(internationalPriceAnchor([10, 20, 30].map(price => result(null, { priceMin: price })))).toBe(20)
    expect(internationalPriceAnchor([40, 10, 30, 20].map(price => result(null, { priceMin: price })))).toBe(25)
  })
})

describe('buildTaobaoSearchContext', () => {
  it('combines the catalog number, text results, best cover and price anchor', () => {
    const results: QueryResult[] = [
      result(DISCOGS, { priceMin: 10, platform: 'discogs' as Platform }),
      result(null, { priceMin: 30, platform: 'ebay' as Platform, rawItems: [{ coverUrl: CDJAPAN }] })
    ]
    const snapshot = JSON.parse(JSON.stringify(results)) as QueryResult[]
    expect(buildTaobaoSearchContext('TWSA-1137', results)).toEqual({
      catalogNumber: 'TWSA-1137',
      preferredCoverUrl: CDJAPAN,
      internationalPriceUsd: 20,
      identityTokens: []
    })
    expect(results).toEqual(snapshot)
  })

  it('yields nulls and empty tokens for empty input', () => {
    const results: QueryResult[] = []
    const context = buildTaobaoSearchContext('', results)
    expect(context.preferredCoverUrl).toBeNull()
    expect(context.internationalPriceUsd).toBeNull()
    expect(context.identityTokens).toEqual([])
    expect(context.catalogNumber).toBe('')
  })
})

describe('buildIdentityTokens', () => {
  it('extracts distinctive album words and drops generic marketplace words', () => {
    const results: QueryResult[] = [
      result(DISCOGS, { name: 'Animals (2018 Remix)', platform: 'discogs' as Platform }),
      result(null, { name: 'Pink Floyd Animals 2018 Remix Japan Music CD', platform: 'ebay' as Platform })
    ]
    expect(buildIdentityTokens(results)).toEqual(['animals', '2018', 'remix'])
    expect(buildIdentityTokens([result(DISCOGS, { name: null })])).toEqual([])
    expect(buildIdentityTokens([])).toEqual([])
  })
})
