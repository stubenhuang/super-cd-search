import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * queryTaobao is a thin platform-query config over the shared runner: the
 * pailitao cache namespace, the serial queue, context construction and the
 * challenge / timeout error mapping. The local-session chain is mocked so the
 * cache and runner behaviour can be asserted end to end.
 */

const {
  mockRunTaobaoSearch,
  mockEnqueueTaobaoJob,
  mockBeginPhaseOne,
  mockEndPhaseOne,
  mockWaitForPhaseOneIdle,
  mockLogger
} = vi.hoisted(() => ({
  mockRunTaobaoSearch: vi.fn(),
  mockEnqueueTaobaoJob: vi.fn(),
  mockBeginPhaseOne: vi.fn(),
  mockEndPhaseOne: vi.fn(),
  mockWaitForPhaseOneIdle: vi.fn(),
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('../src/main/taobao-search/search', () => ({
  TAOBAO_CACHE_CONTEXT: 'taobao-pailitao-v5',
  runTaobaoSearch: mockRunTaobaoSearch
}))
vi.mock('../src/main/taobao-search/queue', () => ({
  enqueueTaobaoJob: mockEnqueueTaobaoJob,
  beginPhaseOne: mockBeginPhaseOne,
  endPhaseOne: mockEndPhaseOne,
  waitForPhaseOneIdle: mockWaitForPhaseOneIdle
}))
vi.mock('../src/main/taobao-search/risk', () => ({
  TaobaoChallengeError: class TaobaoChallengeError extends Error {
    constructor(message = '淘宝搜索需要登录或滑动验证') {
      super(message)
      this.name = 'TaobaoChallengeError'
    }
  }
}))
vi.mock('../src/main/logger', () => ({ logger: mockLogger }))

import { queryTaobao, beginPhaseOne, endPhaseOne, waitForPhaseOneIdle } from '../src/main/queries/taobao'
import { TAOBAO_CACHE_CONTEXT } from '../src/main/taobao-search/search'
import {
  TAOBAO_CACHE_CONTEXT as SHARED_CACHE_CONTEXT,
  TAOBAO_NO_COVER_ERROR
} from '../src/shared/taobao-search'
import { TaobaoChallengeError } from '../src/main/taobao-search/risk'
import { getCachedQueryResult, cacheQueryResult, clearAllCaches } from '../src/main/queries/cache'
import type { QueryResult } from '../src/shared/types'

const textResults: QueryResult[] = [
  {
    platform: 'smartSearch', name: 'Album', artist: null,
    priceMin: 20, priceMax: 25, coverUrl: 'https://cdjapan.co.jp/cover.jpg',
    link: null, status: 'found'
  },
  {
    platform: 'discogs', name: 'Album', artist: null,
    priceMin: 30, priceMax: 35, coverUrl: 'https://img.discogs.com/photo.jpg',
    link: null, status: 'found'
  }
]

/** USD prices + flat 拍立淘 rows, as returned by itemsToQueryResult. */
const found: QueryResult = {
  platform: 'taobao',
  name: 'Album 日版 初版',
  artist: null,
  priceMin: 10,
  priceMax: 20,
  coverUrl: 'https://img.example/item.jpg',
  link: 'https://item.taobao.com/item.htm?id=123',
  status: 'found',
  rawItems: [
    {
      title: 'Album 日版 初版', priceCNY: 70, priceUSD: 10,
      source: '拍立淘', stage: 'candidate', priceAvgCNY: 105
    },
    {
      title: 'Album 日版', priceCNY: 140, priceUSD: 20,
      source: '拍立淘', stage: 'candidate', priceAvgCNY: 105
    }
  ]
}

beforeEach(() => {
  vi.clearAllMocks()
  clearAllCaches()
  mockEnqueueTaobaoJob.mockImplementation(async (run: (signal?: AbortSignal) => Promise<QueryResult>, signal?: AbortSignal) =>
    run(signal))
  mockRunTaobaoSearch.mockResolvedValue(found)
})

describe('queryTaobao happy path', () => {
  it('uses the pailitao cache context and returns USD prices plus raw items', async () => {
    const controller = new AbortController()

    const result = await queryTaobao('CAT-1', textResults, controller.signal)

    expect(TAOBAO_CACHE_CONTEXT).toBe(SHARED_CACHE_CONTEXT)
    expect(result).toEqual(found)
    expect(result.priceMin).toBe(10)
    expect(result.priceMax).toBe(20)
    expect(result.rawItems).toHaveLength(2)
    expect(mockEnqueueTaobaoJob).toHaveBeenCalledTimes(1)
    expect(mockEnqueueTaobaoJob.mock.calls[0][1]).toBe(controller.signal)
    expect(mockEnqueueTaobaoJob.mock.calls[0][2]).toBe('CAT-1')
    expect(mockRunTaobaoSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogNumber: 'CAT-1',
        preferredCoverUrl: 'https://cdjapan.co.jp/cover.jpg',
        internationalPriceUsd: 25
      }),
      controller.signal
    )
    expect(mockLogger.debug).toHaveBeenCalledWith('queries.taobao', 'pailitao chain start', {
      catalogNumber: 'CAT-1', hasCover: true, hasAnchor: true, textResults: 2
    })
    // The runner writes under the platform-specific context only.
    expect(getCachedQueryResult('taobao', 'cat-1', SHARED_CACHE_CONTEXT)).toEqual(found)
    expect(getCachedQueryResult('taobao', 'CAT-1', 'default')).toBeNull()
  })

  it('returns a cached result without occupying the serial queue', async () => {
    cacheQueryResult('CAT-2', found, SHARED_CACHE_CONTEXT)

    const result = await queryTaobao('CAT-2', textResults)

    expect(result).toEqual(found)
    expect(mockEnqueueTaobaoJob).not.toHaveBeenCalled()
    expect(mockRunTaobaoSearch).not.toHaveBeenCalled()
  })

  it('re-exports the phase-one queue barrier helpers', () => {
    expect(beginPhaseOne).toBe(mockBeginPhaseOne)
    expect(endPhaseOne).toBe(mockEndPhaseOne)
    expect(waitForPhaseOneIdle).toBe(mockWaitForPhaseOneIdle)
  })

  it('does not cache a no-cover placeholder, but still serves a warm found cache', async () => {
    const noCover: QueryResult = {
      platform: 'taobao', name: null, artist: null, priceMin: null, priceMax: null,
      coverUrl: null, link: null, status: 'not_found', error: TAOBAO_NO_COVER_ERROR
    }
    expect(await queryTaobao('CAT-10', [])).toEqual(noCover)
    expect(getCachedQueryResult('taobao', 'CAT-10', SHARED_CACHE_CONTEXT)).toBeNull()
    // No queue slot is taken just to report that the chain has no cover.
    expect(mockEnqueueTaobaoJob).not.toHaveBeenCalled()

    cacheQueryResult('CAT-10', found, SHARED_CACHE_CONTEXT)
    expect(await queryTaobao('CAT-10', [])).toEqual(found)
    expect(mockRunTaobaoSearch).not.toHaveBeenCalled()
    expect(mockEnqueueTaobaoJob).not.toHaveBeenCalled()
  })

  it('contains a malformed raw item as a Taobao error instead of failing the catalog', async () => {
    const badChain = [{ ...textResults[1], rawItems: [null] }] as unknown as QueryResult[]

    const result = await queryTaobao('CAT-11', badChain)

    expect(result.platform).toBe('taobao')
    expect(result.status).toBe('error')
    expect(getCachedQueryResult('taobao', 'CAT-11', SHARED_CACHE_CONTEXT)).toBeNull()
    expect(mockEnqueueTaobaoJob).not.toHaveBeenCalled()
  })
})

describe('queryTaobao error mapping and cache policy', () => {
  it('maps a TaobaoChallengeError to a challenge status that is never cached', async () => {
    mockRunTaobaoSearch.mockRejectedValueOnce(new TaobaoChallengeError('需要登录'))

    const result = await queryTaobao('CAT-3', textResults)

    expect(result).toMatchObject({ platform: 'taobao', status: 'challenge', error: '需要登录' })
    expect(getCachedQueryResult('taobao', 'CAT-3', SHARED_CACHE_CONTEXT)).toBeNull()

    // The next attempt is a real lookup and its successful result is cached.
    const retry = await queryTaobao('CAT-3', textResults)
    expect(retry).toEqual(found)
    expect(mockRunTaobaoSearch).toHaveBeenCalledTimes(2)
    expect(getCachedQueryResult('taobao', 'CAT-3', SHARED_CACHE_CONTEXT)).toEqual(found)
  })

  it('maps a batch-skip challenge without starting the local session chain', async () => {
    mockEnqueueTaobaoJob.mockRejectedValueOnce(new TaobaoChallengeError('已跳过淘宝验证'))

    const result = await queryTaobao('CAT-9', textResults)

    expect(result).toMatchObject({ platform: 'taobao', status: 'challenge', error: '已跳过淘宝验证' })
    expect(getCachedQueryResult('taobao', 'CAT-9', SHARED_CACHE_CONTEXT)).toBeNull()
    expect(mockRunTaobaoSearch).not.toHaveBeenCalled()
    expect(mockLogger.debug).not.toHaveBeenCalledWith('queries.taobao', 'pailitao chain start', expect.anything())
  })

  it('maps a TimeoutError to a Chinese retryable error', async () => {
    const err = new Error('淘宝拍立淘检索超时')
    err.name = 'TimeoutError'
    mockRunTaobaoSearch.mockRejectedValueOnce(err)

    const result = await queryTaobao('CAT-4', textResults)

    expect(result).toMatchObject({
      platform: 'taobao', status: 'error', error: '淘宝拍立淘检索超时，请稍后重试'
    })
    expect(getCachedQueryResult('taobao', 'CAT-4', SHARED_CACHE_CONTEXT)).toBeNull()
  })

  it('falls back to the raw error message and Unknown error for non-Error throws', async () => {
    mockRunTaobaoSearch.mockRejectedValueOnce(new Error('socket hang up'))
    expect(await queryTaobao('CAT-5', textResults)).toMatchObject({
      status: 'error', error: 'socket hang up'
    })

    mockRunTaobaoSearch.mockRejectedValueOnce('boom')
    expect(await queryTaobao('CAT-6', textResults)).toMatchObject({
      status: 'error', error: 'Unknown error'
    })
  })

  it('propagates a batch abort without enqueueing or caching', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(queryTaobao('CAT-7', textResults, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(mockEnqueueTaobaoJob).not.toHaveBeenCalled()
    expect(getCachedQueryResult('taobao', 'CAT-7', SHARED_CACHE_CONTEXT)).toBeNull()
  })

  it('maps a queue rejection through mapError', async () => {
    mockEnqueueTaobaoJob.mockRejectedValueOnce(new Error('queue drained'))
    expect(await queryTaobao('CAT-8', textResults)).toMatchObject({
      platform: 'taobao', status: 'error', error: 'queue drained'
    })
  })
})
