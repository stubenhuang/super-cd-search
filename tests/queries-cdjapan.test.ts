import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mocks, applyQueryDefaults, llmJson, COVER_URL, PRODUCT_URLS, SEARCH_URLS } from './helpers/llm-query-harness'

vi.mock('../src/main/settings', () => ({ getSetting: mocks.mockGetSetting }))
vi.mock('../src/main/browser/pool', () => ({ browserPool: { acquire: mocks.mockAcquire, release: mocks.mockRelease } }))
vi.mock('../src/main/llm/client', () => ({ LLMClient: class { chat = mocks.mockChat } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))

import { queryCdjapan } from '../src/main/queries/cdjapan'

const PLATFORM = 'cdjapan' as const

beforeEach(() => { applyQueryDefaults(PLATFORM) })

describe('queryCdjapan', () => {
  it('extracts a found result from the LLM analysis of the search page', async () => {
    const result = await queryCdjapan('X-1')

    expect(result).toMatchObject({
      platform: PLATFORM,
      name: 'Test Album',
      artist: 'Test Artist',
      priceMin: 3000,
      priceMax: 3000,
      coverUrl: COVER_URL,
      link: PRODUCT_URLS[PLATFORM],
      status: 'found',
      details: expect.objectContaining({ label: 'Test Label', format: 'CD' })
    })
    expect(result.rawItems).toHaveLength(1)
    expect(mocks.mockGoto).toHaveBeenCalledWith(SEARCH_URLS[PLATFORM], expect.anything())
    expect(mocks.mockChat).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ role: 'user' })]),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(mocks.mockConvert).toHaveBeenCalledWith(3000, 'JPY')
    expect(mocks.mockRelease).toHaveBeenCalled()
  })

  it('returns not_found when the LLM reports no matching card', async () => {
    mocks.mockChat.mockResolvedValue({ content: JSON.stringify({ found: false }) })

    const result = await queryCdjapan('NOPE-1')

    expect(result.status).toBe('not_found')
    expect(mocks.mockRelease).toHaveBeenCalled()
  })

  it('never fills in a URL the page did not contain', async () => {
    mocks.mockChat.mockResolvedValue({
      content: llmJson(PLATFORM, { link: 'https://evil.example/product/X-1' })
    })

    const result = await queryCdjapan('X-1')

    expect(result.status).toBe('found')
    expect(result.link).toBeNull()
  })

  it('does not cache an LLM failure', async () => {
    mocks.mockChat.mockRejectedValueOnce(new Error('LLM down'))

    const first = await queryCdjapan('X-1')
    expect(first).toMatchObject({ platform: PLATFORM, status: 'error', error: 'LLM down' })
    expect(mocks.mockRelease).toHaveBeenCalled()

    mocks.mockAcquire.mockClear()
    const second = await queryCdjapan('X-1')
    expect(second.status).toBe('found')
    expect(mocks.mockAcquire).toHaveBeenCalledTimes(1)
  })

  it('serves a repeated lookup from the query cache', async () => {
    const first = await queryCdjapan('CACHED-1')
    expect(first.status).toBe('found')

    mocks.mockAcquire.mockClear()
    mocks.mockChat.mockClear()
    const second = await queryCdjapan('CACHED-1')
    expect(second).toEqual(first)
    expect(mocks.mockAcquire).not.toHaveBeenCalled()
    expect(mocks.mockChat).not.toHaveBeenCalled()
  })

  it('returns a query error when the browser fails', async () => {
    mocks.mockAcquire.mockRejectedValueOnce(new Error('no browser'))

    const result = await queryCdjapan('X-1')
    expect(result).toMatchObject({ platform: PLATFORM, status: 'error', error: 'no browser' })
  })

  it('returns a query error when LLM settings are missing', async () => {
    mocks.mockGetSetting.mockImplementation(() => undefined)

    const result = await queryCdjapan('X-1')
    expect(result).toMatchObject({ platform: PLATFORM, status: 'error', error: 'LLM is not configured for search sources' })
    expect(mocks.mockAcquire).not.toHaveBeenCalled()
  })
})

describe('queryCdjapan searchuni settle', () => {
  it('waits for the async search network to go quiet before reading the DOM', async () => {
    const result = await queryCdjapan('X-1')

    expect(result.status).toBe('found')
    expect(mocks.mockWaitForNetworkIdle).toHaveBeenCalledWith({ idleTime: 500, timeout: 6000 })
    expect(mocks.mockContent).toHaveBeenCalled()
  })

  it('treats a short skeleton page as an error and does not cache it', async () => {
    mocks.mockContent.mockReturnValue('<html><body>loading</body></html>')

    const first = await queryCdjapan('X-1')
    expect(first.status).toBe('error')
    expect(mocks.mockChat).not.toHaveBeenCalled()

    mocks.mockContent.mockReturnValue(undefined)
    applyQueryDefaults('cdjapan')
    mocks.mockAcquire.mockClear()
    const second = await queryCdjapan('X-1')
    expect(second.status).toBe('found')
    expect(mocks.mockAcquire).toHaveBeenCalledTimes(1)
  })
})
