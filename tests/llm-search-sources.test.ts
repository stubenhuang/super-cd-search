import { describe, it, expect } from 'vitest'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'
import { LLM_SEARCH_PLATFORMS } from '../src/shared/search-sources'

/** Real product-link shapes observed on each retailer. */
const PRODUCT_LINKS = {
  kojima: 'https://kojimarokuon.com/products/some-album',
  hmv: 'https://www.hmv.co.jp/product/1',
  yahoo: 'https://store.shopping.yahoo.co.jp/y-furusato/1230066.html',
  cdjapan: 'https://www.cdjapan.co.jp/product/UICD-6234',
  tower: 'https://tower.jp/item/588401'
}

describe('LLM search source configs', () => {
  it('provides a complete config for all five channels', () => {
    expect(Object.keys(LLM_SEARCH_SOURCE_CONFIGS).sort()).toEqual([...LLM_SEARCH_PLATFORMS].sort())
    for (const platform of LLM_SEARCH_PLATFORMS) {
      const config = LLM_SEARCH_SOURCE_CONFIGS[platform]
      expect(config.platform).toBe(platform)
      expect(config.tag).toBe(`queries.${platform}`)
      expect(config.wait).toBeTypeOf('function')
      expect(config.productLinkPattern).toBeInstanceOf(RegExp)
    }
  })

  it('builds catalog-specific URLs for both acceptance numbers', () => {
    for (const catalog of ['UICD-6234', 'SICP-6480']) {
      for (const platform of LLM_SEARCH_PLATFORMS) {
        const url = LLM_SEARCH_SOURCE_CONFIGS[platform].searchUrl(catalog)
        expect(url).toContain(catalog)
        expect(url.startsWith('https://')).toBe(true)
      }
      expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.searchUrl(catalog)).toBe(
        `https://www.cdjapan.co.jp/searchuni?q=${catalog}`
      )
      expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.searchUrl(catalog, 2)).toBe(
        `https://www.cdjapan.co.jp/searchuni?q=${catalog}&page=2`
      )
      expect(LLM_SEARCH_SOURCE_CONFIGS.yahoo.searchUrl(catalog)).toBe(
        `https://shopping.yahoo.co.jp/search?p=${catalog}`
      )
    }
  })

  it('accepts the product-link shapes found on the live pages', () => {
    for (const platform of LLM_SEARCH_PLATFORMS) {
      const config = LLM_SEARCH_SOURCE_CONFIGS[platform]
      expect(config.productLinkPattern.test(PRODUCT_LINKS[platform]), platform).toBe(true)
      // Never mistake the search page itself for a product detail link.
      expect(config.productLinkPattern.test(config.searchUrl('UICD-6234')), platform).toBe(false)
    }
  })

  it('keeps the original cache namespaces for the three full-context sources', () => {
    expect(LLM_SEARCH_SOURCE_CONFIGS.kojima.cacheContext).toBe('full')
    expect(LLM_SEARCH_SOURCE_CONFIGS.hmv.cacheContext).toBe('full')
    expect(LLM_SEARCH_SOURCE_CONFIGS.yahoo.cacheContext).toBe('full')
    expect(LLM_SEARCH_SOURCE_CONFIGS.cdjapan.cacheContext).toBeUndefined()
    expect(LLM_SEARCH_SOURCE_CONFIGS.tower.cacheContext).toBeUndefined()
  })
})
