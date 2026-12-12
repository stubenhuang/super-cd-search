import { emptyCDDetails } from '../../shared/details'
import type { ArchivedListing, ArchivedListingSummary, ListingDetailResult } from '../../shared/listing'

/**
 * Pure state machine for the drawer's on-demand detail read. Kept outside React
 * so the request-generation guards can be unit-tested under node Vitest.
 */
export interface DetailState {
  seq: number
  catalog: string | null
  item: ArchivedListing | null
  kind: 'idle' | 'loading' | 'ok' | 'error' | 'not-found'
  message?: string
}

export const initialDetailState: DetailState = {
  seq: 0,
  catalog: null,
  item: null,
  kind: 'idle'
}

export function beginDetailLoad(_prev: DetailState, catalog: string, seq: number): DetailState {
  return { seq, catalog, item: null, kind: 'loading' }
}

/** Only the newest request for the current catalog may paint. */
export function applyDetailResult(
  prev: DetailState,
  result: ListingDetailResult,
  seq: number
): DetailState {
  if (seq !== prev.seq || prev.catalog === null) return prev
  if (result.status === 'ok' && result.item) {
    return { seq, catalog: prev.catalog, item: result.item, kind: 'ok' }
  }
  return {
    seq,
    catalog: prev.catalog,
    item: null,
    kind: result.status === 'not-found' ? 'not-found' : 'error',
    message: result.message
  }
}

/** Placeholder full row while the real detail is loading or unavailable. */
export function emptyListingDetail(summary: ArchivedListingSummary): ArchivedListing {
  return {
    ...summary,
    details: emptyCDDetails(),
    results: [],
    condition: null,
    stockLocation: null,
    priceCNY: null,
    priceUSD: null,
    quantity: null
  }
}

/** Latest summary fields win so a local 已上架 patch shows immediately. */
export function mergeListingDetail(
  summary: ArchivedListingSummary,
  detail: ArchivedListing | null
): ArchivedListing {
  const base = detail ?? emptyListingDetail(summary)
  return {
    ...base,
    catalogNumber: summary.catalogNumber,
    listed: summary.listed,
    recordId: summary.recordId,
    coverUrl: summary.coverUrl,
    coverFileToken: summary.coverFileToken,
    createdAt: summary.createdAt,
    lastUpdated: summary.lastUpdated,
    status: summary.status
  }
}
