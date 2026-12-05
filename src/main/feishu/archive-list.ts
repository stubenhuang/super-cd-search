import { aggregateDetails } from '../../shared/details'
import {
  FEISHU_CONDITION_FIELD,
  FEISHU_IMAGE_FIELD,
  FEISHU_LAST_UPDATED_FIELD,
  FEISHU_LISTED_FIELD,
  FEISHU_PRIMARY_FIELD,
  FEISHU_PRICE_CNY_FIELD,
  FEISHU_PRICE_USD_FIELD,
  FEISHU_RESULTS_FIELD,
  FEISHU_STOCK_LOCATION_FIELD,
  parseListedFlag
} from '../../shared/feishu'
import {
  isValidFeishuFileToken,
  sortArchivedByTime,
  type ArchivedListing,
  type ListingArchiveResult
} from '../../shared/listing'
import type { CDDetails, QueryResult, QueryStatus } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import { parseArchivedResults } from './archived'
import {
  isFeishuConfigured,
  listRecords,
  normalizeFeishuSettings,
  parsePrimaryFieldText,
  readFeishuSettings,
  type FeishuRecord
} from './client'

const DETAIL_KEYS = ['label', 'format', 'country', 'released', 'genre'] as const
const QUERY_STATUSES: ReadonlySet<string> = new Set(['found', 'not_found', 'error', 'challenge'])

function cellText(value: unknown): string {
  return parsePrimaryFieldText(value)
}

/**
 * The `coverUrl` column is normally an attachment cell holding
 * `[{ file_token }]`; legacy tables may still hold a plain URL string. A token
 * is the only way back to a locally uploaded image (which has no URL at all).
 */
function coverAttachmentToken(raw: unknown): string | null {
  const segments = Array.isArray(raw) ? raw : [raw]
  for (const segment of segments) {
    if (!segment || typeof segment !== 'object' || Array.isArray(segment)) continue
    const token = (segment as Record<string, unknown>).file_token
    if (isValidFeishuFileToken(token)) return token
  }
  return null
}

/**
 * Numeric Feishu cells are normally plain numbers (type 2), but a hand-made
 * text column or a `text_field_as_array` response can hold a numeric string,
 * an array of strings/numbers, or an array of `{ text }` segments. Flatten all
 * of those shapes into candidate scalars before parsing.
 */
function numericCellCandidates(raw: unknown): unknown[] {
  const segments: unknown[] = Array.isArray(raw) ? raw : [raw]
  return segments.map(segment =>
    segment && typeof segment === 'object' && !Array.isArray(segment)
      ? (segment as Record<string, unknown>).text
      : segment)
}

/**
 * One flattened scalar → number: number / numeric string pass; empty, NaN,
 * Infinity, non-numeric text, objects, booleans and negatives → null (a
 * negative price or ms epoch is never a valid app-written value).
 */
function scalarNumber(value: unknown): number | null {
  let parsed: number
  if (typeof value === 'number') parsed = value
  else if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    parsed = Number(text)
  } else return null
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

/**
 * Defensive number parser for the manual price and 最后更新时间 columns.
 * Mirrors archived.ts numOrNull() but also tolerates Feishu text-cell shapes:
 * the first usable candidate wins, everything malformed degrades to null.
 */
function cellNumber(raw: unknown): number | null {
  for (const value of numericCellCandidates(raw)) {
    const parsed = scalarNumber(value)
    if (parsed !== null) return parsed
  }
  return null
}

/**
 * Turn Feishu 汇总表 rows into listing-page items. Columns written by 入库
 * (name / artist / the five detail fields / prices / 品相 / 库存位置 / coverUrl
 * attachment) are authoritative for display; resultsJson is the scraper archive
 * used for the platform results and as a fallback for legacy rows written before
 * those columns existed. This ordering is what makes a re-入库 immediately show
 * up in the 上架 page instead of the older scraped values. Missing/invalid cells
 * become null so legacy rows still fall back to createdAt via listingEffectiveTime().
 */
export function parseArchiveRecords(records: readonly FeishuRecord[]): ArchivedListing[] {
  const out: ArchivedListing[] = []
  const seen = new Set<string>()
  for (const record of records) {
    const fields = record.fields ?? {}
    const catalogNumber = cellText(fields[FEISHU_PRIMARY_FIELD])
    if (!catalogNumber || seen.has(catalogNumber.toUpperCase())) continue
    seen.add(catalogNumber.toUpperCase())

    const archiveText = cellText(fields[FEISHU_RESULTS_FIELD])
    let results: QueryResult[] = []
    if (archiveText) {
      try {
        results = parseArchivedResults(archiveText)
      } catch {
        results = []
      }
    }
    const primary =
      results.find(result => result.status === 'found' && result.name) ||
      results.find(result => result.status === 'found') ||
      results[0]

    // 入库 confirms editable values into their own columns. Those columns are
    // authoritative for display: resultsJson is the SCRAPER archive and must not
    // win over a later edit (that used to leave the 上架 page showing stale
    // title/details even though Feishu was up to date). Legacy rows without a
    // column still fall back to the aggregated scraper results.
    const details: CDDetails = aggregateDetails(results).details
    for (const key of DETAIL_KEYS) {
      const columnValue = cellText(fields[key])
      if (columnValue) details[key] = columnValue
    }

    const statusText = cellText(fields['status'])
    const status: QueryStatus | null = QUERY_STATUSES.has(statusText)
      ? statusText as QueryStatus
      : (primary?.status ?? null)

    const coverCell = fields[FEISHU_IMAGE_FIELD]
    const coverText = cellText(coverCell)
    // A hand-made text column still stores the image URL directly.
    const legacyCoverUrl = /^https?:\/\//i.test(coverText) ? coverText : null
    const coverFileToken = coverAttachmentToken(coverCell)
    // The attachment is exactly what the latest 入库 uploaded. When it exists
    // it wins: the resultsJson URL may be an older CDN image (and may hit the
    // URL-keyed image cache). Leave coverUrl null so every consumer — the
    // drawer, the row thumbnail and the auto-fill context — uses the token.
    const coverUrl = coverFileToken ? null : (primary?.coverUrl || legacyCoverUrl || null)

    out.push({
      catalogNumber,
      // Confirmed dialog values first; resultsJson only fills legacy rows.
      name: cellText(fields['name']) || primary?.name || null,
      artist: cellText(fields['artist']) || primary?.artist || null,
      // resultsJson remains the source for platform URLs and the full results
      // array; the attachment token is the only source for a locally uploaded
      // cover on a not_found product.
      coverUrl,
      coverFileToken,
      status,
      details,
      results,
      condition: cellText(fields[FEISHU_CONDITION_FIELD]) || null,
      stockLocation: cellText(fields[FEISHU_STOCK_LOCATION_FIELD]) || null,
      createdAt: typeof record.createdTime === 'number' ? record.createdTime : null,
      // Dedicated columns, not part of resultsJson: manual prices and the
      // 入库-stamped update time. Anything malformed degrades to null.
      priceCNY: cellNumber(fields[FEISHU_PRICE_CNY_FIELD]),
      priceUSD: cellNumber(fields[FEISHU_PRICE_USD_FIELD]),
      lastUpdated: cellNumber(fields[FEISHU_LAST_UPDATED_FIELD]),
      listed: parseListedFlag(fields[FEISHU_LISTED_FIELD]),
      recordId: record.record_id || null
    })
  }
  return sortArchivedByTime(out)
}

/**
 * Read-only archive listing; failures degrade to an explicit status.
 * This is ALWAYS an unconditional Feishu read: TTL/SWR, in-flight dedupe and
 * invalidation live in `archive-cache.ts`, which is the only production caller.
 */
export async function loadListingArchive(): Promise<ListingArchiveResult> {
  const raw = readFeishuSettings()
  if (!raw.enabled || !isFeishuConfigured(raw)) {
    return {
      status: 'unconfigured',
      items: [],
      message: '请先在设置中启用并配置飞书多维表格'
    }
  }
  try {
    const records = await listRecords(normalizeFeishuSettings(raw))
    return { status: 'ok', items: parseArchiveRecords(records) }
  } catch (err) {
    logger.warn('listing.archive', 'failed to load Feishu archive', { error: errorMessage(err) })
    return { status: 'error', items: [], message: errorMessage(err) }
  }
}
