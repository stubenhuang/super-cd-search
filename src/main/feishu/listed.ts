import {
  FEISHU_FIELD_TYPE_CHECKBOX,
  FEISHU_LISTED_FIELD,
  type FeishuFieldValue,
  type FeishuRecordFields
} from '../../shared/feishu'
import type { ListingActionResult } from '../../shared/listing'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import {
  batchUpdate,
  ensureFields,
  findRecordIds,
  isFeishuConfigured,
  normalizeFeishuSettings,
  readFeishuSettings
} from './client'
import { enqueueFeishu } from './sync'
import { invalidateListingArchive } from './archive-cache'
import { resetArchiveFieldSet, resetArchiveFieldSetIfStale } from './field-set'

/**
 * Toggle the 汇总表「已上架」cell for one catalog number.
 *
 * Only that single column is written: rewriting the row (as a regular search
 * sync does) could clobber resultsJson or reset the flag on the next search.
 *
 * Deliberately NEVER writes FEISHU_LAST_UPDATED_FIELD (最后更新时间): that
 * column means "商品数据最后一次更新" and is stamped only by a full-row 入库
 * (buildFeishuFields in record.ts). Ticking 已上架 is a listing-state change,
 * not a product-data update, so refreshing the timestamp here would move the
 * row in the 上架 list's time order/filter. Keep the payload single-column.
 * All Feishu writes share the sync queue so they never race a batch update.
 */
export async function setListingListed(
  rawCatalogNumber: string,
  rawListed: boolean,
  rawRecordId?: string
): Promise<ListingActionResult> {
  const catalogNumber = String(rawCatalogNumber ?? '').trim().slice(0, 200)
  const listed = rawListed === true
  if (!catalogNumber) return { ok: false, message: '缺少目录号' }

  const raw = readFeishuSettings()
  if (!raw.enabled || !isFeishuConfigured(raw)) {
    return { ok: false, message: '请先在设置中启用并配置飞书多维表格' }
  }

  const settings = normalizeFeishuSettings(raw)
  const recordId = typeof rawRecordId === 'string' && rawRecordId.trim()
    ? rawRecordId.trim().slice(0, 200)
    : null

  try {
    return await enqueueFeishu(async (): Promise<ListingActionResult> => {
      // Only the checkbox column is ensured/created here; 最后更新时间 belongs
      // to the 入库 sync and is never touched by a listed toggle.
      const types = await ensureFields(settings, [FEISHU_LISTED_FIELD], {
        fieldTypes: { [FEISHU_LISTED_FIELD]: FEISHU_FIELD_TYPE_CHECKBOX },
        onCreated: resetArchiveFieldSet
      })
      resetArchiveFieldSetIfStale(new Set(types.keys()))
      let id = recordId
      if (!id) {
        const ids = await findRecordIds(settings, [catalogNumber])
        id = ids.get(catalogNumber) ?? null
      }
      if (!id) return { ok: false, message: '未找到该商品的飞书汇总表记录' }

      // A manually created text column cannot accept a boolean; write "true" /
      // "false" instead so both shapes read back through parseListedFlag().
      const value: FeishuFieldValue = types.get(FEISHU_LISTED_FIELD) === FEISHU_FIELD_TYPE_CHECKBOX
        ? listed
        : String(listed)
      // Explicit single-field payload on purpose. Never spread a shared/derived
      // fields object here: that could smuggle in 最后更新时间 (or resultsJson /
      // prices) and refresh "last product-data update" on a mere checkbox
      // toggle. Only the 入库 sync stamps that timestamp.
      const listedFields: FeishuRecordFields = { [FEISHU_LISTED_FIELD]: value }
      const updated = await batchUpdate(settings, [{
        record_id: id,
        fields: listedFields
      }])
      if (updated === 0) return { ok: false, message: '飞书未确认写入，请重试' }
      logger.debug('listing.listed', 'updated listed state', { catalogNumber, listed })
      // Still inside the shared write queue: archive-cache defers the frame to
      // finishArchiveWrite so one successful toggle produces one invalidation.
      invalidateListingArchive('write')
      return { ok: true }
    })
  } catch (err) {
    const message = errorMessage(err)
    logger.warn('listing.listed', 'failed to update listed state', { catalogNumber, error: message })
    return { ok: false, message }
  }
}
