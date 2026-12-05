import { LISTING_DETAIL_FIELDS } from '../../shared/feishu'
import type { ArchivedListing, ListingDetailResult } from '../../shared/listing'
import { errorMessage } from '../../shared/utils'
import { addArchiveInvalidationListener, getArchiveCacheTrust } from './archive-cache'
import { parseDetailRecord } from './archive-list'
import {
  findRecordByCatalogNumber,
  isFeishuConfigured,
  normalizeFeishuSettings,
  readFeishuSettings
} from './client'
import { getArchiveFieldSet, intersectFields } from './field-set'

/** Bounded on-demand detail cache; prefetched neighbours live here too. */
const DETAIL_CACHE_MAX = 32
const DETAIL_TTL_MS = 5 * 60 * 1000

interface Trust {
  generation: number
  configKey: string
  dirty: boolean
}

interface CachedDetail {
  item: ArchivedListing
  fetchedAt: number
  trust: Trust
}

const cache = new Map<string, CachedDetail>()
const inflight = new Map<string, Promise<ListingDetailResult>>()

export function resetListingDetailCache(): void {
  cache.clear()
  inflight.clear()
}

/** Test hook: structural state only. */
export function getListingDetailCacheState(): { size: number; inflight: number } {
  return { size: cache.size, inflight: inflight.size }
}

addArchiveInvalidationListener(resetListingDetailCache)

function remember(key: string, item: ArchivedListing, trust: Trust): void {
  cache.delete(key)
  cache.set(key, { item, fetchedAt: Date.now(), trust })
  const overflow = cache.size - DETAIL_CACHE_MAX
  if (overflow > 0) {
    for (const name of [...cache.keys()].slice(0, overflow)) cache.delete(name)
  }
}

async function fetchDetail(catalog: string): Promise<ListingDetailResult> {
  const raw = readFeishuSettings()
  if (!raw.enabled || !isFeishuConfigured(raw)) {
    return { status: 'unconfigured', item: null }
  }
  const settings = normalizeFeishuSettings(raw)
  const fieldSet = await getArchiveFieldSet(settings)
  const record = await findRecordByCatalogNumber(settings, catalog, {
    fieldNames: intersectFields(LISTING_DETAIL_FIELDS, fieldSet.names),
    automaticFields: true
  })
  if (!record) return { status: 'not-found', item: null }
  const item = parseDetailRecord(record)
  // records/search can match a neighbouring row; never cache a mismatched one.
  if (!item || item.catalogNumber.toUpperCase() !== catalog.toUpperCase()) {
    return { status: 'error', item: null, message: '详情与目录号不一致' }
  }
  return { status: 'ok', item }
}

/** Never rejects: every failure degrades to an explicit status for the drawer. */
export async function readListingDetail(
  rawCatalog: string,
  options: { force?: boolean } = {}
): Promise<ListingDetailResult> {
  const catalog = typeof rawCatalog === 'string' ? rawCatalog.trim().slice(0, 200) : ''
  if (!catalog) return { status: 'error', item: null, message: '缺少目录号' }
  const key = catalog.toUpperCase()
  const trust = getArchiveCacheTrust()
  const cached = cache.get(key)
  const trustMatches = cached && cached.trust.generation === trust.generation &&
    cached.trust.configKey === trust.configKey
  if (cached && !options.force && trustMatches) {
    if (Date.now() - cached.fetchedAt < DETAIL_TTL_MS) {
      return { status: 'ok', item: cached.item, generation: trust.generation }
    }
    // Stale-while-revalidate: keep the drawer usable while refetching.
    if (!inflight.has(key)) void readListingDetail(catalog, { force: true })
    return { status: 'ok', item: cached.item, stale: true, generation: trust.generation }
  }
  const existing = inflight.get(key)
  if (existing) return existing

  const promise = (async (): Promise<ListingDetailResult> => {
    try {
      const result = await fetchDetail(catalog)
      const endTrust = getArchiveCacheTrust()
      if (result.status === 'ok' && result.item &&
        endTrust.generation === trust.generation &&
        endTrust.configKey === trust.configKey && !endTrust.dirty) {
        remember(key, result.item, endTrust)
      }
      return { ...result, generation: endTrust.generation }
    } catch (err) {
      return { status: 'error', item: null, message: errorMessage(err) }
    }
  })()
  inflight.set(key, promise)
  void promise.then(() => inflight.delete(key), () => inflight.delete(key))
  return promise
}
