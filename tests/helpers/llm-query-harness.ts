import { vi } from 'vitest'
import { clearAllCaches } from '../../src/main/queries/cache'
import type { LlmSearchPlatform } from '../../src/shared/search-sources'

/**
 * Shared wiring for the five LLM-backed query suites. Each test file declares
 * its own vi.mock lines (vitest resolves those relative to the calling file),
 * pointing at the mocks exported here.
 */
export const mocks = {
  mockGetSetting: vi.fn(),
  mockAcquire: vi.fn(),
  mockRelease: vi.fn(),
  mockChat: vi.fn(),
  mockConvert: vi.fn(async (amount: number) => amount),
  mockGoto: vi.fn(),
  mockContent: vi.fn(),
  mockWaitForNetworkIdle: vi.fn(),
  mockSetExtraHTTPHeaders: vi.fn()
}

export const fullLlmSettings = {
  enabled: true,
  apiBaseUrl: 'https://api.example.com/v1',
  apiKey: 'key',
  model: 'model',
  platformEnabled: {
    discogs: true,
    ebay: true,
    kojima: true,
    hmv: true,
    yahoo: true,
    cdjapan: true,
    tower: true
  }
}

export const COVER_URL = 'https://st.example.com/cover.jpg'

export const PRODUCT_URLS: Record<LlmSearchPlatform, string> = {
  kojima: 'https://kojimarokuon.com/products/test-album',
  hmv: 'https://www.hmv.co.jp/en/product/detail/123',
  yahoo: 'https://shopping.yahoo.co.jp/products/test-album',
  cdjapan: 'https://www.cdjapan.co.jp/product/X-1',
  tower: 'https://tower.jp/item/1234'
}

export const SEARCH_URLS: Record<LlmSearchPlatform, string> = {
  kojima: 'https://kojimarokuon.com/search/?q=X-1',
  hmv: 'https://www.hmv.co.jp/en/search/keyword_X-1/target_ALL/type_sr/',
  yahoo: 'https://shopping.yahoo.co.jp/search/X-1/0/?first=1&tab_ex=commerce',
  cdjapan: 'https://www.cdjapan.co.jp/searchuni?q=X-1',
  tower: 'https://tower.jp/search/item/X-1'
}

/** A realistic-sized search page: the pipeline rejects skeletons under 1200 chars. */
export function cannedHtml(platform: LlmSearchPlatform): string {
  return '<html><head><title>Search results</title></head><body>' +
    `<div class="card"><a href="${PRODUCT_URLS[platform]}"><h3>Test Album</h3></a>` +
    `<img src="${COVER_URL}"><span>3000yen</span></div>` +
    '<p>search result metadata for the catalog number</p>'.repeat(30) +
    '</body></html>'
}

export function llmJson(platform: LlmSearchPlatform, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    found: true,
    name: 'Test Album',
    artist: 'Test Artist',
    priceMin: 3000,
    priceMax: 3000,
    priceCurrency: 'JPY',
    priceText: '3000yen',
    coverUrl: COVER_URL,
    link: PRODUCT_URLS[platform],
    releaseDate: '2026-06-03',
    format: 'CD',
    details: { label: 'Test Label', format: null, country: 'Japan', released: null, genre: null },
    ...overrides
  })
}

export function applyQueryDefaults(platform: LlmSearchPlatform) {
  vi.clearAllMocks()
  clearAllCaches()
  mocks.mockGetSetting.mockImplementation((key: string) => key === 'llm' ? fullLlmSettings : undefined)
  mocks.mockGoto.mockResolvedValue(undefined)
  mocks.mockSetExtraHTTPHeaders.mockResolvedValue(undefined)
  mocks.mockWaitForNetworkIdle.mockResolvedValue(undefined)
  mocks.mockContent.mockReturnValue(cannedHtml(platform))
  const page = {
    goto: mocks.mockGoto,
    setExtraHTTPHeaders: mocks.mockSetExtraHTTPHeaders,
    waitForNetworkIdle: mocks.mockWaitForNetworkIdle,
    content: mocks.mockContent
  }
  mocks.mockAcquire.mockResolvedValue({ browser: {}, page })
  mocks.mockRelease.mockResolvedValue(undefined)
  mocks.mockChat.mockResolvedValue({ content: llmJson(platform) })
  mocks.mockConvert.mockImplementation(async (amount: number) => amount)
  return page
}
