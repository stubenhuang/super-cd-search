/**
 * Recent values typed into the 品相 (condition) field of the 入库 dialog.
 *
 * The list lives in the encrypted local settings file, newest first. It is
 * deliberately kept out of the settings backup: it is a convenience history,
 * not configuration. All helpers here are pure so the ordering, de-duplication
 * and cap rules can be unit tested without Electron.
 */

export interface ConditionHistoryEntry {
  value: string
  /** Last-used timestamp (ms epoch). */
  at: number
}

export const CONDITION_HISTORY_MAX = 1000
export const CONDITION_SUGGESTION_LIMIT = 10

/**
 * Sanitize values read back from disk. Old/foreign entries, duplicates and
 * blanks are dropped, and the list is capped at CONDITION_HISTORY_MAX while
 * preserving the stored (newest-first) order.
 */
export function normalizeConditionHistory(raw: unknown, now: number = Date.now()): ConditionHistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const out: ConditionHistoryEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as { value?: unknown; at?: unknown }
    const value = typeof candidate.value === 'string' ? candidate.value.trim() : ''
    if (!value || seen.has(value)) continue
    const at = typeof candidate.at === 'number' && Number.isFinite(candidate.at)
      ? candidate.at
      : now - out.length
    seen.add(value)
    out.push({ value, at })
    if (out.length >= CONDITION_HISTORY_MAX) break
  }
  return out
}

/** Record one used value: move it to the front, dedupe, and enforce the cap. */
export function recordCondition(
  history: readonly ConditionHistoryEntry[],
  value: string,
  now: number = Date.now()
): ConditionHistoryEntry[] {
  const trimmed = value.trim()
  if (!trimmed) return [...history]
  const kept = history.filter(entry => entry.value !== trimmed)
  return [{ value: trimmed, at: now }, ...kept].slice(0, CONDITION_HISTORY_MAX)
}

/**
 * Suggestions for the dropdown. An empty query shows the most recently used
 * values; typing filters by case-insensitive substring, in newest-first order.
 */
export function matchConditionHistory(
  history: readonly ConditionHistoryEntry[],
  query: string,
  limit: number = CONDITION_SUGGESTION_LIMIT
): string[] {
  const needle = query.trim().toLowerCase()
  const matched = needle.length === 0
    ? history
    : history.filter(entry => entry.value.toLowerCase().includes(needle))
  return matched.slice(0, limit).map(entry => entry.value)
}
