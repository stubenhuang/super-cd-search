import { describe, it, expect } from 'vitest'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'
import { SMART_SEARCH_SITES } from '../src/shared/smart-search'

/** Real product-link shapes observed on each retailer. */
const PRODUCT_LINKS: Record<string, string> = {
  kojima: 'https://kojimarokuon.com/products/some-album',
  cdjapan: 'https://www.cdjapan.co.jp/product/UICD-6234',
  surugaya: 'https://www.suruga-ya.jp/product/detail/120020028?tenpo_cd=400342',
  yahoo: 'https://auctions.yahoo.co.jp/jp/auction/g1172857254',
  yahoo_closed: 'https://auctions.yahoo.co.jp/jp/auction/g1172857254',
  mercari: 'https://jp.mercari.com/item/m42541185442'
}

describe('LLM search source configs', () => {
  it('provides a complete config for all six web sites', () => {
    expect(Object.keys(LLM_SEARCH_SOURCE_CONFIGS).sort()).toEqual([...SMART_SEARCH_SITES].sort())
    for (const site of SMART_SEARCH_SITES) {
      const config = LLM_SEARCH_SOURCE_CONFIGS[site]
      expect(config.site).toBe(site)
      expect(config.tag).toBe(`queries.${site}`)
      expect(config.baseUrl.startsWith('https://')).toBe(true)
      expect(config.searchUrl('X-1').startsWith(config.baseUrl)).toBe(true)
      expect(config.headers).toBeTypeOf('object')
      if (config.structuredSource) expect(config.wait).toBeUndefined()
      else expect(config.wait).toBeTypeOf('function')
      expect(config.productLinkPattern).toBeInstanceOf(RegExp)
      // The site signature is now the channel's cache context, not a per-site one.
      expect(config).not.toHaveProperty('cacheContext')
    }
  })

  it('marks only the four jp-market sites as structured with detail fetch', () => {
    for (const site of SMART_SEARCH_SITES) {
      const config = LLM_SEARCH_SOURCE_CONFIGS[site]
      if (['surugaya', 'yahoo', 'yahoo_closed', 'mercari'].includes(site)) {
        expect(config.structuredSource, site).toBe(site)
        expect(config.detailFetch).toBe('jpMarket')
      } else {
        expect(config.structuredSource, site).toBeUndefined()
        expect(config.detailFetch).toBeUndefined()
      }
    }
  })

  it('builds catalog-specific URLs for both acceptance numbers', () => {
    for (const catalog of ['UICD-6234', 'SICP-6480']) {
      for (const site of SMART_SEARCH_SITES) {
        const url = LLM_SEARCH_SOURCE_CONFIGS[site].searchUrl(catalog)
        expect(url).toContain(catalog)
        expect(url.startsWith('https://')).toBe(true)
      }
      expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.searchUrl(catalog)).toBe(
        `https://www.cdjapan.co.jp/searchuni?q=${catalog}`
      )
      expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.searchUrl(catalog, 2)).toBe(
        `https://www.cdjapan.co.jp/searchuni?q=${catalog}&page=2`
      )
      expect(LLM_SEARCH_SOURCE_CONFIGS.surugaya.searchUrl(catalog)).toBe(
        `https://www.suruga-ya.jp/search?category=&search_word=${catalog}`
      )
      expect(LLM_SEARCH_SOURCE_CONFIGS.yahoo.searchUrl(catalog)).toBe(
        `https://auctions.yahoo.co.jp/search/search?p=${catalog}`
      )
      expect(LLM_SEARCH_SOURCE_CONFIGS.yahoo_closed.searchUrl(catalog)).toBe(
        `https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=${catalog}`
      )
      expect(LLM_SEARCH_SOURCE_CONFIGS.mercari.searchUrl(catalog)).toBe(
        `https://jp.mercari.com/search?keyword=${catalog}`
      )
    }
    expect(LLM_SEARCH_SOURCE_CONFIGS.mercari.searchUrl('限定版')).toContain('%E9%99%90%E5%AE%9A%E7%89%88')
  })

  it('accepts the product-link shapes found on the live pages', () => {
    for (const site of SMART_SEARCH_SITES) {
      const config = LLM_SEARCH_SOURCE_CONFIGS[site]
      expect(config.productLinkPattern.test(PRODUCT_LINKS[site]), site).toBe(true)
      // Never mistake the search page itself for a product detail link.
      expect(config.productLinkPattern.test(config.searchUrl('UICD-6234')), site).toBe(false)
    }
  })

  it('keeps only the product-detail path and the retailer host in the whitelist', () => {
    expect(LLM_SEARCH_SOURCE_CONFIGS.kojima.productLinkPattern.test(
      'https://kojimarokuon.com/products/some-album?variant=1'
    )).toBe(true)
    expect(LLM_SEARCH_SOURCE_CONFIGS.kojima.productLinkPattern.test(
      'https://evil.example/products/some-album'
    )).toBe(false)
    expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.productLinkPattern.test(
      'https://www.cdjapan.co.jp/product/UICD-6234/extra'
    )).toBe(false)
    expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.headers).toEqual({})
    expect(LLM_SEARCH_SOURCE_CONFIGS.kojima.headers['Accept-Language']).toContain('ja')
    expect(LLM_SEARCH_SOURCE_CONFIGS.surugaya.productLinkPattern.test(
      'https://www.suruga-ya.jp/product/other/120020028'
    )).toBe(true)
    expect(LLM_SEARCH_SOURCE_CONFIGS.surugaya.productLinkPattern.test(
      'https://evil.example/product/detail/120020028'
    )).toBe(false)
    expect(LLM_SEARCH_SOURCE_CONFIGS.yahoo.productLinkPattern.test(
      'https://auctions.yahoo.co.jp/search/search/COCX-12345/0'
    )).toBe(false)
    expect(LLM_SEARCH_SOURCE_CONFIGS.mercari.productLinkPattern.test(
      'https://jp.mercari.com/search?keyword=COCX'
    )).toBe(false)
  })
})
