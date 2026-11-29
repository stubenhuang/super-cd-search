import { aggregateDetails } from '../../shared/details'
import {
  FEISHU_LAST_UPDATED_FIELD,
  FEISHU_LISTED_FIELD,
  FEISHU_PRIMARY_FIELD,
  FEISHU_PRICE_CNY_FIELD,
  FEISHU_PRICE_USD_FIELD,
  FEISHU_RESULTS_FIELD,
  parseListedFlag
} from '../../shared/feishu'
import { sortArchivedByTime, type ArchivedListing, type ListingArchiveResult } from '../../shared/listing'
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
 * Turn Feishu 汇总表 rows into listing-page items. resultsJson is the source of
 * truth for prices/covers/links; the human-readable columns only fill gaps left
 * by legacy rows written before that column existed. Manual prices and the
 * app-stamped 最后更新时间 come from their own columns; missing/invalid cells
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

    const details: CDDetails = aggregateDetails(results).details
    for (const key of DETAIL_KEYS) {
      if (!details[key]) {
        const text = cellText(fields[key])
        if (text) details[key] = text
      }
    }

    const statusText = cellText(fields['status'])
    const status: QueryStatus | null = QUERY_STATUSES.has(statusText)
      ? statusText as QueryStatus
      : (primary?.status ?? null)

    out.push({
      catalogNumber,
      name: primary?.name || cellText(fields['name']) || null,
      artist: primary?.artist || cellText(fields['artist']) || null,
      // The coverUrl column may be a Feishu attachment token, never a URL.
      coverUrl: primary?.coverUrl || null,
      status,
      details,
      results,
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

/** Read-only archive listing; failures degrade to an explicit status. */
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
