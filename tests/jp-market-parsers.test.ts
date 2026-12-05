import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { BROWSER_UA, browserHeaders, isCloudflareChallenge, parseYen, searchUrl } from '../src/main/jp-market/http'
import { extractNextData, parseYahooHtml } from '../src/main/jp-market/parsers/yahoo'
import { parseSurugayaHtml, parseTotal } from '../src/main/jp-market/parsers/surugaya'
import { parseMercariResponses } from '../src/main/jp-market/parsers/mercari'

const fixture = (name: string) => readFileSync(resolve('tests/fixtures/jp-market', name), 'utf8')

describe('jp-market http helpers', () => {
  it('builds all four search URLs with encoded keywords', () => {
    const kw = 'COCX-12345 限定版'
    expect(searchUrl('surugaya', kw)).toBe('https://www.suruga-ya.jp/search?category=&search_word=COCX-12345%20%E9%99%90%E5%AE%9A%E7%89%88')
    expect(searchUrl('yahoo', kw)).toBe('https://auctions.yahoo.co.jp/search/search?p=COCX-12345%20%E9%99%90%E5%AE%9A%E7%89%88')
    expect(searchUrl('yahoo_closed', kw)).toBe('https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=COCX-12345%20%E9%99%90%E5%AE%9A%E7%89%88')
    expect(searchUrl('mercari', kw)).toBe('https://jp.mercari.com/search?keyword=COCX-12345%20%E9%99%90%E5%AE%9A%E7%89%88')
  })

  it('parses Japanese price strings and full-width digits', () => {
    expect(parseYen('￥1,280 税込')).toBe(1280)
    expect(parseYen('¥ 2,000')).toBe(2000)
    expect(parseYen('３５０円')).toBe(350)
    expect(parseYen('中古通常価格 ￥1,800 税込')).toBe(1800)
    expect(parseYen(null)).toBeNull()
    expect(parseYen('価格未定')).toBeNull()
  })

  it('detects English/Japanese challenge pages and 403s', () => {
    expect(isCloudflareChallenge('<title>Just a moment...</title>')).toBe(true)
    expect(isCloudflareChallenge('<h1>しばらくお待ちください</h1>')).toBe(true)
    expect(isCloudflareChallenge('<h1>セキュリティ検証の実行</h1>')).toBe(true)
    expect(isCloudflareChallenge('<html><body>COCX-12345 の検索結果</body></html>', 200)).toBe(false)
    expect(isCloudflareChallenge('<html>拒否</html>', 403)).toBe(true)
  })

  it('sends the pinned UA and scoped cookies only as an ASCII header', () => {
    expect(browserHeaders()['user-agent']).toBe(BROWSER_UA)
    expect(browserHeaders()['accept-language']).toContain('ja')
    expect(browserHeaders().cookie).toBeUndefined()
    expect(browserHeaders({ cf_clearance: 'abc', __cf_bm: 'def' }).cookie).toBe('cf_clearance=abc; __cf_bm=def')
  })
})

describe('parseYahooHtml', () => {
  it('parses a real ongoing-auctions __NEXT_DATA__', () => {
    const { items, totalResults } = parseYahooHtml(fixture('yahoo-next-data.html'), 'yahoo')
    expect(totalResults).toBe(1596)
    expect(items).toHaveLength(3)
    const first = items[0]!
    expect(first).toMatchObject({
      source: 'yahoo', id: 'g1172857254', currency: 'JPY', price: 2980, buyNowPrice: 2980,
      url: 'https://auctions.yahoo.co.jp/jp/auction/g1172857254', status: 'OPEN'
    })
    expect(first.imageUrl).toMatch(/^https:\/\//)
    expect(first.endTime).toContain('+09:00')
    expect(first.bidCount).toBeTypeOf('number')
  })

  it('marks closed auctions as CLOSED', () => {
    const { items, totalResults } = parseYahooHtml(fixture('yahoo-closed-next-data.html'), 'yahoo_closed')
    expect(totalResults).toBe(919)
    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({ id: 'e1245542131', price: 654, status: 'CLOSED', source: 'yahoo_closed' })
  })

  it('respects limit and rejects a missing __NEXT_DATA__', () => {
    expect(parseYahooHtml(fixture('yahoo-next-data.html'), 'yahoo', 2).items).toHaveLength(2)
    expect(() => extractNextData('<html></html>')).toThrow(/__NEXT_DATA__/)
  })
})

describe('parseSurugayaHtml', () => {
  it('handles the legacy structure', () => {
    const { items, totalResults } = parseSurugayaHtml(fixture('surugaya-legacy.html'))
    expect(totalResults).toBe(2)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      source: 'surugaya', id: '123456789', title: 'COCX-12345 サウンドトラック', price: 1280,
      url: 'https://www.suruga-ya.jp/product/detail/123456789',
      imageUrl: 'https://www.suruga-ya.jp/images/thumb/123456789.jpg', condition: '音楽 | CD | 中古'
    })
    expect(items[0]!.extra.listPrice).toBe(2500)
    expect(items[1]).toMatchObject({ price: 3500, imageUrl: 'https://www.suruga-ya.jp/images/thumb/987654321.jpg' })
  })

  it('handles the modern structure and real items with query params', () => {
    const modern = parseSurugayaHtml(fixture('surugaya-modern.html'))
    expect(modern).toMatchObject({ totalResults: 1 })
    expect(modern.items[0]).toMatchObject({ id: '401234567', price: 2200, condition: '中古品' })

    const real = parseSurugayaHtml(fixture('surugaya-real-items.html'))
    expect(real.totalResults).toBe(1839)
    expect(real.items).toHaveLength(3)
    expect(real.items[0]).toMatchObject({ id: 'GU847876', price: 530 })
    expect(real.items[0]!.imageUrl).toMatch(/photo\.php\?shinaban=GU847876/)
    expect(real.items[2]).toMatchObject({
      id: '120020028', url: 'https://www.suruga-ya.jp/product/detail/120020028?tenpo_cd=400342', price: 5000
    })
  })

  it('treats the 404 empty-result page as zero items', () => {
    const html = fixture('surugaya-empty-result.html')
    expect(html).toMatch(/COCX-12345 \| 中古・新品通販の駿河屋/)
    expect(parseSurugayaHtml(html)).toEqual({ items: [], totalResults: 0 })
  })

  it('skips malformed href/src attributes instead of aborting the parse', () => {
    const html = '<div><a href="http://[bad]/product/detail/1">bad</a>' +
      '<a href="/product/detail/2"><h3>COCX-12345 good</h3></a><span>￥1,200</span></div>'
    const { items } = parseSurugayaHtml(html)
    expect(items).toHaveLength(1)
    expect(items[0]!.id).toBe('2')
  })

  it('never yields products from a challenge page', () => {    const challenge = '<html><head><title>Just a moment...</title></head><body>セキュリティ検証の実行</body></html>'
    expect(parseSurugayaHtml(challenge).items).toEqual([])
    expect(parseTotal('検索結果 全2件')).toBe(2)
    expect(parseTotal('該当商品 1,234件')).toBe(1234)
    expect(parseTotal('何もありません')).toBeNull()
  })
})

describe('parseMercariResponses', () => {
  const response = () => JSON.parse(fixture('mercari-entities-search.json')) as unknown

  it('parses a real entities:search response', () => {
    const { items, totalResults } = parseMercariResponses([response()])
    expect(totalResults).toBe(6645)
    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({
      source: 'mercari', id: 'm43258919204', title: 'CCXオリジナルキーホルダー', price: 1300,
      currency: 'JPY', url: 'https://jp.mercari.com/item/m43258919204',
      status: 'ITEM_STATUS_ON_SALE', condition: '新品、未使用', bidCount: null
    })
    expect(items[0]!.imageUrl).toMatch(/^https:\/\/static\.mercdn\.net\//)
    expect(items[0]!.endTime).toMatch(/Z$/)
  })

  it('dedupes by id, takes the max numFound and ignores non-responses', () => {
    const raw = response() as { items: unknown[] }
    const duplicate = { meta: { numFound: '1' }, items: [raw.items[0]] }
    const merged = parseMercariResponses([{ meta: { numFound: '0' }, items: [] }, raw, duplicate])
    expect(merged.items).toHaveLength(3)
    expect(merged.totalResults).toBe(6645)
    expect(parseMercariResponses([null, 'oops', {}, raw], 2).items).toHaveLength(2)
  })

  it('ignores malformed prices and timestamps instead of failing the page', () => {
    const broken = parseMercariResponses([{ items: [{ id: 'm1', name: 'X', price: 'oops', created: '999999999999999999999' }] }])
    expect(broken.items).toHaveLength(1)
    expect(broken.items[0]).toMatchObject({ price: null, endTime: null })
    expect(broken.items[0]!.extra.updated).toBeNull()
  })
})
