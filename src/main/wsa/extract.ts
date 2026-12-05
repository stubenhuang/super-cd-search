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

/** Whitelisted, clipped shape of the agent's answer. Prices stay in the original currency. */
export interface WsaExtraction {
  found: boolean
  name: string | null
  artist: string | null
  details: CDDetails
  priceMin: number | null
  priceMax: number | null
  currency: Currency | null
  link: string | null
  coverUrl: string | null
  evidenceIndex: number | null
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

/** Whitelist and validate the structured final output against the actual evidence URLs. */
export function normalizeWsaExtraction(parsed: unknown, hits: readonly WsaHit[]): WsaExtraction | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const value = parsed as Record<string, unknown>

  const empty: WsaExtraction = {
    found: false,
    name: null,
    artist: null,
    details: emptyCDDetails(),
    priceMin: null,
    priceMax: null,
    currency: null,
    link: null,
    coverUrl: null,
    evidenceIndex: null
  }
  if (value.found !== true) return empty

  const details = emptyCDDetails()
  const rawDetails = value.details && typeof value.details === 'object' && !Array.isArray(value.details)
    ? value.details as Record<string, unknown>
    : {}
  for (const key of DETAIL_KEYS) {
    const detail = str(rawDetails[key])
    if (detail) details[key] = detail
  }

  const currency = typeof value.currency === 'string' && CURRENCIES.includes(value.currency.toUpperCase() as Currency)
    ? value.currency.toUpperCase() as Currency
    : null
  if (value.currency !== null && value.currency !== undefined && !currency) {
    logger.debug('wsa.extract', 'unsupported currency', { currency: String(value.currency).slice(0, 20) })
  }

  const urls = new Set(hits.map(hit => hit.url).filter((url): url is string => !!url))
  const evidenceIndex = typeof value.evidenceIndex === 'number' && Number.isInteger(value.evidenceIndex) &&
    value.evidenceIndex >= 0 && value.evidenceIndex < hits.length
    ? value.evidenceIndex
    : null
  const best = evidenceIndex !== null ? hits[evidenceIndex] : hits[0]
  const modelLink = safeUrl(value.link)
  const link = modelLink && urls.has(modelLink)
    ? modelLink
    : best?.url ?? null
  const modelCover = safeUrl(normalizeCoverUrl('', typeof value.coverUrl === 'string' ? value.coverUrl : null))
  const coverUrl = modelCover ?? best?.coverUrl ?? null

  return {
    found: true,
    name: str(value.name),
    artist: str(value.artist),
    details,
    priceMin: currency ? positiveNumber(value.priceMin) : null,
    priceMax: currency ? positiveNumber(value.priceMax) : null,
    currency,
    link,
    coverUrl,
    evidenceIndex
  }
}

/**
 * The one evidence row shown for 元宝搜索. The agent picks a global evidence
 * index; its validated link and the first hit are the fallbacks, mirroring the
 * fallbacks in normalizeWsaExtraction.
 */
export function pickBestWsaHit(hits: readonly WsaHit[], extraction: WsaExtraction | null): WsaHit | null {
  if (hits.length === 0) return null
  const index = extraction?.evidenceIndex
  if (index !== null && index !== undefined && index >= 0 && index < hits.length) return hits[index]
  const byLink = extraction?.link ? hits.find(hit => hit.url === extraction.link) : undefined
  return byLink ?? hits[0]
}

/** Flat scalar evidence rows; keys must match PLATFORM_TABLE_FIELDS.yuanbao. */
export function wsaHitsToRawItems(hits: readonly WsaHit[]): RawItem[] {
  return hits.map(hit => ({
    title: hit.title,
    url: hit.url,
    passage: hit.passage,
    site: hit.site,
    date: hit.date,
    score: hit.score,
    coverUrl: hit.coverUrl
  }))
}

/** Fold the extraction into the shared QueryResult shape (USD-normalized prices). */
export async function extractionToQueryResult(extraction: WsaExtraction | null): Promise<QueryResult> {
  if (!extraction || !extraction.found) return notFound('yuanbao')

  let priceMin: number | null = null
  let priceMax: number | null = null
  if (extraction.currency && extraction.priceMin !== null && extraction.priceMax !== null) {
    const [low, high] = await Promise.all([
      convertToUSDWithFallback(extraction.priceMin, extraction.currency),
      convertToUSDWithFallback(extraction.priceMax, extraction.currency)
    ])
    priceMin = Math.min(low, high)
    priceMax = Math.max(low, high)
  }
  const details = detailsOrUndefined(extraction.details)
  return {
    platform: 'yuanbao',
    name: extraction.name,
    artist: extraction.artist,
    priceMin,
    priceMax,
    coverUrl: extraction.coverUrl,
    link: extraction.link,
    status: 'found',
    ...(details ? { details } : {})
  }
}
