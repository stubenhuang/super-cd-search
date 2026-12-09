import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  mocks, applyQueryDefaults, selectSites, fullLlmSettings, SEARCH_URLS, llmJson
} from './helpers/llm-query-harness'

vi.mock('../src/main/settings', () => ({ getSetting: mocks.mockGetSetting, getSettings: mocks.mockGetSettings }))
vi.mock('../src/main/browser/fetch-html', () => ({ fetchPageHtml: mocks.mockFetchPageHtml }))
vi.mock('../src/main/network/http-text', () => ({ fetchHttpText: mocks.mockFetchHttpText }))
vi.mock('../src/main/llm/legacy-result', () => ({ legacySiteExtraction: () => null }))
vi.mock('../src/main/browser/pool', () => ({ browserPool: { acquire: mocks.mockAcquire, release: mocks.mockRelease } }))
vi.mock('../src/main/llm/client', () => ({ LLMClient: class { chat = mocks.mockChat } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))

import {
  querySmartSearch, smartSearchCacheContext
} from '../src/main/queries/smart-search'
import { getCachedQueryResult } from '../src/main/queries/cache'
import { DEFAULT_SMART_SEARCH_TIMEOUT_MS, SMART_SEARCH_SITE_LABELS } from '../src/shared/smart-search'
import type { SmartSearchSite } from '../src/shared/types'

const SITES: SmartSearchSite[] = ['cdjapan', 'kojima']
const TIMEOUT = fullLlmSettings.timeoutMs
const context = () => smartSearchCacheContext(SITES)

interface FetchOptions { url: string; signal?: AbortSignal }

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

/** Hold kojima's search page; release it or let the channel abort it. */
function gateLegacyFetch() {
  const previous = mocks.mockFetchPageHtml.getMockImplementation()!
  const signals: AbortSignal[] = []
  let release = () => {}
  const barrier = new Promise<void>(resolve => { release = resolve })
  mocks.mockFetchPageHtml.mockImplementation(async (options: FetchOptions) => {
    if (options.url !== SEARCH_URLS.kojima) return previous(options)
    signals.push(options.signal!)
    await Promise.race([
      barrier,
      new Promise<never>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
      })
    ])
    return previous(options)
  })
  return { release, signals }
}

beforeEach(() => {
  applyQueryDefaults()
  selectSites(SITES)
})
afterEach(() => { vi.useRealTimers() })

describe('querySmartSearch whole-channel deadline', () => {
  it('keeps the channel open after one site settles', async () => {
    vi.useFakeTimers()
    const { release } = gateLegacyFetch()
    let settled = false
    const promise = querySmartSearch('X-1').then(result => { settled = true; return result })

    // Well past the 100ms legacy start delay and the old fast-lane grace.
    await vi.advanceTimersByTimeAsync(1000)
    expect(settled).toBe(false)
    expect(mocks.mockFetchPageHtml).toHaveBeenCalledWith(expect.objectContaining({ url: SEARCH_URLS.cdjapan }))
    expect(mocks.mockFetchPageHtml).toHaveBeenCalledWith(expect.objectContaining({ url: SEARCH_URLS.kojima }))
    expect(mocks.mockConvert).toHaveBeenCalled()

    release()
    const result = await promise
    expect(result.status).toBe('found')
    expect(result.rawItems).toHaveLength(2)
    expect(result.rawItems!.map(item => item.site)).toContain(SMART_SEARCH_SITE_LABELS.kojima)
    expect(getCachedQueryResult('smartSearch', 'X-1', context())).toEqual(result)
  })

  it('cuts off pending sites only at the hard deadline', async () => {
    vi.useFakeTimers()
    const { signals } = gateLegacyFetch()
    let settled = false
    const promise = querySmartSearch('X-1').then(result => { settled = true; return result })

    await vi.advanceTimersByTimeAsync(TIMEOUT - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    const result = await promise
    expect(result.status).toBe('found')
    expect(result.rawItems).toHaveLength(1)
    expect(result.rawItems![0].site).toBe(SMART_SEARCH_SITE_LABELS.cdjapan)
    expect(signals[0]?.aborted).toBe(true)
    // Partial answers are shown but never cached.
    expect(getCachedQueryResult('smartSearch', 'X-1', context())).toBeNull()
  })

  it('does not cache a partial not_found answer', async () => {
    vi.useFakeTimers()
    mocks.mockChat.mockResolvedValue({ content: llmJson('cdjapan', { found: false, confidence: 0 }) })
    gateLegacyFetch()

    const promise = querySmartSearch('X-1')
    await vi.advanceTimersByTimeAsync(TIMEOUT + 1000)

    expect(await promise).toMatchObject({ platform: 'smartSearch', status: 'not_found' })
    expect(getCachedQueryResult('smartSearch', 'X-1', context())).toBeNull()
  })

  it('reports a deadline when no site finished', async () => {
    vi.useFakeTimers()
    mocks.mockChat.mockImplementation((_messages: unknown, options: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
      }))
    gateLegacyFetch()

    const promise = querySmartSearch('X-1')
    await vi.advanceTimersByTimeAsync(TIMEOUT + 1000)

    expect(await promise).toMatchObject({ status: 'error', error: 'Smart search timed out' })
    expect(getCachedQueryResult('smartSearch', 'X-1', context())).toBeNull()
  })

  it('uses a custom configured timeout instead of the default', async () => {
    vi.useFakeTimers()
    selectSites(SITES, 45000)
    const { signals } = gateLegacyFetch()
    let settled = false
    const promise = querySmartSearch('X-1').then(result => { settled = true; return result })

    await vi.advanceTimersByTimeAsync(DEFAULT_SMART_SEARCH_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(15000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    const result = await promise
    expect(result.status).toBe('found')
    expect(result.rawItems).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(true)
    expect(getCachedQueryResult('smartSearch', 'X-1', context())).toBeNull()
  })

  it('falls back to 30s when stored settings have no timeout field', async () => {
    vi.useFakeTimers()
    mocks.mockGetSetting.mockImplementation((key: string) =>
      key === 'llm' ? { apiKey: 'key', sites: SITES } : undefined)
    gateLegacyFetch()
    let settled = false
    const promise = querySmartSearch('X-1').then(result => { settled = true; return result })

    await vi.advanceTimersByTimeAsync(TIMEOUT - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(await promise).toMatchObject({ status: 'found' })
    expect(getCachedQueryResult('smartSearch', 'X-1', context())).toBeNull()
  })

  it('cancels immediately without waiting for the deadline', async () => {
    vi.useFakeTimers()
    gateLegacyFetch()
    const controller = new AbortController()

    const promise = querySmartSearch('X-1', controller.signal)
    await vi.advanceTimersByTimeAsync(150)
    controller.abort()

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(getCachedQueryResult('smartSearch', 'X-1', context())).toBeNull()
  })
})
