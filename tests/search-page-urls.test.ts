import { describe, it, expect } from 'vitest'
import {
  SMART_SEARCH_SITE_SEARCH_URLS,
  cdjapanSearchUrl,
  discogsSearchUrl,
  ebaySearchUrl,
  kojimaSearchUrl,
  ndlSearchUrl,
  ndlWebSearchUrl,
  normalizeTaobaoListPageUrl,
  yahooJinaSearchUrl,
  yahooWebSearchUrl
} from '../src/shared/search-page-urls'
import { isOpenableExternalUrl } from '../src/shared/url-safety'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'
import { SMART_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/smart-search-sources'

const CATALOG = 'SICP-6480'

describe('search-page URL templates', () => {
  it('uses only the catalog keyword for Discogs and eBay', () => {
    expect(discogsSearchUrl(CATALOG)).toBe('https://www.discogs.com/search/?q=SICP-6480')
    expect(ebaySearchUrl(CATALOG)).toBe(
      'https://www.ebay.com/sch/i.html?_nkw=SICP-6480&_sacat=0&_from=R40&_trksid=m570.l1313')
    expect(discogsSearchUrl(CATALOG)).not.toContain('type=release')
  })

  it('keeps the smart-search site templates byte-for-byte', () => {
    expect(kojimaSearchUrl(CATALOG)).toBe('https://kojimarokuon.com/search/?q=SICP-6480')
    expect(cdjapanSearchUrl(CATALOG)).toBe('https://www.cdjapan.co.jp/searchuni?q=SICP-6480')
    expect(yahooJinaSearchUrl(CATALOG)).toBe(
      'https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22SICP-6480%22')
    expect(ndlSearchUrl(CATALOG)).toBe(
      'https://ndlsearch.ndl.go.jp/api/opensearch?any=SICP-6480&cnt=10')
  })

  it('uses browsable search pages for the Reader/XML sources', () => {
    expect(yahooWebSearchUrl(CATALOG)).toBe(
      'https://search.yahoo.co.jp/search?p=%22SICP-6480%22')
    expect(ndlWebSearchUrl(CATALOG)).toBe(
      'https://ndlsearch.ndl.go.jp/search?cs=bib&keyword=SICP-6480')
    expect(SMART_SEARCH_SITE_SEARCH_URLS.yahooJina).toBe(yahooWebSearchUrl)
    expect(SMART_SEARCH_SITE_SEARCH_URLS.ndl).toBe(ndlWebSearchUrl)
    expect(SMART_SEARCH_SITE_SEARCH_URLS.yahooJina?.(CATALOG)).not.toContain('r.jina.ai')
    expect(SMART_SEARCH_SITE_SEARCH_URLS.ndl?.(CATALOG)).not.toContain('/api/opensearch')
  })

  it('appends the CDJapan page parameter only past page one', () => {
    expect(cdjapanSearchUrl(CATALOG, 1)).toBe('https://www.cdjapan.co.jp/searchuni?q=SICP-6480')
    expect(cdjapanSearchUrl(CATALOG, 2)).toBe('https://www.cdjapan.co.jp/searchuni?q=SICP-6480&page=2')
  })

  it('percent-encodes catalog numbers with special characters', () => {
    const catalog = '限定版 A/B & C'
    const enc = encodeURIComponent(catalog)
    expect(discogsSearchUrl(catalog)).toBe(`https://www.discogs.com/search/?q=${enc}`)
    expect(ebaySearchUrl(catalog)).toBe(
      `https://www.ebay.com/sch/i.html?_nkw=${enc}&_sacat=0&_from=R40&_trksid=m570.l1313`)
    expect(kojimaSearchUrl(catalog)).toBe(`https://kojimarokuon.com/search/?q=${enc}`)
    expect(cdjapanSearchUrl(catalog)).toBe(`https://www.cdjapan.co.jp/searchuni?q=${enc}`)
    expect(yahooJinaSearchUrl(catalog)).toBe(
      `https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22${enc}%22`)
    expect(ndlSearchUrl(catalog)).toBe(`https://ndlsearch.ndl.go.jp/api/opensearch?any=${enc}&cnt=10`)
    expect(yahooWebSearchUrl(catalog)).toBe(
      `https://search.yahoo.co.jp/search?p=%22${enc}%22`)
    expect(ndlWebSearchUrl(catalog)).toBe(
      `https://ndlsearch.ndl.go.jp/search?cs=bib&keyword=${enc}`)
  })

  it('is the single source of truth for the main-process config tables', () => {
    expect(LLM_SEARCH_SOURCE_CONFIGS.kojima.searchUrl).toBe(kojimaSearchUrl)
    expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.searchUrl).toBe(cdjapanSearchUrl)
    expect((SMART_SEARCH_SOURCE_CONFIGS.yahooJina as { searchUrl: unknown }).searchUrl).toBe(yahooJinaSearchUrl)
    expect((SMART_SEARCH_SOURCE_CONFIGS.ndl as { searchUrl: unknown }).searchUrl).toBe(ndlSearchUrl)
  })

  it('exposes only sites that have a search-page template', () => {
    expect(Object.keys(SMART_SEARCH_SITE_SEARCH_URLS).sort()).toEqual(
      ['cdjapan', 'kojima', 'ndl', 'yahooJina'])
    expect(SMART_SEARCH_SITE_SEARCH_URLS.neowing).toBeUndefined()
    for (const template of Object.values(SMART_SEARCH_SITE_SEARCH_URLS)) {
      expect(isOpenableExternalUrl(template?.(CATALOG))).toBe(true)
    }
  })
})

describe('normalizeTaobaoListPageUrl', () => {
  it('accepts the image-search entry page and a captured result page', () => {
    expect(normalizeTaobaoListPageUrl('https://s.taobao.com/')).toBe('https://s.taobao.com/')
    expect(normalizeTaobaoListPageUrl('https://s.taobao.com/search?q=cover')).toBe(
      'https://s.taobao.com/search?q=cover')
    expect(normalizeTaobaoListPageUrl('https://www.tmall.com/list.htm')).toBe(
      'https://www.tmall.com/list.htm')
  })

  it('rejects unsafe, login, unrelated-host and overlong values', () => {
    const rejected = [
      null, undefined, 42, '', 'not a url', 'javascript:alert(1)', 'file:///etc/passwd',
      'http://localhost/x', 'http://192.168.1.4/admin', 'http://127.0.0.1:8080/x',
      'https://login.taobao.com/member/login.jhtml', 'https://login.m.tmall.com/x',
      'https://user:pass@s.taobao.com/x', 'https://s.taobao.com.evil.example/x',
      'http://s.taobao.com/search?q=cover', 'https://s.taobao.com:8080/search?q=cover',
      `https://s.taobao.com/${'x'.repeat(5000)}`
    ]
    for (const value of rejected) expect(normalizeTaobaoListPageUrl(value)).toBeNull()
  })

  it('keeps only stable params and rejects non-list pages', () => {
    expect(normalizeTaobaoListPageUrl(
      'https://s.taobao.com/search?q=cover&x5secdata=abc&spm=a1.b2&_u=xyz')).toBe(
      'https://s.taobao.com/search?q=cover')
    expect(normalizeTaobaoListPageUrl(
      'https://s.taobao.com/search?q=cover&x5step=1&_tb_token_=abc&ttid=xyz')).toBe(
      'https://s.taobao.com/search?q=cover')
    expect(normalizeTaobaoListPageUrl('https://www.tmall.com/list.htm?spm=x')).toBe(
      'https://www.tmall.com/list.htm')
    expect(normalizeTaobaoListPageUrl(
      'https://s.taobao.com/search?q=SICP%206480&tab=mall&spm=a1.b2')).toBe(
      'https://s.taobao.com/search?q=SICP%206480&tab=mall')
    expect(normalizeTaobaoListPageUrl(
      'https://s.taobao.com/search?imgsearch=1&imgfile=abc&x5secdata=deadbeef')).toBe(
      'https://s.taobao.com/search?imgsearch=1&imgfile=abc')
    // A query made only of tokens would be an empty keyword search page.
    expect(normalizeTaobaoListPageUrl('https://s.taobao.com/search?x5secdata=deadbeef')).toBeNull()
    for (const value of [
      'https://h5api.m.taobao.com/h5/mtop.taobao.pailitao/1.0/',
      'https://item.taobao.com/item.htm?id=1',
      'https://s.taobao.com/member/login.jhtml',
      'https://www.taobao.com/api/search',
      'https://s.taobao.com/#/search?q=cover&x5secdata=deadbeef'
    ]) expect(normalizeTaobaoListPageUrl(value)).toBeNull()
  })
})
