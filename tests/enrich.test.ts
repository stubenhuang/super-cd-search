import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BrowserWindow } from 'electron'
import { applyEnrichDefaults, foundResult, fullLlmSettings, mocks, setupBrowserPage } from './helpers/enrich-harness'
import { enrichDetails, SMART_FILL_PLATFORM_PRIORITY } from '../src/main/llm/enrich'

vi.mock('../src/main/settings', () => ({ getSetting: mocks.mockGetSetting }))
vi.mock('../src/main/browser', () => ({
  browserPool: { acquire: mocks.mockAcquireBrowser, release: mocks.mockReleaseBrowser }
}))
vi.mock('../src/main/parser/readability', () => ({ compressHtml: mocks.mockCompressHtml }))
vi.mock('../src/main/llm/client', () => ({
  LLMClient: class {
    async chat(_messages: unknown, options: unknown) {
      return mocks.mockChat(options)
    }
  }
}))
vi.mock('../src/main/queries/cdjapan', () => ({ queryCdjapan: mocks.mockQueryCdjapan }))
vi.mock('../src/main/queries/kojima', () => ({ queryKojima: mocks.mockQueryKojima }))
vi.mock('../src/main/queries/cache', () => ({
  getCachedEnrichment: mocks.mockGetCachedEnrichment,
  cacheEnrichment: mocks.mockCacheEnrichment
}))

function setupLlm(llm: unknown): void {
  mocks.mockGetSetting.mockImplementation((key: string) => {
    if (key === 'llm') return llm
    return undefined
  })
}

function setupBrowserPage(html = '<html><body>product</body></html>') {
  const page = {
    goto: vi.fn().mockResolvedValue(undefined),
    content: vi.fn().mockResolvedValue(html),
    setExtraHTTPHeaders: vi.fn().mockResolvedValue(undefined),
    setCookie: vi.fn().mockResolvedValue(undefined)
  }
  mocks.mockAcquireBrowser.mockResolvedValue({ browser: {}, page })
  mocks.mockReleaseBrowser.mockResolvedValue(undefined)
  return page
}

beforeEach(() => {
  applyEnrichDefaults()
})

describe('enrichDetails', () => {
  it('returns not_configured without touching any source when LLM settings are missing', async () => {
    setupLlm(undefined)

    const result = await enrichDetails('X-1', [])
    expect(result.llmConfigured).toBe(false)
    expect(result.status).toBe('not_configured')
    expect(mocks.mockQueryCdjapan).not.toHaveBeenCalled()
  })

  it('serves a complete cached enrichment without invoking the LLM', async () => {
    mocks.mockGetCachedEnrichment.mockReturnValue({
      label: 'Cached Label',
      format: 'CD',
      country: 'Japan',
      released: '2024-01-01',
      genre: 'Jazz'
    })

    const result = await enrichDetails('X-1', [])
    expect(result.status).toBe('complete')
    expect(result.usedCache).toBe(true)
    expect(result.details.label).toBe('Cached Label')
    expect(mocks.mockQueryCdjapan).not.toHaveBeenCalled()
    expect(mocks.mockChat).not.toHaveBeenCalled()
    expect(mocks.mockCacheEnrichment).not.toHaveBeenCalled()
  })

  it('merges cached fields and still asks the LLM for the rest', async () => {
    mocks.mockGetCachedEnrichment.mockReturnValue({
      label: 'Cached Label',
      format: 'CD',
      country: 'Japan',
      released: '2024-01-01',
      genre: null
    })

    const result = await enrichDetails('X-1', [])
    expect(result.status).toBe('complete')
    expect(result.usedCache).toBe(true)
    expect(result.details.label).toBe('Cached Label')
    expect(result.details.genre).toBe('Jazz')
    expect(mocks.mockChat).toHaveBeenCalledTimes(1)
    expect(mocks.mockCacheEnrichment).toHaveBeenCalledWith('X-1', expect.objectContaining({ genre: 'Jazz' }))
  })

  it('returns cached details even when LLM is not configured', async () => {
    setupLlm(undefined)
    mocks.mockGetCachedEnrichment.mockReturnValue({
      label: 'Cached Label',
      format: 'CD',
      country: 'Japan',
      released: null,
      genre: null
    })

    const result = await enrichDetails('X-1', [])
    expect(result.status).toBe('not_configured')
    expect(result.usedCache).toBe(true)
    expect(result.details.label).toBe('Cached Label')
    expect(result.missingFields).toEqual(['released', 'genre'])
  })

  it('walks sources in the configured priority order and stops as soon as all fields are complete', async () => {
    const discogs = foundResult('discogs', {
      label: 'Discogs Label',
      format: 'CD',
      country: 'Japan',
      released: '2024-01-01',
      genre: null
    })
    const ebay = foundResult('ebay')
    mocks.mockQueryCdjapan.mockResolvedValue(foundResult('cdjapan', {
      label: 'CDJapan Label',
      format: 'CD',
      country: 'Japan',
      released: '2024/01/01',
      genre: null
    }))

    const result = await enrichDetails('X-1', [discogs, ebay])

    expect(result.status).toBe('complete')
    expect(result.missingFields).toEqual([])
    expect(result.analyzedPlatforms).toEqual(['cdjapan'])
    expect(result.details).toEqual({
      label: 'Discogs Label', // richest existing source keeps its fields
      format: 'CD',
      country: 'Japan',
      released: '2024-01-01',
      genre: 'Jazz' // LLM fills only the missing field
    })
    expect(mocks.mockQueryCdjapan).toHaveBeenCalledWith('X-1', expect.any(AbortSignal))
    expect(mocks.mockQueryKojima).not.toHaveBeenCalled()
    expect(mocks.mockChat).toHaveBeenCalledTimes(1)
  })

  it('never queries or parses discogs and ebay, and skips sources without a product', async () => {
    mocks.mockQueryCdjapan.mockResolvedValue({ ...foundResult('cdjapan'), status: 'not_found', link: null })
    mocks.mockQueryKojima.mockResolvedValue({ ...foundResult('kojima'), status: 'not_found', link: null })
    mocks.mockQueryCdjapan.mockResolvedValue({ ...foundResult('cdjapan'), status: 'not_found', link: null })
    mocks.mockQueryKojima.mockResolvedValue({ ...foundResult('kojima'), status: 'not_found', link: null })

    const result = await enrichDetails('X-1', [])

    expect(result.status).toBe('partial')
    expect(result.analyzedPlatforms).toEqual([])
    expect(result.skippedPlatforms.map(s => s.platform)).toEqual(SMART_FILL_PLATFORM_PRIORITY)
    expect(mocks.mockChat).not.toHaveBeenCalled()
    expect(mocks.mockAcquireBrowser).not.toHaveBeenCalled()
  })

  it('honors the per-platform LLM enable toggle', async () => {
    setupLlm({
      ...fullLlmSettings,
      platformEnabled: { ...fullLlmSettings.platformEnabled, cdjapan: false }
    })

    const result = await enrichDetails('X-1', [])
    expect(result.skippedPlatforms[0]).toEqual({ platform: 'cdjapan', reason: 'platform_disabled' })
    expect(mocks.mockQueryCdjapan).not.toHaveBeenCalled()
  })

  it('continues to the next source when the first LLM analysis fails', async () => {
    mocks.mockChat
      .mockResolvedValueOnce({ content: 'not json' })
      .mockResolvedValueOnce({
        content: '{"details":{"label":"CDJapan Label","format":"CD","country":"Japan","released":"2024-03-01","genre":"Rock"}}'
      })

    const result = await enrichDetails('X-1', [])

    // CDJapan fails to parse, so Kojima is tried next and completes the fields.
    expect(result.analyzedPlatforms).toEqual(['cdjapan', 'kojima'])
    expect(result.status).toBe('complete')
    expect(result.details.genre).toBe('Rock')
  })

  it('merges deterministic scraper details before deciding whether LLM is needed', async () => {
    mocks.mockQueryCdjapan.mockResolvedValue(foundResult('cdjapan', {
      label: 'CDJapan Label',
      format: 'CD',
      country: 'Japan',
      released: '2024/01/01',
      genre: 'Jazz'
    }))

    const result = await enrichDetails('X-1', [])
    expect(result.status).toBe('complete')
    expect(mocks.mockAcquireBrowser).not.toHaveBeenCalled()
    expect(mocks.mockChat).not.toHaveBeenCalled()
  })

  it('keeps the fields already known from existing results even when LLM returns different values', async () => {
    const cdjapan = foundResult('cdjapan', { label: 'CDJapan Label', format: 'CD', genre: 'Jazz' })
    mocks.mockQueryCdjapan.mockResolvedValue(cdjapan)
    mocks.mockChat.mockResolvedValue({
      content: '{"details":{"label":"Overridden","format":"LP","genre":"Metal","country":"US","released":"2000"}}'
    })

    const result = await enrichDetails('X-1', [cdjapan])

    expect(result.details.label).toBe('CDJapan Label')
    expect(result.details.format).toBe('CD')
    expect(result.details.genre).toBe('Jazz')
    expect(result.details.country).toBe('US')
    expect(result.details.released).toBe('2000')
  })

  it('emits per-source progress to open renderer windows', async () => {
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
      { isDestroyed: () => false, webContents: { send } } as never
    ])

    const discogs = foundResult('discogs', {
      label: 'Discogs Label',
      format: 'CD',
      country: 'Japan',
      released: '2024-01-01',
      genre: null
    })
    await enrichDetails('X-1', [discogs])

    expect(send).toHaveBeenCalledWith('detail:enrich-progress', expect.objectContaining({ platform: 'cdjapan' }))
  })

  it('does not inject any configured cookie when fetching a regular product page', async () => {
    setupLlm(fullLlmSettings)
    const page = setupBrowserPage()

    await enrichDetails('X-1', [])
    expect(page.setCookie).not.toHaveBeenCalled()
  })

  it('skips a source when its detail page cannot be fetched', async () => {
    const page = setupBrowserPage()
    page.goto.mockRejectedValue(new Error('blocked'))

    const result = await enrichDetails('X-1', [])
    expect(result.skippedPlatforms[0]).toEqual({ platform: 'cdjapan', reason: 'fetch_failed' })
    expect(result.attemptedPlatforms).toContain('cdjapan')
  })

  it('trusts an existing not_found result and does not search that platform again', async () => {
    const existing: QueryResult = { ...foundResult('cdjapan'), status: 'not_found', link: null }

    const result = await enrichDetails('X-1', [existing])
    expect(result.skippedPlatforms[0]).toEqual({ platform: 'cdjapan', reason: 'not_found' })
    expect(mocks.mockQueryCdjapan).not.toHaveBeenCalled()
  })

  it('trusts an existing challenge result and does not search that platform again', async () => {
    const existing: QueryResult = { ...foundResult('cdjapan'), status: 'challenge', link: null }

    const result = await enrichDetails('X-1', [existing])
    expect(result.skippedPlatforms[0]).toEqual({ platform: 'cdjapan', reason: 'not_found' })
    expect(mocks.mockQueryCdjapan).not.toHaveBeenCalled()
  })

  it('reports no_product_link when a source finds a title without a product URL', async () => {
    mocks.mockQueryCdjapan.mockResolvedValue({ ...foundResult('cdjapan'), link: null })

    const result = await enrichDetails('X-1', [])
    expect(result.skippedPlatforms[0]).toEqual({ platform: 'cdjapan', reason: 'no_product_link' })
  })

  it('treats a throwing source search as not_found and continues', async () => {
    mocks.mockQueryCdjapan.mockRejectedValue(new Error('search down'))

    const result = await enrichDetails('X-1', [])
    expect(result.skippedPlatforms[0]).toEqual({ platform: 'cdjapan', reason: 'not_found' })
    expect(result.attemptedPlatforms).not.toContain('cdjapan')
  })

  it('records llm_failed and keeps going when the chat request throws', async () => {
    mocks.mockChat.mockRejectedValue(new Error('api 500'))

    const result = await enrichDetails('X-1', [])
    expect(result.skippedPlatforms[0]).toEqual({ platform: 'cdjapan', reason: 'llm_failed' })
    expect(result.attemptedPlatforms).toContain('cdjapan')
  })

  it('treats missing platformEnabled settings as all-enabled', async () => {
    setupLlm({ ...fullLlmSettings, platformEnabled: undefined })

    const result = await enrichDetails('X-1', [])
    expect(result.skippedPlatforms.some(s => s.reason === 'platform_disabled')).toBe(false)
  })

  it('passes the caller signal to the LLM client so an in-flight request can be cancelled', async () => {
    const controller = new AbortController()

    await enrichDetails('X-1', [], null, controller.signal)

    expect(mocks.mockChat).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
  })
})
