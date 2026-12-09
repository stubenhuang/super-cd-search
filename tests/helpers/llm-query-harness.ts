import { vi } from 'vitest'
import { clearAllCaches } from '../../src/main/queries/cache'
import {
  DEFAULT_SMART_SEARCH_SETTINGS, LEGACY_SMART_SEARCH_SITES, SMART_SEARCH_SITE_LABELS
} from '../../src/shared/smart-search'

/** Only the Chrome-rendered sites have canned search/product pages here. */
const ALL_CONFIG_SITES: readonly LegacySmartSearchSite[] = LEGACY_SMART_SEARCH_SITES
import type { LLMClient } from '../../src/main/llm/client'
import type { LegacySmartSearchSite, SmartSearchSettings, SmartSearchSite } from '../../src/shared/types'

/**
 * Shared wiring for the 智能搜索 query suites. Each test file declares its own
 * vi.mock lines (vitest resolves those relative to the calling file), pointing
 * at the mocks exported here.
 *
 * A suite may either mock `src/main/browser/fetch-html` (mockFetchPageHtml) or
 * let the real fetch-html run against the mocked browser pool page mocks.
 */
export const mocks = {
  mockGetSetting: vi.fn(),
  mockGetSettings: vi.fn(),
  mockAcquire: vi.fn(),
  mockRelease: vi.fn(),
  mockFetchPageHtml: vi.fn(),
  mockFetchHttpText: vi.fn(),
  mockChat: vi.fn(),
  mockConvert: vi.fn(async (amount: number) => amount),
  mockGoto: vi.fn(),
  mockContent: vi.fn(),
  mockWaitForNetworkIdle: vi.fn(),
  mockSetExtraHTTPHeaders: vi.fn()
}

export const fullLlmSettings: SmartSearchSettings = {
  apiKey: 'key',
  sites: ['kojima', 'cdjapan'],
  timeoutMs: DEFAULT_SMART_SEARCH_SETTINGS.timeoutMs
}

export const COVER_URL = 'https://st.example.com/cover.jpg'

/** New deterministic sites are plain HTTP and have no Chrome fixtures here. */
type FixtureMap = Partial<Record<SmartSearchSite, string>>

const BASE_URLS: FixtureMap = {
  kojima: 'https://kojimarokuon.com',
  cdjapan: 'https://www.cdjapan.co.jp'
}

export const PRODUCT_URLS: FixtureMap = {
  kojima: 'https://kojimarokuon.com/products/test-album',
  cdjapan: 'https://www.cdjapan.co.jp/product/X-1'
}

export const SEARCH_URLS: FixtureMap = {
  kojima: 'https://kojimarokuon.com/search/?q=X-1',
  cdjapan: 'https://www.cdjapan.co.jp/searchuni?q=X-1'
}

/** Which web site a fetched URL belongs to (search page or product page). */
export function siteForUrl(url: string): SmartSearchSite | null {
  const byProduct = ALL_CONFIG_SITES.find(site => url === PRODUCT_URLS[site])
  if (byProduct) return byProduct
  const bySearch = ALL_CONFIG_SITES.find(site => url === SEARCH_URLS[site])
  if (bySearch) return bySearch
  return ALL_CONFIG_SITES.find(site => !!BASE_URLS[site] && url.startsWith(BASE_URLS[site]!)) ?? null
}

/** A realistic-sized page: the pipeline rejects skeletons under 1200 chars. */
export function cannedHtml(site: SmartSearchSite): string {
  const link = PRODUCT_URLS[site] ?? PRODUCT_URLS.cdjapan ?? ''
  return '<html><head><title>Search results</title></head><body>' +
    `<div class="card"><a href="${link}"><h3>Test Album</h3></a>` +
    `<img src="${COVER_URL}"><span>3000yen</span></div>` +
    '<p>search result metadata for the catalog number</p>'.repeat(30) +
    '</body></html>'
}

export function htmlForUrl(url: string, fallback: SmartSearchSite = 'cdjapan'): string {
  return cannedHtml(siteForUrl(url) ?? fallback)
}

/** Search-extraction answer for one site; confidence is required by the channel. */
export function llmJson(site: SmartSearchSite, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    found: true,
    confidence: 0.95,
    name: 'Test Album',
    artist: 'Test Artist',
    priceMin: 3000,
    priceMax: 3000,
    priceCurrency: 'JPY',
    priceText: '3000yen',
    coverUrl: COVER_URL,
    link: PRODUCT_URLS[site] ?? null,
    releaseDate: '2026-06-03',
    format: 'CD',
    details: { label: 'Test Label', format: null, country: 'Japan', released: null, genre: null },
    ...overrides
  })
}

/** Detail-fill answer used once a candidate's product page is fetched. */
export function detailJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ details: { genre: 'Jazz', ...overrides } })
}

/** The site label the prompt was built for (search and detail prompts both have one). */
export function promptSite(prompt: string): SmartSearchSite | null {
  return ALL_CONFIG_SITES.find(site => prompt.includes(`Site: ${SMART_SEARCH_SITE_LABELS[site]}`)) ?? null
}

export function isDetailPrompt(prompt: string): boolean {
  return prompt.includes('Missing fields to find on this page')
}

/** A single chat mock that answers both search-extraction and detail-fill prompts. */
export function defaultChatResponse(prompt: string, fallback: SmartSearchSite = 'cdjapan') {
  if (isDetailPrompt(prompt)) return { content: detailJson() }
  return { content: llmJson(promptSite(prompt) ?? fallback) }
}

/** A minimal LLMClient stand-in for `runLlmSiteSearch`'s `client` parameter. */
export function mockClient(): LLMClient {
  return { chat: mocks.mockChat } as unknown as LLMClient
}

/** Change only the selected sites and timeout for one test; settings stay otherwise intact. */
export function selectSites(sites: SmartSearchSite[], timeoutMs = fullLlmSettings.timeoutMs): void {
  mocks.mockGetSetting.mockImplementation((key: string) =>
    key === 'llm' ? { ...fullLlmSettings, sites, timeoutMs } : undefined)
  mocks.mockGetSettings.mockImplementation(() => ({ llm: { ...fullLlmSettings, sites, timeoutMs } }))
}

/**
 * Reset caches and every mock to a healthy two-site-ready baseline.
 * `site` is the fallback site when a page's URL cannot be attributed.
 */
export function applyQueryDefaults(site: SmartSearchSite = 'cdjapan', settings: SmartSearchSettings = fullLlmSettings) {
  vi.clearAllMocks()
  clearAllCaches()
  let currentUrl = SEARCH_URLS[site] ?? SEARCH_URLS.cdjapan ?? ''

  mocks.mockGetSetting.mockImplementation((key: string) => key === 'llm' ? settings : undefined)
  mocks.mockGetSettings.mockImplementation(() => ({ llm: settings }))
  mocks.mockGoto.mockImplementation(async (url: string) => { currentUrl = url })
  mocks.mockSetExtraHTTPHeaders.mockResolvedValue(undefined)
  mocks.mockWaitForNetworkIdle.mockResolvedValue(undefined)
  mocks.mockContent.mockImplementation(() => htmlForUrl(currentUrl, site))
  const page = {
    goto: mocks.mockGoto,
    setExtraHTTPHeaders: mocks.mockSetExtraHTTPHeaders,
    waitForNetworkIdle: mocks.mockWaitForNetworkIdle,
    evaluate: vi.fn().mockResolvedValue(undefined),
    content: mocks.mockContent
  }
  mocks.mockAcquire.mockResolvedValue({ browser: {}, page })
  mocks.mockRelease.mockResolvedValue(undefined)
  mocks.mockFetchPageHtml.mockImplementation(async (options: { url: string }) => ({
    html: htmlForUrl(options.url, site),
    pageUrl: options.url
  }))
  // Legacy suites are about the Chrome/LLM chain: the direct HTTP fast path
  // resolves to a verified 404 so it never touches the throttle queue.
  mocks.mockFetchHttpText.mockImplementation(async (url: string) => ({ text: '', status: 404, finalUrl: url }))
  mocks.mockChat.mockImplementation(async (messages: Array<{ content: string }>) =>
    defaultChatResponse(messages[0]?.content ?? '', site))
  mocks.mockConvert.mockImplementation(async (amount: number) => amount)
  return page
}
