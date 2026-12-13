import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Platform, QueryResult, RawItem, SmartSearchSite } from '../src/shared/types'
import { DISCOGS_WEB_ORIGIN, PLATFORMS } from '../src/shared/platforms'
import { TAOBAO_IMAGE_SEARCH_URL } from '../src/shared/taobao-search'
import { isOpenableExternalUrl } from '../src/shared/url-safety'
import { PLATFORM_TABLE_FIELDS, PLATFORM_TABLE_IMAGE_FIELDS, platformTableImageColumn } from '../src/shared/feishu'
import { zh } from '../src/renderer/src/i18n'
import { I18nProvider } from '../src/renderer/src/i18n'
import { PlatformDetailPanel } from '../src/renderer/src/PlatformDetailPanel'
import { TaobaoListDialog } from '../src/renderer/src/TaobaoListDialog'
import { TaobaoListFallback } from '../src/renderer/src/TaobaoListFallback'
import {
  DEFAULT_DETAIL_ROWS,
  DETAIL_COLUMN_KINDS,
  DETAIL_COLUMN_LABEL_KEYS,
  DETAIL_ROWS_CHUNK,
  MAX_DETAIL_ROWS,
  capRows,
  detailColumns,
  detailImageUrl,
  detailLink,
  detailPrice,
  firstRawValue,
  formatRawValue,
  getPlatformTabs,
  isBlankRawValue,
  isSafeLink,
  nextDetailRowLimit,
  platformListLinks,
  resolveDetailLink,
  taobaoListFallbackItems
} from '../src/renderer/src/platformDetail'
import type { DetailColumn, DetailColumnKind, TaobaoFallbackItem } from '../src/renderer/src/platformDetail'

function result(platform: QueryResult['platform'], rawItems?: QueryResult['rawItems']): QueryResult {
  return {
    platform,
    name: null,
    artist: null,
    priceMin: null,
    priceMax: null,
    coverUrl: null,
    link: null,
    status: rawItems ? 'found' : 'not_found',
    ...(rawItems ? { rawItems } : {})
  }
}

function column(platform: Platform, kind: DetailColumnKind): DetailColumn {
  const found = detailColumns(platform).find(col => col.kind === kind)
  if (!found) throw new Error(`missing ${kind} column for ${platform}`)
  return found
}

describe('getPlatformTabs', () => {
  it('keeps only platforms that carry raw items', () => {
    const tabs = getPlatformTabs([
      result('discogs', [{ title: 'A' }]),
      result('smartSearch'),
      result('ebay', [{ title: 'B' }])
    ])
    expect(tabs).toEqual(['discogs', 'ebay'])
  })

  it('returns canonical PLATFORMS order regardless of input order', () => {
    const tabs = getPlatformTabs([
      result('taobao', [{ title: 'T' }]),
      result('xianyu', [{ title: 'X' }]),
      result('discogs', [{ title: 'D' }])
    ])
    expect(tabs).toEqual(['discogs', 'xianyu', 'taobao'])
  })

  it('ignores empty, undefined, not_found and error results', () => {
    expect(getPlatformTabs([
      result('discogs', []),
      result('ebay'),
      { ...result('smartSearch'), status: 'error' },
      result('taobao', [{ name: 'H' }])
    ])).toEqual(['taobao'])
  })

  it('deduplicates repeated platforms', () => {
    expect(getPlatformTabs([
      result('discogs', [{ title: 'A' }]),
      result('discogs', [{ title: 'B' }])
    ])).toEqual(['discogs'])
  })

  it('returns an empty list for empty input', () => {
    expect(getPlatformTabs([])).toEqual([])
  })

  it('never returns a platform outside PLATFORMS', () => {
    const tabs = getPlatformTabs([result('discogs', [{ title: 'A' }])])
    expect(tabs.every(p => PLATFORMS.includes(p))).toBe(true)
  })
})

describe('detailColumns', () => {
  it('shows the same four columns in the required order for every platform', () => {
    expect(DETAIL_COLUMN_KINDS).toEqual(['title', 'image', 'price', 'link'])
    for (const platform of PLATFORMS) {
      expect(detailColumns(platform).map(col => col.kind)).toEqual(['title', 'image', 'price', 'link'])
      expect(detailColumns(platform).map(col => col.labelKey)).toEqual([
        'platformDetail.column.title',
        'platformDetail.column.image',
        'platformDetail.column.price',
        'platformDetail.column.link'
      ])
    }
  })

  it('labels the four columns with translated Chinese headers, never raw keys', () => {
    const headers: Record<DetailColumnKind, string> = {
      title: '标题', image: '图片', price: '价格', link: '跳转链接'
    }
    for (const [kind, header] of Object.entries(headers) as [DetailColumnKind, string][]) {
      expect(DETAIL_COLUMN_LABEL_KEYS[kind]).toBe(`platformDetail.column.${kind}`)
      expect(zh[DETAIL_COLUMN_LABEL_KEYS[kind]]).toBe(header)
    }
    const metadata = ['site', 'confidence', 'stage', 'editionScore', 'itemId',
      'shopName', 'paidCount', 'communityHave', 'communityWant']
    for (const platform of PLATFORMS) {
      const keys = detailColumns(platform).flatMap(col => [
        ...(col.keys ?? []),
        ...(col.priceKeys ?? []).map(price => price.key)
      ])
      expect(keys.some(key => metadata.includes(key))).toBe(false)
    }
  })

  it('maps each platform to its own raw keys and reuses the shared image column', () => {
    for (const platform of PLATFORMS) {
      expect(column(platform, 'image').keys).toEqual([platformTableImageColumn(platform)])
    }
    expect(column('discogs', 'title').keys).toEqual(['title'])
    expect(column('discogs', 'price').priceKeys).toBeUndefined()
    expect(column('discogs', 'link').keys).toEqual(['uri'])
    expect(column('discogs', 'link').origin).toBe(DISCOGS_WEB_ORIGIN)
    expect(column('ebay', 'price').priceKeys).toEqual([{ key: 'priceValue', currencyKey: 'priceCurrency' }])
    expect(column('ebay', 'link').keys).toEqual(['itemWebUrl'])
    expect(column('smartSearch', 'title').keys).toEqual(['name', 'title'])
    expect(column('smartSearch', 'link').keys).toEqual(['link'])
    expect(column('xianyu', 'link').keys).toEqual(['url'])
    expect(column('taobao', 'link').keys).toEqual(['url'])
    expect(column('taobao', 'price').priceKeys).toEqual([{ key: 'priceCNY', currency: 'CNY' }])
  })

  it('leaves the shared raw-item contract intact (main process + 入库选图)', () => {
    expect(PLATFORM_TABLE_FIELDS.smartSearch).toContain('site')
    expect(PLATFORM_TABLE_FIELDS.smartSearch).toContain('confidence')
    expect(PLATFORM_TABLE_FIELDS.taobao).toContain('stage')
    expect(PLATFORM_TABLE_FIELDS.taobao).toContain('editionScore')
    expect(PLATFORM_TABLE_IMAGE_FIELDS.discogs).toBe('cover_image')
  })
})

describe('isSafeLink', () => {
  it('accepts absolute http(s) URLs', () => {
    expect(isSafeLink('https://example.com/release/1')).toBe(true)
    expect(isSafeLink('http://example.com')).toBe(true)
  })

  it('rejects relative paths such as Discogs uri values', () => {
    expect(isSafeLink('/release/24580325')).toBe(false)
  })

  it('rejects non-http schemes, malformed strings and non-strings', () => {
    expect(isSafeLink('javascript:alert(1)')).toBe(false)
    expect(isSafeLink('ftp://example.com/x')).toBe(false)
    expect(isSafeLink('file:///etc/passwd')).toBe(false)
    expect(isSafeLink('not a url')).toBe(false)
    expect(isSafeLink('')).toBe(false)
    expect(isSafeLink(42)).toBe(false)
    expect(isSafeLink(null)).toBe(false)
    expect(isSafeLink(undefined)).toBe(false)
  })

  it('rejects over-long values just like the main process', () => {
    expect(isSafeLink(`https://example.com/${'x'.repeat(4096)}`)).toBe(false)
  })
})

describe('formatRawValue', () => {
  it('renders missing values as a dash', () => {
    expect(formatRawValue(null)).toBe('—')
    expect(formatRawValue(undefined)).toBe('—')
    expect(formatRawValue('')).toBe('—')
  })

  it('renders booleans as Chinese yes/no', () => {
    expect(formatRawValue(true)).toBe('是')
    expect(formatRawValue(false)).toBe('否')
  })

  it('stringifies numbers and strings verbatim', () => {
    expect(formatRawValue(0)).toBe('0')
    expect(formatRawValue(159.19)).toBe('159.19')
    expect(formatRawValue('CD, Album')).toBe('CD, Album')
    expect(formatRawValue('  ')).toBe('  ')
  })
})

describe('firstRawValue / isBlankRawValue', () => {
  it('takes the first non-empty candidate', () => {
    expect(firstRawValue({ name: null, title: 'T' }, ['name', 'title'])).toBe('T')
    expect(firstRawValue({ name: '', title: 'T' }, ['name', 'title'])).toBe('T')
    expect(firstRawValue({ name: '  ', title: 'T' }, ['name', 'title'])).toBe('T')
    expect(firstRawValue({ name: NaN, title: 'T' }, ['name', 'title'])).toBe('T')
  })

  it('keeps zero and false but skips nullish, blank and non-finite values', () => {
    expect(firstRawValue({ a: 0, b: false }, ['a'])).toBe(0)
    expect(firstRawValue({ a: false }, ['a'])).toBe(false)
    expect(isBlankRawValue(null)).toBe(true)
    expect(isBlankRawValue(undefined)).toBe(true)
    expect(isBlankRawValue('  ')).toBe(true)
    expect(isBlankRawValue(Infinity)).toBe(true)
    expect(isBlankRawValue(0)).toBe(false)
    expect(isBlankRawValue(false)).toBe(false)
  })

  it('returns null for missing keys or no candidates', () => {
    expect(firstRawValue({}, ['title'])).toBeNull()
    expect(firstRawValue({ title: 'T' })).toBeNull()
    expect(firstRawValue({ title: 'T' }, [])).toBeNull()
  })
})

describe('detailImageUrl', () => {
  const image = column('discogs', 'image')

  it('returns only safe absolute image URLs', () => {
    expect(detailImageUrl({ cover_image: 'https://img.discogs.com/a.jpg' }, image)).toBe('https://img.discogs.com/a.jpg')
    expect(detailImageUrl({ cover_image: 'http://img.discogs.com/a.jpg' }, image)).toBe('http://img.discogs.com/a.jpg')
  })

  it('rejects empty, relative, unsafe, private and over-long values', () => {
    expect(detailImageUrl({ cover_image: '' }, image)).toBeNull()
    expect(detailImageUrl({ cover_image: '/a.jpg' }, image)).toBeNull()
    expect(detailImageUrl({ cover_image: 'javascript:alert(1)' }, image)).toBeNull()
    expect(detailImageUrl({ cover_image: 'http://192.168.1.4/a.jpg' }, image)).toBeNull()
    expect(detailImageUrl({ cover_image: `https://example.com/${'x'.repeat(4096)}` }, image)).toBeNull()
    expect(detailImageUrl({}, image)).toBeNull()
  })
})

describe('detailPrice', () => {
  const price = (platform: Platform) => column(platform, 'price')

  it('prefers the verbatim scraped label for 智能搜索', () => {
    const item: RawItem = { priceText: '￥24,200', price: 168, priceCurrency: 'JPY' }
    expect(detailPrice(item, price('smartSearch'))).toBe('￥24,200')
  })

  it('falls back to a numeric price with its currency code', () => {
    expect(detailPrice({ price: 168, priceCurrency: 'JPY' }, price('smartSearch'))).toBe('168 USD')
    expect(detailPrice({ priceValue: 175, priceCurrency: 'USD' }, price('ebay'))).toBe('175 USD')
    expect(detailPrice({ priceCNY: 168 }, price('taobao'))).toBe('168 CNY')
    expect(detailPrice({ priceCNY: 168 }, price('xianyu'))).toBe('168 CNY')
    expect(detailPrice({ priceValue: 159.19 }, price('ebay'))).toBe('159.19')
  })

  it('ignores invalid currency codes, non-numeric and non-positive values', () => {
    expect(detailPrice({ priceValue: 175, priceCurrency: 'US Dollar' }, price('ebay'))).toBe('175')
    expect(detailPrice({ priceCNY: 'abc' }, price('taobao'))).toBe('—')
    expect(detailPrice({ priceCNY: 0 }, price('taobao'))).toBe('—')
    expect(detailPrice({ priceCNY: -1 }, price('taobao'))).toBe('—')
    expect(detailPrice({ priceCNY: null }, price('taobao'))).toBe('—')
  })

  it('only accepts a string verbatim label and falls through otherwise', () => {
    expect(detailPrice({ priceText: 0, price: 168 }, price('smartSearch'))).toBe('168 USD')
    expect(detailPrice({ priceText: false, price: 168 }, price('smartSearch'))).toBe('168 USD')
    expect(detailPrice({ priceText: '  ', price: 168 }, price('smartSearch'))).toBe('168 USD')
  })

  it('shows a dash for platforms without a price field or with no value', () => {
    expect(detailPrice({ title: 'X' }, price('discogs'))).toBe('—')
    expect(detailPrice({}, price('smartSearch'))).toBe('—')
  })
})

describe('resolveDetailLink / detailLink', () => {
  const origin = 'https://www.discogs.com'

  it('canonicalizes absolute http(s) URLs', () => {
    expect(resolveDetailLink('https://example.com/release/1')).toBe('https://example.com/release/1')
    expect(resolveDetailLink('http://example.com')).toBe('http://example.com/')
    // Only relative paths are resolved against the column's origin.
    expect(resolveDetailLink('https://www.discogs.com/release/1', origin))
      .toBe('https://www.discogs.com/release/1')
    expect(resolveDetailLink('http://www.discogs.com/release/1', origin))
      .toBe('https://www.discogs.com/release/1')
    expect(resolveDetailLink('https:www.discogs.com/release/1', origin))
      .toBe('https://www.discogs.com/release/1')
  })

  it('resolves Discogs relative uri against its fixed origin', () => {
    expect(resolveDetailLink('/release/24580325', origin)).toBe('https://www.discogs.com/release/24580325')
    expect(detailLink({ uri: '/release/24580325' }, column('discogs', 'link')))
      .toBe('https://www.discogs.com/release/24580325')
  })

  it('rejects protocol-relative, foreign, unsafe and malformed values', () => {
    expect(resolveDetailLink('//evil.com/x', origin)).toBeNull()
    expect(resolveDetailLink('https://evil.com/x', origin)).toBeNull()
    expect(resolveDetailLink('https://www.discogs.com:8443/release/1', origin)).toBeNull()
    // The default http port is normalized away before the protocol upgrade.
    expect(resolveDetailLink('http://www.discogs.com:80/release/1', origin))
      .toBe('https://www.discogs.com/release/1')
    expect(resolveDetailLink('https://user:pw@www.discogs.com/release/1', origin)).toBeNull()
    expect(resolveDetailLink('http://192.168.1.4:8080/admin')).toBeNull()
    expect(resolveDetailLink('https://user:pw@shop.example/x')).toBeNull()
    expect(resolveDetailLink('javascript:alert(1)', origin)).toBeNull()
    expect(resolveDetailLink('/a b', origin)).toBeNull()
    expect(resolveDetailLink('/a\\b', origin)).toBeNull()
    expect(resolveDetailLink(`/release/${'x'.repeat(4096)}`, origin)).toBeNull()
    expect(resolveDetailLink(42, origin)).toBeNull()
    expect(resolveDetailLink(null, origin)).toBeNull()
    expect(resolveDetailLink('/release/1')).toBeNull()
  })

  it('does not resolve relative values on platforms without an origin', () => {
    expect(detailLink({ url: '/release/1' }, column('taobao', 'link'))).toBeNull()
    expect(detailLink({ url: 'https://item.taobao.com/a' }, column('taobao', 'link')))
      .toBe('https://item.taobao.com/a')
    expect(detailLink({ link: null }, column('smartSearch', 'link'))).toBeNull()
  })
})

describe('capRows / nextDetailRowLimit', () => {
  it('defaults to 8 rows for every channel', () => {
    expect(DEFAULT_DETAIL_ROWS).toBe(8)
    expect(capRows([1, 2, 3])).toEqual({ shown: [1, 2, 3], hidden: 0 })
    const atCap = Array.from({ length: DEFAULT_DETAIL_ROWS }, (_, i) => i)
    expect(capRows(atCap)).toEqual({ shown: atCap, hidden: 0 })
  })

  it('folds the remaining rows and reports the hidden count', () => {
    const all = Array.from({ length: 1000 }, (_, i) => i)
    const { shown, hidden } = capRows(all)
    expect(shown).toHaveLength(DEFAULT_DETAIL_ROWS)
    expect(hidden).toBe(992)
    expect(shown[0]).toBe(0)
    expect(shown[7]).toBe(7)
  })

  it('honours a custom cap and handles empty input', () => {
    expect(capRows([1, 2, 3, 4], 2)).toEqual({ shown: [1, 2], hidden: 2 })
    expect(capRows([])).toEqual({ shown: [], hidden: 0 })
  })

  it('expands in bounded chunks, stops at the total and never passes the hard cap', () => {
    expect(MAX_DETAIL_ROWS).toBe(50)
    expect(DETAIL_ROWS_CHUNK).toBe(MAX_DETAIL_ROWS - DEFAULT_DETAIL_ROWS)
    expect(nextDetailRowLimit(DEFAULT_DETAIL_ROWS, 1000)).toBe(MAX_DETAIL_ROWS)
    expect(nextDetailRowLimit(MAX_DETAIL_ROWS, 1000)).toBe(MAX_DETAIL_ROWS)
    expect(nextDetailRowLimit(DEFAULT_DETAIL_ROWS, 20)).toBe(20)
    expect(nextDetailRowLimit(20, 20)).toBe(20)
    expect(nextDetailRowLimit(DEFAULT_DETAIL_ROWS, 3)).toBe(3)
    expect(nextDetailRowLimit(0, 0)).toBe(0)
  })
})

describe('PlatformDetailPanel collapsed rows', () => {
  const rows = (count: number): RawItem[] => Array.from({ length: count }, (_, i) => ({
    title: `商品 ${i + 1}`, priceCNY: 100 + i, url: null, coverUrl: null
  }))

  const render = (items: RawItem[]): string => renderToStaticMarkup(
    createElement(I18nProvider, null,
      createElement(PlatformDetailPanel, {
        id: 'panel', catalogNumber: 'C', results: [result('taobao', items)]
      })
    )
  )

  const rowCount = (html: string): number => (html.match(/<tr>/g) ?? []).length - 1

  it('renders four Chinese headers and only 8 rows plus an expand button', () => {
    const html = render(rows(12))
    expect(html).toContain('标题</th>')
    expect(html).toContain('图片</th>')
    expect(html).toContain('价格</th>')
    expect(html).toContain('跳转链接</th>')
    expect(rowCount(html)).toBe(8)
    expect(html).toContain('再显示 4 条')
    expect(html).toContain('100 CNY')
    expect(html).not.toContain('收起')
  })

  it('shows no expand control when the channel has at most 8 rows', () => {
    const html = render(rows(5))
    expect(rowCount(html)).toBe(5)
    expect(html).not.toContain('detail-rows-toggle')
    expect(html).not.toContain('detail-rows-hint')
  })

  it('offers only up to the hard cap on very large channels', () => {
    const html = render(rows(1500))
    expect(rowCount(html)).toBe(DEFAULT_DETAIL_ROWS)
    expect(html).toContain(`再显示 ${DETAIL_ROWS_CHUNK} 条`)
  })
})

describe('platformListLinks', () => {
  const rows: RawItem[] = [{ title: 'A' }]

  it('derives the standard keyword-only links for Discogs and eBay', () => {
    expect(platformListLinks('discogs', 'SICP-6480', [result('discogs', rows)])).toEqual([
      { id: 'discogs', label: 'Discogs', url: 'https://www.discogs.com/search/?q=SICP-6480' }
    ])
    expect(platformListLinks('ebay', 'SICP-6480', [result('ebay', rows)])).toEqual([
      { id: 'ebay', label: 'eBay',
        url: 'https://www.ebay.com/sch/i.html?_nkw=SICP-6480&_sacat=0&_from=R40&_trksid=m570.l1313' }
    ])
  })

  it('filters smart-search sites to checked templates in canonical order', () => {
    const links = platformListLinks('smartSearch', 'SICP-6480', [result('smartSearch', rows)],
      ['ndl', 'kojima', 'kojima', 'neowing', 'yahooJina', 'unknown' as SmartSearchSite])
    expect(links.map(link => link.id)).toEqual(['kojima', 'yahooJina', 'ndl'])
    expect(links[0].url).toBe('https://kojimarokuon.com/search/?q=SICP-6480')
    expect(links[1].url).toBe('https://search.yahoo.co.jp/search?p=%22SICP-6480%22')
    expect(links[1].label).toBe('Yahoo! JAPAN 検索')
    expect(links[2].url).toBe('https://ndlsearch.ndl.go.jp/search?cs=bib&keyword=SICP-6480')
    expect(platformListLinks('smartSearch', 'SICP-6480', [])).toEqual([])
  })

  it('marks the Taobao link as the native 拍立淘 view', () => {
    const captured: QueryResult = { ...result('taobao', rows), listUrl: 'https://s.taobao.com/search?q=cover' }
    expect(platformListLinks('taobao', 'C', [captured])).toEqual([
      { id: 'taobao', label: '淘宝', url: 'https://s.taobao.com/search?q=cover', nativeView: true }
    ])
    // An archived row without listUrl must not hide the live result page.
    expect(platformListLinks('taobao', 'C', [result('taobao', rows), captured])).toEqual([
      { id: 'taobao', label: '淘宝', url: 'https://s.taobao.com/search?q=cover', nativeView: true }
    ])
    for (const listUrl of [undefined, null, 'https://login.taobao.com/x', 'http://127.0.0.1/x']) {
      expect(platformListLinks('taobao', 'C', [{ ...result('taobao', rows), listUrl }])).toEqual([
        { id: 'taobao', label: '淘宝', url: TAOBAO_IMAGE_SEARCH_URL, nativeView: true }
      ])
    }
  })

  it('has no Xianyu link and only produces openable, encoded URLs', () => {
    expect(platformListLinks('xianyu', 'C', [result('xianyu', rows)])).toEqual([])
    const sites: SmartSearchSite[] = ['kojima', 'cdjapan', 'yahooJina', 'ndl']
    for (const platform of PLATFORMS) {
      for (const link of platformListLinks(platform, '限定版 A/B & C', [], sites)) {
        expect(isOpenableExternalUrl(link.url)).toBe(true)
        expect(link.url).not.toContain('限定版')
        expect(link.url).not.toContain(' ')
      }
    }
  })
})

describe('PlatformDetailPanel list links', () => {
  const render = (results: QueryResult[], smartSearchSites: SmartSearchSite[] = []): string => renderToStaticMarkup(
    createElement(I18nProvider, null,
      createElement(PlatformDetailPanel, {
        id: 'panel', catalogNumber: 'SICP-6480', results, smartSearchSites
      })
    )
  )

  it('renders the Discogs list link between the tabs and the table', () => {
    const html = render([result('discogs', [{ title: 'A' }])])
    expect(html).toContain('列表页跳转')
    expect(html).toContain('href="https://www.discogs.com/search/?q=SICP-6480"')
    expect(html).toContain('打开列表页')
    expect(html).toContain('aria-label="Discogs 打开列表页"')
    const tabs = html.indexOf('platform-detail-tabs')
    const links = html.indexOf('platform-detail-list-links')
    const table = html.indexOf('platform-detail-table-scroll')
    expect(tabs).toBeGreaterThanOrEqual(0)
    expect(links).toBeGreaterThan(tabs)
    expect(table).toBeGreaterThan(links)
  })

  it('renders one link per checked smart-search site', () => {
    const html = render([result('smartSearch', [{ title: 'A' }])], ['kojima', 'cdjapan'])
    expect((html.match(/class="platform-detail-list-link"/g) ?? []).length).toBe(2)
    expect(html).toContain('href="https://kojimarokuon.com/search/?q=SICP-6480"')
    expect(html).toContain('href="https://www.cdjapan.co.jp/searchuni?q=SICP-6480"')
    expect(html).toContain('Kojima Rokuon')
    expect(html).toContain('CDJapan')
    expect(render([result('smartSearch', [{ title: 'A' }])])).not.toContain('platform-detail-list-links')
  })

  it('has no list-link area for Xianyu and marks Taobao as the native view', () => {
    expect(render([result('xianyu', [{ title: 'A' }])])).not.toContain('platform-detail-list-links')
    const taobao = render([result('taobao', [{ title: 'A' }])])
    expect(taobao).toContain('href="https://s.taobao.com/"')
    expect(taobao).toContain('data-native-view="true"')
  })

  it('keeps eBay, Discogs and smart-search as external search pages', () => {
    expect(render([result('ebay', [{ title: 'A' }])])).toContain(
      'href="https://www.ebay.com/sch/i.html?_nkw=SICP-6480&amp;_sacat=0&amp;_from=R40&amp;_trksid=m570.l1313"')
    expect(render([result('ebay', [{ title: 'A' }])])).not.toContain('data-native-view')
    expect(render([result('discogs', [{ title: 'A' }])])).not.toContain('data-native-view')
    expect(render([result('smartSearch', [{ title: 'A' }])], ['kojima'])).not.toContain('data-native-view')
  })
})

describe('TaobaoListDialog', () => {
  const render = (): string => renderToStaticMarkup(
    createElement(I18nProvider, null,
      createElement(TaobaoListDialog, {
        catalogNumber: 'SICP-6480',
        onClose: () => {},
        onUnavailable: () => {}
      })
    )
  )

  it('renders the bounds slot for the local 拍立淘 browser view', () => {
    const html = render()
    expect(html).toContain('class="taobao-list-overlay"')
    expect(html).toContain('class="taobao-list-view-slot"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('本次拍立淘搜索结果页')
    expect(html).toContain('SICP-6480')
    expect(html).toContain('class="taobao-list-back"')
    expect(html).toContain('返回列表页')
    expect(html).not.toContain('platform-list-row')
  })

  it('renders the back button next to close in the top bar', () => {
    const html = render()
    const bar = html.slice(html.indexOf('class="taobao-list-bar"'), html.indexOf('class="taobao-list-view-slot"'))
    expect(bar).toContain('class="taobao-list-back"')
    expect(bar.indexOf('taobao-list-back')).toBeLessThan(bar.indexOf('taobao-list-close'))
    expect((html.match(/class="taobao-list-back"/g) ?? []).length).toBe(1)
  })
})


describe('offline 淘宝 list fallback', () => {
  it('projects cached rawItems through the detail-table rules', () => {
    const rows: RawItem[] = [
      { title: '拍立淘 1', priceCNY: 168, url: 'https://item.taobao.com/item.htm?id=1' },
      { title: '拍立淘 2', priceCNY: 170, url: 'javascript:alert(1)' }
    ]
    expect(taobaoListFallbackItems([result('ebay', [{ title: 'other' }]), result('taobao', rows)])).toEqual([
      { title: '拍立淘 1', price: '168 CNY', link: 'https://item.taobao.com/item.htm?id=1' },
      { title: '拍立淘 2', price: '170 CNY', link: null }
    ])
    expect(taobaoListFallbackItems([result('taobao')])).toEqual([])
    // An archived/not_found taobao row must not hide the live rows behind it.
    expect(taobaoListFallbackItems([result('taobao'), result('taobao', rows)]).map(i => i.title))
      .toEqual(['拍立淘 1', '拍立淘 2'])
  })

  it('caps rows at MAX_DETAIL_ROWS', () => {
    const rows = Array.from({ length: 70 }, (_, i) => ({ title: `T${i}`, priceCNY: i + 1 }))
    expect(taobaoListFallbackItems([result('taobao', rows)])).toHaveLength(MAX_DETAIL_ROWS)
  })

  const render = (items: readonly TaobaoFallbackItem[]): string => renderToStaticMarkup(
    createElement(I18nProvider, null,
      createElement(TaobaoListFallback, {
        catalogNumber: 'SICP-6480',
        items,
        onClose: () => {},
        onOpenExternal: () => {}
      })
    )
  )

  it('shows cached products when the local session view is unavailable', () => {
    const html = render([
      { title: '拍立淘 1', price: '168 CNY', link: 'https://item.taobao.com/item.htm?id=1' },
      { title: '拍立淘 2', price: '170 CNY', link: null }
    ])
    expect((html.match(/class="taobao-fallback-row"/g) ?? []).length).toBe(2)
    expect(html).toContain('拍立淘 1')
    expect(html).toContain('168 CNY')
    expect(html).toContain('来自本次搜索结果缓存')
    expect((html.match(/class="taobao-fallback-row-link"/g) ?? []).length).toBe(1)
    expect(html).toContain('aria-modal="true"')
  })

  it('shows the unavailable hint when there are no cached rows', () => {
    expect(render([])).toContain('当前没有可展示的拍立淘结果页')
  })
})
