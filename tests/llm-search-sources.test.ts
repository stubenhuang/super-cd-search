import { describe, it, expect } from 'vitest'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'
import { LEGACY_SMART_SEARCH_SITES } from '../src/shared/smart-search'
import type { LegacySmartSearchSite } from '../src/shared/types'

const SITES = Object.keys(LLM_SEARCH_SOURCE_CONFIGS) as LegacySmartSearchSite[]

/** Real product-link shapes observed on each retailer. */
const PRODUCT_LINKS: Record<string, string> = {
  kojima: 'https://kojimarokuon.com/products/some-album',
  cdjapan: 'https://www.cdjapan.co.jp/product/UICD-6234'
}

describe('LLM search source configs', () => {
  it('provides a config for every selectable web site', () => {
    expect(Object.keys(LLM_SEARCH_SOURCE_CONFIGS).sort()).toEqual([...SITES].sort())
    for (const site of SITES) {
      const config = LLM_SEARCH_SOURCE_CONFIGS[site]
      expect(config.site).toBe(site)
      expect(config.tag).toBe(`queries.${site}`)
      expect(config.baseUrl.startsWith('https://')).toBe(true)
      expect(config.searchUrl('X-1').startsWith(config.baseUrl)).toBe(true)
      expect(config.headers).toBeTypeOf('object')
      expect(config.wait).toBeTypeOf('function')
      expect(config.productLinkPattern).toBeInstanceOf(RegExp)
      expect(config).not.toHaveProperty('cacheContext')
    }
  })

  it('builds catalog-specific URLs for both acceptance numbers', () => {
    for (const catalog of ['UICD-6234', 'SICP-6480']) {
      for (const site of SITES) {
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
      expect(LLM_SEARCH_SOURCE_CONFIGS.kojima.searchUrl(catalog)).toBe(
        `https://kojimarokuon.com/search/?q=${catalog}`
      )
    }
    expect(LLM_SEARCH_SOURCE_CONFIGS.kojima.searchUrl('限定版')).toContain('%E9%99%90%E5%AE%9A%E7%89%88')
  })

  it('keeps only the two Chrome-rendered sites in the legacy table', () => {
    expect([...SITES].sort()).toEqual([...LEGACY_SMART_SEARCH_SITES].sort())
    for (const site of SITES) expect(LLM_SEARCH_SOURCE_CONFIGS[site].kind).toBe('html')
  })

  it('accepts the product-link shapes found on the live pages', () => {
    for (const site of SITES) {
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
  })
})
