import { ipcMain } from 'electron'
import {
  TAOBAO_RISK_CHANNEL,
  isTaobaoListViewUrl,
  isUsableTaobaoBounds,
  type TaobaoListBackResult,
  type TaobaoLoginClearResult
} from '../../shared/taobao-search'
import {
  cancelTaobaoRisk,
  getTaobaoRiskState,
  setTaobaoRiskBounds
} from '../taobao-search/risk'
import { isTaobaoLoginClearing, taobaoQueueState } from '../taobao-search/queue'
import { clearTaobaoLoginState } from '../taobao-search/login-state'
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
  // phaseOne only counts the chain's official-API text sources (Discogs/eBay); it never owns the
  // hidden 拍立淘 view, so a batch must not block an idle session's list page.
  return queue.active || queue.pending > 0 || queue.paused || isTaobaoLoginClearing() ||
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
  /** 设置 → 关于: drop only the login state, never the cached search results. */
  ipcMain.handle('taobao:login:clear', (): Promise<TaobaoLoginClearResult> => clearTaobaoLoginState())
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
    const catalogMatches = session.getResultPageCatalog() === catalogNumber
    // A product click replaces the result page in place. The dialog stays open
    // and a resize must still move the visible view with its slot, even though
    // the captured URL no longer matches the live page.
    if (session.isListViewShown() && catalogMatches && captured && isTaobaoListViewUrl(captured) &&
        session.isViewUrlAllowed(url)) {
      session.setVisibleRect(bounds)
      logger.debug('taobao.list', 'list view bounds updated')
      return true
    }
    if (!captured || captured !== url || !catalogMatches || !isTaobaoListViewUrl(url)) {
      logger.warn('taobao.list', 'list page unavailable',
        { hasCaptured: !!captured, urlMatches: captured === url, catalogMatches, urlSafe: isTaobaoListViewUrl(url) })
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
  /**
   * Browser-style one-step back for the shared view, so a clicked item page (or
   * an in-place SPA detail) can return to the 拍立淘 result page. Never replays
   * the captured URL: the results are often SPA state on the entry page.
   * The return value is a reason the renderer can show when nothing happens.
   */
  ipcMain.handle('taobao:list:back', (_event, catalogNumber: unknown): TaobaoListBackResult => {
    if (typeof catalogNumber !== 'string' || catalogNumber.length > 200) return 'invalid'
    if (taobaoSessionBusy()) return 'busy'
    const session = getTaobaoSession()
    if (session.getResultPageCatalog() !== catalogNumber) return 'wrongCatalog'
    const ok = session.goBack()
    const result: TaobaoListBackResult = ok ? 'ok' : 'noHistory'
    if (ok) logger.debug('taobao.list', 'list page back one step')
    else logger.debug('taobao.list', 'list page back refused',
      { result, shown: session.isListViewShown(), hasCaptured: !!session.getResultPageUrl() })
    return result
  })
}
