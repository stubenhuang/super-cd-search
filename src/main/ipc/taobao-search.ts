import { ipcMain } from 'electron'
import {
  TAOBAO_RISK_CHANNEL,
  isTaobaoSessionUrl,
  isUsableTaobaoBounds
} from '../../shared/taobao-search'
import {
  cancelTaobaoRisk,
  getTaobaoRiskState,
  setTaobaoRiskBounds
} from '../taobao-search/risk'
import { taobaoQueueState } from '../taobao-search/queue'
import { getTaobaoSession, hideTaobaoSessionView } from '../taobao-search/session-view'
import { logger } from '../logger'

export { TAOBAO_RISK_CHANNEL }

/**
 * The 拍立淘 result page is produced by the hidden WebContentsView on the
 * persist:taobao-search partition. Showing that same view (instead of opening
 * a URL in the system browser) keeps the login state and the uploaded image,
 * so the products on screen are exactly the ones the search returned.
 */
function taobaoSessionBusy(): boolean {
  const queue = taobaoQueueState()
  const risk = getTaobaoRiskState()
  return queue.active || queue.pending > 0 || queue.phaseOne > 0 || queue.paused ||
    ['login', 'challenge', 'verifying'].includes(risk.phase)
}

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
  /**
   * Place the very view that ran 拍立淘 inside the list-page dialog slot.
   * 拍立淘 renders its results in place on the entry page, so the URL shape is
   * not a reliable result indicator: require this session's captured result
   * page plus a safe session URL, and never show a login/verification hop.
   */
  ipcMain.handle('taobao:list:show', (_event, bounds: unknown): boolean => {
    if (!isUsableTaobaoBounds(bounds) || taobaoSessionBusy()) return false
    const session = getTaobaoSession()
    const url = session.getUrl()
    const captured = session.getResultPageUrl()
    const loginHop = isTaobaoSessionUrl(url) && new URL(url).hostname.toLowerCase().startsWith('login.')
    if (!captured || !isTaobaoSessionUrl(url) || loginHop) {
      logger.warn('taobao.list', 'no result page in the local session',
        { hasPage: !!url, hasCaptured: !!captured })
      return false
    }
    session.setVisibleRect(bounds)
    logger.debug('taobao.list', '拍立淘 result page shown')
    return true
  })
  ipcMain.handle('taobao:list:hide', (): boolean => {
    hideTaobaoSessionView()
    return true
  })
}
