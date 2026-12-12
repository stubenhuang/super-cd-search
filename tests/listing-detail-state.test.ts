import { describe, it, expect } from 'vitest'
import type { ArchivedListing, ArchivedListingSummary, ListingDetailResult } from '../src/shared/listing'
import {
  applyDetailResult,
  beginDetailLoad,
  emptyListingDetail,
  initialDetailState,
  mergeListingDetail
} from '../src/renderer/src/listing-detail-state'

function summary(extra: Partial<ArchivedListingSummary> = {}): ArchivedListingSummary {
  return {
    catalogNumber: 'A-1', name: 'Name', artist: null,
    coverUrl: null, coverFileToken: 'tok_1', status: 'found',
    listed: false, createdAt: 1000, lastUpdated: null, recordId: 'rec-1',
    ...extra
  }
}

function detailResult(extra: Partial<ListingDetailResult> = {}): ListingDetailResult {
  return { status: 'ok', item: mergeListingDetail(summary(), null), ...extra }
}

describe('detail state machine', () => {
  it('starts a generation-guarded load for a new catalog', () => {
    const next = beginDetailLoad(initialDetailState, 'A-1', 1)
    expect(next).toMatchObject({ seq: 1, catalog: 'A-1', item: null, kind: 'loading' })
  })

  it('only paints the newest request for the current catalog', () => {
    const loading = beginDetailLoad(initialDetailState, 'A-1', 2)
    expect(applyDetailResult(loading, detailResult(), 1)).toEqual(loading)
    expect(applyDetailResult(loading, detailResult(), 2)).toMatchObject({ kind: 'ok' })
    expect(applyDetailResult(initialDetailState, detailResult(), 2)).toEqual(initialDetailState)
  })

  it('degrades to an explicit error / not-found state', () => {
    const loading = beginDetailLoad(initialDetailState, 'A-1', 1)
    expect(applyDetailResult(loading, { status: 'not-found', item: null }, 1).kind).toBe('not-found')
    expect(applyDetailResult(loading, { status: 'error', item: null, message: 'offline' }, 1))
      .toMatchObject({ kind: 'error', message: 'offline' })
  })
})

describe('mergeListingDetail', () => {
  it('uses empty placeholders while the detail is missing', () => {
    const item = emptyListingDetail(summary())
    expect(item).toMatchObject({
      catalogNumber: 'A-1', results: [], condition: null,
      priceCNY: null, priceUSD: null, quantity: null
    })
    expect(item.details.label).toBeNull()
  })

  it('lets the latest summary win over cached detail fields', () => {
    const base = mergeListingDetail(summary(), null) as ArchivedListing
    const patched = summary({ listed: true, coverFileToken: 'tok_2', recordId: 'rec-2' })
    const merged = mergeListingDetail(patched, base)
    expect(merged).toMatchObject({
      listed: true, coverFileToken: 'tok_2', recordId: 'rec-2'
    })
    expect(merged.details).toEqual(base.details)
  })

  it('keeps 数量 from the full detail row', () => {
    const base = mergeListingDetail(summary(), null) as ArchivedListing
    expect(mergeListingDetail(summary(), { ...base, quantity: 9 }).quantity).toBe(9)
  })
})
