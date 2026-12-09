import { describe, it, expect } from 'vitest'
import {
  DIRECT_PRODUCT_CONFIGS,
  SMART_SEARCH_SOURCE_CONFIGS,
  throttleOptions,
  type DeterministicSmartSearchSite
} from '../src/main/queries/smart-search-sources'
import { SMART_SEARCH_SITE_KINDS, LEGACY_SMART_SEARCH_SITES } from '../src/shared/smart-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'

const SITES = Object.keys(SMART_SEARCH_SOURCE_CONFIGS) as DeterministicSmartSearchSite[]

describe('smart-search source configs', () => {
  it('agrees with the shared kind table and keeps legacy sites separate', () => {
    expect([...SITES].sort()).toEqual(['ndl', 'neowing', 'yahooJina'])
    for (const site of SITES) {
      expect(SMART_SEARCH_SITE_KINDS[site]).toBe(SMART_SEARCH_SOURCE_CONFIGS[site].kind)
    }
    expect(Object.keys(LLM_SEARCH_SOURCE_CONFIGS).sort()).toEqual([...LEGACY_SMART_SEARCH_SITES].sort())
  })

  it('builds direct product URLs with the original catalog format', () => {
    expect(DIRECT_PRODUCT_CONFIGS.cdjapan.productUrl('MAR-223629')).toBe(
      'https://www.cdjapan.co.jp/product/MAR-223629'
    )
    expect(DIRECT_PRODUCT_CONFIGS.neowing.productUrl('AVCL-84153')).toBe(
      'https://www.neowing.co.jp/product/AVCL-84153'
    )
    expect(DIRECT_PRODUCT_CONFIGS.cdjapan.productLinkPattern.test(
      'https://www.cdjapan.co.jp/product/MAR-223629'
    )).toBe(true)
    expect(DIRECT_PRODUCT_CONFIGS.neowing.productLinkPattern.test(
      'https://www.neowing.co.jp/product/AVCL-84153/extra'
    )).toBe(false)
  })

  it('forwards a quoted Yahoo query through Jina Reader, never directly', () => {
    const url = SMART_SEARCH_SOURCE_CONFIGS.yahooJina.kind === 'reader'
      ? SMART_SEARCH_SOURCE_CONFIGS.yahooJina.searchUrl('MAR-223629') : ''
    expect(url).toBe('https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22MAR-223629%22')
    expect(url).toContain('%22')
    expect(SMART_SEARCH_SOURCE_CONFIGS.yahooJina.kind === 'reader' &&
      SMART_SEARCH_SOURCE_CONFIGS.yahooJina.allowedHosts).toContain('tower.jp')
  })

  it('uses any= and cnt=10 for NDL, with a bibliographic link whitelist', () => {
    const config = SMART_SEARCH_SOURCE_CONFIGS.ndl
    if (config.kind !== 'xml') throw new Error('ndl must be an xml source')
    expect(config.searchUrl('SICC-19060')).toBe(
      'https://ndlsearch.ndl.go.jp/api/opensearch?any=SICC-19060&cnt=10'
    )
    expect(config.productLinkPattern.test('https://ndlsearch.ndl.go.jp/books/R1')).toBe(true)
    expect(config.productLinkPattern.test('https://ndlsearch.ndl.go.jp/api/opensearch')).toBe(false)
  })

  it('keeps throttle bounds without any per-source timeout layer', () => {
    for (const site of SITES) {
      const config = SMART_SEARCH_SOURCE_CONFIGS[site]
      expect(config).not.toHaveProperty('timeoutMs')
      expect(config.throttle).not.toHaveProperty('timeoutMs')
      expect(config.throttle.minDelay).toBeLessThanOrEqual(config.throttle.maxDelay)
      expect(config.throttle.maxRetries).toBeGreaterThan(0)
    }
    for (const config of Object.values(DIRECT_PRODUCT_CONFIGS)) {
      expect(config).not.toHaveProperty('timeoutMs')
      expect(config.throttle).not.toHaveProperty('timeoutMs')
    }
    expect(SMART_SEARCH_SOURCE_CONFIGS.ndl.throttle.minDelay).toBeGreaterThanOrEqual(1000)
    expect(SMART_SEARCH_SOURCE_CONFIGS.yahooJina.throttle.minDelay).toBeGreaterThanOrEqual(2500)
  })

  it('passes every throttle option through to throttledFetch', () => {
    const config = SMART_SEARCH_SOURCE_CONFIGS.ndl
    expect(throttleOptions(config)).toEqual({
      minDelay: 1500, maxDelay: 2000,
      backoffDelays: [3000, 6000, 9000], maxRetries: 3
    })
  })
})
