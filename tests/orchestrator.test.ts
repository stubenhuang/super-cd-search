import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BrowserWindow } from 'electron'
import type { Platform } from '../src/shared/types'
import { MAX_SEARCH_INPUT_CATALOGS } from '../src/shared/search'
import { PLATFORMS } from '../src/shared/platforms'
import {
  blockTaobaoQueue, isTaobaoQueueBlocked, beginTaobaoBatch, enqueueTaobaoJob, taobaoQueueState
} from '../src/main/taobao-search/queue'

/** Canonical order of the chain's text platforms plus the independent channel. */
const ALL_TEXT_PLATFORMS: Platform[] = [
  'discogs', 'ebay', 'smartSearch'
]

const {
  mockQueryDiscogs, mockQueryEbay, mockQuerySmartSearch,
  mockQueryXianyu, mockQueryTaobao,
  mockDownloadImage, mockLoadArchivedFoundResults, mockGetSetting
} = vi.hoisted(() => ({
  mockQueryDiscogs: vi.fn(),
  mockQueryEbay: vi.fn(),
  mockQuerySmartSearch: vi.fn(),
  mockQueryXianyu: vi.fn(),
  mockQueryTaobao: vi.fn(),
  mockDownloadImage: vi.fn(),
  mockLoadArchivedFoundResults: vi.fn(),
  mockGetSetting: vi.fn()
}))

vi.mock('../src/main/queries/discogs', () => ({ queryDiscogs: mockQueryDiscogs }))
vi.mock('../src/main/queries/ebay', () => ({ queryEbay: mockQueryEbay }))
vi.mock('../src/main/queries/smart-search', () => ({ querySmartSearch: mockQuerySmartSearch }))
vi.mock('../src/main/queries/xianyu', () => ({ queryXianyu: mockQueryXianyu }))
vi.mock('../src/main/queries/taobao', () => ({ queryTaobao: mockQueryTaobao }))
vi.mock('../src/main/image', () => ({ downloadImage: mockDownloadImage }))
vi.mock('../src/main/feishu/archived', () => ({ loadArchivedFoundResults: mockLoadArchivedFoundResults }))
vi.mock('../src/main/settings', () => ({
  getSetting: mockGetSetting,
  getSettings: vi.fn(() => ({})),
  setSetting: vi.fn(),
  updateSettings: vi.fn()
}))

/** Settings that let every gated source through (smart search/proxy and API credentials). */
const openGate: Record<string, unknown> = {
  llm: {
    apiKey: 'key',
    sites: ['kojima', 'cdjapan']
  },
  proxyEnabled: true,
  proxyHost: '127.0.0.1',
  proxyPort: 1080,
  discogsToken: 'discogs-token',
  ebayClientId: 'ebay-id',
  ebayClientSecret: 'ebay-secret'
}

import {
  executeBatchQuery,
  cancelBatchQuery,
  isBatchQueryRunning,
  type BatchQueryResult
} from '../src/main/orchestrator'

const found = (platform: string) => ({
  platform,
  name: 'Album',
  artist: 'Artist',
  priceMin: 10,
  priceMax: 20,
  coverUrl: null,
  link: null,
  status: 'found' as const
})

const foundWith = (platform: string, name: string | null, artist: string | null) => ({
  platform,
  name,
  artist,
  priceMin: 10,
  priceMax: 20,
  coverUrl: null,
  link: null,
  status: 'found' as const
})

let sendMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  sendMock = vi.fn()
  vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([{ isDestroyed: () => false, webContents: { send: sendMock } }] as never)

  mockQueryDiscogs.mockResolvedValue(found('discogs'))
  mockQueryEbay.mockResolvedValue(found('ebay'))
  mockQuerySmartSearch.mockResolvedValue(found('smartSearch'))
  mockQueryXianyu.mockResolvedValue(found('xianyu'))
  mockQueryTaobao.mockResolvedValue(found('taobao'))
  mockDownloadImage.mockResolvedValue({ base64: 'BASE64', mimeType: 'image/jpeg' })
  mockLoadArchivedFoundResults.mockResolvedValue(new Map())
  mockGetSetting.mockImplementation((key: string) => openGate[key])
})

afterEach(() => {
  cancelBatchQuery()
})

describe('executeBatchQuery', () => {
  it('runs all platforms for each catalog number and normalizes input', async () => {
    const results = await executeBatchQuery(['uccg90530', 'UICD-6234'], ALL_TEXT_PLATFORMS)

    expect(results.map(r => r.catalogNumber)).toEqual(['UCCG-90530', 'UICD-6234'])
    expect(results[0].results).toHaveLength(3)
    expect(mockQueryDiscogs).toHaveBeenCalledWith('UCCG-90530', expect.anything())
    expect(mockQueryEbay).toHaveBeenCalledWith('UCCG-90530', expect.anything())
    expect(mockQuerySmartSearch).toHaveBeenCalledWith('UCCG-90530', expect.anything())

    // Progress events are emitted per platform
    const events = sendMock.mock.calls.map(([channel, data]) => ({ channel, event: data.event }))
    expect(events.filter(e => e.channel === 'query:progress' && e.event === 'query:start')).toHaveLength(2)
    expect(events.filter(e => e.event === 'query:complete')).toHaveLength(2)

    // Feishu is written only by the manual 入库 dialog, never by a batch query.
  })

  it('only queries the platforms passed in', async () => {
    const results = await executeBatchQuery(['X-1'], ['discogs', 'ebay'])
    expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay'])
    expect(mockQuerySmartSearch).not.toHaveBeenCalled()
  })

  it('resets a Taobao batch circuit only for a fresh Taobao-enabled batch', async () => {
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl: 'https://cover.example/x.jpg' })
    blockTaobaoQueue('cancelled', '已跳过淘宝验证')
    expect(isTaobaoQueueBlocked()).toBe(true)

    cancelBatchQuery()
    expect(isTaobaoQueueBlocked()).toBe(true)

    await executeBatchQuery(['X-1'], ['discogs'])
    expect(isTaobaoQueueBlocked()).toBe(true)
    expect(mockQueryTaobao).not.toHaveBeenCalled()

    await executeBatchQuery(['X-1'], ['discogs', 'taobao'])
    expect(isTaobaoQueueBlocked()).toBe(false)
    expect(mockQueryDiscogs).toHaveBeenCalledTimes(2)
    expect(mockQueryTaobao).toHaveBeenCalledTimes(1)
    beginTaobaoBatch()
  })

  it('throws when no platforms are selected', async () => {
    await expect(executeBatchQuery(['X-1'], [])).rejects.toThrow('No platforms selected')
  })

  it('runs chain platforms concurrently with the independent pass and keeps canonical order', async () => {
    const called: string[] = []
    mockQueryDiscogs.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
      called.push('discogs')
      return found('discogs')
    })
    mockQueryEbay.mockImplementation(async () => { called.push('ebay'); return found('ebay') })
    mockQuerySmartSearch.mockImplementation(async () => { called.push('smartSearch'); return found('smartSearch') })

    const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

    // Fast chain platforms must not wait for the slow one, and the independent
    // pass starts alongside them instead of after the chain.
    expect(called).toEqual(['smartSearch', 'ebay', 'discogs'])
    expect(results[0].results.map(r => r.platform)).toEqual(ALL_TEXT_PLATFORMS)
  })

  it('throws when no catalog numbers are provided', async () => {
    await expect(executeBatchQuery(['  ', ''])).rejects.toThrow('No catalog numbers provided')
    await expect(executeBatchQuery([])).rejects.toThrow('No catalog numbers provided')
  })

  it(`accepts up to ${MAX_SEARCH_INPUT_CATALOGS} catalog numbers`, async () => {
    const atLimit = Array.from({ length: MAX_SEARCH_INPUT_CATALOGS }, (_, i) => `X-${i}`)

    const results = await executeBatchQuery(atLimit, ['discogs'])

    expect(results).toHaveLength(MAX_SEARCH_INPUT_CATALOGS)
    expect(mockQueryDiscogs).toHaveBeenCalledTimes(MAX_SEARCH_INPUT_CATALOGS)
  })

  it(`throws when more than ${MAX_SEARCH_INPUT_CATALOGS} catalog numbers are provided`, async () => {
    const tooMany = Array.from({ length: MAX_SEARCH_INPUT_CATALOGS + 1 }, (_, i) => `X-${i}`)

    await expect(executeBatchQuery(tooMany)).rejects.toThrow(
      `Maximum ${MAX_SEARCH_INPUT_CATALOGS} catalog numbers allowed`
    )
    expect(mockQueryDiscogs).not.toHaveBeenCalled()
  })

  it('counts deduplicated catalog numbers, not raw input lines', async () => {
    const atLimit = Array.from({ length: MAX_SEARCH_INPUT_CATALOGS }, (_, i) => `X-${i}`)

    const results = await executeBatchQuery([...atLimit, atLimit[0]!], ['discogs'])

    expect(results).toHaveLength(MAX_SEARCH_INPUT_CATALOGS)
  })

  it('deduplicates catalog numbers after normalization', async () => {
    const results = await executeBatchQuery(['uccg90530', 'UCCG-90530', ' uccg 90530 '], ['discogs'])
    expect(results.map(result => result.catalogNumber)).toEqual(['UCCG-90530'])
    expect(mockQueryDiscogs).toHaveBeenCalledTimes(1)
  })

  it('records per-platform errors and continues with other platforms', async () => {
    mockQueryEbay.mockRejectedValue(new Error('eBay is down'))

    const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)
    const ebayResult = results[0].results.find(r => r.platform === 'ebay')
    expect(ebayResult).toMatchObject({ status: 'error', error: 'eBay is down' })
    expect(results[0].results).toHaveLength(3)
  })

  it('aborts in-flight queries and emits a batch-cancelled event', async () => {
    let resolveDiscogs: (value: unknown) => void = () => {}
    mockQueryDiscogs.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveDiscogs = resolve
        })
    )

    const promise = executeBatchQuery(['X-1'])
    await vi.waitFor(() => expect(mockQueryDiscogs).toHaveBeenCalled())

    cancelBatchQuery()
    resolveDiscogs(found('discogs'))

    const results: BatchQueryResult[] = await promise
    expect(results).toEqual([])
    expect(sendMock.mock.calls.some(([, data]) => data.event === 'query:batch-cancelled')).toBe(true)
    // A cancelled batch must not write anything to Feishu (manual 入库 only).
  })

  it('starts the image source and Taobao on the first usable cover and merges in canonical order', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    const calls: string[] = []
    mockQueryDiscogs.mockImplementation(async () => {
      calls.push('discogs')
      return { ...found('discogs'), coverUrl }
    })
    mockQueryXianyu.mockImplementation(async () => { calls.push('xianyu'); return found('xianyu') })
    mockQueryTaobao.mockImplementation(async () => { calls.push('taobao'); return found('taobao') })

    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao', 'xianyu'])

    // Both image channels start as soon as Discogs supplies a cover. Taobao
    // enters its serial queue immediately; Xianyu waits for the base64 download.
    expect(calls).toEqual(['discogs', 'taobao', 'xianyu'])
    expect(mockDownloadImage).toHaveBeenCalledTimes(1)
    expect(mockDownloadImage).toHaveBeenCalledWith(coverUrl, 1000)
    expect(mockQueryXianyu).toHaveBeenCalledWith('X-1', 'BASE64', expect.anything())
    // Taobao now consumes the phase-one results (used by 拍立淘 to pick a cover
    // and a price anchor), not the cover URL.
    expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [{ ...found('discogs'), coverUrl }], expect.anything())
    expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'xianyu', 'taobao'])
    expect(sendMock.mock.calls.filter(([, data]) => data.event === 'query:complete')).toHaveLength(1)
  })

  it('passes the phase-one text results to Taobao without downloading base64', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })

    await executeBatchQuery(['X-1'], ['discogs', 'taobao'])

    expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [{ ...found('discogs'), coverUrl }], expect.anything())
    // Only Xianyu's actor needs the 1000px JPEG base64.
    expect(mockDownloadImage).not.toHaveBeenCalled()
  })

  it('keeps the catalog when the cover download rejects instead of returning null', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })
    mockDownloadImage.mockRejectedValue(new Error('proxy is down'))

    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao', 'xianyu'])

    expect(results).toHaveLength(1)
    expect(results[0].results.find(r => r.platform === 'xianyu'))
      .toMatchObject({ status: 'not_found', error: '封面图下载失败，无法执行以图搜物' })
    expect(results[0].results.find(r => r.platform === 'taobao')?.status).toBe('found')
  })

  it('runs Taobao with text results even when the base64 download fails', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })
    mockDownloadImage.mockResolvedValue(null)

    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao', 'xianyu'])

    expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [{ ...found('discogs'), coverUrl }], expect.anything())
    expect(mockQueryXianyu).not.toHaveBeenCalled()
    expect(results[0].results.find(r => r.platform === 'xianyu'))
      .toMatchObject({ status: 'not_found', error: '封面图下载失败，无法执行以图搜物' })
    expect(results[0].results.find(r => r.platform === 'taobao')?.status).toBe('found')
  })

  it('still calls Taobao with text results when no cover is available', async () => {
    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao', 'xianyu'])

    expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [found('discogs')], expect.anything())
    expect(mockQueryXianyu).not.toHaveBeenCalled()
    expect(mockDownloadImage).not.toHaveBeenCalled()
    // Only the image actor is short-circuited; Taobao handles cover selection
    // (and its own uncached no-cover placeholder) inside the query layer.
    expect(results[0].results.find(r => r.platform === 'xianyu'))
      .toMatchObject({ status: 'not_found', error: '无可用封面图，无法执行以图搜物' })
    expect(results[0].results.find(r => r.platform === 'taobao')?.status).toBe('found')
  })

  it('does not short-circuit Taobao when no image platform is enabled', async () => {
    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao'])

    expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [found('discogs')], expect.anything())
    expect(mockDownloadImage).not.toHaveBeenCalled()
    expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'taobao'])
    expect(results[0].results.find(r => r.platform === 'taobao')).toMatchObject({ status: 'found' })
  })

  it('starts Taobao while the image source is still in flight', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    let resolveXianyu: (value: unknown) => void = () => {}
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })
    mockQueryXianyu.mockImplementation(() => new Promise(resolve => { resolveXianyu = resolve }))
    mockQueryTaobao.mockResolvedValue(found('taobao'))

    const promise = executeBatchQuery(['X-1'], ['discogs', 'xianyu', 'taobao'])
    await vi.waitFor(() => expect(mockQueryXianyu).toHaveBeenCalled())
    expect(mockQueryTaobao).toHaveBeenCalledTimes(1)

    resolveXianyu(found('xianyu'))
    const results = await promise

    expect(mockQueryTaobao).toHaveBeenCalledTimes(1)
    expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'xianyu', 'taobao'])
  })

  it('starts Taobao on the first usable cover without waiting for the other text sources', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    let resolveEbay: (value: unknown) => void = () => {}
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })
    mockQueryEbay.mockImplementation(() => new Promise(resolve => { resolveEbay = resolve }))

    const promise = executeBatchQuery(['X-1'], ['discogs', 'ebay', 'taobao'])
    await vi.waitFor(() => expect(mockQueryTaobao).toHaveBeenCalled())
    expect(mockQueryEbay).toHaveBeenCalledTimes(1)
    // The context is a snapshot of what had arrived when the cover appeared.
    const [, snapshot] = mockQueryTaobao.mock.calls[0] as unknown as [string, Array<{ platform: string }>, AbortSignal]
    expect(snapshot.map(r => r.platform)).toEqual(['discogs'])

    resolveEbay(found('ebay'))
    const results = await promise
    expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay', 'taobao'])
  })

  it('starts the image source on the first usable cover without waiting for the other text sources', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    let resolveEbay: (value: unknown) => void = () => {}
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })
    mockQueryEbay.mockImplementation(() => new Promise(resolve => { resolveEbay = resolve }))

    const promise = executeBatchQuery(['X-1'], ['discogs', 'ebay', 'xianyu'])
    await vi.waitFor(() => expect(mockQueryXianyu).toHaveBeenCalled())
    expect(mockDownloadImage).toHaveBeenCalledWith(coverUrl, 1000)
    expect(mockQueryEbay).toHaveBeenCalledTimes(1)

    resolveEbay(found('ebay'))
    const results = await promise
    expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay', 'xianyu'])
  })

  it('starts Taobao on a rawItems cover when no main cover URL is usable', async () => {
    const rawCover = 'https://img.example/official.jpg'
    let resolveEbay: (value: unknown) => void = () => {}
    mockQueryDiscogs.mockResolvedValue({
      ...found('discogs'), coverUrl: null, rawItems: [{ pic_url: rawCover }]
    })
    mockQueryEbay.mockImplementation(() => new Promise(resolve => { resolveEbay = resolve }))

    const promise = executeBatchQuery(['X-1'], ['discogs', 'ebay', 'taobao'])
    await vi.waitFor(() => expect(mockQueryTaobao).toHaveBeenCalled())
    const [, snapshot] = mockQueryTaobao.mock.calls[0] as unknown as [string, Array<{ platform: string }>, AbortSignal]
    expect(snapshot.map(r => r.platform)).toEqual(['discogs'])

    resolveEbay(found('ebay'))
    await promise
  })

  it('keeps a text result with malformed raw rows and still starts Taobao', async () => {
    mockQueryDiscogs.mockResolvedValue({
      ...found('discogs'), coverUrl: 'https://cover.example/x.jpg', rawItems: [null]
    })

    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao'])

    expect(results[0].results.find(r => r.platform === 'discogs')?.status).toBe('found')
    expect(mockQueryTaobao).toHaveBeenCalledTimes(1)
  })

  it('settles cover-triggered passes when the batch is cancelled', async () => {
    const coverUrl = 'https://cover.example/x.jpg'
    let resolveEbay: (value: unknown) => void = () => {}
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })
    mockQueryEbay.mockImplementation(() => new Promise(resolve => { resolveEbay = resolve }))
    mockQueryTaobao.mockImplementation((_catalog, _context, signal?: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
      }))
    mockQueryXianyu.mockImplementation((_catalog, _base64, signal?: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
      }))

    const promise = executeBatchQuery(['X-1'], ['discogs', 'ebay', 'taobao', 'xianyu'])
    await vi.waitFor(() => expect(mockQueryTaobao).toHaveBeenCalled())
    cancelBatchQuery()
    // Let the abort-aware passes reject while the text phase is still settling:
    // their creation-time catch handlers must prevent unhandled rejections.
    await new Promise(resolve => setTimeout(resolve, 20))
    resolveEbay(found('ebay'))

    const results = await promise
    expect(results).toEqual([])
    expect(taobaoQueueState().pending).toBe(0)
    expect(sendMock.mock.calls.some(([, data]) => data.event === 'query:batch-cancelled')).toBe(true)
  })

  it('merges the Taobao result in canonical PLATFORMS order', async () => {
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl: 'https://cover.example/x.jpg' })
    // eBay lands after the cover-triggered channels have already started.
    mockQueryEbay.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
      return found('ebay')
    })
    mockQueryXianyu.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
      return found('xianyu')
    })
    mockQueryTaobao.mockResolvedValue({ ...found('taobao'), name: 'Taobao Listing' })

    const results = await executeBatchQuery(['X-1'], PLATFORMS)

    expect(results[0].results.map(r => r.platform)).toEqual(PLATFORMS)
    expect(results[0].results.find(r => r.platform === 'taobao')?.name).toBe('Taobao Listing')
    // The independent smart-search result and later text sources are not part
    // of the context snapshot taken when the first usable cover appeared.
    expect(mockQueryTaobao).toHaveBeenCalledWith(
      'X-1', [{ ...found('discogs'), coverUrl: 'https://cover.example/x.jpg' }], expect.anything()
    )
  })

  it('uses the context at cover time and still merges later text errors', async () => {
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl: 'https://cover.example/x.jpg' })
    mockQueryEbay.mockRejectedValue(new Error('eBay is down'))

    const results = await executeBatchQuery(['X-1'], ['discogs', 'ebay', 'taobao'])

    const [, textResults] = mockQueryTaobao.mock.calls[0] as unknown as [
      string,
      Array<{ platform: string; status: string; error?: string }>,
      AbortSignal
    ]
    expect(textResults.map(r => r.platform)).toEqual(['discogs'])
    expect(results[0].results.find(r => r.platform === 'ebay'))
      .toMatchObject({ status: 'error', error: 'eBay is down' })
  })

  it('rejects a private-network cover URL before it reaches the paid image source', async () => {
    const coverUrl = 'http://127.0.0.1/x.jpg'
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl })

    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao', 'xianyu'])

    expect(mockQueryXianyu).not.toHaveBeenCalled()
    expect(mockDownloadImage).not.toHaveBeenCalled()
    expect(results[0].results.find(r => r.platform === 'xianyu'))
      .toMatchObject({ status: 'not_found', error: '无可用封面图，无法执行以图搜物' })
    expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [{ ...found('discogs'), coverUrl }], expect.anything())
    expect(results[0].results.find(r => r.platform === 'taobao')?.status).toBe('found')
  })

  it('keeps the default platform set free of opt-in sources', async () => {
    await executeBatchQuery(['X-1'])
    expect(mockQueryTaobao).not.toHaveBeenCalled()
    expect(mockQueryXianyu).not.toHaveBeenCalled()
  })

  it('contains a Taobao failure without breaking the batch', async () => {
    mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl: 'https://cover.example/x.jpg' })
    mockQueryTaobao.mockRejectedValue(new Error('Taobao session down'))

    const results = await executeBatchQuery(['X-1'], ['discogs', 'taobao', 'xianyu'])

    expect(results[0].results.find(r => r.platform === 'taobao'))
      .toMatchObject({ status: 'error', error: 'Taobao session down' })
    expect(results[0].results.find(r => r.platform === 'xianyu')?.status).toBe('found')
  })

  it('exposes whether a batch query is currently running', async () => {
    let resolveDiscogs: (value: unknown) => void = () => {}
    mockQueryDiscogs.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveDiscogs = resolve
        })
    )

    expect(isBatchQueryRunning()).toBe(false)
    const promise = executeBatchQuery(['X-1'])
    await vi.waitFor(() => expect(isBatchQueryRunning()).toBe(true))

    resolveDiscogs(found('discogs'))
    await promise
    expect(isBatchQueryRunning()).toBe(false)
  })

  describe('independent smart-search pass', () => {
    const payloads = () => sendMock.mock.calls.map(([, payload]) => payload as Record<string, unknown>)

    it('never feeds the independent result into phase two or Taobao', async () => {
      mockQuerySmartSearch.mockResolvedValue({
        ...found('smartSearch'),
        name: 'Smart Album',
        priceMin: 999,
        coverUrl: 'https://cdjapan.co.jp/smart.jpg'
      })

      const results = await executeBatchQuery(['X-1'], ['discogs', 'smartSearch', 'xianyu', 'taobao'])

      expect(mockDownloadImage).not.toHaveBeenCalled()
      expect(mockQueryXianyu).not.toHaveBeenCalled()
      expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [found('discogs')], expect.anything())
      expect(results[0].results.find(r => r.platform === 'xianyu'))
        .toMatchObject({ status: 'not_found', error: '无可用封面图，无法执行以图搜物' })
      expect(results[0].results.map(r => r.platform))
        .toEqual(['discogs', 'smartSearch', 'xianyu', 'taobao'])
    })

    it('emits progress/result events for an image channel short-circuited by a missing chain cover', async () => {
      mockQuerySmartSearch.mockResolvedValue({
        ...found('smartSearch'), coverUrl: 'https://cdjapan.co.jp/smart.jpg'
      })

      const results = await executeBatchQuery(['X-1'], ['discogs', 'smartSearch', 'xianyu'])

      expect(results[0].results.find(r => r.platform === 'xianyu'))
        .toMatchObject({ status: 'not_found', error: '无可用封面图，无法执行以图搜物' })
      expect(payloads().some(p => p.platform === 'xianyu' && p.event === 'query:result')).toBe(true)
      expect(payloads().some(p => p.event === 'query:progress' && p.platform === 'xianyu' && p.status === 'not_found')).toBe(true)
    })

    it('keeps Taobao on the empty chain context when only the independent pass found a cover', async () => {
      mockQuerySmartSearch.mockResolvedValue({
        ...found('smartSearch'), coverUrl: 'https://cdjapan.co.jp/smart.jpg'
      })

      const results = await executeBatchQuery(['X-1'], ['smartSearch', 'taobao'])

      expect(mockQueryTaobao).toHaveBeenCalledWith('X-1', [], expect.anything())
      expect(results[0].results.map(r => r.platform)).toEqual(['smartSearch', 'taobao'])
      expect(payloads().some(p => p.event === 'query:result' && p.platform === 'taobao')).toBe(true)
    })

    it('does not wait for the independent pass before phase two or Taobao', async () => {
      let resolveSmart: (value: unknown) => void = () => {}
      mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl: 'https://cover.example/x.jpg' })
      mockQuerySmartSearch.mockImplementation(() => new Promise(resolve => { resolveSmart = resolve }))

      const promise = executeBatchQuery(['X-1'], ['discogs', 'smartSearch', 'xianyu', 'taobao'])
      await vi.waitFor(() => expect(mockQueryTaobao).toHaveBeenCalled())
      expect(mockQuerySmartSearch).toHaveBeenCalledTimes(1)
      expect(mockQueryXianyu).toHaveBeenCalledTimes(1)
      expect(payloads().filter(p => p.event === 'query:complete')).toHaveLength(0)
      // The smart-search Chrome pool is a separate instance from the local
      // 拍立淘 WebContentsView; no text-source barrier holds the pass.
      expect(taobaoQueueState().pending).toBe(0)

      resolveSmart(found('smartSearch'))
      const results = await promise
      expect(mockQueryTaobao).toHaveBeenCalledTimes(1)
      expect(taobaoQueueState().pending).toBe(0)
      expect(results[0].results.map(r => r.platform))
        .toEqual(['discogs', 'smartSearch', 'xianyu', 'taobao'])
      expect(payloads().filter(p => p.event === 'query:complete')).toHaveLength(1)
    })

    it('lets a real Taobao queue job run while the independent pass is still in flight', async () => {
      let resolveSmart: (value: unknown) => void = () => {}
      mockQuerySmartSearch.mockImplementation(() => new Promise(resolve => { resolveSmart = resolve }))

      const promise = executeBatchQuery(['X-1'], ['smartSearch'])
      await vi.waitFor(() => expect(mockQuerySmartSearch).toHaveBeenCalled())

      // A live queue job must not wait for the independent pass (or any
      // text-source grace). vi.waitFor's 1s ceiling makes a reintroduced
      // barrier fail this case instead of hanging it.
      let jobRan = false
      const job = enqueueTaobaoJob(() => { jobRan = true; return Promise.resolve('done') })
      await vi.waitFor(() => expect(jobRan).toBe(true))
      expect(await job).toBe('done')
      expect(payloads().filter(p => p.event === 'query:complete')).toHaveLength(0)

      resolveSmart(found('smartSearch'))
      await promise
      expect(taobaoQueueState().pending).toBe(0)
    })

    it('lets the chain finish while the independent pass runs, then completes once', async () => {
      let resolveSmart: (value: unknown) => void = () => {}
      mockQuerySmartSearch.mockImplementation(() => new Promise(resolve => { resolveSmart = resolve }))

      const promise = executeBatchQuery(['X-1'], ['discogs', 'smartSearch'])
      await vi.waitFor(() => expect(mockQuerySmartSearch).toHaveBeenCalled())
      // An unsettled independent pass must not emit COMPLETE early.
      expect(payloads().filter(p => p.event === 'query:complete')).toHaveLength(0)

      resolveSmart(found('smartSearch'))
      const results = await promise

      expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'smartSearch'])
      const smartResult = payloads().findIndex(p => p.event === 'query:result' && p.platform === 'smartSearch')
      const complete = payloads().findIndex(p => p.event === 'query:complete')
      expect(smartResult).toBeGreaterThanOrEqual(0)
      expect(smartResult).toBeLessThan(complete)
      expect(payloads().filter(p => p.event === 'query:complete')).toHaveLength(1)
    })

    it('contains an independent-pass error without breaking the chain results', async () => {
      mockQuerySmartSearch.mockRejectedValue(new Error('Smart search timed out'))

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results).toHaveLength(3)
      expect(results[0].results.find(r => r.platform === 'smartSearch'))
        .toMatchObject({ status: 'error', error: 'Smart search timed out' })
      expect(results[0].results.find(r => r.platform === 'discogs')?.status).toBe('found')
      expect(payloads().some(p => p.event === 'query:result' && p.platform === 'smartSearch')).toBe(true)
    })

    it('reuses an archived smart result through the same progress/result events', async () => {
      mockLoadArchivedFoundResults.mockResolvedValue(new Map([
        ['X-1', new Map([['smartSearch', { ...found('smartSearch'), name: 'Archived Smart' }]])]
      ]))

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(mockQuerySmartSearch).not.toHaveBeenCalled()
      expect(results[0].results.find(r => r.platform === 'smartSearch')?.name).toBe('Archived Smart')
      expect(payloads().some(p => p.platform === 'smartSearch' && p.status === 'complete')).toBe(true)
      expect(payloads().some(p => p.platform === 'smartSearch' && p.event === 'query:result')).toBe(true)
    })

    it('runs a batch whose only channel is the independent pass', async () => {
      const results = await executeBatchQuery(['X-1'], ['smartSearch'])

      expect(results[0].results.map(r => r.platform)).toEqual(['smartSearch'])
      expect(results[0].results[0].status).toBe('found')
      expect(payloads().some(p => p.platform === 'smartSearch' && p.status === 'loading')).toBe(true)
      expect(payloads().filter(p => p.event === 'query:complete')).toHaveLength(1)
    })

    it('settles the independent pass before an aborted catalog is discarded', async () => {
      let resolveSmart: (value: unknown) => void = () => {}
      mockQuerySmartSearch.mockImplementation(() => new Promise(resolve => { resolveSmart = resolve }))

      const promise = executeBatchQuery(['X-1'], ['smartSearch'])
      await vi.waitFor(() => expect(mockQuerySmartSearch).toHaveBeenCalled())
      cancelBatchQuery()

      let settled = false
      void promise.then(() => { settled = true })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(settled).toBe(false)

      resolveSmart(found('smartSearch'))
      await promise
      expect(settled).toBe(true)
      expect(taobaoQueueState().pending).toBe(0)
      expect(payloads().some(p => p.event === 'query:batch-cancelled')).toBe(true)
    })

    it('cancels an in-flight independent pass without leaking the pass or COMPLETE', async () => {
      let resolveSmart: (value: unknown) => void = () => {}
      mockQuerySmartSearch.mockImplementation(() => new Promise(resolve => { resolveSmart = resolve }))

      const promise = executeBatchQuery(['X-1'], ['smartSearch'])
      await vi.waitFor(() => expect(mockQuerySmartSearch).toHaveBeenCalled())
      // The finally block still waits for the independent pass before the
      // catalog is discarded.

      cancelBatchQuery()
      resolveSmart(found('smartSearch'))
      const results = await promise

      expect(results).toEqual([])
      expect(taobaoQueueState().pending).toBe(0)
      expect(payloads().filter(p => p.event === 'query:complete')).toHaveLength(0)
      expect(payloads().some(p => p.event === 'query:cancelled' && p.platform === 'smartSearch')).toBe(true)
      expect(payloads().some(p => p.event === 'query:batch-cancelled')).toBe(true)
    })
  })

  describe('Feishu archive reuse', () => {
    it('skips the live query for a channel already found, but keeps the others', async () => {
      mockLoadArchivedFoundResults.mockResolvedValue(new Map([
        ['UCCG-90530', new Map([['discogs', { ...found('discogs'), name: 'Archived Album' }]])]
      ]))

      const results = await executeBatchQuery(['uccg90530'], ['discogs', 'ebay'])

      expect(mockLoadArchivedFoundResults).toHaveBeenCalledWith(['UCCG-90530'], expect.anything())
      expect(mockQueryDiscogs).not.toHaveBeenCalled()
      expect(mockQueryEbay).toHaveBeenCalledTimes(1)
      expect(results[0].results.find(r => r.platform === 'discogs')?.name).toBe('Archived Album')

      // A skipped channel still emits the usual progress/result events.
      const payloads = sendMock.mock.calls.map(([, payload]) => payload as Record<string, unknown>)
      expect(payloads.some(p => p.platform === 'discogs' && p.status === 'complete')).toBe(true)
      expect(payloads.some(p => p.platform === 'discogs' && p.event === 'query:result')).toBe(true)
    })

    it('skips the cover download, Xianyu and Taobao when their phase-two results are archived', async () => {
      mockLoadArchivedFoundResults.mockResolvedValue(new Map([
        ['X-1', new Map([['xianyu', found('xianyu')], ['taobao', found('taobao')]])]
      ]))

      const results = await executeBatchQuery(['X-1'], ['discogs', 'xianyu', 'taobao'])

      expect(mockDownloadImage).not.toHaveBeenCalled()
      expect(mockQueryXianyu).not.toHaveBeenCalled()
      expect(mockQueryTaobao).not.toHaveBeenCalled()
      expect(results[0].results.filter(r => r.platform === 'xianyu' || r.platform === 'taobao'))
        .toHaveLength(2)
    })

    it('still prepares the Xianyu cover when only Taobao is archived', async () => {
      mockLoadArchivedFoundResults.mockResolvedValue(new Map([
        ['X-1', new Map([['taobao', found('taobao')]])]
      ]))
      mockQueryDiscogs.mockResolvedValue({ ...found('discogs'), coverUrl: 'https://cover.example/x.jpg' })

      await executeBatchQuery(['X-1'], ['discogs', 'xianyu', 'taobao'])

      expect(mockQueryTaobao).not.toHaveBeenCalled()
      expect(mockDownloadImage).toHaveBeenCalledTimes(1)
      expect(mockQueryXianyu).toHaveBeenCalledTimes(1)
    })

    it('falls back to live queries when the archive lookup returns nothing', async () => {
      mockLoadArchivedFoundResults.mockResolvedValue(new Map())

      await executeBatchQuery(['X-1'], ['discogs', 'ebay'])

      expect(mockQueryDiscogs).toHaveBeenCalledTimes(1)
      expect(mockQueryEbay).toHaveBeenCalledTimes(1)
    })
  })

  describe('smart-search API / sites / proxy gate', () => {
    const gatedQueries = [mockQuerySmartSearch]
    const progressPlatforms = () => sendMock.mock.calls
      .map(([, payload]) => payload as Record<string, unknown>)
      .filter(p => p.event === 'query:result')
      .map(p => String(p.platform))

    it('keeps all channels when smart search and the proxy are configured', async () => {
      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)
      expect(results[0].results.map(r => r.platform)).toEqual(ALL_TEXT_PLATFORMS)
    })

    it('drops the channel when the smart-search API is not configured', async () => {
      mockGetSetting.mockImplementation((key: string) => key === 'llm' ? undefined : openGate[key])

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay'])
      gatedQueries.forEach(query => expect(query).not.toHaveBeenCalled())
      expect(progressPlatforms()).toEqual(['discogs', 'ebay'])
    })

    it('drops the channel when the API key is blank', async () => {
      const llm = { ...(openGate.llm as Record<string, unknown>), apiKey: '  ' }
      mockGetSetting.mockImplementation((key: string) => key === 'llm' ? llm : openGate[key])

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay'])
      expect(mockQuerySmartSearch).not.toHaveBeenCalled()
    })

    it('drops the channel when no site is selected', async () => {
      const llm = { ...(openGate.llm as Record<string, unknown>), sites: [] }
      mockGetSetting.mockImplementation((key: string) => key === 'llm' ? llm : openGate[key])

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay'])
      expect(mockQuerySmartSearch).not.toHaveBeenCalled()
    })

    it('keeps the channel when at least one site is selected', async () => {
      const llm = { ...(openGate.llm as Record<string, unknown>), sites: ['cdjapan', 'unknown-site'] }
      mockGetSetting.mockImplementation((key: string) => key === 'llm' ? llm : openGate[key])

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(ALL_TEXT_PLATFORMS)
      expect(mockQuerySmartSearch).toHaveBeenCalledTimes(1)
    })

    it('drops the channel when the proxy is off', async () => {
      mockGetSetting.mockImplementation((key: string) => key === 'proxyEnabled' ? false : openGate[key])

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay'])
      gatedQueries.forEach(query => expect(query).not.toHaveBeenCalled())
    })

    it('throws when every selected channel is gated', async () => {
      mockGetSetting.mockImplementation(() => undefined)
      await expect(executeBatchQuery(['X-1'], ['smartSearch'])).rejects.toThrow('No platforms selected')
    })

    it('does not reuse archived results for dropped channels', async () => {
      mockGetSetting.mockImplementation((key: string) => key === 'proxyEnabled' ? false : openGate[key])
      mockLoadArchivedFoundResults.mockResolvedValue(new Map([
        ['X-1', new Map([['smartSearch', found('smartSearch')]])]
      ]))

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay'])
      expect(progressPlatforms()).not.toContain('smartSearch')
    })
  })

  describe('API credential gate for Discogs/eBay', () => {
    const progressPlatforms = () => sendMock.mock.calls
      .map(([, payload]) => payload as Record<string, unknown>)
      .filter(p => p.event === 'query:result')
      .map(p => String(p.platform))

    it('drops Discogs when its token is missing', async () => {
      mockGetSetting.mockImplementation((key: string) => key === 'discogsToken' ? undefined : openGate[key])

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(ALL_TEXT_PLATFORMS.filter(p => p !== 'discogs'))
      expect(mockQueryDiscogs).not.toHaveBeenCalled()
      expect(progressPlatforms()).not.toContain('discogs')
    })

    it('drops eBay when either OAuth half is missing', async () => {
      mockGetSetting.mockImplementation((key: string) => key === 'ebayClientSecret' ? '' : openGate[key])

      const results = await executeBatchQuery(['X-1'], ALL_TEXT_PLATFORMS)

      expect(results[0].results.map(r => r.platform)).toEqual(ALL_TEXT_PLATFORMS.filter(p => p !== 'ebay'))
      expect(mockQueryEbay).not.toHaveBeenCalled()
      expect(progressPlatforms()).not.toContain('ebay')
    })

    it('throws when both default API sources lack credentials', async () => {
      mockGetSetting.mockImplementation((key: string) =>
        ['discogsToken', 'ebayClientId', 'ebayClientSecret'].includes(key) ? undefined : openGate[key])
      await expect(executeBatchQuery(['X-1'], ['discogs', 'ebay'])).rejects.toThrow('No platforms selected')
      expect(mockQueryDiscogs).not.toHaveBeenCalled()
      expect(mockQueryEbay).not.toHaveBeenCalled()
    })

    it('does not reuse archived results for missing-credential channels', async () => {
      mockGetSetting.mockImplementation((key: string) => key === 'discogsToken' ? undefined : openGate[key])
      mockLoadArchivedFoundResults.mockResolvedValue(new Map([
        ['X-1', new Map([['discogs', found('discogs')]])]
      ]))

      const results = await executeBatchQuery(['X-1'], ['discogs', 'ebay'])

      expect(results[0].results.map(r => r.platform)).toEqual(['ebay'])
      expect(mockQueryDiscogs).not.toHaveBeenCalled()
      expect(progressPlatforms()).not.toContain('discogs')
    })

    it('restores both channels once credentials are filled', async () => {
      const results = await executeBatchQuery(['X-1'], ['discogs', 'ebay'])
      expect(results[0].results.map(r => r.platform)).toEqual(['discogs', 'ebay'])
      expect(mockQueryDiscogs).toHaveBeenCalledTimes(1)
      expect(mockQueryEbay).toHaveBeenCalledTimes(1)
    })
  })
})
