/**
 * Pure helpers for the search progress state. The renderer keeps progress as a
 * flat `Map<key, status>` where each key is `catalogNumber:platform`; this
 * module owns that key format plus the aggregation logic so it stays testable
 * without a DOM or Electron.
 */

export const PROGRESS_KEY_SEPARATOR = ':'

/** Statuses that mean a platform has finished its work for a catalog number. */
export const TERMINAL_STATUSES: readonly string[] = ['complete', 'not_found', 'error', 'challenge']

export function makeProgressKey(catalogNumber: string, platform: string): string {
  return `${catalogNumber}${PROGRESS_KEY_SEPARATOR}${platform}`
}

export function parseProgressKey(key: string): { catalogNumber: string; platform: string } | null {
  const separator = key.indexOf(PROGRESS_KEY_SEPARATOR)
  if (separator <= 0) return null
  const platform = key.slice(separator + 1)
  if (!platform) return null
  return { catalogNumber: key.slice(0, separator), platform }
}

export function isTerminalStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_STATUSES.includes(status)
}

/**
 * Aggregate a flat progress map into `catalogNumber -> (platform -> status)`,
 * keeping only the platforms in the given allowlist. Platforms never seen yet
 * simply have no entry, which lets callers distinguish "pending" from done.
 */
export function buildProgressByCatalog(
  statuses: ReadonlyMap<string, string>,
  platforms: readonly string[]
): Map<string, Map<string, string>> {
  const map = new Map<string, Map<string, string>>()
  for (const [key, status] of statuses) {
    const parsed = parseProgressKey(key)
    if (!parsed) continue
    if (!platforms.includes(parsed.platform)) continue
    if (!map.has(parsed.catalogNumber)) {
      map.set(parsed.catalogNumber, new Map())
    }
    map.get(parsed.catalogNumber)!.set(parsed.platform, status)
  }
  return map
}

