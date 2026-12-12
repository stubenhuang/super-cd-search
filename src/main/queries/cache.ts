import { errorMessage } from '../../shared/utils'
import { normalizeTaobaoListPageUrl } from '../../shared/search-page-urls'
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, renameSync } from 'fs'
import { join } from 'path'
import type { QueryResult, Platform, SmartSearchSite } from '../../shared/types'
import { logger } from '../logger'

/**
 * Shared in-memory caches for scraper resources.
 *
 * Two layers:
 * 1. Query-result cache – a finished platform lookup for a catalog number is
 *    reused for a day, so re-running the same search never hits the network
 *    (or the browser pool) again.
 * 2. Product-detail cache – detail extraction for a smart-search site is keyed
 *    by site + product URL so the same product referenced from different
 *    searches is fetched only once.
 */

interface CacheEntry<V> {
  value: V
  fetchedAt: number
}

export interface TtlCache<K, V> {
  get(key: K): V | undefined
  set(key: K, value: V): void
  /** Drop one entry (e.g. a partial result that must not be reused). */
  delete(key: K): void
  /** Insert preserving the original fetch time; used when restoring from disk. */
  seed(key: K, value: V, fetchedAt: number): void
  /** Return all live entries in insertion (recency) order, for serialization. */
  entries(): Array<[K, { value: V; fetchedAt: number }]>
  clear(): void
  readonly size: number
}

/**
 * A small TTL cache with LRU-style eviction: `set` re-inserts the key so the
 * iteration order (insertion order) doubles as recency order, and the oldest
 * entry is dropped when the size cap is exceeded.
 */
export function createTtlCache<K, V>(ttlMs: number, maxSize = 500): TtlCache<K, V> {
  const store = new Map<K, CacheEntry<V>>()

  function pruneExpired(): void {
    const now = Date.now()
    for (const [key, entry] of store) {
      if (now - entry.fetchedAt > ttlMs) {
        store.delete(key)
      } else {
        // Entries are iterated oldest-first; everything after this is fresh.
        break
      }
    }
  }

  return {
    get(key) {
      const entry = store.get(key)
      if (!entry) return undefined
      if (Date.now() - entry.fetchedAt > ttlMs) {
        store.delete(key)
        return undefined
      }
      return entry.value
    },
    set(key, value) {
      pruneExpired()
      // Re-insert to mark this key as the most recent entry.
      store.delete(key)
      store.set(key, { value, fetchedAt: Date.now() })
      if (store.size > maxSize) {
        const oldest = store.keys().next().value
        if (oldest !== undefined) store.delete(oldest)
      }
    },
    delete(key: K) {
      store.delete(key)
    },
    seed(key, value, fetchedAt) {
      store.delete(key)
      store.set(key, { value, fetchedAt })
      if (store.size > maxSize) {
        const oldest = store.keys().next().value
        if (oldest !== undefined) store.delete(oldest)
      }
    },
    entries() {
      return [...store.entries()]
    },
    clear() {
      store.clear()
    },
    get size() {
      return store.size
    }
  }
}

const CACHE_TTL = 24 * 60 * 60 * 1000 // 1 day
const QUERY_CACHE_MAX = 1000
const DETAIL_CACHE_MAX = 1000

/**
 * Bump this whenever a query's extracted shape changes in a way that makes
 * previously cached results incomplete. Old entries are ignored and get
 * dropped on the next disk write. Platform-specific shape changes should bump
 * that platform's cache context instead (e.g. TAOBAO_CACHE_CONTEXT).
 */
export const QUERY_CACHE_VERSION = 10
const QUERY_CACHE_KEY_PREFIX = `v${QUERY_CACHE_VERSION}:`

const queryResultCache = createTtlCache<string, QueryResult>(CACHE_TTL, QUERY_CACHE_MAX)
const productDetailCache = createTtlCache<string, unknown>(CACHE_TTL, DETAIL_CACHE_MAX)

function queryCacheKey(platform: Platform, catalogNumber: string, context = 'default'): string {
  return `${QUERY_CACHE_KEY_PREFIX}${platform}:${context}:${catalogNumber.toUpperCase()}`
}

/**
 * Return a cached query result for the platform/catalog pair, or null.
 * Errors are never cached, so a transient failure is retried on the next run.
 */
export function getCachedQueryResult(platform: Platform, catalogNumber: string, context = 'default'): QueryResult | null {
  const key = queryCacheKey(platform, catalogNumber, context)
  const cached = queryResultCache.get(key) ?? null
  logger.debug('cache', cached ? 'query cache hit' : 'query cache miss', { platform, catalogNumber: catalogNumber.toUpperCase(), key })
  return cached
}

/** Store a successful query result (found / not_found) for later reuse. */export function cacheQueryResult(catalogNumber: string, result: QueryResult, context = 'default'): void {
  // Errors and challenge results are never cached, so a transient failure or an
  // expired login session is retried on the next run.
  if (result.status === 'error' || result.status === 'challenge') {
    logger.debug('cache', 'not caching transient result', { platform: result.platform, catalogNumber: catalogNumber.toUpperCase(), status: result.status })
    return
  }
  queryResultCache.set(queryCacheKey(result.platform, catalogNumber, context), result)
  logger.debug('cache', 'query result cached', { platform: result.platform, catalogNumber: catalogNumber.toUpperCase() })
  schedulePersist()
}

/**
 * Remove one freshly written entry. A deadline-bounded smart-search answer may
 * cover only some of its selected sites; caching it for a day would hide the
 * unchecked sites from every later run.
 */
export function invalidateQueryResult(platform: Platform, catalogNumber: string, context = 'default'): void {
  queryResultCache.delete(queryCacheKey(platform, catalogNumber, context))
}

/**
 * Return cached product-page data keyed by site and product URL, or null.
 */
export function getCachedProductData<T>(platform: Platform | SmartSearchSite, productUrl: string): T | null {
  const cached = (productDetailCache.get(`${platform}:${productUrl}`) as T | undefined) ?? null
  logger.debug('cache', cached ? 'product data cache hit' : 'product data cache miss', { platform, productUrl })
  return cached
}

/** Store product-page data (details/price) keyed by product URL. */
export function cacheProductData(platform: Platform | SmartSearchSite, productUrl: string, value: unknown): void {
  productDetailCache.set(`${platform}:${productUrl}`, value)
  logger.debug('cache', 'product data cached', { platform, productUrl })
  schedulePersist()
}

/** Clear every cache; mainly used by tests. */
export function clearAllCaches(): void {
  queryResultCache.clear()
  productDetailCache.clear()
}

/**
 * Clear the query-result and product-detail caches and delete the on-disk
 * cache file. Used by the "clear search cache" action in settings.
 */
export function clearSearchCache(): void {
  queryResultCache.clear()
  productDetailCache.clear()

  // Drop any pending debounced write so it can't resurrect stale entries.
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }

  const file = cacheFilePath()
  if (file) {
    try {
      unlinkSync(file)
    } catch {
      // Missing file is fine.
    }
  }
}

// ---------------------------------------------------------------------------
// Optional disk persistence. Enabled only when `initCachePersistence` is given
// a directory (the Electron main process passes `app.getPath('userData')`);
// without it the caches stay in-memory so unit tests run without a real app.
// ---------------------------------------------------------------------------

const CACHE_FILE_NAME = 'search-cache.json'
const PERSIST_DEBOUNCE_MS = 30_000

let persistenceDir: string | null = null
let persistTimer: ReturnType<typeof setTimeout> | null = null

interface PersistedCacheEntry {
  queryResults: Record<string, { value: QueryResult; fetchedAt: number }>
  productDetails: Record<string, { value: unknown; fetchedAt: number }>
}

function cacheFilePath(): string | null {
  return persistenceDir ? join(persistenceDir, CACHE_FILE_NAME) : null
}

/**
 * Enable and load disk-backed caching. Call once at startup with the app's
 * userData directory. Expired entries are skipped; a missing or corrupt file
 * starts from an empty cache.
 */
export function initCachePersistence(dir?: string | null): void {
  persistenceDir = dir ?? null
  logger.debug('cache', 'cache persistence init', { enabled: !!persistenceDir, dir: persistenceDir ?? undefined })
  if (!persistenceDir) return
  loadCacheFromDisk()
}

/**
 * The disk file is untrusted (hand-editable, or left half-written by a crash).
 * Mirror the defensive parsing used for Feishu's resultsJson column: a
 * JSON-parseable but wrong-shaped value must never reach the query pipeline.
 */
function isQueryResultLike(value: unknown): value is QueryResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return typeof item.platform === 'string' && typeof item.status === 'string'
}

function loadCacheFromDisk(): void {
  const file = cacheFilePath()
  if (!file) return
  try {
    const data = JSON.parse(readFileSync(file, 'utf-8')) as PersistedCacheEntry
    let queryResultsLoaded = 0
    let productDetailsLoaded = 0
    let staleSkipped = 0
    let legacySkipped = 0
    let corruptSkipped = 0

    for (const [key, entry] of Object.entries(data.queryResults ?? {})) {
      if (!key.startsWith(QUERY_CACHE_KEY_PREFIX)) {
        legacySkipped++
        continue
      }
      if (!entry || !Number.isFinite(entry.fetchedAt) || !isQueryResultLike(entry.value)) {
        corruptSkipped++
        continue
      }
      if (Date.now() - entry.fetchedAt <= CACHE_TTL) {
        // The disk file is user-editable: normalize the captured list URL
        // before it can reach the renderer or the Feishu resultsJson cell.
        const value = { ...entry.value }
        const listUrl = value.platform === 'taobao' ? normalizeTaobaoListPageUrl(value.listUrl) : null
        if (listUrl) value.listUrl = listUrl
        else delete value.listUrl
        queryResultCache.seed(key, value, entry.fetchedAt)
        queryResultsLoaded++
      } else {
        staleSkipped++
      }
    }
    for (const [key, entry] of Object.entries(data.productDetails ?? {})) {
      if (!entry || !Number.isFinite(entry.fetchedAt) || entry.value === null || entry.value === undefined) {
        corruptSkipped++
        continue
      }
      if (Date.now() - entry.fetchedAt <= CACHE_TTL) {
        productDetailCache.seed(key, entry.value, entry.fetchedAt)
        productDetailsLoaded++
      } else {
        staleSkipped++
      }
    }
    logger.debug('cache', 'loaded cache from disk', { file, queryResultsLoaded, productDetailsLoaded, staleSkipped, legacySkipped, corruptSkipped })
  } catch {
    logger.debug('cache', 'missing or corrupt cache file, starting empty', { file })
  }
}

/** Write the caches to disk immediately; call on app shutdown. */
export function flushCacheToDisk(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  writeCacheToDisk()
}

function schedulePersist(): void {
  if (!persistenceDir) return
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    writeCacheToDisk()
  }, PERSIST_DEBOUNCE_MS)
}

function writeCacheToDisk(): void {
  const dir = persistenceDir
  if (!dir) return
  const startedAt = Date.now()
  const file = join(dir, CACHE_FILE_NAME)
  const tmp = `${file}.tmp`
  try {
    mkdirSync(dir, { recursive: true })
    const data: PersistedCacheEntry = {
      queryResults: Object.fromEntries(queryResultCache.entries()),
      productDetails: Object.fromEntries(productDetailCache.entries())
    }
    // Write to a sibling temp file then rename: a crash mid-write leaves the
    // previous complete file intact instead of a half-written JSON that would
    // force re-running (possibly paid) queries on the next launch.
    writeFileSync(tmp, JSON.stringify(data))
    renameSync(tmp, file)
    logger.debug('cache', 'cache persisted to disk', {
      file,
      queryResultCount: Object.keys(data.queryResults).length,
      productDetailCount: Object.keys(data.productDetails).length,
      durationMs: Date.now() - startedAt
    })
  } catch (err) {
    logger.warn('cache', 'failed to persist search cache', { error: errorMessage(err) })
  }
}
