import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mocks, applyQueryDefaults, llmJson, COVER_URL, PRODUCT_URLS } from './helpers/llm-query-harness'

const extra = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock('../src/main/browser/pool', () => ({ browserPool: { acquire: mocks.mockAcquire, release: mocks.mockRelease } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))
vi.mock('../src/main/jp-market/search-page', () => ({ loadStructuredSearchContent: extra.load }))

import { runLlmSiteSearch } from '../src/main/queries/llm-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'

const config = LLM_SEARCH_SOURCE_CONFIGS.mercari

function content() {
  return {
    text: '[PRODUCT CARDS]\n1. ¥1900 | COCX-12345',
    pageUrl: 'https://jp.mercari.com/search?keyword=X-1',
    imageUrls: [COVER_URL],
    linkUrls: [PRODUCT_URLS.mercari],
    structuredData: []
  }
}

beforeEach(() => {
  applyQueryDefaults('cdjapan')
  vi.clearAllMocks()
  extra.load.mockResolvedValue(content())
})

describe('runLlmSiteSearch structured branch', () => {
  it('uses the jp-market loader instead of the Puppeteer fetch', async () => {
    mocks.mockChat.mockResolvedValue({ content: llmJson('mercari') })
    const result = await runLlmSiteSearch('X-1', undefined, config, { chat: mocks.mockChat } as never)

    expect(extra.load).toHaveBeenCalledWith(expect.objectContaining({
      source: 'mercari', catalogNumber: 'X-1', productLinkPattern: config.productLinkPattern
    }))
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(mocks.mockAcquire).not.toHaveBeenCalled()
    expect(result.link).toBe(PRODUCT_URLS.mercari)
    expect(result.coverUrl).toBe(COVER_URL)
    expect(mocks.mockChat.mock.calls[0][0][0].content).toContain('Site: メルカリ')
  })

  it('rejects an invented URL even on a structured site', async () => {
    mocks.mockChat.mockResolvedValue({ content: llmJson('mercari', { link: 'https://evil.example/item/m1' }) })
    const result = await runLlmSiteSearch('X-1', undefined, config, { chat: mocks.mockChat } as never)
    expect(result.link).toBeNull()
  })

  it('propagates a blocked/unavailable site error without asking the LLM', async () => {
    extra.load.mockRejectedValue(new Error('surugaya challenge (cookie needed)'))
    await expect(runLlmSiteSearch('X-1', undefined, config, { chat: mocks.mockChat } as never))
      .rejects.toThrow('cookie needed')
    expect(mocks.mockChat).not.toHaveBeenCalled()
  })
})
