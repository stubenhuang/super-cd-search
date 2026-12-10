import { session, WebContentsView, type WebContents, type WebContentsView as WebContentsViewType } from 'electron'
import {
  TAOBAO_IMAGE_SEARCH_URL,
  TAOBAO_SEARCH_PARTITION,
  TAOBAO_UPLOAD_SELECTORS,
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
import { registerRiskViewAdapter, reportNormalTaobaoResponse, reportTaobaoRisk } from './risk'

const TAG = 'taobao.session'
/** Off-screen but fully laid out: a 1x1 view never renders the upload control. */
const HIDDEN_BOUNDS: TaobaoViewBounds = { x: -2400, y: -2400, width: 800, height: 600 }
const NAVIGATION_TIMEOUT_MS = 30_000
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
  setVisibleRect(bounds: TaobaoViewBounds | null): void
  isLoginUrl(): boolean
  getUrl(): string
  dispose(): void
}

interface SessionState {
  view: WebContentsViewType
  wc: WebContents
  capture: NetworkCapture
  ready: boolean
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

function applyBounds(view: WebContentsViewType, bounds: TaobaoViewBounds | null): void {
  // The hidden rect is deliberately off-screen; only dialog slots are clamped
  // into the window's coordinate space.
  if (!bounds || !isUsableTaobaoBounds(bounds)) {
    view.setBounds(HIDDEN_BOUNDS)
    return
  }
  view.setBounds({
    x: Math.max(0, Math.round(bounds.x)),
    y: Math.max(0, Math.round(bounds.y)),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height))
  })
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

  wc.on('will-navigate', (event: { preventDefault: () => void }, url: string) => {
    if (!isSearchUrlAllowed(url)) {
      logger.warn(TAG, 'blocked unsafe navigation', { host: hostOf(url) })
      event.preventDefault()
      return
    }
    if (isLoginUrl(url)) reportTaobaoRisk('login', { url })
  })
  wc.on('did-navigate', (_event: unknown, url: string) => {
    if (isLoginUrl(url)) reportTaobaoRisk('login', { url })
    else reportNormalTaobaoResponse()
  })
  wc.on('did-redirect-navigation', (_event: unknown, url: string) => {
    if (isLoginUrl(url)) reportTaobaoRisk('login', { url })
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' } as const))

  logger.debug(TAG, 'hidden search view created', { partition: TAOBAO_SEARCH_PARTITION })
  return { view, wc, capture, ready: false }
}

export async function navigateSession(
  current: SessionState,
  url: string,
  signal?: AbortSignal
): Promise<void> {
  if (!isSearchUrlAllowed(url)) throw new Error('淘宝视图阻止了非平台地址')
  await withTimeout(async () => {
    const loaded = waitForLoad(current.wc, NAVIGATION_TIMEOUT_MS)
    await current.wc.loadURL(url)
    await loaded
  }, NAVIGATION_TIMEOUT_MS, '淘宝页面加载超时', signal)
  // A new page target needs CDP agents re-enabled (see main/taobao-search/capture.ts).
  current.capture.invalidate()
}

export function getTaobaoSession(): TaobaoSession {
  if (!state) {
    state = createState()
    registerRiskViewAdapter({
      setVisibleRect: bounds => {
        if (state) applyBounds(state.view, bounds)
      },
      isLoginUrl: () => state ? isLoginUrl(state.wc.getURL()) : false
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
    setVisibleRect: bounds => applyBounds(current.view, bounds),
    isLoginUrl: () => isLoginUrl(current.wc.getURL()),
    getUrl: () => current.wc.getURL(),
    dispose: () => dispose()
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
  const selectorExpression = `(${JSON.stringify([...TAOBAO_UPLOAD_SELECTORS])}).map(function (s) { try { return document.querySelector(s) } catch (e) { return null } }).find(Boolean)`
  const expression = `(function () { var input = ${selectorExpression}; if (input) { input.click(); return true } return false })()`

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
      const clicked = await cdp(dbg, 'Runtime.evaluate', { expression, returnByValue: true, userGesture: true }) as { result?: { value?: boolean } }
      if (!clicked?.result?.value) {
        logger.warn(TAG, 'upload control not found')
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

export function disposeTaobaoSession(): void {
  dispose()
}

function dispose(): void {
  if (!state) return
  const { view, wc, capture } = state
  state = null
  registerRiskViewAdapter(null)
  capture.detach()
  const win = getMainWindow()
  if (win) {
    try { win.contentView.removeChildView(view) } catch { /* not attached */ }
  }
  try { (wc as unknown as { destroy?: () => void }).destroy?.() } catch { /* already gone */ }
  logger.debug(TAG, 'hidden search view disposed')
}
