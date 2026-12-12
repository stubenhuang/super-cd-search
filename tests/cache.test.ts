import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createTtlCache,
  getCachedQueryResult,
  cacheQueryResult,
  invalidateQueryResult,
  getCachedProductData,
  cacheProductData,
  clearAllCaches,
  clearSearchCache,
  initCachePersistence,
  flushCacheToDisk,
  QUERY_CACHE_VERSION
} from '../src/main/queries/cache'
import type { QueryResult } from '../src/shared/types'

afterEach(() => {
  vi.useRealTimers()
})

function found(platform: QueryResult['platform'], name = 'Album'): QueryResult {
  return {
    platform,
    name,
    artist: 'Artist',
    priceMin: 10,
    priceMax: 20,
    coverUrl: null,
    link: null,
    status: 'found'
  }
}

describe('createTtlCache', () => {
  it('stores and returns values', () => {
    const cache = createTtlCache<string, number>(1000)
    cache.set('a', 1)
    expect(cache.get('a')).toBe(1)
    expect(cache.get('missing')).toBeUndefined()
  })

  it('expires entries after the TTL', () => {
    vi.useFakeTimers()
    const cache = createTtlCache<string, number>(1000)
    cache.set('a', 1)
    expect(cache.get('a')).toBe(1)

    vi.advanceTimersByTime(1001)
    expect(cache.get('a')).toBeUndefined()
  })

  it('evicts the oldest entry when over capacity', () => {
    const cache = createTtlCache<string, number>(10000, 3)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('c', 3)
    cache.set('d', 4)

    expect(cache.get('a')).toBeUndefined()
    expect(cache.get('b')).toBe(2)
    expect(cache.get('c')).toBe(3)
    expect(cache.get('d')).toBe(4)
  })

  it('treats re-insertion as the most recent entry', () => {
    const cache = createTtlCache<string, number>(10000, 3)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('a', 3) // refresh a -> b becomes the oldest
    cache.set('c', 4)
    cache.set('d', 5) // evicts b

    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe(3)
  })

  it('clears all entries', () => {
    const cache = createTtlCache<string, number>(1000)
    cache.set('a', 1)
    cache.clear()
    expect(cache.get('a')).toBeUndefined()
  })

  it('tracks its size', () => {
    const cache = createTtlCache<string, number>(1000)
    expect(cache.size).toBe(0)
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.size).toBe(2)
  })
})

describe('query result cache', () => {
  afterEach(() => clearAllCaches())

  it('round-trips results and ignores catalog number case', () => {
    cacheQueryResult('UCCG-90530', found('discogs'))
    expect(getCachedQueryResult('discogs', 'UCCG-90530')?.name).toBe('Album')
    expect(getCachedQueryResult('discogs', 'uccg-90530')?.name).toBe('Album')
  })

  it('isolates entries per platform', () => {
    cacheQueryResult('UCCG-90530', found('discogs'))
    expect(getCachedQueryResult('ebay', 'UCCG-90530')).toBeNull()
  })

  it('isolates entries per query context', () => {
    cacheQueryResult('UCCG-90530', found('smartSearch'), 'fast')
    expect(getCachedQueryResult('smartSearch', 'UCCG-90530', 'fast')?.name).toBe('Album')
    expect(getCachedQueryResult('smartSearch', 'UCCG-90530', 'full')).toBeNull()
  })

  it('never caches error results', () => {
    const errorResult: QueryResult = {
      platform: 'ebay',
      name: null,
      artist: null,
      priceMin: null,
      priceMax: null,
      coverUrl: null,
      link: null,
      status: 'error',
      error: 'boom'
    }
    cacheQueryResult('X-1', errorResult)
    expect(getCachedQueryResult('ebay', 'X-1')).toBeNull()
  })

  it('never caches challenge results', () => {
    const challengeResult: QueryResult = {
      platform: 'smartSearch',
      name: null,
      artist: null,
      priceMin: null,
      priceMax: null,
      coverUrl: null,
      link: null,
      status: 'challenge',
      error: '需要验证'
    }
    cacheQueryResult('X-1', challengeResult)
    expect(getCachedQueryResult('smartSearch', 'X-1')).toBeNull()
  })
})

describe('product detail cache (smart-search sites)', () => {
  afterEach(() => clearAllCaches())

  it('round-trips details keyed by product URL', () => {
    cacheProductData('kojima', 'https://kojimarokuon.com/products/1', { price: 100, details: { format: 'CD' } })
    expect(getCachedProductData<{ price: number; details: { format: string } }>('kojima', 'https://kojimarokuon.com/products/1')).toEqual({
      price: 100,
      details: { format: 'CD' }
    })
  })

  it('isolates entries per platform', () => {
    cacheProductData('cdjapan', 'https://www.cdjapan.co.jp/product/1', { price: 1 })
    expect(getCachedProductData('kojima', 'https://www.cdjapan.co.jp/product/1')).toBeNull()
  })

  it('isolates the 智能搜索 channel key from its internal site keys', () => {
    const url = 'https://example.com/product/3'
    cacheProductData('smartSearch', url, { price: 30 })
    expect(getCachedProductData<{ price: number }>('smartSearch', url)).toEqual({ price: 30 })
    expect(getCachedProductData('kojima', url)).toBeNull()
    expect(getCachedProductData('cdjapan', url)).toBeNull()
  })

  it('clearAllCaches clears every remaining cache layer', () => {
    cacheProductData('kojima', 'https://kojimarokuon.com/p/1', { format: 'CD' })
    cacheQueryResult('X-1', found('smartSearch', 'Album X'))
    clearAllCaches()

    expect(getCachedProductData('kojima', 'https://kojimarokuon.com/p/1')).toBeNull()
    expect(getCachedQueryResult('smartSearch', 'X-1')).toBeNull()
  })

  it('clearSearchCache also clears product-detail entries', () => {
    cacheProductData('cdjapan', 'https://www.cdjapan.co.jp/product/1', { format: 'CD' })
    cacheQueryResult('X-1', found('discogs'))
    clearSearchCache()
    expect(getCachedProductData('cdjapan', 'https://www.cdjapan.co.jp/product/1')).toBeNull()
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()
  })
})

describe('disk persistence', () => {
  let dir: string

  beforeEach(() => {
    clearAllCaches()
    dir = mkdtempSync(join(tmpdir(), 'scd-cache-'))
  })

  afterEach(() => {
    clearAllCaches()
    flushCacheToDisk()
    initCachePersistence(null)
    rmSync(dir, { recursive: true, force: true })
  })

  it('persists query results and restores them on the next init', () => {
    initCachePersistence(dir)
    cacheQueryResult('X-1', found('discogs', 'Persisted Album'))
    flushCacheToDisk()

    clearAllCaches()
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()

    initCachePersistence(dir)
    expect(getCachedQueryResult('discogs', 'X-1')?.name).toBe('Persisted Album')
  })

  it('persists both site-scoped and channel-scoped product details and restores them', () => {
    initCachePersistence(dir)
    cacheProductData('cdjapan', 'https://www.cdjapan.co.jp/product/9', { format: 'CD' })
    cacheProductData('smartSearch', 'https://example.com/product/9', { price: 9 })
    flushCacheToDisk()

    clearAllCaches()
    initCachePersistence(dir)
    expect(getCachedProductData<{ format: string }>('cdjapan', 'https://www.cdjapan.co.jp/product/9')).toEqual({ format: 'CD' })
    expect(getCachedProductData<{ price: number }>('smartSearch', 'https://example.com/product/9')).toEqual({ price: 9 })
  })

  it('ignores the deleted LLM enrichment disk segment and drops it on the next write', () => {
    const file = join(dir, 'search-cache.json')
    writeFileSync(file, JSON.stringify({
      queryResults: {
        [`v${QUERY_CACHE_VERSION}:discogs:default:X-1`]: {
          value: found('discogs', 'Legacy Segment'), fetchedAt: Date.now()
        }
      },
      productDetails: {},
      enrichments: {
        'enrichment:X-1': {
          value: { label: 'L', format: 'CD', country: 'Japan', released: '2024', genre: 'Jazz' },
          fetchedAt: Date.now()
        }
      }
    }))

    expect(() => initCachePersistence(dir)).not.toThrow()
    expect(getCachedQueryResult('discogs', 'X-1')?.name).toBe('Legacy Segment')
    flushCacheToDisk()
    expect(JSON.parse(readFileSync(file, 'utf-8'))).not.toHaveProperty('enrichments')
  })

  it('skips expired entries when loading from disk', () => {
    const file = join(dir, 'search-cache.json')
    writeFileSync(file, JSON.stringify({
      queryResults: {
        [`v${QUERY_CACHE_VERSION}:discogs:X-1`]: {
          value: found('discogs', 'Stale'),
          fetchedAt: Date.now() - 2 * 24 * 60 * 60 * 1000
        }
      },
      productDetails: {}
    }))

    initCachePersistence(dir)
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()
  })

  it('normalizes the untrusted listUrl loaded from disk', () => {
    const file = join(dir, 'search-cache.json')
    writeFileSync(file, JSON.stringify({
      queryResults: {
        [`v${QUERY_CACHE_VERSION}:taobao:default:X-1`]: {
          value: { ...found('taobao'), listUrl: 'https://s.taobao.com/search?q=cover&x5secdata=abc' },
          fetchedAt: Date.now()
        },
        [`v${QUERY_CACHE_VERSION}:taobao:default:X-2`]: {
          value: { ...found('taobao'), listUrl: 'javascript:alert(1)' },
          fetchedAt: Date.now()
        },
        [`v${QUERY_CACHE_VERSION}:discogs:api:X-3`]: {
          value: { ...found('discogs'), listUrl: 'https://s.taobao.com/search?q=cover' },
          fetchedAt: Date.now()
        }
      },
      productDetails: {}
    }))

    initCachePersistence(dir)
    expect(getCachedQueryResult('taobao', 'X-1')?.listUrl).toBe('https://s.taobao.com/search?q=cover')
    expect(getCachedQueryResult('taobao', 'X-2')?.listUrl).toBeUndefined()
    expect(getCachedQueryResult('discogs', 'X-3', 'api')?.listUrl).toBeUndefined()
  })

  it('ignores query results written by an older cache version', () => {
    expect(QUERY_CACHE_VERSION).toBe(10)
    const file = join(dir, 'search-cache.json')
    writeFileSync(file, JSON.stringify({
      queryResults: {
        'discogs:X-1': { value: found('discogs', 'Legacy'), fetchedAt: Date.now() },
        [`v${QUERY_CACHE_VERSION - 1}:discogs:X-2`]: { value: found('discogs', 'Previous Version'), fetchedAt: Date.now() }
      },
      productDetails: {}
    }))

    initCachePersistence(dir)
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()
    expect(getCachedQueryResult('discogs', 'X-2')).toBeNull()
  })

  it('clearSearchCache clears memory and deletes the disk file', () => {
    initCachePersistence(dir)
    cacheQueryResult('X-1', found('discogs', 'To Clear'))
    flushCacheToDisk()
    const file = join(dir, 'search-cache.json')
    expect(existsSync(file)).toBe(true)

    clearSearchCache()
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('tolerates a corrupt cache file', () => {
    writeFileSync(join(dir, 'search-cache.json'), '{not json')
    expect(() => initCachePersistence(dir)).not.toThrow()
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()
  })

  it('skips a query result whose persisted value has the wrong shape', () => {
    const file = join(dir, 'search-cache.json')
    writeFileSync(file, JSON.stringify({
      queryResults: {
        [`v${QUERY_CACHE_VERSION}:discogs:X-1`]: {
          value: { name: 'No platform/status' },
          fetchedAt: Date.now()
        }
      },
      productDetails: {}
    }))

    initCachePersistence(dir)
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()
  })

  it('skips entries whose fetchedAt is not a finite number', () => {
    const file = join(dir, 'search-cache.json')
    writeFileSync(file, JSON.stringify({
      queryResults: {
        [`v${QUERY_CACHE_VERSION}:discogs:X-1`]: {
          value: found('discogs', 'Bad timestamp'),
          fetchedAt: 'yesterday'
        }
      },
      productDetails: {}
    }))

    initCachePersistence(dir)
    expect(getCachedQueryResult('discogs', 'X-1')).toBeNull()
  })

  it('writes atomically, leaving no temp file behind', () => {
    initCachePersistence(dir)
    cacheQueryResult('X-1', found('discogs', 'Atomic'))
    flushCacheToDisk()

    expect(existsSync(join(dir, 'search-cache.json'))).toBe(true)
    expect(existsSync(join(dir, 'search-cache.json.tmp'))).toBe(false)
  })

  it('clearSearchCache tolerates a missing cache file', () => {
    initCachePersistence(dir)
    expect(() => clearSearchCache()).not.toThrow()
  })
})

describe('invalidateQueryResult', () => {
  it('drops only the named platform/catalog/context entry', () => {
    clearAllCaches()
    const seeded = found('smartSearch', 'Partial')
    cacheQueryResult('X-1', seeded, 'a+b')
    cacheQueryResult('X-1', seeded, 'a')
    invalidateQueryResult('smartSearch', 'X-1', 'a+b')
    expect(getCachedQueryResult('smartSearch', 'X-1', 'a+b')).toBeNull()
    expect(getCachedQueryResult('smartSearch', 'X-1', 'a')).toEqual(seeded)
  })
})
