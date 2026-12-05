import {
  LISTING_ARCHIVE_INVALIDATED_CHANNEL,
  type ListingArchiveInvalidation,
  type ListingArchiveInvalidationReason,
  type ListingArchiveResult
} from '../../shared/listing'
import { logger } from '../logger'
import { broadcastToWindows } from '../window-broadcast'
import { loadListingArchive } from './archive-list'
import { normalizeFeishuSettings, readFeishuSettings } from './client'
import { archiveFieldSetKey, resetArchiveFieldSet } from './field-set'

/**
 * One cached copy of the 汇总表 for the current Feishu config. `loadListingArchive`
 * stays an unconditional network read; every IPC reader goes through here.
 *
 * Reads deliberately do NOT join enqueueFeishu's write queue: a load must never
 * wait behind background syncs. Instead, writes raise a `dirty` sentinel while
 * they are queued, and a fetch that overlaps them is returned as `untrusted`
 * without ever installing it into the cache.
 */
const ARCHIVE_TTL_MS = 5 * 60 * 1000
/** After a failed SWR, don't retry on every tab switch. */
const SWR_COOLDOWN_MS = 30 * 1000

type FetchMode = 'force' | 'swr' | 'ordinary'

interface CacheEntry {
  result: ListingArchiveResult
  fetchedAt: number
  configKey: string
}

interface Inflight {
  promise: Promise<ListingArchiveResult>
  mode: FetchMode
  startedGeneration: number
  configKey: string
}

export interface ListingArchiveCacheState {
  hasEntry: boolean
  fetchedAt: number | null
  generation: number
  activeWrites: number
  dirty: boolean
  hasForceInflight: boolean
  hasSwrInflight: boolean
}

let entry: CacheEntry | null = null
let generation = 0
let inflightForce: Inflight | null = null
let inflightSwr: Inflight | null = null
let activeWrites = 0
let dirty = false
let pendingInvalidation = false
let pendingReason: ListingArchiveInvalidationReason = 'write'
let lastRevalidateAt = 0
const invalidationListeners = new Set<() => void>()

/** Never logged or broadcast: this string includes appSecret. */
function configFingerprint(): string {
  return JSON.stringify({
    config: normalizeFeishuSettings(readFeishuSettings()),
    fields: archiveFieldSetKey()
  })
}

function fieldsPart(key: string): string {
  try {
    return (JSON.parse(key) as { fields?: string }).fields ?? ''
  } catch {
    return ''
  }
}

function configPart(key: string): string {
  try {
    return JSON.stringify((JSON.parse(key) as { config?: unknown }).config)
  } catch {
    return ''
  }
}

/** Allow the first read to populate the field-set snapshot without invalidating itself. */
function fingerprintMatches(startedKey: string, currentKey = configFingerprint()): boolean {
  if (startedKey === currentKey) return true
  return fieldsPart(startedKey) === '' && configPart(startedKey) === configPart(currentKey)
}

/** Hook used by the detail cache so invalidation clears it in one place. */
export function addArchiveInvalidationListener(listener: () => void): void {
  invalidationListeners.add(listener)
}

/** Trust snapshot for other caches; never expose this beyond the main process. */
export function getArchiveCacheTrust(): { generation: number; configKey: string; dirty: boolean } {
  return { generation, configKey: configFingerprint(), dirty }
}

function notifyInvalidation(): void {
  // Keep the schema snapshot: clearing it would change configFingerprint and
  // make the very first post-invalidation read untrusted. getArchiveFieldSet
  // refreshes itself on config change or TTL expiry.
  for (const listener of invalidationListeners) listener()
}

function broadcast(frame: ListingArchiveInvalidation): void {
  logger.debug('listing.archive', 'archive cache invalidated', {
    reason: frame.reason,
    generation: frame.generation
  })
  broadcastToWindows(LISTING_ARCHIVE_INVALIDATED_CHANNEL, frame)
}

function applyInvalidation(reason: ListingArchiveInvalidationReason): void {
  entry = null
  generation++
  notifyInvalidation()
  broadcast({ reason, generation })
}

/** Called once a queued write task finishes its work, even when it throws. */
export function beginArchiveWrite(): void {
  activeWrites++
  dirty = true
  logger.debug('listing.archive', 'archive write started', { activeWrites, dirty })
}

export function finishArchiveWrite(): void {
  activeWrites = Math.max(0, activeWrites - 1)
  if (activeWrites > 0) return
  dirty = false
  if (pendingInvalidation) {
    pendingInvalidation = false
    const reason = pendingReason
    pendingReason = 'write'
    applyInvalidation(reason)
  }
  logger.debug('listing.archive', 'archive write finished', { activeWrites, dirty })
}

/**
 * Clear the cache and push one lightweight invalidation frame. A write still
 * inside enqueueFeishu defers that frame to finishArchiveWrite so a single
 * successful task produces exactly one broadcast.
 */
export function invalidateListingArchive(reason: ListingArchiveInvalidationReason): void {
  if (activeWrites > 0) {
    pendingInvalidation = true
    pendingReason = reason
    return
  }
  applyInvalidation(reason)
}

function withCacheMetadata(result: ListingArchiveResult, cached: CacheEntry, stale: boolean): ListingArchiveResult {
  return { ...result, fetchedAt: cached.fetchedAt, stale }
}

async function fetchArchive(
  mode: FetchMode,
  key: string,
  startedGeneration: number
): Promise<ListingArchiveResult> {
  try {
    let result: ListingArchiveResult
    try {
      result = await loadListingArchive()
    } catch (err) {
      logger.warn('listing.archive', 'archive read threw', {
        error: err instanceof Error ? err.message : String(err)
      })
      result = { status: 'error', items: [], message: err instanceof Error ? err.message : String(err) }
    }

    // A write started, settings changed, or another request invalidated the
    // cache while we were reading: never install a half-written snapshot.
    if (startedGeneration !== generation || !fingerprintMatches(key) || dirty) {
      return { ...result, untrusted: true }
    }
    if (result.status === 'ok' && result.fieldSetKey && fieldsPart(key) !== '' && result.fieldSetKey !== fieldsPart(key)) {
      // The table's columns changed mid-scan; the next read uses the new fingerprint.
      invalidateListingArchive('fields')
      return { ...result, untrusted: true }
    }
    if (result.status === 'ok') {
      const fetchedAt = Date.now()
      // A forced refresh wins over older in-flight reads: bumping the generation
      // here makes their results untrusted when they eventually settle.
      if (mode === 'force') generation++
      entry = { result, fetchedAt, configKey: configFingerprint() }
      logger.debug('listing.archive', 'archive cache installed', {
        generation,
        itemCount: result.items.length,
        stale: false,
        dirty
      })
      broadcast({ reason: 'updated', generation, fetchedAt })
      return { ...result, fetchedAt, stale: false }
    }
    // Transient failures never evict the previous entry.
    if (mode === 'swr') {
      broadcast({ reason: 'swr-failed', generation, message: result.message })
    }
    return result
  } finally {
    lastRevalidateAt = Date.now()
  }
}

function startFetch(mode: FetchMode, key: string): Promise<ListingArchiveResult> {
  const startedGeneration = generation
  const promise = fetchArchive(mode, key, startedGeneration)
  const inflight: Inflight = { promise, mode, startedGeneration, configKey: key }
  if (mode === 'force') inflightForce = inflight
  else inflightSwr = inflight
  void promise.catch(() => {}).finally(() => {
    if (inflightForce === inflight) inflightForce = null
    if (inflightSwr === inflight) inflightSwr = null
  })
  return promise
}

/**
 * Cached read of the 汇总表. `force` is the manual refresh path and never joins
 * an in-flight SWR/ordinary fetch (that could return a snapshot started before
 * the user clicked). A fresh cache hit does zero network work: switching back
 * to the 上架 tab remounts the page but only costs one local IPC call.
 */
export async function readListingArchive(
  options: { force?: boolean } = {}
): Promise<ListingArchiveResult> {
  const key = configFingerprint()
  if (entry && entry.configKey !== key) {
    entry = null
    generation++
    notifyInvalidation()
    broadcast({ reason: 'settings', generation })
  }

  const force = options.force === true
  if (force) {
    if (inflightForce && fingerprintMatches(inflightForce.configKey, key)) return inflightForce.promise
    return startFetch('force', key)
  }
  if (inflightForce && fingerprintMatches(inflightForce.configKey, key)) return inflightForce.promise

  const ageMs = entry ? Date.now() - entry.fetchedAt : null
  if (entry && ageMs !== null && ageMs <= ARCHIVE_TTL_MS) {
    return withCacheMetadata(entry.result, entry, false)
  }
  if (entry) {
    // stale-while-revalidate: old rows now, background refresh after.
    if (!inflightSwr || !fingerprintMatches(inflightSwr.configKey, key)) {
      if (Date.now() - lastRevalidateAt >= SWR_COOLDOWN_MS) startFetch('swr', key)
    }
    return withCacheMetadata(entry.result, entry, true)
  }
  if (inflightSwr && fingerprintMatches(inflightSwr.configKey, key)) return inflightSwr.promise
  return startFetch('ordinary', key)
}

/** Test hook: drop all module-level state (including pending invalidation). */
export function resetListingArchiveCache(): void {
  entry = null
  generation++
  inflightForce = null
  inflightSwr = null
  activeWrites = 0
  dirty = false
  pendingInvalidation = false
  pendingReason = 'write'
  lastRevalidateAt = 0
  notifyInvalidation()
  resetArchiveFieldSet()
}

/** Test hook: structural state only, never the config fingerprint. */
export function getListingArchiveCacheState(): ListingArchiveCacheState {
  return {
    hasEntry: entry !== null,
    fetchedAt: entry?.fetchedAt ?? null,
    generation,
    activeWrites,
    dirty,
    hasForceInflight: inflightForce !== null,
    hasSwrInflight: inflightSwr !== null
  }
}
