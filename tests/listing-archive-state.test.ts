import { describe, it, expect } from 'vitest'
import type { ArchivedListing, ListingArchiveResult } from '../src/shared/listing'
import {
  applyArchiveResult,
  beginArchiveLoad,
  initialArchiveState,
  shouldShowArchiveStatus,
  type ArchiveState
} from '../src/renderer/src/listing-archive-state'

function rows(catalog: string): ArchivedListing[] {
  return [{ catalogNumber: catalog }] as unknown as ArchivedListing[]
}

const withRows: ArchiveState = {
  ...initialArchiveState,
  kind: 'ok',
  items: rows('OLD'),
  fetchedAt: 1000
}

function result(extra: Partial<ListingArchiveResult> = {}): ListingArchiveResult {
  return { status: 'ok', items: rows('NEW'), fetchedAt: 2000, ...extra }
}

describe('beginArchiveLoad', () => {
  it('shows loading only on a true initial load', () => {
    expect(beginArchiveLoad(initialArchiveState, 'initial')).toEqual(initialArchiveState)
    expect(beginArchiveLoad(withRows, 'initial')).toMatchObject({ items: withRows.items, refreshing: true })
  })

  it('keeps rows, marks manual loads stale and silent loads refreshing', () => {
    const manual = beginArchiveLoad(withRows, 'manual')
    expect(manual.items).toEqual(withRows.items)
    expect(manual.stale).toBe(true)
    expect(manual.refreshing).toBe(true)
    const silent = beginArchiveLoad(withRows, 'silent')
    expect(silent.items).toEqual(withRows.items)
    expect(silent.stale).toBe(false)
    expect(silent.refreshing).toBe(true)
    // A retry must not flash the empty state in place of the error box.
    expect(beginArchiveLoad({ ...initialArchiveState, kind: 'error' }, 'manual').kind).toBe('error')
  })
})

describe('applyArchiveResult', () => {
  it('installs fresh rows with cache metadata', () => {
    const next = applyArchiveResult(withRows, result(), 'silent')
    expect(next).toMatchObject({
      kind: 'ok',
      items: rows('NEW'),
      fetchedAt: 2000,
      stale: false,
      refreshing: false,
      refreshError: null
    })
  })

  it('marks a stale hit as refreshing', () => {
    const next = applyArchiveResult(withRows, result({ stale: true }), 'initial')
    expect(next.stale).toBe(true)
    expect(next.refreshing).toBe(true)
  })

  it('keeps old rows on manual/silent failures', () => {
    for (const mode of ['manual', 'silent'] as const) {
      for (const failure of [
        result({ status: 'error', items: [], message: 'offline' }),
        result({ status: 'unconfigured', items: [] }),
        result({ untrusted: true })
      ]) {
        const next = applyArchiveResult(withRows, failure, mode)
        expect(next.kind).toBe('ok')
        expect(next.items).toEqual(withRows.items)
        expect(next.refreshing).toBe(false)
        expect(next.refreshError).toBe(failure.message ?? null)
      }
    }
  })

  it('reports an initial load failure as an explicit state', () => {
    expect(applyArchiveResult(initialArchiveState, result({ status: 'error', items: [], message: 'boom' }), 'initial'))
      .toMatchObject({ kind: 'error', items: [], message: 'boom' })
    expect(applyArchiveResult(initialArchiveState, result({ status: 'unconfigured', items: [] }), 'initial'))
      .toMatchObject({ kind: 'unconfigured', items: [] })
  })
})

describe('shouldShowArchiveStatus', () => {
  it('hides the strip while loading or in an error state', () => {
    expect(shouldShowArchiveStatus(initialArchiveState)).toBe(false)
    expect(shouldShowArchiveStatus({ ...withRows, kind: 'error' })).toBe(false)
  })

  it('shows it for a timestamp, stale flag, refreshing or refresh error', () => {
    expect(shouldShowArchiveStatus(withRows)).toBe(true)
    expect(shouldShowArchiveStatus({ ...withRows, fetchedAt: null, refreshing: true })).toBe(true)
    expect(shouldShowArchiveStatus({ ...withRows, fetchedAt: null, refreshError: 'offline' })).toBe(true)
  })
})
