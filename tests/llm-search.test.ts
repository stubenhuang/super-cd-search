import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  mocks, applyQueryDefaults, llmJson, cannedHtml, PRODUCT_URLS, SEARCH_URLS, mockClient
} from './helpers/llm-query-harness'

vi.mock('../src/main/llm/legacy-result', () => ({ legacySiteExtraction: () => null }))
vi.mock('../src/main/browser/pool', () => ({ browserPool: { acquire: mocks.mockAcquire, release: mocks.mockRelease } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))

import { runLlmSiteSearch, SITE_SEARCH_HARD_TIMEOUT_MS } from '../src/main/queries/llm-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'

const client = () => mockClient()
const config = LLM_SEARCH_SOURCE_CONFIGS.cdjapan

beforeEach(() => { applyQueryDefaults('cdjapan') })
afterEach(() => { vi.useRealTimers() })

describe('runLlmSiteSearch', () => {
  it('aborts before touching the browser when the caller is already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(runLlmSiteSearch('X-1', controller.signal, config, client()))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.mockAcquire).not.toHaveBeenCalled()
  })

  it('turns a site-level timeout into a rejection instead of a cached result', async () => {
    vi.useFakeTimers()
    mocks.mockChat.mockReturnValue(new Promise(() => {}))

    const promise = runLlmSiteSearch('X-1', undefined, config, client())
    promise.catch(() => {})
    await vi.advanceTimersByTimeAsync(SITE_SEARCH_HARD_TIMEOUT_MS + 1000)
    await expect(promise).rejects.toThrow('LLM site search timed out')
    expect(mocks.mockRelease).toHaveBeenCalled()
  })

  it('keeps going when the CDJapan network-idle wait fails', async () => {
    mocks.mockWaitForNetworkIdle.mockRejectedValue(new Error('network busy'))
    mocks.mockChat.mockResolvedValue({ content: llmJson('cdjapan') })

    const result = await runLlmSiteSearch('X-1', undefined, config, client())

    expect(result.found).toBe(true)
    expect(result.confidence).toBe(0.95)
    expect(mocks.mockRelease).toHaveBeenCalled()
  })

  it('releases a healthy page for reuse after a normal fetch', async () => {
    mocks.mockChat.mockResolvedValue({ content: llmJson('cdjapan') })
    await runLlmSiteSearch('X-1', undefined, config, client())
    expect(mocks.mockRelease).toHaveBeenCalledWith(expect.anything(), expect.anything(), { discard: false })
  })

  it('discards the page when the main frame was detached', async () => {
    mocks.mockGoto.mockRejectedValue(new Error("Attempted to use detached Frame 'X'."))
    await expect(runLlmSiteSearch('X-1', undefined, config, client()))
      .rejects.toThrow('Attempted to use detached Frame')
    expect(mocks.mockRelease).toHaveBeenCalledWith(expect.anything(), expect.anything(), { discard: true })
  })

  it('discards the page when the caller cancels mid-navigation', async () => {
    mocks.mockGoto.mockReturnValue(new Promise(() => {}))
    const controller = new AbortController()
    const promise = runLlmSiteSearch('X-1', controller.signal, config, client())
    await vi.waitFor(() => expect(mocks.mockGoto).toHaveBeenCalled())
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.mockRelease).toHaveBeenCalledWith(expect.anything(), expect.anything(), { discard: true })
  })

  it('passes the catalog-specific search URL, headers and site label to the browser/LLM', async () => {
    const result = await runLlmSiteSearch('SICP-6480', undefined, config, client())

    expect(result.link).toBe(PRODUCT_URLS.cdjapan)
    expect(mocks.mockGoto).toHaveBeenCalledWith(
      config.searchUrl('SICP-6480'),
      expect.objectContaining({ waitUntil: 'domcontentloaded' })
    )
    expect(mocks.mockAcquire.mock.calls[0][1]).toBe('cdjapan')
    const prompt = mocks.mockChat.mock.calls[0][0][0].content as string
    expect(prompt).toContain('Site: CDJapan')
    expect(prompt).toContain('SICP-6480')
    expect(prompt).toContain('"confidence"')
  })

  it('rejects URLs that are not exact members of the cleaned page', async () => {
    mocks.mockChat.mockResolvedValue({
      content: llmJson('cdjapan', {
        coverUrl: 'https://evil.example/cover.jpg',
        link: 'https://www.cdjapan.co.jp/product/OTHER-1'
      })
    })

    const result = await runLlmSiteSearch('X-1', undefined, config, client())

    expect(result.found).toBe(true)
    expect(result.coverUrl).toBeNull()
    expect(result.link).toBeNull()
  })

  it('never accepts the search page itself as a product link', async () => {
    mocks.mockChat.mockResolvedValue({ content: llmJson('cdjapan', { link: SEARCH_URLS.cdjapan }) })

    const result = await runLlmSiteSearch('X-1', undefined, config, client())
    expect(result.link).toBeNull()
  })

  it('returns an explicit no-match extraction with zero confidence', async () => {
    mocks.mockChat.mockResolvedValue({ content: '{"found": false, "confidence": 0.99}' })

    const result = await runLlmSiteSearch('X-1', undefined, config, client())
    expect(result.found).toBe(false)
    expect(result.confidence).toBe(0)
    expect(result.name).toBeNull()
  })
})

describe('runLlmSiteSearch invalid pages and responses', () => {
  it('fails when the search page is only a skeleton', async () => {
    mocks.mockContent.mockReturnValue('<html><body>loading</body></html>')

    await expect(runLlmSiteSearch('X-1', undefined, config, client()))
      .rejects.toThrow('returned no content')
    expect(mocks.mockChat).not.toHaveBeenCalled()
  })

  it('fails when the LLM response is not JSON', async () => {
    mocks.mockChat.mockResolvedValue({ content: 'not json' })

    await expect(runLlmSiteSearch('X-1', undefined, config, client()))
      .rejects.toThrow('LLM returned invalid JSON')
  })

  it('fails when a found result carries no usable fields', async () => {
    mocks.mockChat.mockResolvedValue({ content: '{"found": true, "confidence": 0.95}' })

    await expect(runLlmSiteSearch('X-1', undefined, config, client()))
      .rejects.toThrow('LLM returned an unusable result')
  })
})

describe('runLlmSiteSearch blocked pages', () => {
  const blocked = (title: string) => `<html><title>${title}</title><body>${'x'.repeat(1400)}</body></html>`

  it('retries once when the first fetch is a WAF page', async () => {
    mocks.mockContent
      .mockReturnValueOnce(blocked('403 Forbidden'))
      .mockReturnValue(cannedHtml('cdjapan'))

    const result = await runLlmSiteSearch('X-1', undefined, config, client())

    expect(result.found).toBe(true)
    expect(mocks.mockAcquire).toHaveBeenCalledTimes(2)
    expect(mocks.mockChat).toHaveBeenCalledTimes(1)
  })

  it('fails without asking the LLM when both fetches are blocked', async () => {
    mocks.mockContent.mockReturnValue(blocked('429 Too Many Requests'))

    await expect(runLlmSiteSearch('X-1', undefined, config, client()))
      .rejects.toThrow('blocked by the retailer')
    expect(mocks.mockChat).not.toHaveBeenCalled()
    expect(mocks.mockRelease).toHaveBeenCalledTimes(2)
  })
})
