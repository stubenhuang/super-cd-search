import { ipcMain } from 'electron'
import type { FeishuSettings } from '../../shared/types'
import {
  emptySyncResult,
  type FeishuRecordSnapshot,
  type FeishuSyncPayload,
  type FeishuSyncResult,
  type FeishuTestResult
} from '../../shared/feishu'
import { errorMessage } from '../../shared/utils'
import { syncToFeishu, testFeishu } from '../feishu/sync'
import {
  findRecordByCatalogNumber,
  isFeishuConfigured,
  normalizeFeishuSettings,
  readFeishuSettings
} from '../feishu/client'
import { toRecordSnapshot } from '../feishu/record'
import { logger } from '../logger'

export function registerFeishuIpc(): void {
  ipcMain.handle('feishu:sync', async (_event, payload: FeishuSyncPayload): Promise<FeishuSyncResult> => {
    try {
      if (!payload || !Array.isArray(payload.rows)) return emptySyncResult('skipped')
      return await syncToFeishu(payload)
    } catch (err) {
      logger.warn('feishu', 'sync ipc failed', { error: errorMessage(err) })
      return emptySyncResult('error', errorMessage(err))
    }
  })

  /**
   * Prefill the 入库 dialog from an existing row. Never rejects: a disabled or
   * incomplete config, a miss, and a network error all degrade to exists=false
   * so the dialog can still be opened with search-derived defaults.
   */
  ipcMain.handle('feishu:record', async (_event, catalogNumber: string): Promise<FeishuRecordSnapshot> => {
    try {
      const raw = readFeishuSettings()
      if (!raw.enabled || !isFeishuConfigured(raw) || typeof catalogNumber !== 'string' || !catalogNumber.trim()) {
        return { exists: false }
      }
      const record = await findRecordByCatalogNumber(normalizeFeishuSettings(raw), catalogNumber.trim())
      return record ? toRecordSnapshot(record.fields) : { exists: false }
    } catch (err) {
      logger.warn('feishu', 'record lookup failed', { error: errorMessage(err) })
      return { exists: false }
    }
  })

  ipcMain.handle('feishu:test', async (_event, settings: FeishuSettings): Promise<FeishuTestResult> => {
    try {
      if (!settings) return { ok: false, message: '请先填写飞书配置' }
      return await testFeishu(settings)
    } catch (err) {
      return { ok: false, message: errorMessage(err) }
    }
  })
}
