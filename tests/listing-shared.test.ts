import { describe, it, expect } from 'vitest'
import type { ArchivedListing, ListingTabSnapshot } from '../src/shared/listing'
import {
  accountPartition,
  compactCatalogKey,
  discogsReleaseUrl,
  emptyBrowserState,
  filterArchivedListings,
  formatListingQuantity,
  formatListingTime,
  isAllowedListingUrl,
  listingMatchesQuery,
  mergeAccountTabs,
  nextUnlistedCatalog,
  parseListingTimeInput,
  normalizeListingAccounts,
  normalizeTabState,
  sanitizeAccountId,
  sortArchivedByTime,
  listingEffectiveTime
} from '../src/shared/listing'
import { parseListedFlag, parseNumericCell } from '../src/shared/feishu'
import {
  buildListingCopyValue,
  buildListingDetailText,
  buildListingReferencePrices,
  buildListingTitleText,
  formatListingPrice,
  formatReferencePrice
} from '../src/shared/listing-copy'
import { DETAIL_TEXT_STOCK_NOTE } from '../src/shared/details'
import type { QueryResult } from '../src/shared/types'

function result(platform: QueryResult['platform'], extra: Partial<QueryResult> = {}): QueryResult {
  return {
    platform,
    name: 'Animals',
    artist: 'Pink Floyd',
    priceMin: 10,
    priceMax: 20,
    coverUrl: 'https://img.example/cover.jpg',
    link: 'https://example.com/item',
    status: 'found',
    ...extra
  }
}

function item(extra: Partial<ArchivedListing> = {}): ArchivedListing {
  return {
    catalogNumber: 'SICP-6480',
    name: 'Animals',
    artist: 'Pink Floyd',
    coverUrl: 'https://img.example/cover.jpg',
    coverFileToken: null,
    condition: '良好',
    stockLocation: 'xy-1',
    status: 'found',
    details: {
      label: 'EMI', format: 'CD', country: 'Japan', released: '1977', genre: 'Rock'
    },
    results: [result('discogs'), result('ebay', { priceMin: 30, priceMax: 40 })],
    createdAt: null,
    priceCNY: 88,
    priceUSD: 12.5,
    quantity: 3,
    lastUpdated: null,
    listed: false,
    recordId: 'rec-1',
    ...extra
  }
}

describe('listing shared helpers', () => {
  it('creates filesystem-safe partition ids', () => {
    expect(sanitizeAccountId(' 淘宝 主店 A ')).toBe('a')
    expect(sanitizeAccountId('Taobao-Main_01')).toBe('taobao-main_01')
    expect(sanitizeAccountId('!!')).toBe('')
    expect(accountPartition('taobao-a')).toBe('persist:listing-taobao-a')
  })

  it('allows only marketplace-owned hosts', () => {
    expect(isAllowedListingUrl('https://seller.taobao.com/')).toBe(true)
    expect(isAllowedListingUrl('https://login.taobao.com/member/login.jhtml')).toBe(true)
    expect(isAllowedListingUrl('https://www.goofish.com/publish')).toBe(true)
    expect(isAllowedListingUrl('https://g.earch.alicdn.com/a.jpg')).toBe(true)
    expect(isAllowedListingUrl('about:blank')).toBe(true)
    expect(isAllowedListingUrl('https://evil.com/')).toBe(false)
    expect(isAllowedListingUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedListingUrl('not a url')).toBe(false)
    expect(isAllowedListingUrl('https://nottaobao.com/')).toBe(false)
  })

  it('allows Discogs hosts but not lookalikes', () => {
    expect(isAllowedListingUrl('https://www.discogs.com/release/24580325')).toBe(true)
    expect(isAllowedListingUrl('https://api.discogs.com/oauth/authorize')).toBe(true)
    expect(isAllowedListingUrl('https://www.discogs.com.evil.com/release/1')).toBe(false)
  })

  it('accepts Discogs accounts with a safe default URL', () => {
    const accounts = normalizeListingAccounts([
      { id: 'discogs-1', platform: 'discogs', label: '主号', publishUrl: 'https://evil.com/' }
    ])
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.platform).toBe('discogs')
    expect(accounts[0]?.publishUrl).toBe('https://www.discogs.com/')
  })

  it('normalizes accounts defensively', () => {
    expect(normalizeListingAccounts(undefined)).toEqual([])
    expect(normalizeListingAccounts('nope')).toEqual([])
    const accounts = normalizeListingAccounts([
      { id: 'TB Main', platform: 'taobao', label: '主店', publishUrl: 'https://seller.taobao.com/' },
      { id: 'tb-main', platform: 'xianyu', label: '重复 id', publishUrl: 'https://www.goofish.com/' },
      { id: 'shop-2', platform: 'xianyu', label: '闲鱼号', publishUrl: 'javascript:alert(1)' },
      { id: 'shop-3', platform: 'unknown', label: '非法平台', publishUrl: '' },
      null
    ])
    expect(accounts).toHaveLength(2)
    expect(accounts[0]).toEqual({
      id: 'tb-main', platform: 'taobao', label: '主店', publishUrl: 'https://seller.taobao.com/'
    })
    expect(accounts[1]?.publishUrl).toBe('https://www.goofish.com/')
  })

  it('normalizes persisted tabs and fixes stale active ids', () => {
    expect(normalizeTabState(null)).toEqual({ version: 1, accounts: {} })
    const raw = {
      version: 1,
      accounts: {
        'tb-a': {
          tabs: [
            { id: 't1', accountId: 'tb-a', url: 'https://seller.taobao.com/', title: '卖家中心' },
            { id: 't2', accountId: 'tb-a', url: 'https://evil.com/', title: 'bad' },
            { id: 't2', accountId: 'tb-a', url: 'https://www.goofish.com/', title: 'dup' }
          ],
          activeTabId: 'missing'
        }
      }
    }
    const state = normalizeTabState(raw)
    const account = state.accounts['tb-a']
    expect(account?.tabs).toHaveLength(2)
    expect(account?.activeTabId).toBe('t1')
    expect(account?.tabs[0]?.title).toBe('卖家中心')
  })

  it('merges tab snapshots without mutating the input', () => {
    const base = normalizeTabState(null)
    const snapshots: ListingTabSnapshot[] = [
      { id: 'a', accountId: 'tb-a', url: 'https://seller.taobao.com/', title: 'A' }
    ]
    const merged = mergeAccountTabs(base, 'tb-a', snapshots, 'a')
    expect(merged.accounts['tb-a']?.activeTabId).toBe('a')
    expect(base.accounts['tb-a']).toBeUndefined()
    expect(mergeAccountTabs(base, '', snapshots, null).accounts['']).toBeUndefined()
  })

  it('builds an empty browser state and filters listings', () => {
    expect(emptyBrowserState().open).toBe(false)
    expect(listingMatchesQuery(item(), 'animals')).toBe(true)
    expect(listingMatchesQuery(item(), 'SICP')).toBe(true)
    expect(listingMatchesQuery(item(), '  ')).toBe(true)
    expect(listingMatchesQuery(item(), 'nothing')).toBe(false)
  })
})

describe('listing filters, catalog keys and time', () => {
  const base = { query: '', onlyUnlisted: false, fromMs: null, toMs: null }

  it('matches catalog numbers whether or not the hyphen is typed', () => {
    const target = item({ catalogNumber: 'VRST-213' })
    expect(listingMatchesQuery(target, 'VRST213')).toBe(true)
    expect(listingMatchesQuery(target, 'vrst213')).toBe(true)
    expect(listingMatchesQuery(target, 'vrst 213')).toBe(true)
    expect(listingMatchesQuery(target, 'VRST-213')).toBe(true)
    expect(listingMatchesQuery(item({ catalogNumber: 'VRST213' }), 'VRST-213')).toBe(true)
    expect(listingMatchesQuery(target, 'VRST999')).toBe(false)
    expect(listingMatchesQuery(target, 'Animals')).toBe(true)
    expect(compactCatalogKey('vrst – 213')).toBe('VRST213')
  })

  it('filters by listed state and creation-time range', () => {
    const a = item({ catalogNumber: 'A-1', createdAt: 1000, listed: false })
    const b = item({ catalogNumber: 'B-1', createdAt: 2000, listed: true })
    const c = item({ catalogNumber: 'C-1', createdAt: null, listed: false })
    const rows = [a, b, c]
    const names = (list: typeof rows): string[] => list.map(row => row.catalogNumber)

    expect(names(filterArchivedListings(rows, { ...base, onlyUnlisted: true }))).toEqual(['A-1', 'C-1'])
    expect(names(filterArchivedListings(rows, { ...base, fromMs: 1500, toMs: 2500 }))).toEqual(['B-1'])
    expect(names(filterArchivedListings(rows, { ...base, toMs: 1500 }))).toEqual(['A-1'])
    expect(names(filterArchivedListings(rows, { ...base, fromMs: 500, query: 'VRST213' }))).toEqual([])
    expect(names(sortArchivedByTime(rows))).toEqual(['A-1', 'B-1', 'C-1'])
  })

  it('parses second-precision datetime-local inputs', () => {
    expect(parseListingTimeInput('')).toBeNull()
    expect(parseListingTimeInput('not a date')).toBeNull()
    expect(parseListingTimeInput('2026-01-02T03:04:05')).toBe(new Date(2026, 0, 2, 3, 4, 5).getTime())
  })

  it('formats local second-precision timestamps and parses listed flags', () => {
    expect(formatListingTime(null)).toBe('—')
    expect(formatListingTime(Number.NaN)).toBe('—')
    expect(formatListingTime(new Date(2026, 0, 2, 3, 4, 5).getTime())).toBe('2026-01-02 03:04:05')
    expect(parseListedFlag(true)).toBe(true)
    expect(parseListedFlag('已上架')).toBe(true)
    expect(parseListedFlag([{ text: 'true', type: 'text' }])).toBe(true)
    expect(parseListedFlag('false')).toBe(false)
    expect(parseListedFlag(undefined)).toBe(false)
  })
})

describe('listing copy helpers', () => {
  it('formats prices with both currencies', () => {
    expect(formatListingPrice(10, 10, 'USD', null)).toBe('$10.00')
    expect(formatListingPrice(10, 20, 'USD', null)).toBe('$10.00 - $20.00')
    expect(formatListingPrice(null, 12, 'USD', null)).toBe('$12.00')
    expect(formatListingPrice(null, null, 'USD', null)).toBe('—')
    expect(formatListingPrice(10, 10, 'CNY', 7)).toBe('¥70.00')
    expect(formatListingPrice(10, 10, 'CNY', null)).toBe('$10.00')
    expect(formatListingPrice(Number.NaN, Infinity, 'USD', null)).toBe('—')
  })

  it('builds title, detail and reference price copy', () => {
    const target = item()
    expect(buildListingTitleText(target)).toBe('Pink Floyd Animals 专辑')
    expect(buildListingTitleText(item({ artist: null }))).toBe('Animals 专辑')
    expect(buildListingTitleText(item({ name: null, artist: null }))).toBe('')

    const detail = buildListingDetailText({ item: target, currency: 'CNY', rate: 7 })
    expect(detail).toBe([
      'Pink Floyd Animals',
      '',
      '品相: 良好',
      '',
      '目录号: SICP-6480',
      '厂牌: EMI',
      '格式: CD',
      '类型: Rock',
      '国家: Japan',
      '发行时间: 1977',
      '',
      DETAIL_TEXT_STOCK_NOTE,
      '',
      '编号: xy-1'
    ].join('\n'))
    // 复制详情首行保持纯标题，不带「复制标题」的「专辑」后缀。
    expect(detail.split('\n')[0]).toBe('Pink Floyd Animals')
    // Missing attributes are dashes, never skipped rows.
    expect(buildListingDetailText({
      item: item({ condition: null, stockLocation: null, details: {
        label: null, format: null, country: null, released: null, genre: null
      } }),
      currency: 'CNY',
      rate: 7
    })).toContain('品相: —\n\n目录号: SICP-6480')
    // Prices must not leak into the marketplace description.
    expect(detail).not.toContain('参考价格')
    expect(detail).not.toContain('¥70.00')
    // 数量 is a read-only left-panel row, never part of 复制详情.
    expect(buildListingDetailText({
      item: item({ quantity: 9 }), currency: 'CNY', rate: 7
    })).toEqual(detail)

    // 参考价格 now comes from the two manual Feishu columns, not platform rows.
    expect(buildListingReferencePrices(target).map(line => [line.key, line.text])).toEqual([
      ['domestic', '¥88.00'],
      ['international', '$12.50']
    ])
    expect(formatReferencePrice(null, 'CNY')).toBe('—')
    expect(formatReferencePrice(Number.NaN, 'USD')).toBe('—')
  })
})

describe('formatListingQuantity', () => {
  it('shows positive integer counts verbatim', () => {
    expect(formatListingQuantity(1)).toBe('1')
    expect(formatListingQuantity(3)).toBe('3')
  })

  it('hides values outside the dialog\'s positive-integer domain', () => {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2,
      null, undefined, NaN, Infinity, '3', { text: '3' }]) {
      expect(formatListingQuantity(value)).toBeNull()
    }
  })
})

describe('parseNumericCell', () => {
  it('joins text-cell segments, which together form one string', () => {
    expect(parseNumericCell(3)).toBe(3)
    expect(parseNumericCell(' 3.5 ')).toBe(3.5)
    expect(parseNumericCell([{ text: '1' }, { text: '2' }])).toBe(12)
    expect(parseNumericCell([{ text: '88' }, { text: '.5' }])).toBe(88.5)
  })

  it('degrades empty, malformed and negative cells to null', () => {
    for (const value of [null, undefined, '', 'bad', -1, NaN, Infinity,
      [{ text: '-2' }], ['', { text: 'bad' }]]) {
      expect(parseNumericCell(value)).toBeNull()
    }
  })

  it('falls back to the first numeric segment of a mixed rich-text cell', () => {
    expect(parseNumericCell([{ text: '88' }, { text: '元' }])).toBe(88)
    expect(parseNumericCell(['bad', { text: '4' }])).toBe(4)
    // Only one numeric-looking segment may act as a fallback.
    expect(parseNumericCell([{ text: '2023' }, { text: '-01' }])).toBeNull()
    expect(parseNumericCell([{ text: '2023' }, { text: '年' }, { text: '5' }])).toBeNull()
  })
})

describe('effective listing time', () => {
  it('prefers the app-stamped last update and falls back to creation time', () => {
    expect(listingEffectiveTime(item())).toBeNull()
    expect(listingEffectiveTime(item({ createdAt: 1000 }))).toBe(1000)
    expect(listingEffectiveTime(item({ createdAt: 1000, lastUpdated: 2000 }))).toBe(2000)
    expect(listingEffectiveTime(item({ createdAt: 1000, lastUpdated: Number.NaN }))).toBe(1000)
  })

  it('filters and sorts by effective time, so toggling 已上架 cannot move a row', () => {
    const items = [
      item({ catalogNumber: 'B', createdAt: 1000, lastUpdated: 3000 }),
      item({ catalogNumber: 'A', createdAt: 2000 }),
      item({ catalogNumber: 'C', createdAt: 500, lastUpdated: 1500 })
    ]
    expect(sortArchivedByTime(items).map(entry => entry.catalogNumber)).toEqual(['C', 'A', 'B'])
    expect(filterArchivedListings(items, {
      query: '', onlyUnlisted: false, fromMs: 1500, toMs: 2500
    }).map(entry => entry.catalogNumber)).toEqual(['A', 'C'])
  })
})

describe('discogsReleaseUrl', () => {
  const discogsResult = (extra: Partial<QueryResult> = {}): QueryResult => ({
    platform: 'discogs',
    name: 'Animals',
    artist: 'Pink Floyd',
    priceMin: 10,
    priceMax: 20,
    coverUrl: null,
    link: null,
    status: 'found',
    ...extra
  })

  it('canonicalizes the restored release link', () => {
    expect(discogsReleaseUrl({ results: [discogsResult({ link: 'https://www.discogs.com/release/24580325' })] }))
      .toBe('https://www.discogs.com/release/24580325')
    expect(discogsReleaseUrl({ results: [discogsResult({ link: 'https://discogs.com/release/999/?ref=search' })] }))
      .toBe('https://www.discogs.com/release/999')
  })

  it('rejects external, non-https and non-release links', () => {
    for (const link of [
      'https://evil.com/release/1',
      'http://www.discogs.com/release/1',
      'https://www.discogs.com.evil.com/release/1',
      'https://www.discogs.com/master/123',
      'javascript:alert(1)'
    ]) {
      expect(discogsReleaseUrl({ results: [discogsResult({ link })] })).toBeNull()
    }
  })

  it('falls back to raw scraper rows', () => {
    expect(discogsReleaseUrl({ results: [discogsResult({ rawItems: [{ uri: '/release/777' }] })] }))
      .toBe('https://www.discogs.com/release/777')
    expect(discogsReleaseUrl({ results: [discogsResult({ rawItems: [{ id: 888 }] })] }))
      .toBe('https://www.discogs.com/release/888')
    expect(discogsReleaseUrl({
      results: [discogsResult({ rawItems: [{ releaseUrl: 'https://www.discogs.com/release/999' }] })]
    })).toBe('https://www.discogs.com/release/999')
  })

  it('returns null when no usable Discogs release exists', () => {
    expect(discogsReleaseUrl({ results: [] })).toBeNull()
    expect(discogsReleaseUrl({ results: [result('ebay')] })).toBeNull()
    expect(discogsReleaseUrl({ results: [discogsResult({ rawItems: [{ id: 'not-a-number' }] })] })).toBeNull()
    expect(discogsReleaseUrl({ results: [discogsResult({ status: 'not_found', link: null })] })).toBeNull()
  })
})

describe('clickable listing row copy', () => {
  it('copies prices as bare two-decimal numbers and a trimmed stock location', () => {
    const target = item({ priceCNY: 88, priceUSD: 12.5, stockLocation: '  xy-1  ' })
    expect(buildListingCopyValue(target, 'domestic')).toBe('88.00')
    expect(buildListingCopyValue(target, 'international')).toBe('12.50')
    expect(buildListingCopyValue(target, 'stockLocation')).toBe('xy-1')
    // Currency symbols stay on screen, never on the clipboard.
    expect(buildListingCopyValue(target, 'domestic')).not.toMatch(/[¥$]/)
    expect(buildListingCopyValue(target, 'international')).not.toMatch(/[¥$]/)
  })

  it('returns null for empty cells so a dash is never copied', () => {
    const target = item({ priceCNY: null, priceUSD: Number.NaN, stockLocation: '   ' })
    expect(buildListingCopyValue(target, 'domestic')).toBeNull()
    expect(buildListingCopyValue(target, 'international')).toBeNull()
    expect(buildListingCopyValue(target, 'stockLocation')).toBeNull()
    expect(buildListingCopyValue(item({ stockLocation: null }), 'stockLocation')).toBeNull()
  })

  it('keeps zero prices, which are valid values', () => {
    const target = item({ priceCNY: 0, priceUSD: 0 })
    expect(buildListingCopyValue(target, 'domestic')).toBe('0.00')
    expect(buildListingCopyValue(target, 'international')).toBe('0.00')
  })
})

describe('nextUnlistedCatalog', () => {
  const order = ['A-1', 'B-2', 'C-3', 'D-4']

  it('returns the next unlisted product after the current one', () => {
    expect(nextUnlistedCatalog(order, 'A-1', new Set(['A-1']))).toBe('B-2')
  })

  it('skips listed products even when 仅显示未上架 is unchecked', () => {
    expect(nextUnlistedCatalog(order, 'A-1', new Set(['A-1', 'B-2', 'C-3']))).toBe('D-4')
  })

  it('returns null at the end of the list', () => {
    expect(nextUnlistedCatalog(order, 'C-3', new Set(['C-3', 'D-4']))).toBeNull()
    expect(nextUnlistedCatalog(order, 'D-4', new Set(['D-4']))).toBeNull()
  })

  it('returns null when the current product is not in the frozen order', () => {
    expect(nextUnlistedCatalog(order, 'MISSING', new Set())).toBeNull()
  })
})
