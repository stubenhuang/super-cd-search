import type { CDDetails, QueryResult, RawItem, SmartSearchSite } from '../../shared/types'
import { SMART_SEARCH_SITE_LABELS } from '../../shared/smart-search'
import { aggregateDetails, detailsOrUndefined, isValidDetailValue } from '../../shared/details'
import { withRawItems } from '../queries/types'

/** One high-confidence card from one web site, already USD-normalized. */
export interface SmartSiteCandidate {
  site: SmartSearchSite
  confidence: number
  name: string | null
  artist: string | null
  priceMin: number | null
  priceMax: number | null
  coverUrl: string | null
  link: string | null
  details?: CDDetails
  rawItem: RawItem
}

/** Defensive guard: each web site may contribute at most one candidate. */
export function keepOnePerSite(candidates: readonly SmartSiteCandidate[]): SmartSiteCandidate[] {
  const seen = new Set<SmartSearchSite>()
  return candidates.filter(candidate => {
    if (seen.has(candidate.site)) return false
    seen.add(candidate.site)
    return true
  })
}

/** Highest confidence first; ties follow the canonical site order. */
const CANONICAL_SITES = Object.keys(SMART_SEARCH_SITE_LABELS)
export function orderCandidates(candidates: readonly SmartSiteCandidate[]): SmartSiteCandidate[] {
  return [...keepOnePerSite(candidates)].sort((a, b) =>
    b.confidence - a.confidence ||
    CANONICAL_SITES.indexOf(a.site) - CANONICAL_SITES.indexOf(b.site)
  )
}

function firstString(candidates: readonly SmartSiteCandidate[], key: 'name' | 'artist' | 'coverUrl' | 'link'): string | null {
  for (const candidate of candidates) {
    if (isValidDetailValue(candidate[key])) return candidate[key]
  }
  return null
}

function bounds(candidates: readonly SmartSiteCandidate[]): { min: number | null; max: number | null } {
  const mins = candidates.map(c => c.priceMin).filter((v): v is number => v !== null && Number.isFinite(v))
  const maxes = candidates.map(c => c.priceMax).filter((v): v is number => v !== null && Number.isFinite(v))
  let min = mins.length > 0 ? Math.min(...mins) : null
  let max = maxes.length > 0 ? Math.max(...maxes) : null
  if (min === null && max !== null) min = max
  if (max === null && min !== null) max = min
  if (min !== null && max !== null && min > max) [min, max] = [max, min]
  return { min, max }
}

/**
 * Fold the high-confidence candidates of all selected web sites into the one
 * QueryResult the rest of the app expects from a platform. Main identity fields
 * come from the most confident candidate, prices are the cross-site bounds,
 * details are aggregated field-by-field (each candidate already carries its
 * own card + product-page details) and each site keeps one evidence row.
 */
export function aggregateSmartSearchResults(candidates: readonly SmartSiteCandidate[]): QueryResult {
  const ordered = orderCandidates(candidates)
  const { min, max } = bounds(ordered)
  const details = aggregateDetails(ordered).details

  return withRawItems({
    platform: 'smartSearch',
    name: firstString(ordered, 'name'),
    artist: firstString(ordered, 'artist'),
    priceMin: min,
    priceMax: max,
    coverUrl: firstString(ordered, 'coverUrl'),
    link: firstString(ordered, 'link'),
    status: 'found',
    details: detailsOrUndefined(details)
  }, ordered.map(candidate => candidate.rawItem))
}
