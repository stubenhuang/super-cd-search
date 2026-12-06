import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { session } from 'electron'
import { setSetting, deleteSetting } from '../src/main/settings'
import { DEFAULT_APIFY_SETTINGS, resolveApifySettings } from '../src/shared/apify'
import {
  searchLensVisualMatches,
  searchXianyuByImage,
  normalizeListings,
  parsePriceCNY,
  ApifyClientError
} from '../src/main/apify/client'

// Keep the real abort/timeout helpers but make the 2s poll delay instant so
// the async-run tests stay fast and deterministic.
vi.mock('../src/main/browser/abort', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/browser/abort')>()
  return {
    ...actual,
    abortableDelay: vi.fn(async (_ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw actual.createAbortError()
    })
  }
})

const COVER_URL = 'https://i.discogs.com/cover.jpg'

// Apify now fetches through the isolated Electron proxy session, not Node's fetch.
const proxySessionStub = session.fromPartition('app-proxy', { cache: false })

let fetchMock: ReturnType<typeof vi.fn>
let globalFetchSpy: ReturnType<typeof vi.fn>

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** undici's `TypeError: fetch failed` carries the real reason in `cause`. */
function fetchFailedError(code: string): TypeError {
  const cause = Object.assign(new Error(`socket error (${code})`), { code })
  const err = new TypeError('fetch failed')
  Object.assign(err, { cause })
  return err
}

/** Chromium's network stack rejects with `net::ERR_*` instead of an undici cause. */
function chromiumNetError(code: string): Error {
  return new Error(`net::${code}`)
}

/** A dropped Chrome-backed response stream. */
function terminatedError(code: string): TypeError {
  const err = new TypeError('terminated')
  Object.assign(err, { cause: Object.assign(new Error('socket hung up'), { code }) })
  return err
}

/** A 200 whose body stream dies mid-read. */
function brokenBodyResponse(): Response {
  return {
    ok: true,
    status: 200,
    json: () => Promise.reject(fetchFailedError('UND_ERR_SOCKET')),
    text: () => Promise.resolve('')
  } as unknown as Response
}

beforeEach(() => {
  fetchMock = proxySessionStub.fetch as unknown as ReturnType<typeof vi.fn>
  fetchMock.mockReset()
  vi.mocked(proxySessionStub.setProxy).mockClear()
  vi.mocked(proxySessionStub.closeAllConnections).mockClear()
  globalFetchSpy = vi.fn()
  vi.stubGlobal('fetch', globalFetchSpy)
  setSetting('apify', { ...DEFAULT_APIFY_SETTINGS, token: 'test-token' })
})

afterEach(() => {
  vi.unstubAllGlobals()
  deleteSetting('apify')
  deleteSetting('proxyEnabled')
  deleteSetting('proxyHost')
  deleteSetting('proxyPort')
})

describe('resolveApifySettings', () => {
  it('migrates legacy Taobao actor ids to the Lens actor', () => {
    for (const id of ['zen-studio~taobao-search-scraper', 'apivault_labs~1688-image-search', 'dev00~taobao-reverse-image-search']) {
      expect(resolveApifySettings({ token: 't', lensActor: id }).lensActor)
        .toBe(DEFAULT_APIFY_SETTINGS.lensActor)
      expect(resolveApifySettings({ lensActor: id.replace('~', '/') }).lensActor)
        .toBe(DEFAULT_APIFY_SETTINGS.lensActor)
    }
    expect(resolveApifySettings({ lensActor: DEFAULT_APIFY_SETTINGS.lensActor }).lensActor)
      .toBe(DEFAULT_APIFY_SETTINGS.lensActor)
  })

  it('keeps custom actor ids and fills defaults', () => {
    expect(resolveApifySettings({ lensActor: 'me/my-actor' })).toMatchObject({
      token: '',
      lensActor: 'me/my-actor',
      num: 50
    })
    expect(resolveApifySettings()).toEqual(DEFAULT_APIFY_SETTINGS)
  })

})

describe('normalizeListings / parsePriceCNY', () => {
  it('parses numeric and string CNY prices and normalizes image URLs', () => {
    const listings = normalizeListings([
      { title: 'A', price: 100, productUrl: 'https://item.taobao.com/a', imageUrl: 'https://img/x.jpg' },
      { title: 'B', priceText: '¥1,234.50', url: 'http://item.taobao.com/b' },
      { title: 'C', price: '88元', link: 'https://item.taobao.com/c', imageUrl: '//img.alicdn.com/c.jpg' }
    ])

    expect(listings).toHaveLength(3)
    expect(listings[0].priceCNY).toBe(100)
    expect(listings[1].priceCNY).toBe(1234.5)
    expect(listings[2].priceCNY).toBe(88)
    expect(listings[1].url).toBe('https://item.taobao.com/b')
    expect(listings[2].coverUrl).toBe('https://img.alicdn.com/c.jpg')
  })

  it('flattens a wrapper object carrying a products array', () => {
    expect(normalizeListings({ success: true, totalCount: 1, products: [{ title: 'P', price: 50 }] }))
      .toEqual([{ title: 'P', priceCNY: 50, url: null, coverUrl: null }])
  })

  it('reads the first image from images / imageGallery arrays', () => {
    expect(normalizeListings([{ title: 'A', price: 10, images: ['//img/a.jpg'] }])[0].coverUrl)
      .toBe('https://img/a.jpg')
    expect(normalizeListings([{ title: 'B', price: 10, imageGallery: ['https://img/b.jpg'] }])[0].coverUrl)
      .toBe('https://img/b.jpg')
  })

  it('reads the Xianyu pictureUrl and object-shaped gallery entries', () => {
    const listings = normalizeListings([
      { title: 'A', price: 10, pictureUrl: '//img.alicdn.com/a.jpg', images: [{ url: 'https://img.alicdn.com/gallery.jpg', width: 800 }] },
      { title: 'B', price: 20, images: [{ url: 'https://img.alicdn.com/b.jpg' }] }
    ])
    expect(listings[0].coverUrl).toBe('https://img.alicdn.com/a.jpg')
    expect(listings[1].coverUrl).toBe('https://img.alicdn.com/b.jpg')
  })

  it('reads a generic actor mainPictureUrl and CNY price string', () => {
    const listings = normalizeListings([
      { title: 'CD', price: '88.00', url: 'https://item.taobao.com/1', mainPictureUrl: 'https://img/1.jpg', pictures: ['https://img/gallery.jpg'] }
    ])
    expect(listings).toEqual([
      { title: 'CD', priceCNY: 88, url: 'https://item.taobao.com/1', coverUrl: 'https://img/1.jpg' }
    ])
  })

  it('reads priceCny and flattens a results wrapper (generic actor output)', () => {
    expect(normalizeListings({ results: [{ title: 'P', priceCny: 39.9, productUrl: 'https://item.taobao.com/p', imageUrl: 'https://img/p.jpg' }] }))
      .toEqual([{ title: 'P', priceCNY: 39.9, url: 'https://item.taobao.com/p', coverUrl: 'https://img/p.jpg' }])
  })

  it('drops rows with no title, price or link', () => {
    expect(normalizeListings([{}, null, 42, undefined, { title: 'Kept' }])).toHaveLength(1)
  })

  it('ignores SUMMARY / ERRORS diagnostic rows in a mixed dataset', () => {
    const rows = normalizeListings([
      { kind: 'SUMMARY', totalCount: 1, lowestPriceCny: 88, highestPriceCny: 88, OUTPUT: { count: 1 } },
      { kind: 'ERRORS', message: 'taobao_details_source_access_unavailable' },
      { title: 'CD', priceCny: 88, productUrl: 'https://item.taobao.com/1', imageUrl: 'https://img/1.jpg', marketplace: 'taobao' }
    ])
    expect(rows).toEqual([
      { title: 'CD', priceCNY: 88, url: 'https://item.taobao.com/1', coverUrl: 'https://img/1.jpg' }
    ])
  })

  it('rejects non-positive and unparseable prices', () => {
    expect(parsePriceCNY('¥1,234.00')).toBe(1234)
    expect(parsePriceCNY('88元')).toBe(88)
    expect(parsePriceCNY(0)).toBeNull()
    expect(parsePriceCNY(-5)).toBeNull()
    expect(parsePriceCNY('free')).toBeNull()
    expect(parsePriceCNY(undefined)).toBeNull()
  })
})

describe('searchLensVisualMatches', () => {
  it('starts an async run, polls until SUCCEEDED, then reads the dataset', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'run1', defaultDatasetId: 'ds1', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([
        { position: 21, title: 'Justin Bieber Justice Complete Edition', source: 'Taobao - RU.COM',
          url: 'https://t-b.ru.com/catalog/product/662037619770/',
          image: 'https://img.alicdn.com/bao/uploaded/i4/646138570/main.jpg', price: null }
      ]))

    const listings = await searchLensVisualMatches(COVER_URL)

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.apify.com/v2/acts/johnvc~google-lens-api/runs')
    expect(fetchMock.mock.calls[0][0]).not.toContain('token=')
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer test-token')
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body).toEqual({
      image_url: COVER_URL,
      search_type: 'visual_matches',
      max_results: 50
    })
    expect(body).not.toHaveProperty('keyword')
    expect(body).not.toHaveProperty('imageBase64')
    expect(body).not.toHaveProperty('sort')
    expect(fetchMock.mock.calls[1][0]).toContain('/actor-runs/run1')
    expect(fetchMock.mock.calls[2][0]).toContain('/datasets/ds1/items')
    expect(listings[0]).toMatchObject({ source: 'Taobao - RU.COM', image: 'https://img.alicdn.com/bao/uploaded/i4/646138570/main.jpg', position: 21 })
  })

  it('sends the configured num as max_results, normalized to the Lens 50..400 range', async () => {
    const cases: Array<[number, number]> = [[1, 50], [80, 80], [9999, 400]]
    for (const [i, [configured, expected]] of cases.entries()) {
      setSetting('apify', { ...DEFAULT_APIFY_SETTINGS, token: 't', num: configured })
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
        .mockResolvedValueOnce(jsonResponse([]))
      await searchLensVisualMatches(COVER_URL)
      expect(JSON.parse(fetchMock.mock.calls[2 * i][1].body).max_results).toBe(expected)
    }
  })

  it('normalizes a slash-form actor id', async () => {
    setSetting('apify', { ...DEFAULT_APIFY_SETTINGS, token: 't', lensActor: 'me/my-actor' })
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([]))

    await searchLensVisualMatches(COVER_URL)

    expect(fetchMock.mock.calls[0][0]).toContain('/acts/me~my-actor/runs')
  })

  it('migrates a saved broken actor id before starting the run', async () => {
    setSetting('apify', { ...DEFAULT_APIFY_SETTINGS, token: 't', lensActor: 'dev00~taobao-reverse-image-search' })
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([]))

    await searchLensVisualMatches(COVER_URL)

    expect(fetchMock.mock.calls[0][0]).toContain('/acts/johnvc~google-lens-api/runs')
  })

  it('refuses to make a paid request without a token', async () => {
    deleteSetting('apify')

    await expect(searchLensVisualMatches(COVER_URL))
      .rejects.toMatchObject({ name: 'ApifyClientError', code: 'missing_token' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('maps 401 and 429 to friendly errors', async () => {
    fetchMock.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toThrow(/Token 无效/)

    fetchMock.mockResolvedValueOnce(new Response('slow down', { status: 429 }))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toThrow(/过于频繁/)
  })

  it('reports 401 as a bad token but never blames the token for a 403', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      error: {
        type: 'full-permission-actor-not-approved',
        message: 'This Actor requires full access to your account.',
        data: { approvalUrl: 'https://console.apify.com/actors/abc123?approvePermissions=true' }
      }
    }, 403))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err).toBeInstanceOf(ApifyClientError)
    expect(err.code).toBe('http')
    expect(err.message).toContain('完整权限')
    expect(err.message).toContain('https://console.apify.com/actors/abc123?approvePermissions=true')
    expect(err.message).not.toContain('Token 无效')
    // A single rejected start must not fall through to polling / dataset reads.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to a generic approval URL when Apify omits one', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      error: { type: 'full-permission-actor-not-approved', message: 'approve me' }
    }, 403))

    await expect(searchLensVisualMatches(COVER_URL))
      .rejects.toThrow(/console\.apify\.com\/actors\/\?approvePermissions=true/)
  })

  it('surfaces the actor-level reason for other 403s', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      error: { type: 'insufficient-permissions', message: 'Actor is not rented' }
    }, 403))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err.message).toContain('没有运行权限')
    expect(err.message).toContain('Actor is not rented')
    expect(err.message).not.toContain('Token 无效')
  })

  it('surfaces Apify structured error messages on other non-ok statuses', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      error: { type: 'invalid-input', message: 'keyword is required' }
    }, 400))

    await expect(searchLensVisualMatches(COVER_URL))
      .rejects.toThrow(/keyword is required/)
  })

  it('keeps plain-text error bodies as a fallback', async () => {
    fetchMock.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toThrow(/Apify API 502: bad gateway/)
  })

  it('retries a transient fetch failed on the run-status poll', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockRejectedValueOnce(fetchFailedError('ECONNRESET'))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([{ title: 'CD', price: 88, productUrl: 'https://item.taobao.com/1', imageUrl: 'https://img/1.jpg' }]))

    const listings = await searchLensVisualMatches(COVER_URL)

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(listings).toHaveLength(1)
    expect(listings[0].title).toBe('CD')
  })

  it('retries a transient fetch failed while reading dataset items', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockRejectedValueOnce(fetchFailedError('UND_ERR_SOCKET'))
      .mockResolvedValueOnce(jsonResponse([{ title: 'CD', price: 50 }]))

    expect(await searchLensVisualMatches(COVER_URL)).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retries a dropped connection mid-body instead of calling it invalid JSON', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockResolvedValueOnce(brokenBodyResponse())
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([{ title: 'CD', price: 88 }]))

    expect(await searchLensVisualMatches(COVER_URL)).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('never retries the run-start POST and reports the underlying cause', async () => {
    fetchMock.mockRejectedValueOnce(fetchFailedError('ENOTFOUND'))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(err.code).toBe('network')
    expect(err.message).toContain('网络连接失败')
    expect(err.message).toContain('ENOTFOUND')
  })

  it('gives up after the bounded GET retries with a readable cause', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockRejectedValue(fetchFailedError('ECONNRESET'))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err.code).toBe('network')
    expect(err.message).toContain('ECONNRESET')
    // 1 POST + 3 GET attempts, no more.
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('reports a non-ok status with its code', async () => {
    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toMatchObject({ code: 'http' })
  })

  it('reports invalid JSON responses', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('returns an empty list for a SUCCEEDED run with an empty dataset', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([]))
    expect(await searchLensVisualMatches(COVER_URL)).toEqual([])
  })

  it('throws when the run FAILED', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'FAILED', statusMessage: 'captcha' } }))

    await expect(searchLensVisualMatches(COVER_URL)).rejects.toThrow(/运行失败/)
  })

  it('surfaces the actor ERRORS/SUMMARY records on a FAILED run', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', defaultKeyValueStoreId: 'kv1', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'FAILED', statusMessage: 'All photo search failed; see ERRORS' } }))
      .mockResolvedValueOnce(jsonResponse([{ code: 'fatkun_rate_limited', message: 'upstream refused' }]))
      .mockResolvedValueOnce(jsonResponse({ status: 'FAILED' }))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err.code).toBe('run_failed')
    expect(err.message).toContain('All photo search failed')
    expect(err.message).toContain('fatkun_rate_limited')
    expect(fetchMock.mock.calls[2][0]).toContain('/key-value-stores/kv1/records/ERRORS')
    expect(fetchMock.mock.calls[3][0]).toContain('/key-value-stores/kv1/records/SUMMARY')
  })

  it('falls back to a Console hint when diagnostics are unreadable', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', defaultKeyValueStoreId: 'kv1', status: 'FAILED', statusMessage: 'All photo search failed; see ERRORS' } }))
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err.message).toContain('All photo search failed')
    expect(err.message).toContain('Apify Console')
  })

  it('surfaces an actor error payload when it emits no products', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse({ success: false, error: 'Missing required field: imageUrl', code: 'invalid_parameters' }))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err.code).toBe('run_failed')
    expect(err.message).toContain('Missing required field: imageUrl')
    expect(err.message).toContain('invalid_parameters')
  })

  it('reports a SUMMARY failure even when the run is marked SUCCEEDED', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([{ status: 'FAILED', message: 'All photo search failed; see ERRORS' }]))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err.code).toBe('run_failed')
    expect(err.message).toContain('All photo search failed')
  })

  it('throws when a timed-out run has no rows', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'TIMED-OUT' } }))
      .mockResolvedValueOnce(jsonResponse([]))

    await expect(searchLensVisualMatches(COVER_URL)).rejects.toMatchObject({ code: 'run_failed' })
  })

  it('rejects a run response without an id/dataset', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: {} }))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('does not start a run when the batch is already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(searchLensVisualMatches(COVER_URL, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('searchXianyuByImage', () => {
  it('starts a run, polls until SUCCEEDED, then reads the dataset', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'run1', defaultDatasetId: 'ds1', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([
        { title: 'Used CD', price: 66, url: 'https://www.goofish.com/item?id=1', pictureUrl: '//img.alicdn.com/x.jpg' }
      ]))

    const listings = await searchXianyuByImage('BASE64')

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock.mock.calls[0][0]).toContain('/acts/zen-studio~goofish-xianyu-visual-search-scraper/runs')
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body).toMatchObject({
      imageBase64: 'BASE64',
      maxItems: 3,
      detailLevel: 'summary',
      sortBy: 'relevance'
    })
    expect(body).not.toHaveProperty('imageUrls')
    expect(fetchMock.mock.calls[1][0]).toContain('/actor-runs/run1')
    expect(fetchMock.mock.calls[3][0]).toContain('/datasets/ds1/items')
    expect(listings[0]).toMatchObject({ title: 'Used CD', priceCNY: 66, coverUrl: 'https://img.alicdn.com/x.jpg' })
  })

  it('surfaces partial rows from a TIMED-OUT run', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'TIMED-OUT' } }))
      .mockResolvedValueOnce(jsonResponse([{ title: 'Partial', price: 20 }]))

    expect(await searchXianyuByImage('x')).toHaveLength(1)
  })

  it('throws when the run FAILED', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'FAILED', statusMessage: 'captcha' } }))

    await expect(searchXianyuByImage('x')).rejects.toThrow(/运行失败/)
  })

  it('throws when a timed-out run has no rows', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'TIMED-OUT' } }))
      .mockResolvedValueOnce(jsonResponse([]))

    await expect(searchXianyuByImage('x')).rejects.toMatchObject({ code: 'run_failed' })
  })

  it('rejects a run response without an id/dataset', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: {} }))
    await expect(searchXianyuByImage('x')).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('does not start a run when the batch is already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(searchXianyuByImage('x', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops polling when the caller aborts mid-run', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(async () => {
      controller.abort()
      return jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } })
    })

    await expect(searchXianyuByImage('x', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('ApifyClientError', () => {
  it('carries a machine-readable code', () => {
    const err = new ApifyClientError('oops', 'http')
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ApifyClientError')
    expect(err.code).toBe('http')
  })
})

describe('proxy session and Chromium transport errors', () => {
  /** Shortest successful chain: POST /runs -> GET dataset items. */
  function mockSucceededRun() {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([]))
  }

  function enableProxy(port = 1080) {
    setSetting('proxyEnabled', true)
    setSetting('proxyHost', '127.0.0.1')
    setSetting('proxyPort', port)
  }

  it('applies the SOCKS proxy before the Apify request and never uses Node fetch', async () => {
    enableProxy()
    mockSucceededRun()

    expect(await searchLensVisualMatches(COVER_URL)).toEqual([])

    expect(proxySessionStub.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1080'
    })
    expect((proxySessionStub.setProxy as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0])
      .toBeLessThan(fetchMock.mock.invocationCallOrder[0])
    expect(session.fromPartition).toHaveBeenCalledWith('app-proxy', { cache: false })
    expect(fetchMock.mock.calls[0][1].agent).toBeUndefined()
    expect(globalFetchSpy).not.toHaveBeenCalled()
  })

  it('refreshes the session rules when the proxy endpoint changes', async () => {
    enableProxy(1080)
    mockSucceededRun()
    await searchLensVisualMatches(COVER_URL)

    enableProxy(1081)
    mockSucceededRun()
    await searchLensVisualMatches(COVER_URL)

    expect(proxySessionStub.setProxy).toHaveBeenLastCalledWith({
      mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1081'
    })
    expect(proxySessionStub.closeAllConnections).toHaveBeenCalled()
  })

  it('retries a Chromium net::ERR_ error on GET polls', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'RUNNING' } }))
      .mockRejectedValueOnce(chromiumNetError('ERR_PROXY_CONNECTION_FAILED'))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'SUCCEEDED' } }))
      .mockResolvedValueOnce(jsonResponse([{ title: 'CD', price: 88 }]))

    expect(await searchLensVisualMatches(COVER_URL)).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('never retries the paid POST on a Chromium proxy error', async () => {
    fetchMock.mockRejectedValueOnce(chromiumNetError('ERR_PROXY_CONNECTION_FAILED'))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(err.code).toBe('network')
    expect(err.message).toContain('请检查网络或代理')
  })

  it('retries a terminated response stream with a coded cause', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'r', defaultDatasetId: 'd', status: 'SUCCEEDED' } }))
      .mockRejectedValueOnce(terminatedError('UND_ERR_SOCKET'))
      .mockResolvedValueOnce(jsonResponse([{ title: 'CD', price: 50 }]))

    expect(await searchLensVisualMatches(COVER_URL)).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('surfaces a failed proxy config as a network error', async () => {
    const { ProxySessionError } = await import('../src/main/network/proxy-session')
    fetchMock.mockRejectedValueOnce(new ProxySessionError('SOCKS 代理配置失败：boom'))

    const err = await searchLensVisualMatches(COVER_URL).catch(e => e) as ApifyClientError
    expect(err.code).toBe('network')
    expect(err.message).toContain('ERR_PROXY_CONFIG_FAILED')
  })

  it('does not misclassify HTTP errors or invalid JSON as transport failures', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'keyword is required' } }, 400))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toMatchObject({ code: 'http' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toMatchObject({ code: 'invalid_response' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // A remote error body quoting a Chromium error must not trigger a retry.
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'net::ERR_PROXY_CONNECTION_FAILED' } }, 400))
    await expect(searchLensVisualMatches(COVER_URL)).rejects.toMatchObject({ code: 'http' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})
