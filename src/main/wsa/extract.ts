import type { CDDetails, QueryResult, RawItem } from '../../shared/types'
import type { Currency } from '../currency'
import { convertToUSDWithFallback } from '../currency'
import { DETAIL_KEYS, detailsOrUndefined, emptyCDDetails } from '../../shared/details'
import { isPrivateNetworkUrl, isSafeExternalUrl } from '../security/urls'
import { normalizeCoverUrl } from '../../shared/utils'
import { logger } from '../logger'
import { notFound } from '../queries/types'
import type { WsaHit } from './client'

/** Matches `Currency` in ../currency; unsupported codes are dropped, never treated as USD. */
const CURRENCIES: readonly Currency[] = ['JPY', 'EUR', 'GBP', 'CNY', 'USD']
const MAX_FIELD = 300
const DEFAULT_EVIDENCE_CONTENT = 2000

/**
 * The agent self-filters with this threshold; the code re-validates every item
 * with the same number so a model that inflates its scores cannot invent rows.
 */
export const WSA_MIN_CONFIDENCE = 0.7

/** One whitelisted, high-confidence product (prices stay in the original currency). */
export interface WsaItem {
  name: string | null
  artist: string | null
  details: CDDetails
  priceMin: number | null
  priceMax: number | null
  currency: Currency | null
  /** Verbatim URL of hits[evidenceIndex]. */
  link: string
  coverUrl: string | null
  evidenceIndex: number
  confidence: number
}

/** Invariant: found === (items.length > 0). Items are ordered by confidence descending. */
export interface WsaExtraction {
  found: boolean
  items: WsaItem[]
}

/** Backing evidence for one validated item, in confidence order. */
export interface WsaSelectedItem {
  item: WsaItem
  hit: WsaHit
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_FIELD) : null
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function safeUrl(value: unknown): string | null {
  return isSafeExternalUrl(value) && !isPrivateNetworkUrl(value) ? value : null
}

function confidenceOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null
}

function detailsOf(value: unknown): CDDetails {
  const details = emptyCDDetails()
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  for (const key of DETAIL_KEYS) {
    const detail = str(raw[key])
    if (detail) details[key] = detail
  }
  return details
}

/**
 * Numbered evidence blocks shared by the agent input and the `search_web` tool
 * result. Indices are global: they always refer to the accumulated hit list,
 * which is also what `evidenceIndex` is validated against.
 */
export function buildWsaEvidence(
  hits: readonly WsaHit[],
  maxContentChars = DEFAULT_EVIDENCE_CONTENT,
  startIndex = 0
): string {
  return hits.map((hit, index) => {
    const lines = [
      `[${startIndex + index}] title: ${hit.title ?? '(none)'}`,
      `url: ${hit.url ?? '(none)'}`,
      `site: ${hit.site ?? '(none)'} / date: ${hit.date ?? '(none)'}`,
      `passage: ${hit.passage ?? '(none)'}`
    ]
    if (hit.content) lines.push(`content: ${hit.content.slice(0, maxContentChars)}`)
    return lines.join('\n')
  }).join('\n\n')
}

/** Validate one model-supplied candidate against the actual numbered evidence. */
function whitelistWsaItem(raw: unknown, hits: readonly WsaHit[]): WsaItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>

  // Use the raw number: no string coercion, percentage scaling or rounding.
  const confidence = confidenceOf(value.confidence)
  if (confidence === null || confidence < WSA_MIN_CONFIDENCE) return null

  const index = value.evidenceIndex
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= hits.length) return null
  const hit = hits[index]
  const link = safeUrl(hit.url)
  if (!link) return null
  const linkProvided = value.link !== null && value.link !== undefined
  const modelLink = linkProvided ? safeUrl(value.link) : null
  if (linkProvided && modelLink !== link) return null

  const modelCover = safeUrl(normalizeCoverUrl('', typeof value.coverUrl === 'string' ? value.coverUrl : null))
  const currency = typeof value.currency === 'string' && CURRENCIES.includes(value.currency.toUpperCase() as Currency)
    ? value.currency.toUpperCase() as Currency
    : null
  if (value.currency !== null && value.currency !== undefined && !currency) {
    logger.debug('wsa.extract', 'unsupported currency', { currency: String(value.currency).slice(0, 20) })
  }

  let priceMin: number | null = null
  let priceMax: number | null = null
  if (currency) {
    const lo = positiveNumber(value.priceMin)
    const hi = positiveNumber(value.priceMax)
    const low = lo ?? hi
    const high = hi ?? lo
    if (low !== null && high !== null) {
      priceMin = Math.min(low, high)
      priceMax = Math.max(low, high)
    }
  }

  return {
    name: str(value.name),
    artist: str(value.artist),
    details: detailsOf(value.details),
    priceMin,
    priceMax,
    currency,
    link,
    coverUrl: modelCover ?? safeUrl(hit.coverUrl),
    evidenceIndex: index,
    confidence
  }
}

/**
 * Whitelist and validate the agent's structured output. A structurally broken
 * answer (`found: true` without an items array) returns null so the entry point
 * raises an `llm` error instead of caching a false not_found for a whole day.
 */
export function normalizeWsaExtraction(parsed: unknown, hits: readonly WsaHit[]): WsaExtraction | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const value = parsed as Record<string, unknown>
  if (value.found !== true) return { found: false, items: [] }
  if (!Array.isArray(value.items)) return null

  // The hits are URL-deduplicated, so deduping by link also dedupes evidence
  // indices: one evidence row can never carry two different confidences.
  const byLink = new Map<string, WsaItem>()
  let dropped = 0
  for (const raw of value.items) {
    const item = whitelistWsaItem(raw, hits)
    if (!item) {
      dropped++
      continue
    }
    const existing = byLink.get(item.link)
    if (!existing) {
      byLink.set(item.link, item)
    } else {
      dropped++
      if (item.confidence > existing.confidence) byLink.set(item.link, item)
    }
  }
  const items = [...byLink.values()]
    .sort((a, b) => b.confidence - a.confidence || a.evidenceIndex - b.evidenceIndex)
  logger.debug('wsa.extract', 'items filtered', {
    submitted: value.items.length,
    dropped,
    kept: items.length
  })
  return { found: items.length > 0, items }
}

/** Backing evidence for every high-confidence item. Never falls back to hits[0]. */
export function selectWsaItems(
  hits: readonly WsaHit[],
  extraction: WsaExtraction | null
): WsaSelectedItem[] {
  if (!extraction?.found || extraction.items.length === 0) return []
  return extraction.items.flatMap(item => {
    const hit = hits[item.evidenceIndex]
    return hit && item.link === hit.url ? [{ item, hit }] : []
  })
}

/** Flat scalar evidence rows; keys and order must match PLATFORM_TABLE_FIELDS.yuanbao. */
export function wsaItemsToRawItems(rows: readonly WsaSelectedItem[]): RawItem[] {
  return rows.map(({ item, hit }) => ({
    title: hit.title,
    url: hit.url,
    passage: hit.passage,
    site: hit.site,
    date: hit.date,
    score: hit.score,
    coverUrl: item.coverUrl ?? hit.coverUrl,
    confidence: item.confidence,
    priceMin: item.priceMin,
    priceMax: item.priceMax,
    currency: item.currency
  }))
}

/** Fold the high-confidence items into the shared QueryResult shape (USD-normalized prices). */
export async function extractionToQueryResult(extraction: WsaExtraction | null): Promise<QueryResult> {
  const items = extraction?.found ? extraction.items : []
  const best = items[0]
  if (!best) return notFound('yuanbao')

  const conversions: Array<Promise<number>> = []
  for (const item of items) {
    if (!item.currency) continue
    for (const amount of [item.priceMin, item.priceMax]) {
      if (amount !== null) conversions.push(convertToUSDWithFallback(amount, item.currency))
    }
  }
  const prices = (await Promise.all(conversions)).filter(price => Number.isFinite(price))
  const priceMin = prices.length > 0 ? Math.min(...prices) : null
  const priceMax = prices.length > 0 ? Math.max(...prices) : null
  const details = detailsOrUndefined(best.details)
  return {
    platform: 'yuanbao',
    name: best.name,
    artist: best.artist,
    priceMin,
    priceMax,
    coverUrl: best.coverUrl,
    link: best.link,
    status: 'found',
    ...(details ? { details } : {})
  }
}
