import type { ArchivedListingSummary, ListingArchiveResult } from '../../shared/listing'

/**
 * Pure state machine for the 上架 archive list. Kept outside React so the
 * initial/manual/silent transitions can be unit-tested under the node Vitest
 * environment (this repo has no renderer test harness).
 *
 * manual (refresh button) and silent (invalidation frame) loads never clear
 * `items`: stale rows stay on screen while the cache revalidates.
 */
export type ArchiveMode = 'initial' | 'manual' | 'silent'

export interface ArchiveState {
  kind: 'loading' | 'ok' | 'unconfigured' | 'error'
  items: ArchivedListingSummary[]
  message?: string
  /** Epoch ms reported by the main-process cache; null means no timestamp yet. */
  fetchedAt: number | null
  stale: boolean
  refreshing: boolean
  refreshError: string | null
}

export const initialArchiveState: ArchiveState = {
  kind: 'loading',
  items: [],
  fetchedAt: null,
  stale: false,
  refreshing: false,
  refreshError: null
}

export function beginArchiveLoad(prev: ArchiveState, mode: ArchiveMode): ArchiveState {
  if (mode === 'initial' && prev.items.length === 0) return { ...initialArchiveState }
  return {
    ...prev,
    stale: mode === 'manual' ? true : prev.stale,
    refreshing: true,
    refreshError: null
  }
}

export function applyArchiveResult(
  prev: ArchiveState,
  result: ListingArchiveResult,
  mode: ArchiveMode
): ArchiveState {
  if (result.status === 'ok' && result.untrusted !== true) {
    return {
      kind: 'ok',
      items: result.items,
      message: result.message,
      fetchedAt: result.fetchedAt ?? null,
      stale: result.stale === true,
      refreshing: result.stale === true,
      refreshError: null
    }
  }
  // A transient failure or untrusted snapshot must never wipe visible rows.
  if (mode !== 'initial' && prev.items.length > 0) {
    return {
      ...prev,
      kind: 'ok',
      refreshing: false,
      refreshError: result.message || null
    }
  }
  return {
    ...initialArchiveState,
    kind: result.status === 'unconfigured' ? 'unconfigured' : 'error',
    message: result.message
  }
}

export function shouldShowArchiveStatus(state: ArchiveState): boolean {
  return state.kind === 'ok' && (
    state.fetchedAt !== null || state.stale || state.refreshing || state.refreshError !== null
  )
}
