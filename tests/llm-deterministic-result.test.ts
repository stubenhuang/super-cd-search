import { describe, it, expect } from 'vitest'
import { legacySiteExtraction } from '../src/main/llm/legacy-result'
import { normalizeCatalogNumber, rankStructuredItems } from '../src/main/llm/structured-result'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'
import type { SearchPageContent } from '../src/main/parser/search-html'
import type { ProductItem } from '../src/main/jp-market/types'

const config = LLM_SEARCH_SOURCE_CONFIGS.cdjapan
const link = 'https://www.cdjapan.co.jp/product/SICP-6480'

function content(text: string, linkUrls: string[] = [link]): SearchPageContent {
  return {
    text,
    pageUrl: config.searchUrl('SICP-6480'),
    imageUrls: [],
    linkUrls,
    structuredData: []
  }
}

function extraction(text: string, linkUrls?: string[], catalog = 'SICP-6480') {
  return legacySiteExtraction({
    site: 'cdjapan',
    content: content(text, linkUrls),
    catalogNumber: catalog,
    searchUrl: config.searchUrl(catalog),
    productLinkPattern: config.productLinkPattern
  })
}

describe('legacySiteExtraction', () => {
  it('extracts an exact catalog hit with the whitelisted product link and price', () => {
    const result = extraction('<div class="card"><h3>■SICP-6480■ PINK FLOYD / ANIMALS</h3><span>￥2,980</span></div>')
    expect(result).toMatchObject({ found: true, confidence: 0.9, link, priceMin: 2980, priceCurrency: 'JPY' })
    expect(result?.name).toContain('PINK FLOYD')
  })

  it('returns an explicit no-match when the catalog is absent', () => {
    expect(extraction('<h3>YAMAHA CINE-DSP CHECK DISC</h3>')).toMatchObject({ found: false, confidence: 0, link: null })
  })

  it('leaves the LLM fallback for a hit without a usable product link', () => {
    expect(extraction('<h3>■SICP-6480■ PINK FLOYD</h3>', ['https://www.cdjapan.co.jp/searchuni?q=SICP-6480'])).toBeNull()
  })

  it('normalizes full-width catalog numbers', () => {
    const result = extraction('<h3>■ＳＩＣＰ－６４８０■ PINK FLOYD</h3>')
    expect(result).toMatchObject({ found: true, link })
  })

  it('rejects short/invalid catalog inputs', () => {
    expect(normalizeCatalogNumber('ＡＢ－１２')).toBe('AB12')
    expect(extraction('<h3>■SICP-6480■</h3>', [link], 'X')).toMatchObject({ found: false })
  })
})

describe('rankStructuredItems', () => {
  const item = (title: string): ProductItem => ({
    source: 'yahoo', id: title, title, price: 1000, currency: 'JPY',
    url: 'https://auctions.yahoo.co.jp/jp/auction/abc', imageUrl: null,
    condition: null, seller: null, bidCount: null, buyNowPrice: null,
    endTime: null, status: null, extra: {}
  })

  it('puts exact catalog matches first without reordering the rest', () => {
    const ranked = rankStructuredItems([item('unrelated'), item('★COCX-12345★'), item('another')], 'COCX-12345')
    expect(ranked.map(i => i.title)).toEqual(['★COCX-12345★', 'unrelated', 'another'])
  })
})
