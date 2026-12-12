import type { CDDetails, FeishuSettings, Platform, QueryResult } from './types'

/**
 * Defaults for the Feishu Bitable sink. Archiving is manual now: nothing is
 * written until the user confirms the 入库 dialog, and an incomplete config
 * never makes a request.
 */
export const DEFAULT_FEISHU_SETTINGS: FeishuSettings = {
  enabled: false,
  appId: '',
  appSecret: '',
  appToken: '',
  tableId: ''
}

/**
 * Bitable primary (index) field and our business key. Feishu fixes the primary
 * field as the table's first column and the API cannot promote an existing
 * field into it, so the user must name that first column 编号. We never create
 * 编号 ourselves — creating it would produce an ordinary, non-primary column.
 */
export const FEISHU_PRIMARY_FIELD = '编号'

/**
 * Columns written for each catalog number. `coverUrl` holds an image
 * attachment; the price and 数量 columns are numbers; `resultsJson` is the
 * machine-readable archive of QueryResult[] used by the listing page and by
 * later searches. Everything else stays multi-line text.
 */
export const FEISHU_FIELDS = [
  '编号',
  'name',
  'artist',
  'coverUrl',
  'status',
  'error',
  'label',
  'format',
  'country',
  'released',
  'genre',
  '品相',
  'detail',
  'priceAll',
  'resultsJson',
  'priceCNY',
  'priceUSD',
  '库存位置',
  '数量',
  '最后更新时间'
] as const

/**
 * App-maintained timestamp column (ms epoch, numeric). Only the 入库 sync
 * writes it; toggling 已上架 deliberately does not, so the 上架 list keeps
 * reflecting "last product-data update" rather than a checkbox change.
 * Legacy rows have no value and fall back to Feishu's record creation time.
 */
export const FEISHU_LAST_UPDATED_FIELD = '最后更新时间'

/**
 * Aggregate-table checkbox column toggled by the 上架页「已上架」button. It is
 * deliberately NOT part of FEISHU_FIELDS (the search-result columns shown in
 * the desktop summary row); ensureFields creates it on demand with type 7.
 */
export const FEISHU_LISTED_FIELD = '已上架'

/** Aggregate-table column holding the full archived QueryResult[] as JSON. */
export const FEISHU_RESULTS_FIELD = 'resultsJson'

/** Columns edited by the 入库 dialog and written from user input. */
export const FEISHU_PRICE_CNY_FIELD = 'priceCNY'
export const FEISHU_PRICE_USD_FIELD = 'priceUSD'
export const FEISHU_STOCK_LOCATION_FIELD = '库存位置'
/** Product condition, edited in the 入库 dialog and auto-created on first write. */
export const FEISHU_CONDITION_FIELD = '品相'
/**
 * Item count, edited in the 入库 dialog and auto-created on first write as a
 * number column (type 2). An absent value leaves the stored cell untouched.
 */
export const FEISHU_QUANTITY_FIELD = '数量'

/**
 * Renderer -> main payload for a locally chosen image. The base64 bytes live
 * only in the IPC payload and are moved into a bounded in-memory cache by the
 * main process; the app never writes a disk copy.
 */
export interface FeishuLocalImage {
  fileName: string
  mimeType: string
  base64: string
}

/** Reference stored in the sync payload after the bytes were detached. */
export interface FeishuLocalImageRef {
  ref: string
  fileName: string
  mimeType: string
}

export type FeishuFieldName = (typeof FEISHU_FIELDS)[number]

/** Columns ensureFields creates on first archive; excludes the primary field. */
export const FEISHU_AUTO_FIELDS: readonly string[] = FEISHU_FIELDS.filter(
  name => name !== FEISHU_PRIMARY_FIELD
)

/** Feishu Bitable field type 1 = multi-line text. */
export const FEISHU_FIELD_TYPE_TEXT = 1
/** Feishu Bitable field type 2 = number. */
export const FEISHU_FIELD_TYPE_NUMBER = 2
/** Feishu Bitable field type 17 = attachment (images render as thumbnails). */
export const FEISHU_FIELD_TYPE_ATTACHMENT = 17
/** Feishu Bitable field type 7 = checkbox (true/false). */
export const FEISHU_FIELD_TYPE_CHECKBOX = 7

/** Aggregate-table column holding the cover image. */
export const FEISHU_IMAGE_FIELD = 'coverUrl'

/**
 * Fields fetched for the compact 汇总表 summary cache. Deliberately excludes
 * `resultsJson` (up to 95k chars per row) and every detail-only column.
 */
export const LISTING_SUMMARY_FIELDS: readonly string[] = [
  FEISHU_PRIMARY_FIELD, 'name', 'artist', FEISHU_IMAGE_FIELD, 'status',
  FEISHU_LISTED_FIELD, FEISHU_LAST_UPDATED_FIELD
]

/** Fields fetched when one row's full detail is opened in the 上架 drawer. */
export const LISTING_DETAIL_FIELDS: readonly string[] = [
  ...LISTING_SUMMARY_FIELDS,
  'label', 'format', 'country', 'released', 'genre',
  FEISHU_CONDITION_FIELD, FEISHU_STOCK_LOCATION_FIELD, FEISHU_QUANTITY_FIELD,
  FEISHU_PRICE_CNY_FIELD, FEISHU_PRICE_USD_FIELD, FEISHU_RESULTS_FIELD
]

/** Stable fingerprint of a field-name set; never log or broadcast this string. */
export function fieldSetKey(names: readonly string[]): string {
  return [...names].sort().join('\u001f')
}

/** Types for aggregate columns we may need to create (text columns default to 1). */
export function aggregateFieldTypes(): Record<string, number> {
  return {
    [FEISHU_IMAGE_FIELD]: FEISHU_FIELD_TYPE_ATTACHMENT,
    [FEISHU_PRICE_CNY_FIELD]: FEISHU_FIELD_TYPE_NUMBER,
    [FEISHU_PRICE_USD_FIELD]: FEISHU_FIELD_TYPE_NUMBER,
    [FEISHU_QUANTITY_FIELD]: FEISHU_FIELD_TYPE_NUMBER,
    [FEISHU_LAST_UPDATED_FIELD]: FEISHU_FIELD_TYPE_NUMBER
  }
}

/** A Bitable cell value: text, a number, a checkbox boolean, or an attachment's file-token list. */
export type FeishuFieldValue = string | number | boolean | Array<{ file_token: string }>

/**
 * Parse one Bitable number/text cell. A legacy text column or a
 * `text_field_as_array` response holds segments that together form ONE string
 * (see parsePrimaryFieldText), so they are joined before numeric parsing. Both
 * the 入库 dialog and the 上架 drawer use this helper, so they always agree.
 */
export function parseNumericCell(raw: unknown): number | null {
  let text: string
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null
  }
  if (typeof raw === 'string') text = raw.trim()
  else if (Array.isArray(raw)) {
    text = raw.map(segment => {
      if (typeof segment === 'string' || typeof segment === 'number') return String(segment)
      if (segment && typeof segment === 'object') {
        const value = (segment as Record<string, unknown>).text
        return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
      }
      return ''
    }).join('').trim()
  } else return null
  if (!text) return null
  const joined = Number(text)
  // A negative price, count or ms epoch is never an app-written value.
  if (Number.isFinite(joined) && joined >= 0) return joined
  // Rich-text cells sometimes mix ONE number with unit/label segments. Only
  // accept a fallback when no other segment looks numeric, so a date-like cell
  // cannot invent a plausible-but-wrong count, price or ms epoch.
  if (Array.isArray(raw)) {
    const numeric = raw.filter(segment => {
      const value = segment && typeof segment === 'object'
        ? (segment as Record<string, unknown>).text
        : segment
      if (typeof value !== 'number' && typeof value !== 'string') return false
      const candidate = typeof value === 'string' ? value.trim() : String(value)
      return candidate.length > 0 && Number.isFinite(Number(candidate))
    })
    if (numeric.length === 1) {
      const value = numeric[0] && typeof numeric[0] === 'object'
        ? (numeric[0] as Record<string, unknown>).text
        : numeric[0]
      const parsed = Number(typeof value === 'string' ? String(value).trim() : value)
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
  }
  return null
}

/**
 * Checkbox cells arrive as booleans, but a manually created text column or a
 * `text_field_as_array` response can hold strings instead. Missing/empty means
 * "not listed" so legacy rows stay visible under 仅显示未上架.
 */
export function parseListedFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    return ['true', '1', 'yes', 'y', '已上架', '是'].includes(value.trim().toLowerCase())
  }
  if (Array.isArray(value)) {
    return value.some(segment => {
      if (typeof segment === 'string') return parseListedFlag(segment)
      if (segment && typeof segment === 'object') {
        return parseListedFlag((segment as Record<string, unknown>).text)
      }
      return false
    })
  }
  return false
}

export type FeishuRecordFields = Record<string, FeishuFieldValue>

/**
 * Raw-item key contract of one platform's detail rows. The main process builds
 * smart-search rows from `.smartSearch` (src/main/llm/search-result.ts); the
 * archive form picks images via PLATFORM_TABLE_IMAGE_FIELDS / platformTableImageColumn.
 * It is NOT the list of columns shown by the renderer's detail table, which
 * has its own four-column projection in src/renderer/src/platformDetail.ts.
 * Per-platform Feishu tables are no longer written.
 */
export const PLATFORM_TABLE_FIELDS: Record<Platform, readonly string[]> = {
  discogs: ['id', 'title', 'catno', 'year', 'format', 'cover_image', 'uri', 'communityHave', 'communityWant'],
  ebay: ['title', 'imageUrl', 'itemWebUrl', 'priceValue', 'priceCurrency'],
  /** One row per fetched web site; `site`/`confidence` identify the source. */
  smartSearch: ['site', 'confidence', 'name', 'artist', 'coverUrl', 'link', 'price', 'priceText', 'priceCurrency', 'releaseDate', 'format', 'released', 'label', 'country', 'storeName'],
  xianyu: ['title', 'priceCNY', 'url', 'coverUrl'],
  /** One row per 拍立淘 listing; `stage`/`editionScore` explain the local-session match. */
  taobao: ['title', 'itemId', 'priceCNY', 'priceUSD', 'url', 'coverUrl', 'shopName', 'paidCount', 'stage', 'source', 'editionScore', 'anchorCNY', 'priceMedianCNY', 'priceAvgCNY']
}

/** The per-platform raw column holding the listing image (used by the UI and as an image candidate). */
export const PLATFORM_TABLE_IMAGE_FIELDS: Record<Platform, string> = {
  discogs: 'cover_image',
  ebay: 'imageUrl',
  smartSearch: 'coverUrl',
  xianyu: 'coverUrl',
  taobao: 'coverUrl'
}

export function platformTableImageColumn(platform: Platform): string {
  return PLATFORM_TABLE_IMAGE_FIELDS[platform]
}

/**
 * Values the user confirmed in the 入库 dialog. These override the derived
 * search data; empty strings are omitted on write so they never erase a value
 * the user maintains by hand in Feishu.
 */
export interface FeishuManualFields {
  name: string
  artist: string
  details: CDDetails
  /** The single selected platform cover URL, or null for "no image"/local image. */
  coverUrl: string | null
  /** A locally uploaded image (mutually exclusive with coverUrl). */
  localImage?: FeishuLocalImage | FeishuLocalImageRef | null
  /** 品相; empty/undefined leaves an existing Feishu value untouched. */
  condition?: string
  /** 数量; undefined/null leaves an existing Feishu value untouched. */
  quantity?: number | null
  priceCNY: number | null
  priceUSD: number | null
  /** Single-line stock location; undefined leaves an existing value untouched. */
  stockLocation?: string
}

/** One catalog number's worth of search data, sent from the renderer. */
export interface FeishuSyncRow {
  catalogNumber: string
  results: QueryResult[]
  /** Present only for a manual 入库; overrides derived columns. */
  manual?: FeishuManualFields
}

export interface FeishuSyncPayload {
  rows: FeishuSyncRow[]
}

export interface FeishuSyncResult {
  status: 'skipped' | 'ok' | 'error'
  created: number
  updated: number
  failed: number
  message?: string
}

export interface FeishuTestResult {
  ok: boolean
  message: string
}

/** Editable values already stored in Feishu for one catalog number. */
export interface FeishuRecordSnapshotFields {
  name?: string
  artist?: string
  label?: string
  format?: string
  country?: string
  released?: string
  genre?: string
  priceCNY?: number | null
  priceUSD?: number | null
  quantity?: number | null
  stockLocation?: string
  condition?: string
}

/** Result of the read-single-row IPC; a failed read degrades to exists=false. */
export interface FeishuRecordSnapshot {
  exists: boolean
  fields?: FeishuRecordSnapshotFields
}

export function emptySyncResult(status: FeishuSyncResult['status'], message?: string): FeishuSyncResult {
  return { status, created: 0, updated: 0, failed: 0, ...(message ? { message } : {}) }
}

/** Channel used to push background 入库 progress from main to renderer. */
export const FEISHU_SYNC_PROGRESS_CHANNEL = 'feishu:progress'

export type FeishuSyncPhase =
  | 'queued'
  | 'validating'
  | 'fields'
  | 'lookup'
  | 'cover'
  | 'writing'
  | 'done'
  | 'error'

export type FeishuSyncTaskStatus = 'running' | 'ok' | 'error' | 'skipped'

export interface FeishuSyncProgress {
  taskId: string
  catalogNumber: string | null
  phase: FeishuSyncPhase
  /** 0-100, monotonic within one task. */
  percent: number
  status: FeishuSyncTaskStatus
  /**
   * Epoch ms when the task was queued. Stamped by the main process on every
   * frame so all windows agree on the start time; optional for callers that
   * build a frame locally (e.g. a degraded IPC result).
   */
  startedAt?: number
  message?: string
  result?: FeishuSyncResult
}

/** Immediate acknowledgement of feishu:sync / feishu:retry; the result arrives later. */
export interface FeishuSyncAck {
  taskId: string
}
