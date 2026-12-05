import type { CDDetails, LLMSettings, QueryResult, RawItem } from '../../shared/types'
import type { Currency } from '../currency'
import { convertToUSDWithFallback } from '../currency'
import { DETAIL_KEYS, detailsOrUndefined, emptyCDDetails } from '../../shared/details'
import { isPrivateNetworkUrl, isSafeExternalUrl } from '../security/urls'
import { errorMessage, normalizeCoverUrl } from '../../shared/utils'
import { throwIfAborted } from '../browser/abort'
import { getSetting } from '../settings'
import { LLMClient } from '../llm/client'
import type { ChatMessage } from '../llm/types'
import { logger } from '../logger'
import { notFound } from '../queries/types'
import { WsaClientError, type WsaHit } from './client'

/** Matches `Currency` in ../currency; unsupported codes are dropped, never treated as USD. */
const CURRENCIES: readonly Currency[] = ['JPY', 'EUR', 'GBP', 'CNY', 'USD']
const MAX_FIELD = 300

/** Whitelisted, clipped shape of the LLM's answer. Prices stay in the original currency. */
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

/** Build the evidence-only extraction prompt. Never include credentials or full response bodies. */
export function buildYuanbaoExtractPrompt(
  catalogNumber: string,
  keyword: string,
  hits: readonly WsaHit[]
): ChatMessage[] {
  const evidence = hits.map((hit, index) => {
    const lines = [
      `[${index}] title: ${hit.title ?? '(none)'}`,
      `url: ${hit.url ?? '(none)'}`,
      `site: ${hit.site ?? '(none)'} / date: ${hit.date ?? '(none)'}`,
      `passage: ${hit.passage ?? '(none)'}`
    ]
    if (hit.content) lines.push(`content: ${hit.content.slice(0, 2000)}`)
    return lines.join('\n')
  }).join('\n\n')

  return [
    {
      role: 'system',
      content: 'You are a CD release metadata extractor. Use ONLY the numbered evidence blocks supplied by the user. Never invent facts. Return ONLY one JSON object, no markdown fences, no explanations.'
    },
    {
      role: 'user',
      content: `Search keyword (artist and/or album title used for this web search): ${keyword}
Catalog Number (secondary disambiguation hint): ${catalogNumber}

Evidence (SearchPro results):
${evidence}

Extract the release that best matches the search keyword and return exactly this JSON shape:
{
  "found": true,
  "name": "album title or null",
  "artist": "artist name or null",
  "details": {
    "label": "record label or null",
    "format": "CD, Album / SACD / ... or null",
    "country": "English country name or null",
    "released": "YYYY-MM-DD or year or null",
    "genre": "English genre names or null"
  },
  "priceMin": 0,
  "priceMax": 0,
  "currency": "JPY",
  "link": "one of the evidence URLs",
  "coverUrl": "image URL or null",
  "evidenceIndex": 0
}

Rules:
1. Set "found" to false only when no evidence clearly describes a release matching the search keyword (artist and/or album title); then set every other field to null (details to five nulls). These are general web-search results and usually will NOT mention the catalog number: never require the catalog number to appear, and never set "found" to false for that reason alone. When several releases match the keyword, prefer the one whose evidence mentions the catalog number.
2. "name", "artist" and the five detail fields: use the evidence only; normalize country/genre to English, format to Discogs style ("CD, Album"), released to ISO date or year; set null when unclear. Do not copy the search keyword into these fields unless the evidence supports it.
3. "priceMin"/"priceMax" are numbers in the ORIGINAL currency (no symbols, no commas). "currency" must be one of JPY | CNY | USD | EUR | GBP. Set all three to null when no believable price appears in the evidence; never guess a currency.
4. "link" must be copied verbatim from an evidence URL. "evidenceIndex" must be one of the listed [i] numbers and should point at the best evidence for this release.
5. "coverUrl" must be an http/https image URL, or null.
6. Return ONLY the JSON object, no markdown fences, no explanations.`
    }
  ]
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  try {
    let text = content.trim()
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (fenced) text = fenced[1].trim()
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) text = text.slice(start, end + 1)
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/** Whitelist and validate the model's answer against the actual evidence URLs. */
export function parseYuanbaoExtractResponse(content: string, hits: readonly WsaHit[]): WsaExtraction | null {
  const parsed = parseJsonObject(content)
  if (!parsed) return null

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
  if (parsed.found !== true) return empty

  const details = emptyCDDetails()
  const rawDetails = parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
    ? parsed.details as Record<string, unknown>
    : {}
  for (const key of DETAIL_KEYS) {
    const value = str(rawDetails[key])
    if (value) details[key] = value
  }

  const currency = typeof parsed.currency === 'string' && CURRENCIES.includes(parsed.currency.toUpperCase() as Currency)
    ? parsed.currency.toUpperCase() as Currency
    : null
  if (parsed.currency !== null && parsed.currency !== undefined && !currency) {
    logger.debug('wsa.extract', 'unsupported currency', { currency: String(parsed.currency).slice(0, 20) })
  }

  const urls = new Set(hits.map(hit => hit.url).filter((url): url is string => !!url))
  const evidenceIndex = typeof parsed.evidenceIndex === 'number' && Number.isInteger(parsed.evidenceIndex) &&
    parsed.evidenceIndex >= 0 && parsed.evidenceIndex < hits.length
    ? parsed.evidenceIndex
    : null
  const best = evidenceIndex !== null ? hits[evidenceIndex] : hits[0]
  const modelLink = safeUrl(parsed.link)
  const link = modelLink && urls.has(modelLink)
    ? modelLink
    : best?.url ?? null
  const modelCover = safeUrl(normalizeCoverUrl('', typeof parsed.coverUrl === 'string' ? parsed.coverUrl : null))
  const coverUrl = modelCover ?? best?.coverUrl ?? null

  return {
    found: true,
    name: str(parsed.name),
    artist: str(parsed.artist),
    details,
    priceMin: currency ? positiveNumber(parsed.priceMin) : null,
    priceMax: currency ? positiveNumber(parsed.priceMax) : null,
    currency,
    link,
    coverUrl,
    evidenceIndex
  }
}

/**
 * Ask the already-configured LLM to extract one release from the evidence.
 * Deliberately does NOT use `isLlmConfigured`: `llm.enabled` is the smart
 * generation switch, not a prerequisite for this search source.
 */
export async function extractYuanbao(
  catalogNumber: string,
  keyword: string,
  hits: readonly WsaHit[],
  signal?: AbortSignal
): Promise<WsaExtraction | null> {
  const llm = getSetting('llm') as LLMSettings | undefined
  if (!llm?.apiKey || !llm.apiBaseUrl || !llm.model) {
    throw new WsaClientError('请先在「LLM 配置」中填好 API Base URL、API Key 与 Model', 'missing_llm')
  }
  throwIfAborted(signal)
  const messages = buildYuanbaoExtractPrompt(catalogNumber, keyword, hits)
  const startedAt = Date.now()
  logger.debug('wsa.extract', 'extract start', {
    model: llm.model,
    promptCharacters: messages.reduce((total, m) => total + m.content.length, 0)
  })

  let content: string
  try {
    const response = await new LLMClient(llm).chat(messages, {
      signal,
      responseFormat: 'json_object',
      reasoningEffort: 'no_think'
    })
    content = response.content
  } catch (err) {
    throwIfAborted(signal)
    logger.warn('wsa.extract', 'extract request failed', { error: errorMessage(err) })
    throw new WsaClientError(`LLM 抽取失败：${errorMessage(err)}`, 'llm')
  }
  throwIfAborted(signal)

  const extraction = parseYuanbaoExtractResponse(content, hits)
  if (!extraction) {
    logger.warn('wsa.extract', 'unparseable extraction response', { contentCharacters: content.length })
    throw new WsaClientError('LLM 抽取结果无法解析，请检查模型配置或稍后重试', 'llm')
  }
  logger.debug('wsa.extract', 'extract complete', {
    found: extraction.found,
    currency: extraction.currency,
    durationMs: Date.now() - startedAt
  })
  return extraction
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
