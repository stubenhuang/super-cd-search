import type { FeishuSettings } from '../../shared/types'
import {
  DEFAULT_FEISHU_SETTINGS,
  FEISHU_AUTO_FIELDS,
  FEISHU_CONDITION_FIELD,
  FEISHU_FIELD_TYPE_TEXT,
  FEISHU_PRIMARY_FIELD,
  FEISHU_RESULTS_FIELD,
  FEISHU_STOCK_LOCATION_FIELD,
  type FeishuRecordFields,
  type FeishuTestResult
} from '../../shared/feishu'
import { errorMessage } from '../../shared/utils'
import { isValidFeishuFileToken } from '../../shared/listing'
import { createAbortError, throwIfAborted } from '../browser/abort'
import { logger } from '../logger'
import { getSetting } from '../settings'

const FEISHU_API_BASE = 'https://open.feishu.cn/open-apis'
const REQUEST_TIMEOUT_MS = 30_000
/** Archival read-back happens before a search starts, so keep it short. */
const ARCHIVED_LOOKUP_TIMEOUT_MS = 10_000
/** Refresh a cached token this long before its advertised expiry. */
const TOKEN_REFRESH_MARGIN_MS = 300_000
const INVALID_TOKEN_CODES = new Set([99991661, 99991663])

export type FeishuErrorCode = 'auth' | 'http' | 'api' | 'invalid_response' | 'timeout'

export class FeishuClientError extends Error {
  readonly code: FeishuErrorCode
  readonly status?: number
  readonly apiCode?: number

  constructor(message: string, code: FeishuErrorCode, options?: { status?: number; apiCode?: number }) {
    super(message)
    this.name = 'FeishuClientError'
    this.code = code
    this.status = options?.status
    this.apiCode = options?.apiCode
  }
}

interface TokenCache {
  token: string
  expiresAt: number
  appId: string
  appSecret: string
}

let tokenCache: TokenCache | null = null

/** Test hook: drop the cached tenant token between cases. */
export function resetFeishuClientState(): void {
  tokenCache = null
}

/** Read the stored config, filling in defaults for keys never saved. */
export function readFeishuSettings(): FeishuSettings {
  return { ...DEFAULT_FEISHU_SETTINGS, ...(getSetting('feishu') as FeishuSettings | undefined) }
}

export function isFeishuConfigured(settings: FeishuSettings): boolean {
  return [settings.appId, settings.appSecret, settings.appToken, settings.tableId]
    .every(value => typeof value === 'string' && value.trim().length > 0)
}

/** Trim the credentials so stray whitespace never produces a bad request. */
export function normalizeFeishuSettings(settings: FeishuSettings): FeishuSettings {
  return {
    enabled: settings.enabled,
    appId: settings.appId.trim(),
    appSecret: settings.appSecret.trim(),
    appToken: settings.appToken.trim(),
    tableId: settings.tableId.trim()
  }
}

interface TokenResponse {
  code?: number
  msg?: string
  tenant_access_token?: string
  expire?: number
}

interface ApiEnvelope {
  code?: number
  msg?: string
}

interface FieldsResponse extends ApiEnvelope {
  data?: {
    items?: Array<{ field_name?: string; is_primary?: boolean; type?: number; field_id?: string }>
    has_more?: boolean
    page_token?: string
  }
}

interface RecordsResponse extends ApiEnvelope {
  data?: {
    items?: Array<{
      record_id?: string
      fields?: Record<string, unknown>
      /** Automatic fields returned only when `automatic_fields=true`. */
      created_time?: number | string
      last_modified_time?: number | string
    }>
    has_more?: boolean
    page_token?: string
  }
}

interface BatchResponse extends ApiEnvelope {
  data?: { records?: unknown[] }
}

interface MediaUploadResponse extends ApiEnvelope {
  data?: { file_token?: string }
}

/** One record as returned by GET /records, with its raw (unflattened) field values. */
export interface FeishuRecord {
  record_id: string
  fields: Record<string, unknown>
  /** Record creation time in ms epoch; absent on older/mocked responses. */
  createdTime?: number | null
}

/** Automatic fields may be numbers or numeric strings, depending on API version. */
function automaticTime(value: unknown): number | null {
  const parsed = typeof value === 'number'
    ? value
    : (typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : null)
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

interface FetchOptions {
  method: 'GET' | 'POST'
  body?: Record<string, unknown>
  /** Factory so a 401 retry rebuilds a fresh FormData + Blob. */
  form?: () => FormData
  token?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Return raw bytes instead of parsing the response as JSON (media download). */
  binary?: boolean
}

interface MediaDownloadResult {
  bytes: Buffer
  mimeType: string
}

/**
 * One call to the Feishu open API. The tenant access token travels only in the
 * Authorization header — never in the URL — so it cannot leak into logs. A
 * private controller combines the per-request deadline with the caller's
 * signal, following the Apify client's pattern.
 */
async function rawFetch<T>(path: string, options: FetchOptions): Promise<T> {
  const { method, body, form, token, signal, timeoutMs = REQUEST_TIMEOUT_MS } = options
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  const onExternalAbort = () => controller.abort()
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    throwIfAborted(signal)
    const headers: Record<string, string> = {}
    if (token) headers['Authorization'] = `Bearer ${token}`
    // Multipart uploads must NOT set Content-Type: undici appends the boundary.
    // A factory (not an instance) keeps the body reusable across 401 retries.
    let payload: string | FormData | undefined
    if (form) {
      payload = form()
    } else if (body) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const response = await fetch(`${FEISHU_API_BASE}${path}`, {
      method,
      headers,
      body: payload,
      signal: controller.signal
    })

    logger.debug('feishu', 'request response', { path, method, status: response.status, durationMs: Date.now() - startedAt })

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      if (response.status === 401 || response.status === 403) {
        throw new FeishuClientError('飞书访问令牌无效或应用权限不足', 'auth', { status: response.status })
      }
      if (response.status === 429) {
        throw new FeishuClientError('飞书请求过于频繁，请稍后重试', 'http', { status: 429 })
      }
      throw new FeishuClientError(`飞书 API ${response.status}: ${errorText.slice(0, 200)}`, 'http', { status: response.status })
    }

    if (options.binary) {
      const bytes = Buffer.from(await response.arrayBuffer())
      const mimeType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? ''
      return { bytes, mimeType } as T
    }

    try {
      return await response.json() as T
    } catch {
      throw new FeishuClientError('飞书返回了无效的 JSON 响应', 'invalid_response')
    }
  } catch (err) {
    if (signal?.aborted) throw createAbortError()
    if (err instanceof Error && err.name === 'AbortError') {
      throw new FeishuClientError('飞书请求超时，请稍后重试', 'timeout')
    }
    throw err
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', onExternalAbort)
  }
}

async function getTenantAccessToken(settings: FeishuSettings, signal?: AbortSignal, force = false): Promise<string> {
  const sameApp = tokenCache &&
    tokenCache.appId === settings.appId &&
    tokenCache.appSecret === settings.appSecret
  if (!force && sameApp && Date.now() < tokenCache!.expiresAt) {
    return tokenCache!.token
  }

  const body = await rawFetch<TokenResponse>('/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    body: { app_id: settings.appId, app_secret: settings.appSecret },
    signal
  })
  if (body.code !== 0 || !body.tenant_access_token) {
    throw new FeishuClientError(`飞书鉴权失败 ${body.code ?? '?'}: ${body.msg ?? ''}`, 'auth', { apiCode: body.code })
  }

  const expireSeconds = typeof body.expire === 'number' && body.expire > 0 ? body.expire : 7200
  tokenCache = {
    token: body.tenant_access_token,
    expiresAt: Date.now() + expireSeconds * 1000 - TOKEN_REFRESH_MARGIN_MS,
    appId: settings.appId,
    appSecret: settings.appSecret
  }
  return body.tenant_access_token
}

interface ApiOptions {
  method: 'GET' | 'POST'
  body?: Record<string, unknown>
  form?: () => FormData
  signal?: AbortSignal
  /** Per-call deadline; defaults to REQUEST_TIMEOUT_MS in rawFetch. */
  timeoutMs?: number
}

/**
 * Authenticated API call with a single token-refresh retry. Feishu reports an
 * expired token either as HTTP 401 or as a business code in a 200 response.
 */
async function callApi<T extends ApiEnvelope>(
  settings: FeishuSettings,
  path: string,
  options: ApiOptions,
  forceRefresh = false
): Promise<T> {
  const token = await getTenantAccessToken(settings, options.signal, forceRefresh)
  let body: T
  try {
    body = await rawFetch<T>(path, {
      method: options.method,
      body: options.body,
      form: options.form,
      token,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    })
  } catch (err) {
    if (!forceRefresh && err instanceof FeishuClientError && err.code === 'auth' && err.status === 401) {
      return callApi<T>(settings, path, options, true)
    }
    throw err
  }

  if ((body.code ?? 0) !== 0) {
    const apiCode = body.code ?? -1
    if (!forceRefresh && INVALID_TOKEN_CODES.has(apiCode)) {
      return callApi<T>(settings, path, options, true)
    }
    throw new FeishuClientError(`飞书 API ${apiCode}: ${body.msg ?? ''}`, 'api', { apiCode })
  }
  return body
}

function tablePath(settings: FeishuSettings, suffix: string): string {
  return `/bitable/v1/apps/${encodeURIComponent(settings.appToken)}/tables/${encodeURIComponent(settings.tableId)}/${suffix}`
}

export interface ListRecordsOptions {
  /** Restrict returned columns; GET expects a JSON-array-style string. */
  fieldNames?: readonly string[]
  pageSize?: number
  automaticFields?: boolean
  signal?: AbortSignal
  /** Guard against a `page_token` loop. */
  maxPages?: number
}

/**
 * List all records of a table (paged). `automatic_fields=true` exposes the
 * record creation time used as the 上架页 落库时间. Paging is a query param.
 * The second argument stays compatible with the old `(settings, signal)` form.
 */
export async function listRecords(
  settings: FeishuSettings,
  options: AbortSignal | ListRecordsOptions = {}
): Promise<FeishuRecord[]> {
  const opts: ListRecordsOptions = options instanceof AbortSignal ? { signal: options } : options
  const pageSize = Math.min(500, Math.max(1, Math.round(opts.pageSize ?? 100)))
  const maxPages = opts.maxPages ?? 200
  const records: FeishuRecord[] = []
  let pageToken: string | undefined
  let pages = 0
  do {
    const params = new URLSearchParams({
      page_size: String(pageSize),
      automatic_fields: String(opts.automaticFields ?? true)
    })
    if (opts.fieldNames) params.set('field_names', JSON.stringify([...opts.fieldNames]))
    if (pageToken) params.set('page_token', pageToken)
    const body = await callApi<RecordsResponse>(settings, `${tablePath(settings, 'records')}?${params}`, { method: 'GET', signal: opts.signal })
    for (const item of body.data?.items ?? []) {
      if (!item.record_id) continue
      const fields = item.fields ?? {}
      records.push({
        record_id: item.record_id,
        fields,
        createdTime: automaticTime(item.created_time) ?? automaticTime(fields.created_time)
      })
    }
    pageToken = body.data?.has_more ? body.data?.page_token : undefined
    pages++
    if (pageToken && pages >= maxPages) {
      throw new FeishuClientError('飞书记录分页超过上限', 'api')
    }
  } while (pageToken)
  return records
}

export interface FieldInfo {
  field_name: string
  is_primary: boolean
  /** Feishu field type (1 = text, 17 = attachment). */
  type: number
  field_id?: string
}

/** Read every field (paged) with its primary/index flag and type. */
export async function listFields(settings: FeishuSettings, signal?: AbortSignal): Promise<FieldInfo[]> {
  const fields: FieldInfo[] = []
  let pageToken: string | undefined
  do {
    const params = new URLSearchParams({ page_size: '100' })
    if (pageToken) params.set('page_token', pageToken)
    const body = await callApi<FieldsResponse>(settings, `${tablePath(settings, 'fields')}?${params}`, { method: 'GET', signal })
    for (const item of body.data?.items ?? []) {
      if (item.field_name) {
        fields.push({
          field_name: item.field_name,
          is_primary: item.is_primary === true,
          type: item.type ?? FEISHU_FIELD_TYPE_TEXT,
          ...(item.field_id ? { field_id: item.field_id } : {})
        })
      }
    }
    pageToken = body.data?.has_more ? body.data?.page_token : undefined
  } while (pageToken)
  return fields
}

/**
 * Feishu always returns exactly one primary field. Fall back to the first
 * column for responses that omit the flag — the primary field is always first.
 */
export function primaryFieldName(fields: FieldInfo[]): string {
  return (fields.find(field => field.is_primary) ?? fields[0])?.field_name ?? ''
}

/**
 * The business key must be the table's primary (first) column. Feishu cannot
 * change which field is primary through the API, so all we can do is fail with
 * actionable guidance instead of silently creating a second 编号 column.
 */
function assertPrimaryField(fields: FieldInfo[]): void {
  const name = primaryFieldName(fields)
  if (name !== FEISHU_PRIMARY_FIELD) {
    throw new Error(
      `飞书多维表格的主字段（首列）必须命名为「${FEISHU_PRIMARY_FIELD}」，当前为「${name || '（无）'}」；请在飞书表格中把第一列重命名为「${FEISHU_PRIMARY_FIELD}」后重试。`
    )
  }
}

export interface CreateFieldOptions {
  type?: number
  signal?: AbortSignal
}

export async function createField(
  settings: FeishuSettings,
  fieldName: string,
  options: CreateFieldOptions = {}
): Promise<void> {
  await callApi<ApiEnvelope>(settings, tablePath(settings, 'fields'), {
    method: 'POST',
    body: { field_name: fieldName, type: options.type ?? FEISHU_FIELD_TYPE_TEXT },
    signal: options.signal
  })
}

export interface EnsureFieldsOptions {
  /** Type overrides for columns that need creating; existing columns keep their type. */
  fieldTypes?: Record<string, number>
  signal?: AbortSignal
}

/**
 * Create the non-primary columns that are missing; 编号 must already be the
 * table's primary (first) column. Returns the ACTUAL type of every column so
 * callers only write attachment values into columns that really are type 17.
 * No cache: the user may convert a column to 附件 in the Feishu UI at any time,
 * and a stale type would make us write a URL string into an attachment field.
 */
export async function ensureFields(
  settings: FeishuSettings,
  fieldNames: readonly string[] = FEISHU_AUTO_FIELDS,
  options: EnsureFieldsOptions = {}
): Promise<Map<string, number>> {
  const fields = await listFields(settings, options.signal)
  assertPrimaryField(fields)
  const types = new Map(fields.map(field => [field.field_name, field.type]))
  let created = 0
  for (const name of fieldNames) {
    if (!types.has(name)) {
      const type = options.fieldTypes?.[name] ?? FEISHU_FIELD_TYPE_TEXT
      await createField(settings, name, { type, signal: options.signal })
      types.set(name, type)
      created++
    }
  }
  logger.debug('feishu', 'fields ensured', { created })
  return types
}

/**
 * A type-1 text field is written as a plain string but read back as an array
 * of `{ text, type }` segments (sometimes a string / string[]). Flatten it so
 * the primary field can be used as a lookup key.
 */
export function parsePrimaryFieldText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (!Array.isArray(raw)) return ''
  return raw
    .map(segment => {
      if (typeof segment === 'string') return segment
      if (segment && typeof segment === 'object') {
        const text = (segment as Record<string, unknown>).text
        return typeof text === 'string' ? text : ''
      }
      return ''
    })
    .join('')
    .trim()
}

/** Find existing record ids for the batch's catalog numbers in one query. */
export async function findRecordIds(
  settings: FeishuSettings,
  catalogNumbers: string[],
  signal?: AbortSignal
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (catalogNumbers.length === 0) return result

  const conditions = catalogNumbers.map(catalogNumber => ({
    field_name: FEISHU_PRIMARY_FIELD,
    operator: 'is',
    value: [catalogNumber]
  }))
  let pageToken: string | undefined
  do {
    // records/search takes paging as query params, not body fields.
    const params = new URLSearchParams({ page_size: '100' })
    if (pageToken) params.set('page_token', pageToken)
    const payload: Record<string, unknown> = {
      filter: { conjunction: 'or', conditions },
      field_names: [FEISHU_PRIMARY_FIELD],
      automatic_fields: false
    }
    const body = await callApi<RecordsResponse>(settings, `${tablePath(settings, 'records/search')}?${params}`, { method: 'POST', body: payload, signal })
    for (const item of body.data?.items ?? []) {
      const value = parsePrimaryFieldText(item.fields?.[FEISHU_PRIMARY_FIELD])
      if (item.record_id && value) result.set(value, item.record_id)
    }
    pageToken = body.data?.has_more ? body.data?.page_token : undefined
  } while (pageToken)
  return result
}

/**
 * Read the resultsJson archive column for a batch of catalog numbers.
 *
 * `field_names` is deliberately omitted so this works even before
 * ensureFields has created the new column: asking records/search for a field
 * that does not exist yet would fail the whole request. The caller flattens the
 * type-1 text value; the JSON parsing itself lives in feishu/archived.ts so
 * this module stays transport-only (and free of an import cycle).
 *
 * Keys are uppercased to match normalizeCatalogNumber(). A short deadline keeps
 * a slow/offline Feishu from delaying the start of a search.
 */
export async function findArchivedResults(
  settings: FeishuSettings,
  catalogNumbers: string[],
  signal?: AbortSignal
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (catalogNumbers.length === 0) return result

  const conditions = catalogNumbers.map(catalogNumber => ({
    field_name: FEISHU_PRIMARY_FIELD,
    operator: 'is',
    value: [catalogNumber]
  }))
  let pageToken: string | undefined
  do {
    const params = new URLSearchParams({ page_size: '100' })
    if (pageToken) params.set('page_token', pageToken)
    const body = await callApi<RecordsResponse>(settings, `${tablePath(settings, 'records/search')}?${params}`, {
      method: 'POST',
      body: { filter: { conjunction: 'or', conditions }, automatic_fields: false },
      signal,
      timeoutMs: ARCHIVED_LOOKUP_TIMEOUT_MS
    })
    for (const item of body.data?.items ?? []) {
      const catalogNumber = parsePrimaryFieldText(item.fields?.[FEISHU_PRIMARY_FIELD])
      if (!catalogNumber) continue
      const text = parsePrimaryFieldText(item.fields?.[FEISHU_RESULTS_FIELD])
      if (text) result.set(catalogNumber.toUpperCase(), text)
    }
    pageToken = body.data?.has_more ? body.data?.page_token : undefined
  } while (pageToken)
  return result
}

/** Human-maintained columns needed to rebuild the `detail` text on re-archive. */
export interface StoredListingFields {
  condition: string | null
  stockLocation: string | null
}

/**
 * Batch-read 品相 / 库存位置 for catalog numbers whose 入库 dialog left them
 * untouched. The dialog only sends changed values, so without this the shared
 * detail text would replace a stored value with a dash on the next archive.
 * field_names is omitted for the same legacy-table reason as findArchivedResults.
 */
export async function findStoredListingFields(
  settings: FeishuSettings,
  catalogNumbers: string[],
  signal?: AbortSignal
): Promise<Map<string, StoredListingFields>> {
  const result = new Map<string, StoredListingFields>()
  if (catalogNumbers.length === 0) return result

  const conditions = catalogNumbers.map(catalogNumber => ({
    field_name: FEISHU_PRIMARY_FIELD,
    operator: 'is',
    value: [catalogNumber]
  }))
  let pageToken: string | undefined
  do {
    const params = new URLSearchParams({ page_size: '100' })
    if (pageToken) params.set('page_token', pageToken)
    const body = await callApi<RecordsResponse>(settings, `${tablePath(settings, 'records/search')}?${params}`, {
      method: 'POST',
      body: { filter: { conjunction: 'or', conditions }, automatic_fields: false },
      signal,
      timeoutMs: ARCHIVED_LOOKUP_TIMEOUT_MS
    })
    for (const item of body.data?.items ?? []) {
      const catalogNumber = parsePrimaryFieldText(item.fields?.[FEISHU_PRIMARY_FIELD])
      if (!catalogNumber) continue
      result.set(catalogNumber.toUpperCase(), {
        condition: parsePrimaryFieldText(item.fields?.[FEISHU_CONDITION_FIELD]) || null,
        stockLocation: parsePrimaryFieldText(item.fields?.[FEISHU_STOCK_LOCATION_FIELD]) || null
      })
    }
    pageToken = body.data?.has_more ? body.data?.page_token : undefined
  } while (pageToken)
  return result
}

/**
 * Read one existing row by catalog number for the 入库 dialog. field_names is
 * omitted so a table that has not been migrated yet (no price/stock columns)
 * still returns its legacy columns instead of failing the whole request.
 */
export interface FindRecordOptions {
  fieldNames?: readonly string[]
  automaticFields?: boolean
  signal?: AbortSignal
}

export async function findRecordByCatalogNumber(
  settings: FeishuSettings,
  catalogNumber: string,
  options: AbortSignal | FindRecordOptions = {}
): Promise<FeishuRecord | null> {
  const opts: FindRecordOptions = options instanceof AbortSignal ? { signal: options } : options
  const params = new URLSearchParams({ page_size: '1' })
  const body = await callApi<RecordsResponse>(settings, `${tablePath(settings, 'records/search')}?${params}`, {
    method: 'POST',
    body: {
      filter: {
        conjunction: 'and',
        conditions: [{ field_name: FEISHU_PRIMARY_FIELD, operator: 'is', value: [catalogNumber] }]
      },
      automatic_fields: opts.automaticFields ?? false,
      ...(opts.fieldNames ? { field_names: [...opts.fieldNames] } : {})
    },
    signal: opts.signal,
    timeoutMs: ARCHIVED_LOOKUP_TIMEOUT_MS
  })
  const item = body.data?.items?.[0]
  if (!item?.record_id) return null
  return {
    record_id: item.record_id,
    fields: item.fields ?? {},
    ...(opts.automaticFields
      ? { createdTime: automaticTime(item.created_time) ?? automaticTime(item.fields?.created_time) }
      : {})
  }
}

/**
 * Return the created record ids (empty string when the API omits one) so a
 * following sync can update these rows even before the search index catches up.
 */
export async function batchCreate(
  settings: FeishuSettings,
  records: FeishuRecordFields[],
  signal?: AbortSignal
): Promise<string[]> {
  if (records.length === 0) return []
  const body = await callApi<BatchResponse>(settings, tablePath(settings, 'records/batch_create'), {
    method: 'POST',
    body: { records: records.map(fields => ({ fields })) },
    signal
  })
  const created = body.data?.records
  return records.map((_, index) => {
    const id = (Array.isArray(created) ? created[index] : undefined) as { record_id?: unknown } | undefined
    return typeof id?.record_id === 'string' ? id.record_id : ''
  })
}

export async function batchUpdate(
  settings: FeishuSettings,
  updates: Array<{ record_id: string; fields: FeishuRecordFields }>,
  signal?: AbortSignal
): Promise<number> {
  if (updates.length === 0) return 0
  const body = await callApi<BatchResponse>(settings, tablePath(settings, 'records/batch_update'), {
    method: 'POST',
    body: { records: updates },
    signal
  })
  return body.data?.records?.length ?? updates.length
}

/**
 * Upload image bytes to the Bitable app and return its file_token. The token is
 * scoped to the app (app_token), so it can be reused across every table of that
 * app. The body is a FormData factory so a token-refresh retry stays valid.
 */
export async function uploadMedia(
  settings: FeishuSettings,
  params: { fileName: string; bytes: Buffer; mimeType: string; parentNode: string; extra: string },
  signal?: AbortSignal
): Promise<string> {
  const { fileName, bytes, mimeType, parentNode, extra } = params
  const body = await callApi<MediaUploadResponse>(settings, '/drive/v1/medias/upload_all', {
    method: 'POST',
    form: () => {
      const fd = new FormData()
      fd.append('file_name', fileName)
      fd.append('parent_type', 'bitable_image')
      fd.append('parent_node', parentNode)
      fd.append('size', String(bytes.length))
      fd.append('extra', extra)
      // Copy into a plain ArrayBuffer-backed Uint8Array: @types/node's Buffer
      // is Uint8Array<ArrayBufferLike>, which DOM BlobPart does not accept.
      fd.append('file', new Blob([Uint8Array.from(bytes)], { type: mimeType }), fileName)
      return fd
    },
    signal
  })
  const fileToken = body.data?.file_token
  if (!fileToken) throw new FeishuClientError('飞书上传素材成功但未返回 file_token', 'invalid_response')
  return fileToken
}

/** Bitable attachments are capped; never let a mislabelled cell buffer grow unbounded. */
export const MAX_FEISHU_ATTACHMENT_BYTES = 8 * 1024 * 1024

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Sniff image bytes so a JSON error body can never be treated as a cover. */
function imageMimeType(bytes: Buffer, contentType: string): string | null {
  if (bytes.length < 8) return null
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png'
  const head = bytes.subarray(0, 12).toString('ascii')
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif'
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp'
  if (head.startsWith('BM')) return 'image/bmp'
  // A few Feishu responses omit Content-Type but still carry a valid image;
  // only trust the header when the bytes themselves could not be identified.
  return /^image\//i.test(contentType) ? contentType.toLowerCase() : null
}

/**
 * Same token-refresh behaviour as callApi, but returns the untouched bytes of
 * a media download instead of a JSON envelope.
 */
async function callBinaryApi(
  settings: FeishuSettings,
  path: string,
  options: { signal?: AbortSignal; timeoutMs?: number },
  forceRefresh = false
): Promise<MediaDownloadResult> {
  const token = await getTenantAccessToken(settings, options.signal, forceRefresh)
  try {
    return await rawFetch<MediaDownloadResult>(path, {
      method: 'GET',
      token,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      binary: true
    })
  } catch (err) {
    if (!forceRefresh && err instanceof FeishuClientError && err.code === 'auth' && err.status === 401) {
      return callBinaryApi(settings, path, options, true)
    }
    throw err
  }
}

/**
 * Download a Bitable attachment (e.g. a locally uploaded 入库 cover) by its
 * file_token. `extra` mirrors the upload route so Drive can resolve the app's
 * bitable_image parent. Requires the app to have media-download permission.
 */
export async function downloadMedia(
  settings: FeishuSettings,
  fileToken: string,
  signal?: AbortSignal
): Promise<MediaDownloadResult> {
  if (!isValidFeishuFileToken(fileToken)) {
    throw new FeishuClientError('无效的飞书附件 token', 'invalid_response')
  }
  const appToken = normalizeFeishuSettings(settings).appToken
  const extra = JSON.stringify({ drive_route_token: appToken })
  const path = `/drive/v1/medias/${encodeURIComponent(fileToken)}/download?extra=${encodeURIComponent(extra)}`
  const result = await callBinaryApi(settings, path, { signal })
  const mimeType = imageMimeType(result.bytes, result.mimeType)
  if (!mimeType || result.bytes.length > MAX_FEISHU_ATTACHMENT_BYTES) {
    throw new FeishuClientError('飞书附件不是可用的图片', 'invalid_response')
  }
  return { bytes: result.bytes, mimeType }
}

/** Read-only probe used by the settings "测试连接" button; never rejects. */
export async function testFeishuConnection(settings: FeishuSettings): Promise<FeishuTestResult> {
  try {
    await getTenantAccessToken(settings)
    const fields = await listFields(settings)
    assertPrimaryField(fields)
    return { ok: true, message: `连接成功，主字段为「${FEISHU_PRIMARY_FIELD}」，当前表格共有 ${fields.length} 个字段` }
  } catch (err) {
    return { ok: false, message: errorMessage(err) }
  }
}
