import type { CDDetails, QueryResult, RawItemValue } from '../../shared/types'
import {
  DETAIL_KEYS,
  aggregateDetails,
  fillMissingDetails,
  formatCDDetailText,
  isValidDetailValue
} from '../../shared/details'
import {
  FEISHU_PRIMARY_FIELD,
  FEISHU_RESULTS_FIELD,
  FEISHU_PRICE_CNY_FIELD,
  FEISHU_PRICE_USD_FIELD,
  FEISHU_STOCK_LOCATION_FIELD,
  FEISHU_CONDITION_FIELD,
  FEISHU_LAST_UPDATED_FIELD,
  type FeishuRecordFields,
  type FeishuRecordSnapshot,
  type FeishuRecordSnapshotFields,
  type FeishuSyncRow
} from '../../shared/feishu'
import { mergeResults, serializeResults } from './archived'
import { parsePrimaryFieldText, type StoredListingFields } from './client'

/** Best available result for the aggregate row, preferring one with an album name. */
function pickPrimaryResult(results: readonly QueryResult[]): QueryResult | undefined {
  return results.find(result => result.status === 'found' && result.name) ||
    results.find(result => result.status === 'found') ||
    results[0]
}

/**
 * All platform prices for one catalog number, as a JSON string keyed by
 * platform. Prices are already USD-normalized numbers; unavailable ones are
 * null so the key set stays stable for every platform in the batch.
 */
export function buildPriceAll(results: readonly QueryResult[]): string {
  const prices: Record<string, { priceMin: number | null; priceMax: number | null }> = {}
  for (const result of results) {
    prices[result.platform] = {
      priceMin: finiteOrNull(result.priceMin),
      priceMax: finiteOrNull(result.priceMax)
    }
  }
  return JSON.stringify(prices)
}

function finiteOrNull(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Empty values are omitted entirely rather than written as ''. Feishu treats
 * an explicitly empty field as "clear the old value", which would wipe values
 * the user maintains by hand. Scalars are stringified so numbers/booleans can
 * reuse the same helper.
 */
export function putField(fields: FeishuRecordFields, name: string, value: RawItemValue | undefined): void {
  if (typeof value === 'string') {
    if (value.trim().length > 0) fields[name] = value
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    fields[name] = String(value)
  } else if (typeof value === 'boolean') {
    fields[name] = String(value)
  }
}

/** Write a finite number into a Bitable number column; omit empty/invalid values. */
export function putNumberField(fields: FeishuRecordFields, name: string, value: number | null | undefined): void {
  if (typeof value === 'number' && Number.isFinite(value)) fields[name] = value
}

/**
 * Flatten one existing Bitable row into the editable values of the 入库 dialog.
 * Text cells arrive as segment arrays, number cells as numbers; anything else
 * is ignored. The cover is deliberately not read back: an attachment cell only
 * holds a file_token, not a usable URL.
 */
export function toRecordSnapshot(raw: Record<string, unknown> | undefined): FeishuRecordSnapshot {
  if (!raw) return { exists: false }
  const text = (key: string): string => parsePrimaryFieldText(raw[key])
  const number = (key: string): number | null => {
    const value = raw[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value.trim())
      if (Number.isFinite(parsed)) return parsed
    }
    return null
  }
  const fields: FeishuRecordSnapshotFields = {
    name: text('name'),
    artist: text('artist'),
    label: text('label'),
    format: text('format'),
    country: text('country'),
    released: text('released'),
    genre: text('genre'),
    priceCNY: number(FEISHU_PRICE_CNY_FIELD),
    priceUSD: number(FEISHU_PRICE_USD_FIELD),
    stockLocation: text(FEISHU_STOCK_LOCATION_FIELD),
    condition: text(FEISHU_CONDITION_FIELD)
  }
  return { exists: true, fields }
}

/**
 * Turn one catalog number's search data into the Bitable columns. `archived`
 * is the previously stored resultsJson values for this catalog; they are merged
 * by platform so a narrower search never erases channels already found.
 * `row.manual` (present only for a confirmed 入库) overrides every editable
 * column with what the user saw in the dialog. `stored` carries the Feishu
 * 品相 / 库存位置 values for fields the dialog deliberately left untouched,
 * so rebuilding the shared `detail` text never erases them.
 */
export function buildFeishuFields(
  row: FeishuSyncRow,
  archived: readonly QueryResult[] = [],
  stored?: StoredListingFields | null
): FeishuRecordFields {
  const fields: FeishuRecordFields = {}
  // One source of truth for the whole row. resultsJson is the lossless, merged
  // archive, so every human-readable column is derived from the same merged set.
  // Otherwise a later, narrower search would leave resultsJson as a superset
  // while name/status/priceAll/details describe only the latest batch.
  const effective = mergeResults(row.results, archived)
  const primary = pickPrimaryResult(effective)
  const manual = row.manual
  // The dialog only sends changed values; an empty/absent one falls back to the
  // value already stored in Feishu so rebuilding detail never drops it.
  const detailCondition = [manual?.condition, stored?.condition].find(isValidDetailValue) ?? null
  const detailStockLocation = [manual?.stockLocation, stored?.stockLocation]
    .find(isValidDetailValue) ?? null

  putField(fields, FEISHU_PRIMARY_FIELD, row.catalogNumber)
  if (primary) {
    putField(fields, 'name', manual ? manual.name : primary.name)
    putField(fields, 'artist', manual ? manual.artist : primary.artist)
    putField(fields, 'status', primary.status)
    putField(fields, 'error', primary.error)
  }
  putField(fields, 'coverUrl', manual ? manual.coverUrl ?? undefined : primary?.coverUrl ?? undefined)

  // Same merge as the dialog: scraped details first, LLM details only fill the
  // fields that are still empty. A confirmed edit replaces the whole set.
  const merged: CDDetails = { ...aggregateDetails(effective).details }
  fillMissingDetails(merged, row.enrichedDetails)
  if (manual?.details) {
    for (const key of DETAIL_KEYS) merged[key] = manual.details[key]
  }
  for (const key of DETAIL_KEYS) {
    putField(fields, key, merged[key])
  }
  putField(
    fields,
    'detail',
    formatCDDetailText({
      catalogNumber: row.catalogNumber,
      name: manual ? manual.name : primary?.name,
      artist: manual ? manual.artist : primary?.artist,
      details: merged,
      condition: detailCondition,
      stockLocation: detailStockLocation,
      requireContent: true
    }) ?? undefined
  )

  fields.priceAll = buildPriceAll(effective)
  // Omitting the key (serializeResults returned null) leaves the existing cell
  // untouched on update rather than overwriting it with a truncated value.
  putField(fields, FEISHU_RESULTS_FIELD, serializeResults(effective) ?? undefined)

  if (manual) {
    putNumberField(fields, FEISHU_PRICE_CNY_FIELD, manual.priceCNY)
    putNumberField(fields, FEISHU_PRICE_USD_FIELD, manual.priceUSD)
    // Optional: the dialog only sends these when the user (or a default
    // location) actually changed them, so untouched Feishu values survive.
    putField(fields, FEISHU_STOCK_LOCATION_FIELD, manual.stockLocation)
    putField(fields, FEISHU_CONDITION_FIELD, manual.condition)
  }

  // 最后更新时间 = "商品数据最后一次更新" (ms epoch, numeric column). This
  // builder is the only path that writes a whole 入库 row (syncToFeishu), so
  // stamping it here — and only here — keeps the timestamp scoped to product
  // data changes. Toggling 已上架 builds its own single-column payload
  // (see listed.ts) and must never refresh it. Date.now() is always finite, so
  // the existing "omit empty values / keep stored values" rule stays intact:
  // every 入库 overwrites this cell on purpose, and nothing else is touched.
  putNumberField(fields, FEISHU_LAST_UPDATED_FIELD, Date.now())
  return fields
}
