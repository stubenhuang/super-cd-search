import { ipcMain } from 'electron'
import { TAOBAO_RISK_CHANNEL } from '../../shared/taobao-search'
import {
  cancelTaobaoRisk,
  getTaobaoRiskState,
  setTaobaoRiskBounds
} from '../taobao-search/risk'
import { logger } from '../logger'

export { TAOBAO_RISK_CHANNEL }

/**
 * Renderer -> main controls for the manual verification dialog. The bounds
 * channel is the DOM-rect handshake used to place the native WebContentsView
 * inside the dialog slot (same pattern as `listing:bounds`).
 */
export function registerTaobaoSearchIpc(): void {
  ipcMain.handle('taobao:risk:bounds', (_event, bounds: unknown): boolean =>
    setTaobaoRiskBounds(bounds))
  ipcMain.handle('taobao:risk:cancel', (_event, reason: unknown): boolean => {
    const value = reason === 'timeout' ? 'timeout' : 'cancel'
    cancelTaobaoRisk(value)
    logger.debug('taobao.risk', 'dialog cancelled by user', { reason: value })
    return true
  })
  ipcMain.handle('taobao:risk:state', (): ReturnType<typeof getTaobaoRiskState> =>
    getTaobaoRiskState())
}
