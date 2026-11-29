import type { CDDetails, QueryResult } from '../../shared/types'
import {
  DETAIL_KEYS,
  aggregateDetails,
  fillMissingDetails,
  formatCDDetailText,
  type DetailKey,
  type DetailTextLabels
} from '../../shared/details'
import {
  PLATFORM_TABLE_IMAGE_FIELDS,
  type FeishuManualFields,
  type FeishuRecordSnapshot
} from '../../shared/feishu'
import { isSafeLink } from './platformDetail'

/** Same preference order the old read-only detail modal used. */
const PLATFORM_PRIORITY: Record<string, number> = {
  discogs: 0,
  hmv: 1,
  kojima: 2,
  yahoo: 3,
  ebay: 4,
  cdjapan: 5,
  tower: 6
}

export interface ArchiveFormValues {
  name: string
  artist: string
  details: Record<DetailKey, string>
  /** The single selected cover URL, or null for "no image". */
  imageUrl: string | null
  priceCNY: string
  priceUSD: string
  stockLocation: string
}

function firstNonEmpty(...values: string[]): string {
  return values.find(value => value.trim().length > 0)?.trim() ?? ''
}

function positiveNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function numberToInput(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

/** Main result shown by default: richest details first, then any named found result. */
export function pickPrimaryResult(results: readonly QueryResult[]): QueryResult | undefined {
  const sorted = [...results].sort((a, b) =>
    (PLATFORM_PRIORITY[a.platform] ?? 99) - (PLATFORM_PRIORITY[b.platform] ?? 99)
  )
  const bestPlatform = aggregateDetails(sorted).best?.platform
  const best = sorted.find(result => result.platform === bestPlatform)
  return (best?.status === 'found' && best.name ? best : undefined) ||
    sorted.find(result => result.status === 'found' && result.name) ||
    sorted.find(result => result.status === 'found') ||
    sorted[0]
}

/**
 * All selectable image URLs: the primary cover first, then every platform's
 * cover and the image column of its raw items. Duplicates and unsafe URLs are
 * dropped, so the radio list stays small even for a 1000-row scrape.
 */
export function collectImageCandidates(results: readonly QueryResult[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (value: unknown): void => {
    if (!isSafeLink(value) || seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  add(pickPrimaryResult(results)?.coverUrl)
  for (const result of results) {
    add(result.coverUrl)
    const column = PLATFORM_TABLE_IMAGE_FIELDS[result.platform]
    if (!column) continue
    for (const item of result.rawItems ?? []) add(item?.[column])
  }
  return out
}

/**
 * Pre-fill prices from the search: domestic platforms contribute their raw CNY
 * prices, every other platform contributes its USD-normalized minimum. When a
 * source has no usable price the field is left empty for the user to fill.
 */
export function suggestPrices(results: readonly QueryResult[]): { priceCNY: number | null; priceUSD: number | null } {
  const domestic: number[] = []
  const international: number[] = []
  for (const result of results) {
    if (result.platform === 'taobao' || result.platform === 'xianyu') {
      for (const item of result.rawItems ?? []) {
        const value = positiveNumber(item?.priceCNY)
        if (value !== null) domestic.push(value)
      }
    } else {
      const value = positiveNumber(result.priceMin) ?? positiveNumber(result.priceMax)
      if (value !== null) international.push(value)
    }
  }
  return {
    priceCNY: domestic.length > 0 ? Math.min(...domestic) : null,
    priceUSD: international.length > 0 ? Math.min(...international) : null
  }
}

/** One location per line; drop blank lines and surrounding whitespace. */
export function normalizeStockLocation(text: string): string {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0).join('\n')
}

/**
 * Build the dialog's initial values. Values already in Feishu win (a human may
 * maintain stock locations there); anything missing comes from the search.
 * A failed/absent read simply behaves like an empty snapshot.
 */
export function buildInitialForm(
  results: readonly QueryResult[],
  enrichedDetails: CDDetails | null | undefined,
  snapshot: FeishuRecordSnapshot | null
): ArchiveFormValues {
  const primary = pickPrimaryResult(results)
  const merged: CDDetails = { ...aggregateDetails(results).details }
  fillMissingDetails(merged, enrichedDetails)
  const stored = snapshot?.exists ? snapshot.fields : undefined
  const prices = suggestPrices(results)

  const details = {} as Record<DetailKey, string>
  for (const key of DETAIL_KEYS) {
    details[key] = firstNonEmpty(stored?.[key] ?? '', merged[key] ?? '')
  }

  return {
    name: firstNonEmpty(stored?.name ?? '', primary?.name ?? ''),
    artist: firstNonEmpty(stored?.artist ?? '', primary?.artist ?? ''),
    details,
    imageUrl: collectImageCandidates(results)[0] ?? null,
    priceCNY: firstNonEmpty(numberToInput(stored?.priceCNY), numberToInput(prices.priceCNY)),
    priceUSD: firstNonEmpty(numberToInput(stored?.priceUSD), numberToInput(prices.priceUSD)),
    stockLocation: stored?.stockLocation ?? ''
  }
}

/** Empty is allowed (the column is then left untouched in Feishu). */
export function isValidPriceInput(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return true
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed >= 0
}

export function validateArchiveForm(form: ArchiveFormValues): boolean {
  return isValidPriceInput(form.priceCNY) && isValidPriceInput(form.priceUSD)
}

function parsePrice(text: string): number | null {
  const trimmed = text.trim()
  return trimmed.length === 0 ? null : Number(trimmed)
}

/** Convert editable form state into the payload the main process understands. */
export function toManualFields(form: ArchiveFormValues): FeishuManualFields {
  const details = {} as CDDetails
  for (const key of DETAIL_KEYS) details[key] = form.details[key].trim() || null
  return {
    name: form.name,
    artist: form.artist,
    details,
    coverUrl: form.imageUrl,
    priceCNY: parsePrice(form.priceCNY),
    priceUSD: parsePrice(form.priceUSD),
    stockLocation: normalizeStockLocation(form.stockLocation)
  }
}

/** Copy action: catalogue / album / artist / five detail fields, as before. */
export function formatArchiveCopyText(
  catalogNumber: string,
  form: ArchiveFormValues,
  labels: Partial<DetailTextLabels>
): string {
  const details = {} as CDDetails
  for (const key of DETAIL_KEYS) details[key] = form.details[key].trim() || null
  return formatCDDetailText({
    catalogNumber,
    name: form.name,
    artist: form.artist,
    details,
    labels
  })
}
