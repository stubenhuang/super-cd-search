import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mocks, applyQueryDefaults, COVER_URL, PRODUCT_URLS } from './helpers/llm-query-harness'
import { structuredSiteExtraction } from '../src/main/llm/structured-result'
import type { JpPageResult } from '../src/main/jp-market/types'

const extra = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock('../src/main/browser/pool', () => ({ browserPool: { acquire: mocks.mockAcquire, release: mocks.mockRelease } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))
vi.mock('../src/main/jp-market/search-page', () => ({ loadStructuredSearchResult: extra.load }))

import { runLlmSiteSearch } from '../src/main/queries/llm-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'

const config = LLM_SEARCH_SOURCE_CONFIGS.mercari
const catalogNumber = 'COCX-12345'
const searchUrl = `https://jp.mercari.com/search?keyword=${catalogNumber}`

function pageResult(title: string, link: string): JpPageResult {
  return {
    source: 'mercari',
    url: searchUrl,
    ok: true,
    totalResults: 1,
    elapsedMs: 1,
    via: 'http',
    items: [{
      source: 'mercari', id: 'm1', title, price: 1900, currency: 'JPY', url: link,
      imageUrl: COVER_URL, condition: null, seller: null, bidCount: null,
      buyNowPrice: null, endTime: null, status: null, extra: {}
    }]
  }
}

function content() {
  return {
    text: `[PRODUCT CARDS]\n1. ¥1900 | ${catalogNumber}`,
    pageUrl: searchUrl,
    imageUrls: [COVER_URL],
    linkUrls: [PRODUCT_URLS.mercari],
    structuredData: []
  }
}

/** Deterministic card → extraction, still filtered by the same URL whitelist. */
function extraction(title: string, link = PRODUCT_URLS.mercari) {
  return structuredSiteExtraction({
    site: 'mercari', result: pageResult(title, link), content: content(),
    catalogNumber, searchUrl, productLinkPattern: config.productLinkPattern
  })
}

beforeEach(() => {
  applyQueryDefaults('cdjapan')
  vi.clearAllMocks()
  extra.load.mockResolvedValue({ content: content(), extraction: extraction(`【${catalogNumber}】 Test Album`) })
})

describe('runLlmSiteSearch structured branch', () => {
  it('uses the jp-market loader instead of the Puppeteer fetch or the LLM', async () => {
    const result = await runLlmSiteSearch(catalogNumber, undefined, config, { chat: mocks.mockChat } as never)

    expect(extra.load).toHaveBeenCalledWith(expect.objectContaining({
      source: 'mercari', catalogNumber, productLinkPattern: config.productLinkPattern
    }))
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(mocks.mockAcquire).not.toHaveBeenCalled()
    expect(mocks.mockChat).not.toHaveBeenCalled()
    expect(result.found).toBe(true)
    expect(result.confidence).toBe(0.98)
    expect(result.link).toBe(PRODUCT_URLS.mercari)
    expect(result.coverUrl).toBe(COVER_URL)
    expect(result.priceMin).toBe(1900)
  })

  it('propagates a blocked/unavailable site error without asking the LLM', async () => {
    extra.load.mockRejectedValue(new Error('surugaya challenge (cookie needed)'))
    await expect(runLlmSiteSearch(catalogNumber, undefined, config, { chat: mocks.mockChat } as never))
      .rejects.toThrow('cookie needed')
    expect(mocks.mockChat).not.toHaveBeenCalled()
  })
})

describe('structuredSiteExtraction deterministic matching', () => {
  it('accepts an exact catalog-number card even with full-width characters', () => {
    const found = extraction('★ＣＯＣＸ－１２３４５★ テストアルバム')
    expect(found.found).toBe(true)
    expect(found.confidence).toBe(0.98)
    expect(found.priceCurrency).toBe('JPY')
  })

  it('rejects a fuzzy card that does not contain the catalog number', () => {
    const none = extraction('YAMAHA CINE-DSP CHECK DISC')
    expect(none.found).toBe(false)
    expect(none.confidence).toBe(0)
    expect(none.link).toBeNull()
  })

  it('rejects a card whose link is not in the page whitelist', () => {
    const invented = extraction(`【${catalogNumber}】 Test Album`, 'https://evil.example/item/m1')
    expect(invented.found).toBe(false)
    expect(invented.link).toBeNull()
  })
})
