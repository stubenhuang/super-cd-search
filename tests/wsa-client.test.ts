import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockThrottledFetch } = vi.hoisted(() => ({ mockThrottledFetch: vi.fn() }))
vi.mock('../src/main/throttle', () => ({ throttledFetch: mockThrottledFetch }))

import {
  buildWsaQuery,
  parseWsaPages,
  searchWsa,
  WsaClientError,
  WSA_CNT,
  WSA_DOMAIN,
  WSA_SEARCH_URL
} from '../src/main/wsa/client'

const okResponse = (data: unknown) => ({
  ok: true,
  status: 200,
  json: async () => data,
  text: async () => ''
})

const pageJson = (url: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ title: 'Album', url, passage: 'a short summary', ...extra })

const success = (pages: unknown[]) => ({ Response: { Pages: pages, RequestId: 'req-1' } })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('parseWsaPages', () => {
  it('returns an empty list for a missing or non-array Pages field', () => {
    expect(parseWsaPages(undefined)).toEqual([])
    expect(parseWsaPages('not an array')).toEqual([])
    expect(parseWsaPages([])).toEqual([])
  })

  it('parses stringified JSON pages and tolerates already-parsed objects', () => {
    const hits = parseWsaPages([
      pageJson('https://example.com/1', { site: 'Example', date: '2025/01/01', score: 0.8 }),
      { title: 'Object page', url: 'https://example.com/2' }
    ])
    expect(hits).toHaveLength(2)
    expect(hits[0]).toMatchObject({ title: 'Album', url: 'https://example.com/1', site: 'Example', score: 0.8 })
    expect(hits[1].title).toBe('Object page')
  })

  it('skips malformed elements without failing the whole batch', () => {
    const hits = parseWsaPages(['{bad json', 42, null, [], pageJson('https://example.com/ok')])
    expect(hits).toHaveLength(1)
    expect(hits[0].url).toBe('https://example.com/ok')
  })

  it('caps the number of pages and clips long fields', () => {
    const pages = Array.from({ length: WSA_CNT + 5 }, (_, i) =>
      pageJson(`https://example.com/${i}`, { passage: 'x'.repeat(3000), content: 'y'.repeat(6000) })
    )
    const hits = parseWsaPages(pages)
    expect(hits).toHaveLength(WSA_CNT)
    expect(hits[0].passage).toHaveLength(1500)
    expect(hits[0].content).toHaveLength(4000)
  })

  it('rejects unsafe URLs and normalizes cover images', () => {
    const hits = parseWsaPages([
      pageJson('http://127.0.0.1/admin', {
        pics: [{ origin_url: 'http://cdn.example.com/cover.jpg' }]
      }),
      pageJson('https://example.com/2', { favicon: 'https://example.com/fav.png' })
    ])
    expect(hits[0].url).toBeNull()
    expect(hits[0].coverUrl).toBe('https://cdn.example.com/cover.jpg')
    expect(hits[1].coverUrl).toBe('https://example.com/fav.png')
  })
})

describe('buildWsaQuery', () => {
  it('folds whitespace while keeping case and CJK/Japanese text intact', () => {
    expect(buildWsaQuery('  Pink   Floyd\tAnimals\n')).toBe('Pink Floyd Animals')
    expect(buildWsaQuery('河合奈保子  Brilliant  Naoko')).toBe('河合奈保子 Brilliant Naoko')
    expect(buildWsaQuery('')).toBe('')
    expect(buildWsaQuery('   ')).toBe('')
  })

  it('caps the query at 200 characters', () => {
    expect(buildWsaQuery('a'.repeat(250))).toHaveLength(200)
  })

  it('keeps a catalog-number query verbatim apart from whitespace', () => {
    expect(buildWsaQuery('  SICP-6480  ')).toBe('SICP-6480')
    expect(buildWsaQuery('  sicp6480 \n')).toBe('sicp6480')
  })
})

describe('searchWsa', () => {
  it('sends one authenticated POST with the normalized keyword and Cnt', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse(success([pageJson('https://example.com/1')])))

    const hits = await searchWsa('  Pink   Floyd  Animals  ', 'sk-test')

    expect(hits).toHaveLength(1)
    expect(mockThrottledFetch).toHaveBeenCalledTimes(1)
    const [domain, url, init, throttle] = mockThrottledFetch.mock.calls[0]
    expect(domain).toBe(WSA_DOMAIN)
    expect(url).toBe(WSA_SEARCH_URL)
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test'
    })
    expect(JSON.parse(init.body)).toEqual({ Query: 'Pink Floyd Animals', Cnt: 10 })
    expect(throttle).toMatchObject({ minDelay: 300, maxDelay: 800 })
    expect(url).not.toContain('sk-test')
  })

  it('sends the catalog number as Query without adding modifiers', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse(success([pageJson('https://example.com/1')])))

    await searchWsa('  SICP-6480  ', 'sk-test')

    expect(JSON.parse(mockThrottledFetch.mock.calls[0][2].body)).toEqual({ Query: 'SICP-6480', Cnt: 10 })
  })

  it('treats an HTTP 200 business Error as a failure even when Pages is valid', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse({
      Response: { Pages: [pageJson('https://example.com/1')], Error: { Code: 'UnauthorizedOperation', Message: 'bad key' } }
    }))
    await expect(searchWsa('UCCG-90530', 'sk-test')).rejects.toMatchObject({
      kind: 'business',
      code: 'UnauthorizedOperation'
    })
  })

  it.each([
    ['UnauthorizedOperation', '鉴权失败'],
    ['RequestLimitExceeded', '频率限制'],
    ['ResourceNotFound', '未开通'],
    ['ResourceUnavailable', '不可用'],
    ['InvalidParameter', '参数不合法']
  ])('maps business code %s to an actionable message', async (code, fragment) => {
    mockThrottledFetch.mockResolvedValue(okResponse({
      Response: { Error: { Code: code, Message: '' } }
    }))
    await expect(searchWsa('UCCG-90530', 'sk-test')).rejects.toThrow(fragment)
  })

  it('returns no hits for a missing or empty Pages field', async () => {
    mockThrottledFetch.mockResolvedValueOnce(okResponse({ Response: {} }))
    await expect(searchWsa('UCCG-90530', 'sk-test')).resolves.toEqual([])
    mockThrottledFetch.mockResolvedValueOnce(okResponse(success([])))
    await expect(searchWsa('UCCG-90530', 'sk-test')).resolves.toEqual([])
  })

  it('classifies HTTP failures, invalid JSON and network errors', async () => {
    mockThrottledFetch.mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'rate limited' })
    await expect(searchWsa('UCCG-90530', 'sk-test')).rejects.toMatchObject({ kind: 'http', code: '429' })

    mockThrottledFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error('bad json') } })
    await expect(searchWsa('UCCG-90530', 'sk-test')).rejects.toMatchObject({ kind: 'invalid_response' })

    mockThrottledFetch.mockRejectedValueOnce(new Error('socket closed'))
    await expect(searchWsa('UCCG-90530', 'sk-test')).rejects.toMatchObject({ kind: 'network' })
  })

  it('short-circuits without a key and preserves an aborted signal', async () => {
    await expect(searchWsa('UCCG-90530', '  ')).rejects.toMatchObject({ kind: 'missing_key' })
    expect(mockThrottledFetch).not.toHaveBeenCalled()

    const controller = new AbortController()
    controller.abort()
    await expect(searchWsa('UCCG-90530', 'sk-test', undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(mockThrottledFetch).not.toHaveBeenCalled()
  })

  it('never sends a paid request for an empty keyword', async () => {
    await expect(searchWsa('   ', 'sk-test')).rejects.toMatchObject({ kind: 'business' })
    expect(mockThrottledFetch).not.toHaveBeenCalled()
  })

  it('exposes a classified error type for the query entry', () => {
    const err = new WsaClientError('hint', 'missing_llm')
    expect(err).toBeInstanceOf(Error)
    expect(err.kind).toBe('missing_llm')
  })
})

describe('searchWsa site restriction', () => {
  const site = 'www.hmv.co.jp'

  it('sends one request carrying a single Site and keeps the API key out of the URL', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse(success([pageJson('https://www.hmv.co.jp/1')])))

    const hits = await searchWsa('Artist Album', 'sk-test', site)

    expect(hits).toHaveLength(1)
    expect(mockThrottledFetch).toHaveBeenCalledTimes(1)
    const [, url, init] = mockThrottledFetch.mock.calls[0]
    expect(JSON.parse(init.body)).toEqual({ Query: 'Artist Album', Cnt: 10, Site: site })
    expect(init.body).not.toContain('|')
    expect(url).not.toContain('sk-test')
  })

  it('gives an actionable message for InvalidParameter under a site restriction', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse({ Response: { Error: { Code: 'InvalidParameter', Message: '' } } }))
    await expect(searchWsa('UCCG-90530', 'sk-test', site)).rejects.toMatchObject({
      kind: 'business',
      code: 'InvalidParameter',
      message: expect.stringContaining('清空域名列表')
    })
    await expect(searchWsa('UCCG-90530', 'sk-test', site)).rejects.toThrow('单域名 Site 仍报错')
    expect(mockThrottledFetch).toHaveBeenCalledTimes(2)
  })

  it('returns an empty result for a site-restricted search with no pages', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse(success([])))
    await expect(searchWsa('UCCG-90530', 'sk-test', site)).resolves.toEqual([])
    expect(mockThrottledFetch).toHaveBeenCalledTimes(1)
  })

  it('keeps only the allowlisted hostname and its subdomains', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse(success([
      pageJson('https://www.hmv.co.jp/1'),
      pageJson('https://item.www.hmv.co.jp/2'),
      pageJson('https://item.tower.jp/3'),
      pageJson('https://apple.co/4'),
      pageJson('https://evilwww.hmv.co.jp/5')
    ])))

    const hits = await searchWsa('UCCG-90530', 'sk-test', site)

    expect(hits.map(hit => hit.url)).toEqual(['https://www.hmv.co.jp/1', 'https://item.www.hmv.co.jp/2'])
  })

  it('returns [] when Site was ignored and every hit is off-site', async () => {
    mockThrottledFetch.mockResolvedValue(okResponse(success([
      pageJson('https://apple.co/3'), pageJson('https://genius.com/4')
    ])))
    await expect(searchWsa('UCCG-90530', 'sk-test', site)).resolves.toEqual([])
    expect(mockThrottledFetch).toHaveBeenCalledTimes(1)
  })
})
