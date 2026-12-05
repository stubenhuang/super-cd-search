import { aggregateDetails, emptyCDDetails } from '../../shared/details'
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
  LISTING_SUMMARY_FIELDS,
  parseListedFlag
} from '../../shared/feishu'
import {
  isValidFeishuFileToken,
  sortArchivedByTime,
  type ArchivedListing,
  type ArchivedListingSummary,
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
import { getArchiveFieldSet, intersectFields } from './field-set'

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
 * Parse one 汇总表 row. Columns written by 入库 (name / artist / the five
 * detail fields / prices / 品相 / 库存位置 / coverUrl attachment) are
 * authoritative for display; resultsJson is the scraper archive used for the
 * platform results and as a fallback for legacy rows written before those
 * columns existed. `includeResults:false` skips that expensive JSON entirely,
 * accepting a small display degradation on legacy rows (the drawer's detail
 * read fills it in).
 */
export function parseArchiveRecordCore(
  record: FeishuRecord,
  options: { includeResults: boolean }
): ArchivedListing | null {
  const fields = record.fields ?? {}
  const catalogNumber = cellText(fields[FEISHU_PRIMARY_FIELD])
  if (!catalogNumber) return null

  let results: QueryResult[] = []
  let primary: QueryResult | undefined
  if (options.includeResults) {
    const archiveText = cellText(fields[FEISHU_RESULTS_FIELD])
    if (archiveText) {
      try {
        results = parseArchivedResults(archiveText)
      } catch {
        results = []
      }
    }
    primary =
      results.find(result => result.status === 'found' && result.name) ||
      results.find(result => result.status === 'found') ||
      results[0]
  }

  const details: CDDetails = options.includeResults ? aggregateDetails(results).details : emptyCDDetails()
  for (const key of DETAIL_KEYS) {
    const columnValue = cellText(fields[key])
    if (columnValue) details[key] = columnValue
  }

  const statusText = cellText(fields['status'])
  const status: QueryStatus | null = QUERY_STATUSES.has(statusText)
    ? statusText as QueryStatus
    : (options.includeResults ? (primary?.status ?? null) : null)

  const coverCell = fields[FEISHU_IMAGE_FIELD]
  const coverText = cellText(coverCell)
  // A hand-made text column still stores the image URL directly.
  const legacyCoverUrl = /^https?:\/\//i.test(coverText) ? coverText : null
  const coverFileToken = coverAttachmentToken(coverCell)
  // The attachment is exactly what the latest 入库 uploaded. When it exists
  // it wins so every consumer uses the token instead of an older CDN image.
  const coverUrl = coverFileToken
    ? null
    : ((options.includeResults ? primary?.coverUrl : null) || legacyCoverUrl || null)

  return {
    catalogNumber,
    // Confirmed dialog values first; resultsJson only fills legacy rows.
    name: cellText(fields['name']) || (options.includeResults ? primary?.name || null : null),
    artist: cellText(fields['artist']) || (options.includeResults ? primary?.artist || null : null),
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
  }
}

function toSummary(item: ArchivedListing): ArchivedListingSummary {
  return {
    catalogNumber: item.catalogNumber,
    name: item.name,
    artist: item.artist,
    coverUrl: item.coverUrl,
    coverFileToken: item.coverFileToken,
    status: item.status,
    listed: item.listed,
    createdAt: item.createdAt,
    lastUpdated: item.lastUpdated,
    recordId: item.recordId
  }
}

export function parseSummaryRecord(record: FeishuRecord): ArchivedListingSummary | null {
  const item = parseArchiveRecordCore(record, { includeResults: false })
  return item ? toSummary(item) : null
}

export function parseDetailRecord(record: FeishuRecord): ArchivedListing | null {
  return parseArchiveRecordCore(record, { includeResults: true })
}

/** Compact cache/IPC rows; same case-insensitive dedupe and global time sort. */
export function parseSummaryRecords(records: readonly FeishuRecord[]): ArchivedListingSummary[] {
  const out: ArchivedListingSummary[] = []
  const seen = new Set<string>()
  for (const record of records) {
    const item = parseSummaryRecord(record)
    if (!item || seen.has(item.catalogNumber.toUpperCase())) continue
    seen.add(item.catalogNumber.toUpperCase())
    out.push(item)
  }
  return sortArchivedByTime(out)
}

/** Full rows, retained for the detail fallback path and existing callers. */
export function parseArchiveRecords(records: readonly FeishuRecord[]): ArchivedListing[] {
  const out: ArchivedListing[] = []
  const seen = new Set<string>()
  for (const record of records) {
    const item = parseDetailRecord(record)
    if (!item || seen.has(item.catalogNumber.toUpperCase())) continue
    seen.add(item.catalogNumber.toUpperCase())
    out.push(item)
  }
  return sortArchivedByTime(out)
}

/** One full scan of the compact summary columns; never installs half a snapshot. */
const SUMMARY_PAGE_SIZES = [500, 200, 100] as const

/**
 * Unconditional Feishu read of the compact 汇总表 summary. TTL/SWR,
 * in-flight dedupe and invalidation live in `archive-cache.ts` (the only
 * production caller). `field_names` is the intersection with real columns:
 * asking for a column that does not exist yet fails the whole request.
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
    const settings = normalizeFeishuSettings(raw)
    const fieldSet = await getArchiveFieldSet(settings)
    const fieldNames = intersectFields(LISTING_SUMMARY_FIELDS, fieldSet.names)
    let lastError: unknown = null
    for (const pageSize of SUMMARY_PAGE_SIZES) {
      try {
        const records = await listRecords(settings, {
          fieldNames, pageSize, automaticFields: true
        })
        return { status: 'ok', items: parseSummaryRecords(records), fieldSetKey: fieldSet.key }
      } catch (err) {
        // Big pages can hit response-size limits or timeouts: rescan wholesale.
        lastError = err
        logger.warn('listing.archive', 'summary scan failed, retrying with smaller pages', {
          pageSize,
          error: errorMessage(err)
        })
      }
    }
    throw lastError ?? new Error('飞书归档读取失败')
  } catch (err) {
    logger.warn('listing.archive', 'failed to load Feishu archive', { error: errorMessage(err) })
    return { status: 'error', items: [], message: errorMessage(err) }
  }
}
