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
  // phaseOne only counts text sources (Discogs/eBay/智能搜索); it never owns the
  // hidden 拍立淘 view, so a batch must not block an idle session's list page.
  return queue.active || queue.pending > 0 || queue.paused ||
    ['login', 'challenge', 'verifying'].includes(risk.phase)
}

/** The manual verification dialog owns the same view while a risk phase is up. */
function riskDialogOwnsView(): boolean {
  return ['login', 'challenge', 'verifying'].includes(getTaobaoRiskState().phase)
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
   * not a reliable result indicator. Require this session's captured result
   * page for THIS catalog (the shared hidden view is parked on the last job),
   * plus a safe session URL, and never show a login/verification hop.
   * Returns false so the renderer can fall back to the cached result rows.
   */
  ipcMain.handle('taobao:list:show', (_event, catalogNumber: unknown, bounds: unknown): boolean => {
    if (typeof catalogNumber !== 'string' || catalogNumber.length > 200 ||
        !isUsableTaobaoBounds(bounds) || taobaoSessionBusy()) return false
    const session = getTaobaoSession()
    const url = session.getUrl()
    const captured = session.getResultPageUrl()
    const loginHop = isTaobaoSessionUrl(url) && new URL(url).hostname.toLowerCase().startsWith('login.')
    if (!captured || session.getResultPageCatalog() !== catalogNumber ||
        !isTaobaoSessionUrl(url) || loginHop) {
      logger.warn('taobao.list', 'no result page in the local session',
        { hasPage: !!url, hasCaptured: !!captured })
      return false
    }
    session.setVisibleRect(bounds)
    logger.debug('taobao.list', '拍立淘 result page shown')
    return true
  })
  ipcMain.handle('taobao:list:hide', (): boolean => {
    // A verification dialog may have taken over the same view while the list
    // dialog was closing; do not tear its QR/slider page off-screen.
    if (!riskDialogOwnsView()) hideTaobaoSessionView()
    return true
  })
}
