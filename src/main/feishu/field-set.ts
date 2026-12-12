import { fieldSetKey, LISTING_DETAIL_FIELDS } from '../../shared/feishu'
import type { FeishuSettings } from '../../shared/types'
import { listFields, normalizeFeishuSettings } from './client'

/**
 * Small in-memory snapshot of the 汇总表's real column names. `field_names`
 * makes a request fail if it names a column that does not exist yet, so every
 * summary/detail read intersects its desired fields with this snapshot.
 */
const FIELD_SET_TTL_MS = 5 * 60 * 1000

interface FieldSetSnapshot {
  names: ReadonlySet<string>
  key: string
  configKey: string
  fetchedAt: number
}

let snapshot: FieldSetSnapshot | null = null
/** Bumped on every reset so an older in-flight listFields cannot reinstall it. */
let generation = 0

/** Pure helper: only fields that really exist in the table. */
export function intersectFields(desired: readonly string[], actual: ReadonlySet<string>): string[] {
  return desired.filter(name => actual.has(name))
}

/** Synchronous, network-free fingerprint for the archive cache's composite key. */
export function archiveFieldSetKey(): string {
  return snapshot?.key ?? ''
}

/** Cached `listFields`; never creates columns (read paths must stay read-only). */
export async function getArchiveFieldSet(
  settings: FeishuSettings,
  signal?: AbortSignal
): Promise<{ names: ReadonlySet<string>; key: string }> {
  return loadFieldSet(settings, signal, true)
}

async function loadFieldSet(
  settings: FeishuSettings,
  signal: AbortSignal | undefined,
  allowRetry: boolean
): Promise<{ names: ReadonlySet<string>; key: string }> {
  const configKey = JSON.stringify(normalizeFeishuSettings(settings))
  if (snapshot && snapshot.configKey === configKey && Date.now() - snapshot.fetchedAt < FIELD_SET_TTL_MS) {
    return { names: snapshot.names, key: snapshot.key }
  }
  const startedGeneration = generation
  const fields = await listFields(settings, signal)
  const names = new Set(fields.map(field => field.field_name))
  const key = fieldSetKey(intersectFields(LISTING_DETAIL_FIELDS, names))
  // A reset happened while listFields was in flight: these names may predate a
  // just-created column, so fetch again instead of serving stale names or
  // installing a stale snapshot.
  if (startedGeneration !== generation) {
    return allowRetry ? loadFieldSet(settings, signal, false) : { names, key }
  }
  snapshot = { names, key, configKey, fetchedAt: Date.now() }
  return { names, key }
}

/** Test hook / invalidation hook: drop the schema snapshot. */
export function resetArchiveFieldSet(): void {
  generation++
  snapshot = null
}

/**
 * Drop the snapshot when a write path's fresh listFields shows a different
 * column set (e.g. a column added in the Feishu UI before 入库). Read paths keep
 * the TTL cache, so such an outside change can still take up to one TTL to show.
 */
export function resetArchiveFieldSetIfStale(names: ReadonlySet<string>): boolean {
  if (!snapshot) {
    // An in-flight listFields may still install its (possibly stale) result.
    resetArchiveFieldSet()
    return false
  }
  if (snapshot.names.size === names.size && [...names].every(name => snapshot?.names.has(name))) {
    return false
  }
  resetArchiveFieldSet()
  return true
}
