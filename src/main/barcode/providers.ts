import { queryDiscogsByBarcode } from '../queries/discogs'
import type { BarcodeCatalogCandidate } from '../../shared/types'
import type { BarcodeProviderOutcome } from './resolver'

function makeCandidate(
  source: BarcodeCatalogCandidate['source'],
  catalogNumber: string,
  title: string,
  confidence: 'high' | 'low',
  productUrl?: string
): BarcodeCatalogCandidate {
  return { catalogNumber, title: title || catalogNumber, source, productUrl, confidence }
}

// ---------------------------------------------------------------------------
// Discogs
// ---------------------------------------------------------------------------

export async function resolveDiscogsBarcode(barcode: string): Promise<BarcodeProviderOutcome> {
  const lookup = await queryDiscogsByBarcode(barcode)
  if (lookup.status === 'found' && lookup.catalogNumber) {
    return {
      status: 'found',
      candidate: makeCandidate('discogs', lookup.catalogNumber, lookup.title || lookup.catalogNumber, 'high', lookup.result?.link || undefined)
    }
  }
  if (lookup.status === 'no_token') return { status: 'no_token' }
  if (lookup.status === 'not_found') return { status: 'not_found' }
  return { status: 'error', message: lookup.message }
}
