import { session, WebContentsView, type WebContents, type WebContentsView as WebContentsViewType } from 'electron'
import {
  TAOBAO_IMAGE_SEARCH_URL,
  TAOBAO_CONFIRM_SELECTORS,
  TAOBAO_SEARCH_PARTITION,
  TAOBAO_UPLOAD_SELECTORS,
  isTaobaoListViewUrl,
  isTaobaoResultPageUrl,
  isUsableTaobaoBounds,
  type TaobaoViewBounds
} from '../../shared/taobao-search'
import { LISTING_CHROME_UA, isAllowedListingUrl } from '../../shared/listing'
import { getMainWindow } from '../window-ref'
import { withTimeout } from '../browser/abort'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import { cdp, debuggerOf, ensureAttached, INJECT_FILE_FUNCTION } from './cdp'
import { createNetworkCapture, type CaptureOutcome, type CaptureRequest, type NetworkCapture } from './capture'
import { getTaobaoRiskState, registerRiskViewAdapter, reportNormalTaobaoResponse, reportTaobaoRisk } from './risk'
import { clampTaobaoViewBounds } from './view-bounds'
import { injectListBackButton, isBackActionPath, isBackActionUrl, removeListBackButton } from './list-back-button'
import { taobaoQueueState } from './queue'

const TAG = 'taobao.session'
/** Off-screen but fully laid out: a 1x1 view never renders the upload control. */
const HIDDEN_BOUNDS: TaobaoViewBounds = { x: -2400, y: -2400, width: 800, height: 600 }
const NAVIGATION_TIMEOUT_MS = 30_000
/** Minimum interval between two accepted in-page back clicks. */
const IN_PAGE_BACK_DEBOUNCE_MS = 250
const INJECT_TIMEOUT_MS = 30_000
const ALLOWED_HOSTS = [
  's.taobao.com', 'www.taobao.com', 'login.taobao.com', 'login.m.taobao.com',
  'h5api.m.taobao.com', 'main.m.taobao.com', 'item.taobao.com', 'www.tmall.com',
  'login.tmall.com', 'h5api.m.tmall.com'
]

export interface InjectionImage {
  buffer: Buffer
  mimeType: string
}

export interface TaobaoSession {
  ensureReady(signal?: AbortSignal): Promise<void>
  navigate(url: string, signal?: AbortSignal): Promise<void>
  capture<T>(req: CaptureRequest<T>, work: () => Promise<void>, signal?: AbortSignal): Promise<CaptureOutcome<T>>
  /** Re-enable the CDP agents on the fresh target after `navigate()`. */
  refreshCapture(): Promise<boolean>
  injectFile(image: InjectionImage, signal?: AbortSignal): Promise<boolean>
  /** Accept result rows only after the 拍立淘 submit click. */
  armCapture(catalogNumber: string): void
  /**
   * 拍立淘 is a SPA: it usually renders results in place on the image-search
   * entry page without navigating. Mark that page as this attempt's result
   * page once the capture succeeded, so the in-app list view can show it.
   */
  markResultPage(catalogNumber: string): void
  /** Stop attributing later navigations to a finished 拍立淘 attempt. */
  disarmCapture(): void
  /** Click the 拍立淘 preview's confirm button to actually submit the search. */
  confirmImageSearch(): Promise<boolean>
  setVisibleRect(bounds: TaobaoViewBounds | null): void
  /** Whether the list-page dialog currently owns the visible view bounds. */
  isListViewShown(): boolean
  /** The host gate used by `will-navigate`, also applied to rechecks. */
  isViewUrlAllowed(url: string): boolean
  isLoginUrl(): boolean
  getUrl(): string
  /** Result page of the last successful 拍立淘 attempt, or null before it lands. */
  getResultPageUrl(): string | null
  /** History index of that result page, used as a floor for back steps. */
  getResultPageIndex(): number | null
  /** Catalog whose result page the shared view is currently parked on. */
  getResultPageCatalog(): string | null
  /** One browser-style back step on the shared view; never replays a URL. */
  goBack(): boolean
  dispose(): void
}

interface SessionState {
  view: WebContentsViewType
  wc: WebContents
  capture: NetworkCapture
  ready: boolean
  resultPageUrl: string | null
  resultPageCatalog: string | null
  resultPageIndex: number | null
  /** Non-null only while the list-page dialog owns the on-screen rect. */
  shownBounds: TaobaoViewBounds | null
  armedCatalog: string | null
  /** Only navigations after the 拍立淘 submit click may be result pages. */
  armed: boolean
}

let state: SessionState | null = null

function hostOf(raw: string): string {
  try { return new URL(raw).hostname.toLowerCase() } catch { return '' }
}

function isLoginUrl(raw: string): boolean {
  const host = hostOf(raw)
  return host.includes('login.taobao.com') || host.includes('login.m.taobao.com') || host.includes('login.tmall.com')
}

function isSearchUrlAllowed(raw: string): boolean {
  if (!isAllowedListingUrl(raw)) return false
  const host = hostOf(raw)
  return ALLOWED_HOSTS.some(allowed => host === allowed || host.endsWith(`.${allowed}`))
}

/** Index of the live history entry; null when the API/shape is unavailable. */
function historyIndex(wc: WebContents): number | null {
  try {
    const nav = (wc as unknown as { navigationHistory?: { getActiveIndex?: () => number } }).navigationHistory
    const index = nav?.getActiveIndex?.()
    return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : null
  } catch {
    return null
  }
}

/**
 * A 拍立淘 result page, as opposed to the image-search entry, a login hop, a
 * security challenge or an item page. Reading `wc.getURL()` when the capture
 * settles is unreliable: the new-tab loadURL is fire-and-forget and the hidden
 * view is shared by the serial queue. The host/path rules are shared with the
 * in-app list-view gate, which shows this same view.
 */
function isResultPageUrl(raw: string): boolean {
  return !isLoginUrl(raw) && isSearchUrlAllowed(raw) && isTaobaoResultPageUrl(raw)
}

function applyBounds(view: WebContentsViewType, bounds: TaobaoViewBounds | null): void {
  // The hidden rect is deliberately off-screen; only dialog slots are clamped
  // into the window's coordinate space.
  if (!bounds || !isUsableTaobaoBounds(bounds)) {
    view.setBounds(HIDDEN_BOUNDS)
    return
  }
  const clamped = clampTaobaoViewBounds(bounds)
  view.setBounds(clamped)
  logger.debug(TAG, 'native view bounds applied', { ...clamped })
}

/**
 * A navigation (full or same-document) can re-lay-out the native view and make
 * it swallow the dialog top bar's mouse events again. Re-place it in the slot
 * with the last reported bounds; no-op when the list dialog does not own it.
 */
export function reapplyShownBounds(state: Pick<SessionState, 'view' | 'shownBounds'>): void {
  if (!state.shownBounds) return
  try { applyBounds(state.view, state.shownBounds) }
  catch (err) {
    const message = errorMessage(err)
    // A destroyed view is an expected late-event race, not a placement failure.
    if (!message.includes('destroyed')) logger.warn(TAG, 'list view reapply failed', { error: message })
  }
}

/** `loadURL` resolves when navigation starts; wait for the real load event. */
function waitForLoad(wc: WebContents, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      wc.removeListener('did-finish-load', onFinish)
      reject(new Error('淘宝页面加载超时'))
    }, timeoutMs)
    const onFinish = () => {
      clearTimeout(timer)
      wc.removeListener('did-finish-load', onFinish)
      resolve()
    }
    wc.on('did-finish-load', onFinish)
  })
}

/** Same ownership/busy gates as taobao:list:back, without an IPC round-trip. */
function listBackAllowed(current: SessionState): boolean {
  if (!current.shownBounds) return false
  const queue = taobaoQueueState()
  return !queue.active && queue.pending === 0 && !queue.paused &&
    !['login', 'challenge', 'verifying'].includes(getTaobaoRiskState().phase)
}

function createState(): SessionState {
  const win = getMainWindow()
  if (!win) throw new Error('主窗口不可用，无法创建淘宝搜索视图')
  const ses = session.fromPartition(TAOBAO_SEARCH_PARTITION)
  ses.setUserAgent(LISTING_CHROME_UA)
  const view = new WebContentsView({
    webPreferences: {
      partition: TAOBAO_SEARCH_PARTITION,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })
  const wc = view.webContents
  applyBounds(view, null)
  win.contentView.addChildView(view)
  const capture = createNetworkCapture(wc, 'taobao.capture')
  capture.onRisk = (kind, meta) => reportTaobaoRisk(kind, { url: meta.url })
  capture.onNormalResponse = () => reportNormalTaobaoResponse()
  const current: SessionState = {
    view, wc, capture, ready: false, resultPageUrl: null, resultPageCatalog: null,
    resultPageIndex: null, shownBounds: null, armedCatalog: null, armed: false
  }

  const recordResultPage = (url: string, index: number | null = null) => {
    if (!current.armed || !isResultPageUrl(url)) return
    current.resultPageUrl = url
    current.resultPageCatalog = current.armedCatalog
    current.resultPageIndex = index
    logger.debug(TAG, '拍立淘 result page captured', { host: hostOf(url) })
  }

  wc.on('will-navigate', (event: { preventDefault: () => void }, url: string) => {
    if (!isSearchUrlAllowed(url)) {
      logger.warn(TAG, 'blocked unsafe navigation', { host: hostOf(url) })
      event.preventDefault()
      return
    }
    if (isLoginUrl(url)) reportTaobaoRisk('login', { url })
  })
  const reapplyIfAllowed = () => {
    // A history step never fires will-navigate: do not pin an off-allowlist
    // redirect into the dialog's on-screen rect.
    if (!isSearchUrlAllowed(current.wc.getURL())) return
    reapplyShownBounds(current)
    if (current.shownBounds) void injectListBackButton(debuggerOf(current.wc), () => current.shownBounds !== null)
  }
  wc.on('did-navigate', (_event: unknown, url: string) => {
    // Taobao navigates by itself after the 拍立淘 confirm click; the CDP
    // agents must be re-enabled for that fresh target.
    capture.invalidate()
    void capture.refresh()
      .then(() => { if (current.shownBounds) void injectListBackButton(debuggerOf(current.wc), () => current.shownBounds !== null) })
      .catch(() => {})
    reapplyIfAllowed()
    if (isLoginUrl(url)) reportTaobaoRisk('login', { url })
    else reportNormalTaobaoResponse()
    recordResultPage(url, historyIndex(wc))
  })
  wc.on('did-navigate-in-page', (_event: unknown, _url: string, isMainFrame: boolean) => {
    if (isMainFrame !== false) reapplyIfAllowed()
  })
  // Chromium can re-lay-out the view when the new document finishes loading,
  // after the commit events above.
  wc.on('did-finish-load', () => reapplyIfAllowed())
  wc.on('did-redirect-navigation', (_event: unknown, url: string) => {
    if (isLoginUrl(url)) reportTaobaoRisk('login', { url })
  })
  let lastInPageBackAt = 0
  wc.setWindowOpenHandler(({ url }: { url: string }) => {
    // The in-page back button lives inside this native view; deny its window
    // and step the history instead of navigating to the action URL.
    if (isBackActionPath(url)) {
      const now = Date.now()
      const allowed = isBackActionUrl(url) && listBackAllowed(current) &&
        now - lastInPageBackAt >= IN_PAGE_BACK_DEBOUNCE_MS
      logger.debug(TAG, 'in-page back button pressed', { host: hostOf(url), allowed })
      if (allowed) {
        // Defer the history step out of the window-open callback: Chromium is
        // still servicing this WebContents' new-window request here.
        lastInPageBackAt = now
        setImmediate(() => {
          if (!listBackAllowed(current) || !goBackInHistory(wc, current.resultPageIndex)) lastInPageBackAt = 0
        })
      }
      return { action: 'deny' } as const
    }
    // 拍立淘 opens its results in a new tab. Only one hidden view exists, so
    // navigate that view to the allowed URL instead of dropping the page.
    if (isSearchUrlAllowed(url)) {
      logger.debug(TAG, 'redirecting new window into hidden view', { location: hostOf(url) })
      recordResultPage(url)
      void wc.loadURL(url).catch(() => {})
    }
    return { action: 'deny' } as const
  })

  logger.debug(TAG, 'hidden search view created', { partition: TAOBAO_SEARCH_PARTITION })
  return current
}

export async function navigateSession(
  current: SessionState,
  url: string,
  signal?: AbortSignal
): Promise<void> {
  if (!isSearchUrlAllowed(url)) throw new Error('淘宝视图阻止了非平台地址')
  // Every 拍立淘 attempt starts from the image-search entry: drop the previous
  // job's result URL so a capture settling before navigation cannot reuse it.
  if (url === TAOBAO_IMAGE_SEARCH_URL) {
    current.resultPageUrl = null
    current.resultPageCatalog = null
    current.resultPageIndex = null
    current.armedCatalog = null
    current.armed = false
    // The close-dialog broadcast is fire-and-forget: drop the list view's
    // ownership here too. Only hide the view if the list dialog owned the rect
    // (a verification dialog may have taken it over meanwhile).
    const listOwned = current.shownBounds !== null
    current.shownBounds = null
    if (listOwned) {
      applyBounds(current.view, null)
      void removeListBackButton(debuggerOf(current.wc))
    }
  }
  await withTimeout(async () => {
    const loaded = waitForLoad(current.wc, NAVIGATION_TIMEOUT_MS)
    await current.wc.loadURL(url)
    await loaded
  }, NAVIGATION_TIMEOUT_MS, '淘宝页面加载超时', signal)
  // A new page target needs CDP agents re-enabled (see main/taobao-search/capture.ts).
  current.capture.invalidate()
}

/**
 * One browser-style back step in the shared view. 拍立淘 often renders its
 * results in place on the entry page (and its item details in place too), so
 * replaying the captured URL would lose them: history restores the exact
 * entry, including same-document SPA steps. Only a genuinely different
 * destination URL is checked against the navigation allowlist: extra URL
 * heuristics silently refuse on pages whose URL never changed.
 *
 * On Electron 41 a link navigation or a same-document pushState in a
 * WebContentsView leaves `canGoBack()` false and `goBack()` a no-op, while
 * `canGoToOffset(-1)` is true and `goToOffset(-1)` restores the exact entry,
 * including SPA state (verified against Electron 41.2.2). Prefer the offset
 * API; `goBack()`/legacy remain fallbacks for shapes where the offset methods
 * are missing or decline the step.
 */
export function goBackInHistory(wc: WebContents, resultPageIndex: number | null = null): boolean {
  try {
    const url = wc.getURL()
    if (!isSearchUrlAllowed(url)) {
      logger.debug(TAG, 'list view back refused', { host: hostOf(url) })
      return false
    }
    // Already on the captured result entry: stepping back would leave the
    // results for the upload page, with no forward control in the dialog.
    // A detail click (full navigation or SPA pushState) raises the index.
    const activeIndex = historyIndex(wc)
    if (activeIndex !== null && resultPageIndex !== null && activeIndex <= resultPageIndex) return false
    const modern = (wc as unknown as {
      navigationHistory?: {
        canGoBack?: () => boolean
        goBack?: () => void
        canGoToOffset?: (offset: number) => boolean
        goToOffset?: (offset: number) => void
        getActiveIndex?: () => number
        getAllEntries?: () => { url: string }[]
      }
    }).navigationHistory
    const legacy = wc as unknown as { canGoBack?: () => boolean; goBack?: () => void }
    if (modern) {
      // Same-document SPA steps often reuse the current URL; a different URL
      // may be an ungated redirect, which `will-navigate` never sees.
      const entries = typeof modern.getAllEntries === 'function' ? modern.getAllEntries() : null
      // A history step during the probe would desync the index from the entry
      // snapshot; refuse instead of gating a different target than we restore.
      if (historyIndex(wc) !== activeIndex) return false
      // `activeIndex` is already validated as a non-negative integer by
      // historyIndex(); a raw getActiveIndex() can be NaN/fractional and would
      // silently resolve no target at all. Array indexing yields undefined for
      // a stale/short snapshot, so check the bounds and the value explicitly.
      const target = entries && activeIndex !== null && activeIndex > 0 && activeIndex <= entries.length
        ? entries[activeIndex - 1] : null
      const targetResolved = target != null && typeof target.url === 'string'
      if (targetResolved && target.url !== url && !isSearchUrlAllowed(target.url)) {
        logger.debug(TAG, 'list view back refused', { host: hostOf(target.url) })
        return false
      }
      // Call the native methods on navigationHistory itself: their receiver
      // must stay intact even if a future Electron wraps them differently.
      // Only step by offset when the target entry and the floor were actually
      // resolved; without history metadata the older guarded paths are safer.
      const offsetAvailable = typeof modern.canGoToOffset === 'function' &&
        typeof modern.goToOffset === 'function' && activeIndex !== null && targetResolved
      let canStepOffset = false
      let offsetProbeError = false
      try { canStepOffset = offsetAvailable && modern.canGoToOffset?.(-1) === true }
      catch { offsetProbeError = true }
      if (canStepOffset) {
        modern.goToOffset?.(-1)
        // Electron 41 moves the active index synchronously by exactly one
        // entry; a step that did not move (or lost its metadata) must not be
        // reported as ok, or the renderer clears its hint while the page stays.
        const stepped = historyIndex(wc)
        if (activeIndex === null || stepped !== activeIndex - 1) {
          logger.debug(TAG, 'list view back did not move', { host: hostOf(url), activeIndex, stepped })
          return false
        }
      } else {
        const backAvailable = typeof modern.canGoBack === 'function' && typeof modern.goBack === 'function'
        const canStepBack = backAvailable && modern.canGoBack?.() === true
        if (canStepBack) modern.goBack?.()
        else if (!backAvailable && legacy.canGoBack?.() === true && typeof legacy.goBack === 'function') legacy.goBack()
        else {
          // Keep the real history state visible: canGoBack() and
          // canGoToOffset(-1) disagree for link/SPA entries; null means the
          // API itself is unavailable, not that Chromium refused the step.
          logger.debug(TAG, 'list view back refused', {
            host: hostOf(url), activeIndex, targetResolved, offsetProbeError,
            canStepOffset: offsetAvailable && !offsetProbeError ? canStepOffset : null,
            canStepBack: backAvailable ? canStepBack : null
          })
          return false
        }
      }
    } else {
      if (legacy.canGoBack?.() !== true || typeof legacy.goBack !== 'function') return false
      legacy.goBack()
    }
    logger.debug(TAG, 'list view back one step', { host: hostOf(url), activeIndex })
    return true
  } catch (err) {
    logger.warn(TAG, 'list view back failed', { error: errorMessage(err) })
    return false
  }
}

export function getTaobaoSession(): TaobaoSession {
  if (!state) {
    state = createState()
    registerRiskViewAdapter({
      setVisibleRect: bounds => {
        if (!state) return
        // A verification dialog takes over the same view: the list dialog no
        // longer owns the rect, so later bounds reports must not re-place it.
        state.shownBounds = null
        applyBounds(state.view, bounds)
        void removeListBackButton(debuggerOf(state.wc))
      },
      isLoginUrl: () => state ? isLoginUrl(state.wc.getURL()) : false,
      isLoggedIn: async () => {
        try {
          const cookies = await session.fromPartition(TAOBAO_SEARCH_PARTITION).cookies.get({ name: 'lgc' })
          return cookies.length > 0
        } catch {
          return false
        }
      }
    })
  }
  const current = state
  return {
    ensureReady: async (signal?: AbortSignal) => {
      if (current.ready) return
      // A fresh WebContentsView has no page target yet: attaching the debugger
      // and issuing *.enable before the first load completes makes every CDP
      // command hang. Navigate first, then enable on the live target.
      await navigateSession(current, TAOBAO_IMAGE_SEARCH_URL, signal)
      const attached = await current.capture.attach()
      if (!attached) throw new Error('淘宝搜索视图的调试通道不可用')
      current.ready = true
    },
    navigate: (url: string, signal?: AbortSignal) => navigateSession(current, url, signal),
    capture: <T>(req: CaptureRequest<T>, work: () => Promise<void>, signal?: AbortSignal) =>
      current.capture.capture(req, work, signal),
    refreshCapture: () => current.capture.refresh(),
    injectFile: (image, signal) => injectFile(current, image, signal),
    armCapture: (catalogNumber: string) => {
      current.armed = true
      current.armedCatalog = catalogNumber
      current.capture.arm()
    },
    markResultPage: (catalogNumber: string) => {
      if (!current.armed) return
      // wc.getURL() is authoritative: a result URL recorded from a new-tab
      // handler can be stale if that fire-and-forget loadURL failed/redirected.
      const url = current.wc.getURL()
      if (!isTaobaoListViewUrl(url)) {
        current.resultPageUrl = null
        current.resultPageCatalog = null
        current.resultPageIndex = null
        return
      }
      current.resultPageUrl = url
      current.resultPageCatalog = catalogNumber
      current.resultPageIndex = historyIndex(current.wc)
      logger.debug(TAG, '拍立淘 result page marked', { host: hostOf(url) })
    },
    disarmCapture: () => {
      current.armed = false
      current.armedCatalog = null
    },
    confirmImageSearch: () => confirmImageSearch(current),
    setVisibleRect: bounds => {
      applyBounds(current.view, bounds)
      current.shownBounds = isUsableTaobaoBounds(bounds) ? bounds : null
      const dbg = debuggerOf(current.wc)
      if (current.shownBounds) void injectListBackButton(dbg, () => current.shownBounds !== null)
      else void removeListBackButton(dbg)
    },
    isListViewShown: () => current.shownBounds !== null,
    isViewUrlAllowed: url => isSearchUrlAllowed(url),
    isLoginUrl: () => isLoginUrl(current.wc.getURL()),
    getUrl: () => current.wc.getURL(),
    getResultPageUrl: () => current.resultPageUrl,
    getResultPageCatalog: () => current.resultPageCatalog,
    getResultPageIndex: () => current.resultPageIndex,
    goBack: () => goBackInHistory(current.wc, current.resultPageIndex),
    dispose: () => dispose()
  }
}

/** Click the 拍立淘 preview's confirm button after the file was injected. */
export async function confirmImageSearch(current: SessionState): Promise<boolean> {
  const dbg = debuggerOf(current.wc)
  if (!dbg || !ensureAttached(dbg)) return false
  const expression = `(function () {
    var selectors = ${JSON.stringify([...TAOBAO_CONFIRM_SELECTORS])};
    for (var i = 0; i < selectors.length; i++) {
      var el;
      try { el = document.querySelector(selectors[i]) } catch (e) { continue }
      if (!el) continue;
      el.click();
      return { clicked: true, selector: selectors[i], text: String(el.innerText || '').slice(0, 60) };
    }
    return { clicked: false };
  })()`
  try {
    const result = await cdp(dbg, 'Runtime.evaluate', { expression, returnByValue: true, userGesture: true }) as
      { result?: { value?: { clicked?: boolean; selector?: string; text?: string } } }
    const value = result?.result?.value
    logger.debug(TAG, 'image search confirm', {
      clicked: value?.clicked === true, selector: value?.selector, text: value?.text
    })
    return value?.clicked === true
  } catch (err) {
    logger.warn(TAG, 'image search confirm failed', { error: errorMessage(err) })
    return false
  }
}

/** Click the hidden upload control, then backfill the intercepted chooser. */
async function injectFile(current: SessionState, image: InjectionImage, signal?: AbortSignal): Promise<boolean> {
  const dbg = debuggerOf(current.wc)
  if (!dbg || !ensureAttached(dbg)) return false
  const payload = {
    base64: image.buffer.toString('base64'),
    name: 'taobao-cover.jpg',
    mimeType: image.mimeType,
    lastModifiedMs: Date.now()
  }
  const expression = `(function () {
    var selectors = ${JSON.stringify([...TAOBAO_UPLOAD_SELECTORS])};
    for (var i = 0; i < selectors.length; i++) {
      var input;
      try { input = document.querySelector(selectors[i]) } catch (e) { continue }
      if (!input) continue;
      input.click();
      return { found: true, selector: selectors[i], accept: input.accept || '', name: input.name || '',
        outer: String(input.outerHTML || '').slice(0, 240), page: location.hostname + location.pathname };
    }
    return { found: false, page: location.hostname + location.pathname };
  })()`

  return withTimeout(async () => {
    let chooserListener: ((...args: unknown[]) => void) | null = null
    try {
      const chooser = new Promise<{ backendNodeId?: number; sessionId?: string }>(resolve => {
        chooserListener = (...args: unknown[]) => {
          const method = String(args[1] ?? '')
          if (method !== 'Page.fileChooserOpened') return
          const params = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as Record<string, unknown>
          resolve({
            backendNodeId: typeof params.backendNodeId === 'number' ? params.backendNodeId : undefined,
            sessionId: typeof args[3] === 'string' && args[3] ? args[3] : undefined
          })
        }
        dbg.on('message', chooserListener)
      })
      await cdp(dbg, 'Page.setInterceptFileChooserDialog', { enabled: true })
      const clicked = await cdp(dbg, 'Runtime.evaluate', { expression, returnByValue: true, userGesture: true }) as
        { result?: { value?: { found?: boolean; selector?: string; accept?: string; outer?: string; page?: string } } }
      const info = clicked?.result?.value
      logger.debug(TAG, 'upload control probe', {
        found: info?.found === true, selector: info?.selector, accept: info?.accept, page: info?.page, outer: info?.outer
      })
      if (!info?.found) {
        logger.warn(TAG, 'upload control not found', { page: info?.page })
        return false
      }
      const params = await Promise.race([
        chooser,
        new Promise<null>(resolve => setTimeout(() => resolve(null), INJECT_TIMEOUT_MS - 2000))
      ])
      if (!params?.backendNodeId) {
        logger.warn(TAG, 'file chooser was not intercepted')
        return false
      }
      const resolved = await cdp(dbg, 'DOM.resolveNode', { backendNodeId: params.backendNodeId }, params.sessionId) as { object?: { objectId?: string } }
      const objectId = resolved?.object?.objectId
      if (!objectId) return false
      try {
        const result = await cdp(dbg, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: INJECT_FILE_FUNCTION,
          arguments: [{ value: payload }],
          returnByValue: true,
          userGesture: true
        }, params.sessionId) as { result?: { value?: { ok?: boolean; reason?: string } }; exceptionDetails?: unknown }
        const value = result?.result?.value
        if (!value?.ok) {
          logger.warn(TAG, 'page-side file injection failed', { reason: value?.reason })
          return false
        }
        return true
      } finally {
        try { await cdp(dbg, 'Runtime.releaseObject', { objectId }, params.sessionId) } catch { /* already released */ }
      }
    } catch (err) {
      logger.warn(TAG, 'file injection failed', { error: errorMessage(err) })
      return false
    } finally {
      if (chooserListener) dbg.removeListener('message', chooserListener)
      try { await cdp(dbg, 'Page.setInterceptFileChooserDialog', { enabled: false }) } catch { /* view gone */ }
    }
  }, INJECT_TIMEOUT_MS, '淘宝封面注入超时', signal)
}

/** Restore the off-screen rect without creating a session that does not exist. */
export function hideTaobaoSessionView(): void {
  if (!state) return
  state.shownBounds = null
  applyBounds(state.view, null)
  void removeListBackButton(debuggerOf(state.wc))
}

export function disposeTaobaoSession(): void {
  dispose()
}

/** Whether the list-page dialog currently owns the visible view, without creating it. */
export function isTaobaoSessionViewShown(): boolean {
  return state?.shownBounds != null
}

function dispose(): void {
  if (!state) return
  const { view, wc, capture } = state
  // createState()'s handlers close over this same object: clear ownership
  // before destroying the view so a queued navigation event cannot re-place it.
  state.shownBounds = null
  state = null
  registerRiskViewAdapter(null)
  // In-flight CDP response-body retries can resume after detach(): drop the
  // callbacks first, or they would report a risk signal into a dialog whose
  // view no longer exists.
  capture.onRisk = undefined
  capture.onNormalResponse = undefined
  capture.detach()
  const win = getMainWindow()
  if (win) {
    try { win.contentView.removeChildView(view) } catch { /* not attached */ }
  }
  try { (wc as unknown as { destroy?: () => void }).destroy?.() } catch { /* already gone */ }
  logger.debug(TAG, 'hidden search view disposed')
}
