import type { CDDetails, QueryResult } from '../../shared/types'
import {
  DETAIL_KEYS,
  aggregateDetails,
  formatCDDetailText,
  type DetailKey,
  type DetailTextLabels
} from '../../shared/details'
import {
  PLATFORM_TABLE_IMAGE_FIELDS,
  type FeishuManualFields,
  type FeishuRecordSnapshot
} from '../../shared/feishu'
import { isOpenableExternalUrl } from '../../shared/url-safety'
import { base64FromDataUrl, type LocalImageDraft } from './localImage'

/** Same preference order the old read-only detail modal used. */
const PLATFORM_PRIORITY: Record<string, number> = {
  discogs: 0,
  hmv: 1,
  smartSearch: 2,
  yahoo: 3,
  ebay: 4,
  tower: 6
}

export interface ArchiveFormValues {
  name: string
  artist: string
  details: Record<DetailKey, string>
  /** 品相, edited with a history-aware input. */
  condition: string
  /** The single selected platform cover URL, or null for "no image"/local image. */
  imageUrl: string | null
  /** Locally uploaded image, kept in session memory only. */
  localImage: LocalImageDraft | null
  priceCNY: string
  priceUSD: string
  /** 数量 as typed; empty means "leave the stored Feishu value untouched". */
  quantity: string
  /** Always a single line; the Feishu column is only written when dirty. */
  stockLocation: string
  /** Whether the stock location should be written back to Feishu. */
  stockLocationDirty: boolean
}

export type ArchiveCopyLabels = Partial<DetailTextLabels>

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
    if (!isOpenableExternalUrl(value) || seen.has(value)) return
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

/**
 * Stock locations are single-line text now. Historical multi-line values are
 * flattened to a single line (whitespace collapsed) both when displayed and
 * when written, so the Feishu column never receives newline-separated values.
 */
export function normalizeStockLocation(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Build the dialog's initial values. A non-empty default stock location
 * (snapshotted when the search started) wins over Feishu's stored value and is
 * marked dirty so it is written on confirm; otherwise the stored value wins and
 * stays clean, meaning an untouched dialog never overwrites it.
 */
export function buildInitialForm(
  results: readonly QueryResult[],
  snapshot: FeishuRecordSnapshot | null,
  defaultStockLocation: string = ''
): ArchiveFormValues {
  const primary = pickPrimaryResult(results)
  const merged: CDDetails = { ...aggregateDetails(results).details }
  const stored = snapshot?.exists ? snapshot.fields : undefined
  const prices = suggestPrices(results)

  const details = {} as Record<DetailKey, string>
  for (const key of DETAIL_KEYS) {
    details[key] = firstNonEmpty(stored?.[key] ?? '', merged[key] ?? '')
  }

  const defaultLocation = defaultStockLocation.trim()
  // A legacy 数量 cell outside the dialog's positive-integer domain is treated
  // as empty, so confirming other edits still leaves the stored value untouched.
  const storedQuantity = numberToInput(stored?.quantity)
  return {
    name: firstNonEmpty(stored?.name ?? '', primary?.name ?? ''),
    artist: firstNonEmpty(stored?.artist ?? '', primary?.artist ?? ''),
    details,
    condition: firstNonEmpty(stored?.condition ?? '', ''),
    imageUrl: collectImageCandidates(results)[0] ?? null,
    localImage: null,
    priceCNY: firstNonEmpty(numberToInput(stored?.priceCNY), numberToInput(prices.priceCNY)),
    priceUSD: firstNonEmpty(numberToInput(stored?.priceUSD), numberToInput(prices.priceUSD)),
    quantity: isValidQuantityInput(storedQuantity) ? storedQuantity : '',
    stockLocation: defaultLocation.length > 0
      ? defaultLocation
      : normalizeStockLocation(stored?.stockLocation ?? ''),
    stockLocationDirty: defaultLocation.length > 0
  }
}

/** Empty is allowed (the column is then left untouched in Feishu). */
export function isValidPriceInput(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return true
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed >= 0
}

/** 数量 is a positive integer count; empty leaves the stored cell untouched. */
export function isValidQuantityInput(text: string): boolean {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed.length === 0) return true
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 1
}

export function validateArchiveForm(form: ArchiveFormValues): boolean {
  return isValidPriceInput(form.priceCNY) && isValidPriceInput(form.priceUSD) &&
    isValidQuantityInput(form.quantity)
}

function parsePrice(text: string): number | null {
  const trimmed = text.trim()
  return trimmed.length === 0 ? null : Number(trimmed)
}

function parseQuantity(text: string): number | null {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  return trimmed.length === 0 ? null : Number(trimmed)
}

/** Convert editable form state into the payload the main process understands. */
export function toManualFields(form: ArchiveFormValues): FeishuManualFields {
  const details = {} as CDDetails
  for (const key of DETAIL_KEYS) details[key] = form.details[key].trim() || null
  const condition = form.condition.trim()
  const quantity = parseQuantity(form.quantity)
  const localBase64 = form.localImage ? base64FromDataUrl(form.localImage.dataUrl) : null
  return {
    name: form.name,
    artist: form.artist,
    details,
    coverUrl: form.localImage ? null : form.imageUrl,
    ...(form.localImage && localBase64
      ? {
          localImage: {
            fileName: form.localImage.fileName,
            mimeType: form.localImage.mimeType,
            base64: localBase64
          }
        }
      : {}),
    ...(condition ? { condition } : {}),
    priceCNY: parsePrice(form.priceCNY),
    priceUSD: parsePrice(form.priceUSD),
    ...(quantity !== null ? { quantity } : {}),
    ...(form.stockLocationDirty
      ? { stockLocation: normalizeStockLocation(form.stockLocation) }
      : {})
  }
}

/**
 * Same detail format as the 上架页「复制详情」 and the Feishu `detail` column:
 * bare title (no label) / 品相 / 目录号…发行时间 / 编号 (value from 库存位置) as
 * optional groups, plus the unconditional fixed 现货说明
 * (`DETAIL_TEXT_STOCK_NOTE`) between the attribute group and 编号; surviving
 * groups are separated by exactly one blank line. Rows whose value is empty
 * are omitted rather than shown as a dash, and the 现货说明 ignores `labels`.
 */
export function formatArchiveCopyText(
  catalogNumber: string,
  form: ArchiveFormValues,
  labels: ArchiveCopyLabels = {}
): string {
  const details = {} as CDDetails
  for (const key of DETAIL_KEYS) details[key] = form.details[key].trim() || null
  return formatCDDetailText({
    catalogNumber,
    name: form.name,
    artist: form.artist,
    details,
    condition: form.condition,
    stockLocation: form.stockLocation,
    labels
  })
}
