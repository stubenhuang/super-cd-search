import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mocks, applyQueryDefaults, selectSites } from './helpers/llm-query-harness'

vi.mock('../src/main/settings', () => ({ getSetting: mocks.mockGetSetting, getSettings: mocks.mockGetSettings }))
vi.mock('../src/main/network/http-text', () => ({ fetchHttpText: mocks.mockFetchHttpText }))
vi.mock('../src/main/browser/fetch-html', () => ({ fetchPageHtml: mocks.mockFetchPageHtml }))
vi.mock('../src/main/llm/legacy-result', () => ({ legacySiteExtraction: () => null }))
vi.mock('../src/main/llm/client', () => ({ LLMClient: class { chat = mocks.mockChat } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))

import { querySmartSearch, smartSearchCacheContext } from '../src/main/queries/smart-search'
import { getCachedQueryResult } from '../src/main/queries/cache'
import { RateLimitError } from '../src/main/throttle'
import { SMART_SEARCH_SITE_LABELS } from '../src/shared/smart-search'
import { keepOnePerSite, orderCandidates, type SmartSiteCandidate } from '../src/main/llm/smart-search'

function respondByUrl(responses: Record<string, { status?: number; text: string }>) {
  mocks.mockFetchHttpText.mockImplementation(async (url: string) => {
    const hit = Object.entries(responses).find(([fragment]) => url.includes(fragment))
    return { text: hit?.[1].text ?? '', status: hit?.[1].status ?? 200, finalUrl: url }
  })
}

const NEOWING_HTML = `<html><head><meta property="og:title" content="管弦楽曲集 / Ravel"></head>
<body><div class="prod-spec"><dl><dt>商品番号</dt><dd>SICC-19060</dd>
<dt>発売日</dt><dd>2023/03/08</dd><dt>価格</dt><dd>3,000円</dd></dl></div></body></html>`

const CDJAPAN_HTML = `<html><head><meta property="og:title" content="あるアルバム"></head>
<body><div class="prod-spec"><table><tr><th>Catalog No.</th><td>FAMC-154</td></tr>
<tr><th>Release Date</th><td>2018/03/21</td></tr></table></div></body></html>`

const RSS = `<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
<item><title>管弦楽曲集</title><link>https://ndlsearch.ndl.go.jp/books/R1</link>
<dc:creator>Ravel, Maurice</dc:creator><dc:publisher>Sony Music Labels</dc:publisher>
<dc:date>2023</dc:date><dc:identifier>SICC-19060</dc:identifier></item></channel></rss>`

const READER_MD = `URL Source: https://search.yahoo.co.jp/search\nMarkdown Content:
1. [楽天ブックス](https://books.rakuten.co.jp/rb/1)
   品番 FAMC-154 JAN 4935228143702 販売元 KADOKAWA 13曲
2. [タワーレコード](https://tower.jp/item/1)
   規格品番 FAMC-154 SKU 4935228143702 発売日 2018/03/21`

beforeEach(() => { applyQueryDefaults() })
afterEach(() => { vi.useRealTimers() })

describe('mixed smart-search sites', () => {
  it('aggregates deterministic sites without Chrome or the LLM', async () => {
    selectSites(['neowing', 'ndl'])
    respondByUrl({
      '/product/SICC-19060': { text: NEOWING_HTML },
      opensearch: { text: RSS }
    })

    const result = await querySmartSearch('SICC-19060')

    expect(result).toMatchObject({ platform: 'smartSearch', status: 'found' })
    expect(result.rawItems?.map(row => row.site)).toEqual([
      SMART_SEARCH_SITE_LABELS.neowing,
      SMART_SEARCH_SITE_LABELS.ndl
    ])
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(mocks.mockChat).not.toHaveBeenCalled()
    expect(getCachedQueryResult('smartSearch', 'SICC-19060', 'neowing+ndl')).toEqual(result)
  })

  it('back-fills a Yahoo 品番 hint into both direct product pages for a JAN', async () => {
    selectSites(['cdjapan', 'yahooJina', 'neowing'])
    respondByUrl({
      'r.jina.ai': { text: READER_MD },
      '/product/FAMC-154': { text: CDJAPAN_HTML }
    })

    const result = await querySmartSearch('4935228143702')

    expect(result.status).toBe('found')
    const links = result.rawItems?.map(row => row.link).filter(Boolean) ?? []
    expect(links.some(link => String(link).includes('/product/FAMC-154'))).toBe(true)
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(mocks.mockChat).not.toHaveBeenCalled()
  })

  it('treats a 429-limited NDL site as a transient skip, never a cached full answer', async () => {
    selectSites(['neowing', 'ndl'])
    respondByUrl({ '/product/SICC-19060': { text: NEOWING_HTML } })
    const respond = mocks.mockFetchHttpText.getMockImplementation()!
    mocks.mockFetchHttpText.mockImplementation(async (url: string) => {
      if (url.includes('opensearch')) {
        throw new RateLimitError('Rate limited by ndlsearch.ndl.go.jp after 3 retries')
      }
      return respond(url)
    })

    const result = await querySmartSearch('SICC-19060')

    expect(result.status).toBe('found')
    expect(result.rawItems?.map(row => row.site)).toEqual([SMART_SEARCH_SITE_LABELS.neowing])
    expect(getCachedQueryResult('smartSearch', 'SICC-19060', 'neowing+ndl')).toBeNull()
  })

  it('reports a distinct error when the only selected site is rate limited', async () => {
    selectSites(['ndl'])
    mocks.mockFetchHttpText.mockRejectedValue(
      new RateLimitError('Rate limited by ndlsearch.ndl.go.jp after 3 retries')
    )

    const result = await querySmartSearch('SICC-19060')

    expect(result).toMatchObject({ platform: 'smartSearch', status: 'error' })
    expect(result.error).toContain('Smart search temporarily rate limited: ndl')
    expect(result.error).not.toContain('Manual intervention')
    expect(getCachedQueryResult('smartSearch', 'SICC-19060', 'ndl')).toBeNull()
  })

  it('keeps the cache context and canonical ordering stable with new sites', () => {
    expect(smartSearchCacheContext(['ndl', 'kojima', 'neowing'])).toBe('ndl+kojima+neowing')
    const candidate = (site: SmartSiteCandidate['site'], confidence: number): SmartSiteCandidate => ({
      site, confidence, name: null, artist: null, priceMin: null, priceMax: null,
      coverUrl: null, link: null, rawItem: {}
    })
    const ordered = orderCandidates([
      candidate('ndl', 0.9), candidate('neowing', 0.95), candidate('ndl', 0.99)
    ])
    expect(ordered.map(item => item.site)).toEqual(['neowing', 'ndl'])
    expect(keepOnePerSite(ordered)).toHaveLength(2)
  })
})
