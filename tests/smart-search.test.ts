import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  mocks, applyQueryDefaults, selectSites, fullLlmSettings, llmJson, defaultChatResponse,
  detailJson, isDetailPrompt, promptSite, SEARCH_URLS, PRODUCT_URLS
} from './helpers/llm-query-harness'

vi.mock('../src/main/settings', () => ({ getSetting: mocks.mockGetSetting, getSettings: mocks.mockGetSettings }))
vi.mock('../src/main/browser/fetch-html', () => ({ fetchPageHtml: mocks.mockFetchPageHtml }))
vi.mock('../src/main/network/http-text', () => ({ fetchHttpText: mocks.mockFetchHttpText }))
vi.mock('../src/main/llm/legacy-result', () => ({ legacySiteExtraction: () => null }))
vi.mock('../src/main/browser/pool', () => ({ browserPool: { acquire: mocks.mockAcquire, release: mocks.mockRelease } }))
vi.mock('../src/main/llm/client', () => ({ LLMClient: class { chat = mocks.mockChat } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))

import { querySmartSearch } from '../src/main/queries/smart-search'
import { getCachedQueryResult, cacheQueryResult, clearAllCaches } from '../src/main/queries/cache'
import type { SmartSearchSite } from '../src/shared/types'

const CONTEXT = 'kojima+cdjapan'
const TIMEOUT = fullLlmSettings.timeoutMs
const fetchUrls = (): string[] => mocks.mockFetchPageHtml.mock.calls.map(call => call[0].url as string)
const detailFetches = (): string[] => fetchUrls().filter(url => Object.values(PRODUCT_URLS).includes(url))
const chatPrompts = (): string[] => mocks.mockChat.mock.calls.map(call => call[0][0].content as string)

/** Per-site LLM answers; detail-fill answers stay on the harness default. */
function chatForSites(answers: Partial<Record<SmartSearchSite, Record<string, unknown>>>) {
  mocks.mockChat.mockImplementation(async (messages: Array<{ content: string }>) => {
    const prompt = messages[0]?.content ?? ''
    if (isDetailPrompt(prompt)) return { content: detailJson() }
    const site = promptSite(prompt) ?? 'cdjapan'
    return { content: llmJson(site, answers[site] ?? {}) }
  })
}

/** Fail a search page fetch (or a product detail page fetch) by URL. */
function failFetch(url: string, error = 'page unavailable') {
  const previous = mocks.mockFetchPageHtml.getMockImplementation()!
  mocks.mockFetchPageHtml.mockImplementation(async (options: { url: string }) => {
    if (options.url === url) throw new Error(error)
    return previous(options)
  })
}

beforeEach(() => { applyQueryDefaults() })
afterEach(() => { vi.useRealTimers() })

describe('querySmartSearch configuration and site selection', () => {
  it('rejects before any fetch when no web site is selected', async () => {
    selectSites([])

    await expect(querySmartSearch('X-1')).rejects.toThrow('Smart search is not configured')
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(getCachedQueryResult('smartSearch', 'X-1', '')).toBeNull()
  })

  it('rejects before any fetch when the LLM API is incomplete', async () => {
    mocks.mockGetSetting.mockReturnValue({ ...fullLlmSettings, apiKey: '' })

    await expect(querySmartSearch('X-1')).rejects.toThrow('Smart search is not configured')
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
  })

  it('runs exactly one site when only one is selected', async () => {
    selectSites(['kojima'])

    const result = await querySmartSearch('X-1')

    expect(mocks.mockGetSetting).toHaveBeenCalledWith('llm')
    expect(result).toMatchObject({
      platform: 'smartSearch',
      status: 'found',
      name: 'Test Album',
      priceMin: 3000,
      priceMax: 3000,
      link: PRODUCT_URLS.kojima
    })
    expect(result.rawItems).toHaveLength(1)
    expect(result.rawItems![0]).toMatchObject({ site: 'Kojima Rokuon', confidence: 0.95, price: 3000 })
    expect(fetchUrls()).toContain(SEARCH_URLS.kojima)
    expect(fetchUrls()).not.toContain(SEARCH_URLS.cdjapan)
    expect(detailFetches()).toEqual([PRODUCT_URLS.kojima])
    expect(mocks.mockConvert).toHaveBeenCalledWith(3000, 'JPY')
    expect(getCachedQueryResult('smartSearch', 'X-1', 'kojima')).toEqual(result)
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toBeNull()
  })

  it('runs both selected sites and aggregates the high-confidence candidates', async () => {
    chatForSites({
      kojima: { confidence: 0.8, name: 'Kojima Album', priceMin: 3000, priceMax: 3000 },
      cdjapan: { confidence: 0.99, name: 'CDJapan Album', priceMin: 4000, priceMax: 4000 }
    })

    const result = await querySmartSearch('X-1')

    expect(result).toMatchObject({
      platform: 'smartSearch',
      status: 'found',
      name: 'CDJapan Album',
      priceMin: 3000,
      priceMax: 4000,
      link: PRODUCT_URLS.cdjapan
    })
    expect(result.rawItems).toHaveLength(2)
    // Highest confidence first; one evidence row per site.
    expect(result.rawItems!.map(item => item.site)).toEqual(['CDJapan', 'Kojima Rokuon'])
    expect(result.rawItems!.map(item => item.confidence)).toEqual([0.99, 0.8])
    expect(result.details).toMatchObject({ label: 'Test Label', format: 'CD', country: 'Japan', genre: 'Jazz' })
    expect(fetchUrls()).toContain(SEARCH_URLS.kojima)
    expect(fetchUrls()).toContain(SEARCH_URLS.cdjapan)
    expect(detailFetches().sort()).toEqual([PRODUCT_URLS.cdjapan, PRODUCT_URLS.kojima].sort())
    expect(chatPrompts().filter(isDetailPrompt)).toHaveLength(2)
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toEqual(result)
  })
})

describe('querySmartSearch confidence gate', () => {
  it('discards low-confidence cards and returns a cacheable not_found', async () => {
    chatForSites({ kojima: { confidence: 0.4 }, cdjapan: { confidence: 0.69 } })

    const result = await querySmartSearch('X-1')

    expect(result).toMatchObject({ platform: 'smartSearch', status: 'not_found', name: null, link: null })
    expect(result.rawItems).toBeUndefined()
    expect(detailFetches()).toEqual([])
    expect(chatPrompts().filter(isDetailPrompt)).toEqual([])
    expect(mocks.mockConvert).not.toHaveBeenCalled()
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toEqual(result)
  })

  it('fetches the detail page only for candidates at or above the 0.7 threshold', async () => {
    chatForSites({ kojima: { confidence: 0.7 }, cdjapan: { confidence: 0.69 } })

    const result = await querySmartSearch('X-1')

    expect(result.status).toBe('found')
    expect(result.rawItems).toHaveLength(1)
    expect(result.rawItems![0]).toMatchObject({ site: 'Kojima Rokuon', confidence: 0.7 })
    expect(detailFetches()).toEqual([PRODUCT_URLS.kojima])
    expect(chatPrompts().filter(isDetailPrompt)).toHaveLength(1)
    expect(mocks.mockConvert).toHaveBeenCalledTimes(2)
  })

  it('keeps a found result when a detail page fails', async () => {
    selectSites(['cdjapan'])
    failFetch(PRODUCT_URLS.cdjapan, 'detail page blocked')

    const result = await querySmartSearch('X-1')

    expect(result).toMatchObject({ status: 'found', link: PRODUCT_URLS.cdjapan })
    expect(result.rawItems).toHaveLength(1)
    expect(result.details).toMatchObject({ label: 'Test Label', genre: null })
    expect(chatPrompts().filter(isDetailPrompt)).toEqual([])
    expect(getCachedQueryResult('smartSearch', 'X-1', 'cdjapan')).toEqual(result)
  })

  it('keeps a found result when the detail LLM returns invalid JSON', async () => {
    selectSites(['kojima'])
    mocks.mockChat.mockImplementation(async (messages: Array<{ content: string }>) => {
      const prompt = messages[0]?.content ?? ''
      return isDetailPrompt(prompt) ? { content: 'not json' } : defaultChatResponse(prompt)
    })

    const result = await querySmartSearch('X-1')
    expect(result.status).toBe('found')
    expect(result.rawItems).toHaveLength(1)
    expect(result.details?.genre).toBeNull()
  })
})

describe('querySmartSearch site failures', () => {
  it('returns found when one site fails and the other has a high-confidence card', async () => {
    failFetch(SEARCH_URLS.kojima, 'kojima offline')

    const result = await querySmartSearch('X-1')

    expect(result).toMatchObject({ status: 'found', link: PRODUCT_URLS.cdjapan })
    expect(result.rawItems).toHaveLength(1)
    expect(result.rawItems![0].site).toBe('CDJapan')
    expect(detailFetches()).toEqual([PRODUCT_URLS.cdjapan])
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toEqual(result)
  })

  it('returns an uncached error when every site fails', async () => {
    mocks.mockFetchPageHtml.mockRejectedValue(new Error('network down'))

    const result = await querySmartSearch('X-1')

    expect(result).toMatchObject({ platform: 'smartSearch', status: 'error' })
    expect(result.error).toContain('Smart search sites failed')
    expect(result.error).toContain('kojima: network down')
    expect(result.error).toContain('cdjapan: network down')
    expect(result.rawItems).toBeUndefined()
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toBeNull()

    // Errors are never cached: the next run tries both sites again.
    await querySmartSearch('X-1')
    expect(mocks.mockFetchPageHtml).toHaveBeenCalledTimes(4)
  })

  it('does not cache not_found when the only successful site has low confidence', async () => {
    failFetch(SEARCH_URLS.kojima, 'kojima offline')
    chatForSites({ cdjapan: { confidence: 0.1 } })

    const result = await querySmartSearch('X-1')

    expect(result.status).toBe('error')
    expect(result.error).toContain('kojima offline')
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toBeNull()
    expect(detailFetches()).toEqual([])
  })
})

describe('querySmartSearch cancellation and timeouts', () => {
  it('aborts before any fetch when already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(querySmartSearch('X-1', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toBeNull()
  })

  it('propagates a mid-flight cancellation and caches nothing', async () => {
    let releaseChat: (value: { content: string }) => void = () => {}
    const gate = new Promise<{ content: string }>(resolve => { releaseChat = resolve })
    mocks.mockChat.mockImplementation(async () => gate)
    const controller = new AbortController()

    const promise = querySmartSearch('X-1', controller.signal)
    await vi.waitFor(() => expect(mocks.mockChat).toHaveBeenCalled())
    controller.abort()
    releaseChat({ content: llmJson('cdjapan') })

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toBeNull()
  })

  it('publishes card results without waiting for a hanging detail fill', async () => {
    vi.useFakeTimers()
    // Search extractions finish quickly; the per-site detail step hangs.
    // The card is published before the detail call and the one channel deadline
    // aborts it, so the answer is still complete and cacheable.
    mocks.mockChat.mockImplementation(async (messages: Array<{ content: string }>) => {
      const prompt = messages[0]?.content ?? ''
      if (isDetailPrompt(prompt)) return new Promise(() => {})
      return defaultChatResponse(prompt)
    })

    const promise = querySmartSearch('X-1')
    await vi.advanceTimersByTimeAsync(TIMEOUT + 1000)
    const result = await promise

    expect(result).toMatchObject({ platform: 'smartSearch', status: 'found' })
    expect(result.rawItems).toHaveLength(2)
    // Both site searches settled, so the full answer is cacheable.
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toEqual(result)
  })
  it('cancels pending site chains immediately without waiting for the deadline', async () => {
    vi.useFakeTimers()
    mocks.mockFetchPageHtml.mockImplementation(() => new Promise(() => {}))
    const controller = new AbortController()

    const promise = querySmartSearch('X-1', controller.signal)
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.resolve()
    controller.abort()
    await assertion
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toBeNull()
  })
})

describe('querySmartSearch caching', () => {
  it('reuses an existing cache entry instead of fetching pages', async () => {
    const seeded = {
      platform: 'smartSearch' as const,
      name: null, artist: null, priceMin: null, priceMax: null, coverUrl: null, link: null,
      status: 'not_found' as const
    }
    cacheQueryResult('X-1', seeded, CONTEXT)

    const result = await querySmartSearch('X-1')
    expect(result).toEqual(seeded)
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
  })

  it('namespaces the cache by the selected-site signature', async () => {
    selectSites(['kojima'])
    const oneSite = await querySmartSearch('X-1')
    expect(getCachedQueryResult('smartSearch', 'X-1', 'kojima')).toEqual(oneSite)
    const callsAfterFirst = mocks.mockFetchPageHtml.mock.calls.length

    // Same signature: pure cache hit.
    expect(await querySmartSearch('X-1')).toEqual(oneSite)
    expect(mocks.mockFetchPageHtml).toHaveBeenCalledTimes(callsAfterFirst)

    // Changing the selection invalidates the narrower result.
    selectSites(['kojima', 'cdjapan'])
    const twoSites = await querySmartSearch('X-1')
    expect(twoSites.rawItems).toHaveLength(2)
    expect(fetchUrls()).toContain(SEARCH_URLS.cdjapan)
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toEqual(twoSites)
  })

  it('starts each test with an empty cache', () => {
    expect(getCachedQueryResult('smartSearch', 'X-1', CONTEXT)).toBeNull()
    clearAllCaches()
    expect(getCachedQueryResult('smartSearch', 'X-1', 'kojima')).toBeNull()
  })
})

describe('per-site independent chains', () => {
  it('does not wait for one site before running the other site full chain', async () => {
    let releaseKojima!: () => void
    const barrier = new Promise<void>(resolve => { releaseKojima = resolve })
    const previous = mocks.mockFetchPageHtml.getMockImplementation()!
    mocks.mockFetchPageHtml.mockImplementation(async (options: { url: string }) => {
      if (options.url === SEARCH_URLS.kojima) await barrier
      return previous(options)
    })

    const promise = querySmartSearch('X-1')
    await vi.waitFor(() => expect(detailFetches()).toContain(PRODUCT_URLS.cdjapan))
    // kojima's search page was already requested but cdjapan finished its
    // search + detail chain without waiting for it.
    expect(fetchUrls()).toContain(SEARCH_URLS.kojima)
    expect(detailFetches()).not.toContain(PRODUCT_URLS.kojima)
    expect(chatPrompts().filter(isDetailPrompt)).toHaveLength(1)

    releaseKojima()
    const result = await promise
    expect(result.status).toBe('found')
    expect(detailFetches().sort()).toEqual([PRODUCT_URLS.cdjapan, PRODUCT_URLS.kojima].sort())
  })

  it('keeps each site detail prompt independent and merges both results', async () => {
    mocks.mockChat.mockImplementation(async (messages: Array<{ content: string }>) => {
      const prompt = messages[0]?.content ?? ''
      if (isDetailPrompt(prompt)) {
        const site = promptSite(prompt)
        return { content: JSON.stringify({ details: { genre: site === 'kojima' ? 'Jazz' : 'Classical' } }) }
      }
      return defaultChatResponse(prompt)
    })

    const result = await querySmartSearch('X-1')

    const detailPrompts = chatPrompts().filter(isDetailPrompt)
    expect(detailPrompts).toHaveLength(2)
    // No site's detail prompt mentions the other site's card metadata.
    for (const prompt of detailPrompts) {
      expect(prompt).toContain('Test Label')
    }
    expect(result.details).toMatchObject({ label: 'Test Label', country: 'Japan' })
    expect(['Jazz', 'Classical']).toContain(result.details?.genre)
  })

  it('skips the detail fetch when one site card already has every detail field', async () => {
    chatForSites({
      kojima: {
        details: {
          label: 'Victor', format: 'CD', country: 'Japan', released: '2015', genre: 'Jazz'
        }
      }
    })

    const result = await querySmartSearch('X-1')

    expect(result.status).toBe('found')
    expect(detailFetches()).not.toContain(PRODUCT_URLS.kojima)
    expect(detailFetches()).toContain(PRODUCT_URLS.cdjapan)
    expect(chatPrompts().filter(isDetailPrompt)).toHaveLength(1)
    expect(result.details).toMatchObject({ label: 'Victor', genre: 'Jazz' })
  })
})
