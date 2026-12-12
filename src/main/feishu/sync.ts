import type { FeishuSettings } from '../../shared/types'
import {
  aggregateFieldTypes,
  emptySyncResult,
  FEISHU_AUTO_FIELDS,
  FEISHU_FIELD_TYPE_CHECKBOX,
  FEISHU_FIELD_TYPE_NUMBER,
  FEISHU_FIELD_TYPE_TEXT,
  FEISHU_IMAGE_FIELD,
  FEISHU_LAST_UPDATED_FIELD,
  FEISHU_LISTED_FIELD,
  FEISHU_PRIMARY_FIELD,
  FEISHU_PRICE_CNY_FIELD,
  FEISHU_PRICE_USD_FIELD,
  FEISHU_QUANTITY_FIELD,
  FEISHU_RESULTS_FIELD,
  type FeishuRecordFields,
  type FeishuSyncPayload,
  type FeishuSyncPhase,
  type FeishuSyncResult,
  type FeishuSyncRow,
  type FeishuTestResult
} from '../../shared/feishu'
import { errorMessage } from '../../shared/utils'
import { isValidDetailValue } from '../../shared/details'
import { logger } from '../logger'
import {
  batchCreate,
  batchUpdate,
  ensureFields,
  findArchivedResults,
  findRecordIds,
  findStoredListingFields,
  isFeishuConfigured,
  normalizeFeishuSettings,
  readFeishuSettings,
  testFeishuConnection
} from './client'
import {
  applyImageDecision,
  createImageSyncContext,
  decideImageValue,
  decideLocalImageValue,
  type ImageDecision
} from './media'
import { getLocalImage } from './local-image'
import { parseArchivedResults } from './archived'
import { buildFeishuFields } from './record'
import { resetArchiveFieldSet, resetArchiveFieldSetIfStale } from './field-set'
import { beginArchiveWrite, finishArchiveWrite } from './archive-cache'

/**
 * Manual 入库 writes all funnel through this queue. Serializing means the
 * second write sees the record ids created by the first, and two writes never
 * hit the same Feishu table concurrently. Image uploads also ride on this
 * queue — upload_all forbids concurrency.
 */
let queue: Promise<unknown> = Promise.resolve(undefined)

/**
 * records/search can lag behind a just-finished batch_create, so remember the
 * ids we created and reuse them for the next few minutes. Bounded by TTL and
 * size so a long-running session cannot grow without limit.
 */
interface CachedRecordId {
  id: string
  at: number
}
const CREATED_ID_TTL_MS = 10 * 60 * 1000
const CREATED_ID_CACHE_MAX = 1000
const createdIds = new Map<string, CachedRecordId>()

/**
 * records/search is a read, so one retry is safe and absorbs transient
 * Feishu/network blips that would otherwise silently erase the archived set.
 */
const MAX_ARCHIVED_READ_ATTEMPTS = 2

/** Test hook: drop the id cache and the serialization queue between cases. */
export function resetFeishuSyncState(): void {
  createdIds.clear()
  queue = Promise.resolve(undefined)
}

function cacheKey(settings: FeishuSettings, key: string): string {
  return `${settings.appToken}:${settings.tableId}:${key}`
}

export function purgeCreatedIds(now: number): void {
  for (const [key, entry] of createdIds) {
    if (now - entry.at > CREATED_ID_TTL_MS) createdIds.delete(key)
  }
  const overflow = createdIds.size - CREATED_ID_CACHE_MAX
  if (overflow > 0) {
    for (const key of [...createdIds.keys()].slice(0, overflow)) createdIds.delete(key)
  }
}

/**
 * Run one Feishu task on the shared serialization queue. A failed task never
 * poisons the queue for the next one. Used by both the aggregate sync and the
 * per-platform flush.
 *
 * While a task is queued/running the 汇总表 may be mid-write, so archive-cache
 * marks reads as untrusted instead of caching them. Reads never join this queue.
 */
export function enqueueFeishu<T>(task: () => Promise<T>): Promise<T> {
  beginArchiveWrite()
  const result = queue.then(async () => {
    try {
      return await task()
    } finally {
      finishArchiveWrite()
    }
  })
  queue = result.then(() => undefined, () => undefined)
  return result
}

/** Optional phase feed used by background tasks. One-shot callers pass nothing,
 * so progress is a pure no-op for them and the legacy behaviour is unchanged. */
export type SyncProgressCallback = (phase: FeishuSyncPhase, percent: number) => void

export function syncToFeishu(
  payload: FeishuSyncPayload,
  onProgress?: SyncProgressCallback
): Promise<FeishuSyncResult> {
  return enqueueFeishu(() => doSync(payload, onProgress))
}

/** Exported so a background task can stream phases directly if needed; all
 * callers still ride the shared enqueueFeishu serialization queue. */
export async function doSync(
  payload: FeishuSyncPayload,
  onProgress?: SyncProgressCallback
): Promise<FeishuSyncResult> {
  // Progress is strictly advisory: an absent or throwing callback must never
  // change the result of the sync itself.
  const report = (phase: FeishuSyncPhase, percent: number): void => {
    if (!onProgress) return
    try {
      onProgress(phase, percent)
    } catch {
      // progress reporting is best-effort
    }
  }

  report('validating', 10)
  const raw = readFeishuSettings()
  if (!raw.enabled || !isFeishuConfigured(raw) || !Array.isArray(payload?.rows) || payload.rows.length === 0) {
    return emptySyncResult('skipped')
  }
  const settings = normalizeFeishuSettings(raw)

  // Last row wins when a batch somehow repeats a catalog number.
  const rows = new Map<string, FeishuSyncRow>()
  for (const row of payload.rows) {
    if (row?.catalogNumber) rows.set(row.catalogNumber, row)
  }
  if (rows.size === 0) return emptySyncResult('skipped')
  const list = [...rows.values()]

  try {
    // Images are always uploaded as attachments, price columns are numbers and
    // 已上架 is a checkbox. Existing columns are read as-is, so a text coverUrl
    // falls back to a URL string.
    report('fields', 25)
    const types = await ensureFields(settings, [...FEISHU_AUTO_FIELDS, FEISHU_LISTED_FIELD], {
      fieldTypes: {
        [FEISHU_LISTED_FIELD]: FEISHU_FIELD_TYPE_CHECKBOX,
        ...aggregateFieldTypes()
      },
      // A newly created column (e.g. 数量 after an upgrade) is absent from the
      // cached 汇总表 field set, so detail reads would omit it for the whole TTL.
      onCreated: resetArchiveFieldSet
    })
    // Covers columns created by the user in the Feishu UI (ensureFields had
    // nothing to add) as well as the callback's partial-failure case.
    resetArchiveFieldSetIfStale(new Set(types.keys()))
    // Fail before any cover upload when a user-entered column cannot be written;
    // otherwise the batch would leave orphaned Feishu attachments. The
    // app-maintained timestamp is optional: skip it with a warning instead.
    let skipTimestamp = false
    for (const name of [FEISHU_PRICE_CNY_FIELD, FEISHU_PRICE_USD_FIELD, FEISHU_QUANTITY_FIELD]) {
      const type = types.get(name)
      if (type === undefined || type === FEISHU_FIELD_TYPE_NUMBER || type === FEISHU_FIELD_TYPE_TEXT) continue
      // Only fail when this batch really wants to write that column; a blank
      // 数量 on a table with a formula column must not block the whole 入库.
      const willWrite = list.some(row => {
        const manualValue = name === FEISHU_QUANTITY_FIELD ? row.manual?.quantity
          : name === FEISHU_PRICE_CNY_FIELD ? row.manual?.priceCNY : row.manual?.priceUSD
        return typeof manualValue === 'number' && Number.isFinite(manualValue)
      })
      if (!willWrite) continue
      const label = name === FEISHU_PRICE_CNY_FIELD ? '国内价格'
        : name === FEISHU_PRICE_USD_FIELD ? '国际价格' : FEISHU_QUANTITY_FIELD
      throw new Error(`飞书「${label}」列不是数字或文本列，无法写入；请把该列改成数字或文本列后重试`)
    }
    const timestampType = types.get(FEISHU_LAST_UPDATED_FIELD)
    if (timestampType !== undefined && timestampType !== FEISHU_FIELD_TYPE_NUMBER &&
        timestampType !== FEISHU_FIELD_TYPE_TEXT) {
      skipTimestamp = true
      logger.warn('feishu', 'skipped automatic timestamp column', { type: timestampType })
    }
    report('lookup', 45)
    const catalogNumbers = list.map(row => row.catalogNumber)
    const ids = await findRecordIds(settings, catalogNumbers)
    // Read back the previous archive so resultsJson can be merged by platform:
    // a search with fewer channels must not erase channels found in earlier runs.
    // If the read fails, we must NOT write a fresh (possibly narrower) resultsJson
    // over existing rows — omitting that key keeps Feishu's stored value instead.
    let archivedTexts = new Map<string, string>()
    let archiveReadOk = true
    for (let attempt = 1; attempt <= MAX_ARCHIVED_READ_ATTEMPTS; attempt++) {
      try {
        archivedTexts = await findArchivedResults(settings, catalogNumbers)
        break
      } catch (err) {
        if (attempt === MAX_ARCHIVED_READ_ATTEMPTS) {
          archiveReadOk = false
          logger.warn('feishu', 'archived read failed after retry, preserving existing resultsJson', { error: errorMessage(err) })
        } else {
          logger.debug('feishu', 'archived read failed, retrying', { error: errorMessage(err) })
        }
      }
    }
    // 品相 / 库存位置 are only sent by the dialog when the user changed them.
    // Read the stored cells so the shared `detail` text keeps their old values.
    // A failed read must not block 入库: the dialog values still win, while
    // existing rows keep their stored `detail` cell until a successful read.
    let storedFields = new Map<string, { condition: string | null; stockLocation: string | null }>()
    let storedFieldsOk = true
    try {
      storedFields = await findStoredListingFields(settings, catalogNumbers)
    } catch (err) {
      storedFieldsOk = false
      logger.warn('feishu', 'stored listing fields read failed, preserving existing detail cells', {
        error: errorMessage(err)
      })
    }
    const imageContext = createImageSyncContext(settings)

    // A record created moments ago may not be visible to records/search yet.
    const now = Date.now()
    purgeCreatedIds(now)
    for (const row of list) {
      if (ids.has(row.catalogNumber)) continue
      const cached = createdIds.get(cacheKey(settings, row.catalogNumber))
      if (cached) ids.set(row.catalogNumber, cached.id)
    }

    const creates: FeishuRecordFields[] = []
    const updates: Array<{ record_id: string; fields: FeishuRecordFields }> = []
    report('cover', 65)
    let covered = 0
    for (const row of list) {
      const archived = parseArchivedResults(archivedTexts.get(row.catalogNumber.toUpperCase()) ?? '')
      const storedEntry = storedFields.get(row.catalogNumber.toUpperCase())
      const base = buildFeishuFields(row, archived, storedEntry)
      const localImage = row.manual?.localImage
      const localRef = localImage && 'ref' in localImage ? localImage.ref : null
      const imageType = types.get(FEISHU_IMAGE_FIELD)
      let decision: ImageDecision
      if (localRef) {
        // Bytes came from the local file picker and live only in the session
        // cache; there is no URL to download.
        decision = await decideLocalImageValue(
          imageContext,
          getLocalImage(localRef),
          FEISHU_IMAGE_FIELD,
          imageType
        )
      } else {
        const url = typeof base[FEISHU_IMAGE_FIELD] === 'string' ? base[FEISHU_IMAGE_FIELD] : null
        decision = await decideImageValue(imageContext, url, FEISHU_IMAGE_FIELD, imageType)
      }
      const fields = applyImageDecision(base, FEISHU_IMAGE_FIELD, decision)
      // A hand-created number column may still be text; Feishu rejects a number
      // there, so write a string instead. Non-writable user columns were
      // rejected above, before this loop; only the optional timestamp remains.
      for (const name of [
        FEISHU_PRICE_CNY_FIELD, FEISHU_PRICE_USD_FIELD,
        FEISHU_QUANTITY_FIELD, FEISHU_LAST_UPDATED_FIELD
      ]) {
        const value = fields[name]
        if (typeof value !== 'number') continue
        if (name === FEISHU_LAST_UPDATED_FIELD && skipTimestamp) {
          delete fields[name]
        } else if (types.get(name) === FEISHU_FIELD_TYPE_TEXT) {
          fields[name] = String(value)
        }
      }
      const recordId = ids.get(row.catalogNumber)
      // A failed archive read means we cannot safely merge. Never overwrite an
      // existing row's resultsJson with this batch's narrower set: omit the key
      // so Feishu keeps the stored cell. New rows have nothing to preserve.
      if (!archiveReadOk && recordId) delete fields[FEISHU_RESULTS_FIELD]
      // A failed stored-fields read would drop the 品相 / 编号 rows from the
      // rebuilt detail text without a visible placeholder. Keep an existing
      // row's cell intact unless the dialog supplied both values; new rows
      // have nothing to preserve.
      const dialogHasBothFields = isValidDetailValue(row.manual?.condition) &&
        isValidDetailValue(row.manual?.stockLocation)
      if (!storedFieldsOk && recordId && !dialogHasBothFields) delete fields.detail
      if (recordId) updates.push({ record_id: recordId, fields })
      else creates.push(fields)
      covered++
      // With several rows, walk the cover phase from 65 up to 80 so the bar
      // keeps moving while covers are uploaded one at a time.
      if (list.length > 1) report('cover', 65 + Math.round((15 * covered) / list.length))
    }

    report('writing', 85)
    const createdRecordIds = creates.length > 0 ? await batchCreate(settings, creates) : []
    const updated = updates.length > 0 ? await batchUpdate(settings, updates) : 0
    for (let i = 0; i < createdRecordIds.length; i++) {
      const id = createdRecordIds[i]
      const catalogNumber = creates[i]?.[FEISHU_PRIMARY_FIELD]
      if (id && typeof catalogNumber === 'string') {
        createdIds.set(cacheKey(settings, catalogNumber), { id, at: now })
      }
    }
    const created = createdRecordIds.length
    const failed = Math.max(0, list.length - created - updated)
    logger.debug('feishu', 'sync completed', { total: list.length, created, updated, failed })
    report('done', 100)
    return { status: 'ok', created, updated, failed }
  } catch (err) {
    const message = errorMessage(err)
    logger.warn('feishu', 'sync failed', { error: message })
    return emptySyncResult('error', message)
  }
}

/**
 * Connection probe against the values currently in the settings form. Works
 * even when the master switch is still off and never persists anything.
 */
export async function testFeishu(settings: FeishuSettings): Promise<FeishuTestResult> {
  if (!isFeishuConfigured(settings)) {
    return { ok: false, message: '请先填写 App ID / App Secret / App Token / Table ID' }
  }
  return testFeishuConnection(normalizeFeishuSettings(settings))
}
