import { aggregateDetails } from '../../shared/details'
import { FEISHU_LISTED_FIELD, FEISHU_PRIMARY_FIELD, FEISHU_RESULTS_FIELD, parseListedFlag } from '../../shared/feishu'
import { sortArchivedByCreatedAt, type ArchivedListing, type ListingArchiveResult } from '../../shared/listing'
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
 * Turn Feishu 汇总表 rows into listing-page items. resultsJson is the source of
 * truth for prices/covers/links; the human-readable columns only fill gaps left
 * by legacy rows written before that column existed.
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
      listed: parseListedFlag(fields[FEISHU_LISTED_FIELD]),
      recordId: record.record_id || null
    })
  }
  return sortArchivedByCreatedAt(out)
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
